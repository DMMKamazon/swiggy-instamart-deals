const fs = require('fs');
const path = require('path');
let config = {};
try {
  config = require('../config.json');
} catch (e) {}

function sanitizeKeyPart(val) {
  return String(val || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
}

function getCacheFilePath(campaignKey = 'default', storeId = '') {
  const cleanCampaign = sanitizeKeyPart(campaignKey) || 'default';
  const cleanStore = sanitizeKeyPart(storeId);
  const fileName = cleanStore
    ? `deals_cache_${cleanCampaign}_${cleanStore}.json`
    : `deals_cache_${cleanCampaign}.json`;
  return path.join(__dirname, '..', 'data', fileName);
}

function ensureDataDir(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function createEmptyCache() {
  return {
    lastDate: null,
    lastRunId: null,
    lastRunHour: null,
    lastCycleId: null,
    items: {},
    lastRuns: {},
    storeCycles: {}
  };
}

function loadCache(campaignKey = 'default', storeId = '') {
  const filePath = getCacheFilePath(campaignKey, storeId);
  ensureDataDir(filePath);
  try {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(content);
    }
  } catch (e) {
    console.warn(`[DealTracker] Could not load cache for ${campaignKey} (${storeId || 'unified'}), starting fresh:`, e.message);
  }
  return createEmptyCache();
}

function saveCache(cache, campaignKey = 'default', storeId = '') {
  const filePath = getCacheFilePath(campaignKey, storeId);
  ensureDataDir(filePath);
  try {
    fs.writeFileSync(filePath, JSON.stringify(cache, null, 2), 'utf8');
  } catch (e) {
    console.error(`[DealTracker] Error saving cache for ${campaignKey} (${storeId || 'unified'}):`, e.message);
  }
}

function getIstWeekStart(istDate, resetDay = 1) {
  const day = istDate.getUTCDay(); // 0 = Sunday, 1 = Monday, ..., 6 = Saturday
  const diffDays = (day - resetDay + 7) % 7;
  const start = new Date(istDate.getTime() - diffDays * 24 * 60 * 60 * 1000);
  return start.toISOString().slice(0, 10);
}

function getIstContext(overrideDate = null, overrideHour = null, refreshCycle = 'daily', resetDay = 1) {
  const now = new Date();
  const istOffset = 5.5 * 60 * 60 * 1000;
  let istDate;
  if (overrideDate) {
    const h = overrideHour !== null ? String(overrideHour).padStart(2, '0') : '00';
    istDate = new Date(`${overrideDate}T${h}:00:00.000Z`);
  } else {
    istDate = new Date(now.getTime() + istOffset);
  }
  const dateStr = overrideDate || istDate.toISOString().slice(0, 10); // "YYYY-MM-DD"
  const hour = overrideHour !== null ? overrideHour : istDate.getUTCHours(); // 0 to 23
  const minuteSlot = istDate.getUTCMinutes() < 30 ? '00' : '30';
  const runId = `${dateStr}-${hour}:${minuteSlot}`;

  const dailyCycleId = `D-${dateStr}`;
  const weekStartStr = getIstWeekStart(istDate, resetDay);
  const weeklyCycleId = `W-${weekStartStr}`;
  const cycleId = refreshCycle === 'weekly' ? weeklyCycleId : dailyCycleId;

  return { dateStr, hour, runId, cycleId, dailyCycleId, weeklyCycleId, now: now.getTime() };
}

function normalizeProductName(name) {
  if (!name) return '';
  let str = name.trim().toLowerCase();

  // 1. Remove parenthetical descriptions
  str = str.replace(/\([^)]*\)/g, ' ');

  // 2. Remove shoe size suffixes
  str = str.replace(/[-\s,]+(?:uk\s*\d+|\d+\s*uk)\b/gi, ' ');

  // 3. Remove standalone clothing size tags
  str = str.replace(/[-\s,]+(?:xs|s|m|l|xl|xxl|xxxl)\b/gi, ' ');

  // 4. Remove wattage and piece count suffixes
  str = str.replace(/\b\d+\s*w\b/gi, ' ');
  str = str.replace(/\b\d+\s*piece(?:s)?\b/gi, ' ');
  str = str.replace(/\b\d+k\b/gi, ' ');

  // 5. Clean up multiple spaces, commas, dashes
  str = str.replace(/[-_,\s]+/g, ' ').trim();

  return str;
}

function extractPackFromItem(item) {
  if (item.pack && typeof item.pack === 'string' && item.pack.trim()) {
    return item.pack
      .trim()
      .toLowerCase()
      .replace(/\s*(?:x|\*)\s*\d+\b/gi, '')
      .replace(/\b(?:pack|set|combo)\s*of\s*\d+\b/gi, '')
      .replace(/\s+/g, '');
  }
  if (item.name && typeof item.name === 'string') {
    const m = item.name.match(/\b\d+(?:\.\d+)?\s*(?:ml|l|ltr|litres?|g|gm|gms|grams?|kg|kgs|pcs|pieces?|pack|units?)\b/i);
    if (m) return m[0].toLowerCase().replace(/\s+/g, '');
  }
  return '';
}

function getCanonicalItemKey(item) {
  const pack = extractPackFromItem(item);
  if (item.parentProductId) {
    return pack ? `pid:${item.parentProductId}:${pack}` : `pid:${item.parentProductId}`;
  }
  const norm = normalizeProductName(item.name);
  if (norm) {
    return pack ? `name:${norm}:${pack}` : `name:${norm}`;
  }
  return (item.name || '').trim().toLowerCase() || String(item.skuId || '');
}

function isBetterOffer(candidate, current) {
  if (!current) return true;
  if (candidate.price !== current.price) {
    return candidate.price < current.price;
  }
  return (candidate.discount || 0) > (current.discount || 0);
}

function isStaticCooldownCandidate(item) {
  const cat = (item.category || '').toLowerCase();
  const sub = (item.subCategory || '').toLowerCase();
  const name = (item.name || '').toLowerCase();
  const brand = (item.brand || '').toLowerCase();
  const text = `${brand} ${name} ${sub} ${cat}`;

  if (sub.includes('decor') || name.includes('decor') || name.includes('string light') || name.includes('fairy light') || name.includes('diya') || name.includes('candle') || name.includes('lamp') || name.includes('curtain light')) {
    return true;
  }

  if (sub.includes('cable') || sub.includes('charger') || sub.includes('battery') || sub.includes('light') || sub.includes('bulb')) {
    return true;
  }
  if (name.includes('cable') || name.includes('charging') || name.includes('cord') || name.includes('adapter')) {
    return true;
  }

  if (sub.includes('smartwatch') || name.includes('smartwatch') || name.includes('smart watch')) {
    return true;
  }

  if (/\b(dubstep|hammer|boat|bo-at|noise|goboult|boult|fire-boltt|fireboltt|nu republic|portronics|tizum|truke|tecsox|bersache|nvr|you bella|youbella|palmonas|meenaz|zeneme|tied ribbons|tiedribbons|desidiya|desi diya|rudraksh|bsb home|bsbhome|yellow chimes|shining diva|sukkhi|voylla|zaveri pearls|giva)\b/i.test(text)) {
    return true;
  }

  if (
    sub.includes('necklace') || sub.includes('bracelet') || sub.includes('bangle') ||
    sub.includes('earring') || sub.includes('jewel') || sub.includes('anklet') ||
    name.includes('rakhi') || name.includes('jhumk') || name.includes('earring') ||
    name.includes('bracelet') || name.includes('necklace') || name.includes('bangle') ||
    name.includes('pendant') || name.includes('studs') || name.includes('evil eye')
  ) {
    return true;
  }

  if (sub.includes('footwear') || name.includes('slipper') || name.includes('clog') || name.includes('slides') || name.includes('sandals')) {
    return true;
  }

  return false;
}

function getBrandThresholdMatch(item, brandThresholds = {}) {
  if (!brandThresholds || typeof brandThresholds !== 'object') return null;

  const rawBrand = (item.brand || '').trim();
  const rawName = (item.name || '').trim();
  const brandLower = rawBrand.toLowerCase();
  const nameLower = rawName.toLowerCase();
  const catLower = (item.category || '').toLowerCase();
  const subCatLower = (item.subCategory || '').toLowerCase();

  const sortedEntries = Object.entries(brandThresholds).sort((a, b) => b[0].length - a[0].length);

  for (const [brandKey, minDisc] of sortedEntries) {
    const threshold = typeof minDisc === 'number' ? minDisc : parseInt(minDisc, 10);
    if (isNaN(threshold)) continue;

    const keyLower = brandKey.toLowerCase().trim();
    if (!keyLower) continue;

    if (keyLower === 'capsicum') {
      const isVegetableCat = catLower.includes('vegetable') || catLower.includes('produce') ||
                             subCatLower.includes('vegetable') || subCatLower.includes('produce') ||
                             catLower.includes('fresh') || subCatLower.includes('fresh');
      const isVegName = /\b(?:green|red|yellow)\s+capsicum\b/i.test(nameLower) ||
                        /\bcapsicum\s*[-–(]?\s*(?:green|red|yellow|shimla)\b/i.test(nameLower) ||
                        /\bshimla\s*mirch\b/i.test(nameLower);
      if (isVegetableCat || isVegName) continue;
    }

    if (keyLower === 'ant') {
      const isPestControl = /\b(pest|insect|cockroach|roach|mosquito|bug|termite|lizard|rat|rodent)\b/i.test(nameLower) ||
                            /\bant\s*(?:&|\band\b)?\s*.*?(killer|repellent|spray|chalk|bait|trap|powder)\b/i.test(nameLower) ||
                            catLower.includes('pest');
      if (isPestControl) continue;
      const isBrandAnt = brandLower === 'ant' || brandLower.startsWith('ant ');
      const isAntName = /\bant\b/i.test(nameLower);
      if (!isBrandAnt && !isAntName) continue;
    }

    if (keyLower === 'noise') {
      const isNoiseFeature = /\b(active\s+noise|noise\s+(?:cancellation|cancelling|reduction|isolation|maker|makers))\b/i.test(nameLower);
      if (isNoiseFeature && brandLower !== 'noise') continue;
    }

    if (keyLower === 'plush') {
      const isPlushFabricOrToy = /\b(toy|toys|teddy|bear|cushion|cushions|pillow|pillows|blanket|blankets|throw|carpet|rug|slippers|velvet|fleece|plushie|plushies)\b/i.test(nameLower);
      if (isPlushFabricOrToy && brandLower !== 'plush') continue;
    }

    if (['philips', 'bajaj', 'syska', 'havells', 'wipro'].includes(keyLower)) {
      const isLighting = /\b(bulb|bulbs|batten|battens|tubelight|tube\s*light|b22|e27|e14|cfl|night\s*lamp|led\s*light|spot\s*light|downlight|string\s*light|fairy\s*light|strip\s*light|rope\s*light)\b/i.test(nameLower) ||
                         /\b\d+\s*w\s+(?:round\s+)?(?:led\s+)?bulb\b/i.test(nameLower);
      if (!isLighting) continue;
    }

    if (brandLower && brandLower !== 'instamart' && brandLower !== 'swiggy') {
      if (brandLower === keyLower || brandLower.includes(keyLower) || keyLower.includes(brandLower)) {
        return { brand: brandKey, threshold };
      }
    }

    let patternStr = keyLower
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\\@/g, '[\\s@]+')
      .replace(/\\-/g, '[\\s\\-]+')
      .replace(/\\&/g, '(?:&|and)')
      .replace(/\\\s+/g, '[\\s\\-_]+');

    const regex = new RegExp(`(^|[^a-zA-Z0-9])${patternStr}([^a-zA-Z0-9]|$)`, 'i');
    if (regex.test(nameLower) || regex.test(brandLower)) {
      return { brand: brandKey, threshold };
    }
  }

  return null;
}

function getBrandMaxPriceMatch(item, brandMaxPrices = {}) {
  if (!brandMaxPrices || typeof brandMaxPrices !== 'object') return null;

  const rawBrand = (item.brand || '').trim();
  const rawName = (item.name || '').trim();
  const brandLower = rawBrand.toLowerCase();
  const nameLower = rawName.toLowerCase();

  for (const [brandKey, maxPriceVal] of Object.entries(brandMaxPrices)) {
    const maxPrice = typeof maxPriceVal === 'number' ? maxPriceVal : parseFloat(maxPriceVal);
    if (isNaN(maxPrice)) continue;

    const keyLower = brandKey.toLowerCase().trim();
    if (!keyLower) continue;

    if (brandLower && brandLower !== 'instamart' && brandLower !== 'swiggy') {
      if (brandLower === keyLower || brandLower.includes(keyLower) || keyLower.includes(brandLower)) {
        return { brand: brandKey, maxPrice };
      }
    }

    let patternStr = keyLower
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\\@/g, '[\\s@]+')
      .replace(/\\-/g, '[\\s\\-]+')
      .replace(/\\&/g, '(?:&|and)')
      .replace(/\\\s+/g, '[\\s\\-_]+');

    const regex = new RegExp(`(^|[^a-zA-Z0-9])${patternStr}([^a-zA-Z0-9]|$)`, 'i');
    if (regex.test(nameLower) || regex.test(brandLower)) {
      return { brand: brandKey, maxPrice };
    }
  }

  return null;
}

function findAlertWorthyDeals(items, minDiscount = 70, campaignKey = 'default', options = {}) {
  const crossPod = Boolean(options.crossPod);
  const storeId = crossPod ? '' : (options.storeId ? String(options.storeId).trim() : '');
  const storeName = crossPod ? '' : (options.storeName || '');
  const cache = loadCache(campaignKey, storeId);
  const alertList = [];
  const refreshCycle = options.refreshCycle || 'daily';
  const resetDay = options.weeklyResetDay !== undefined ? options.weeklyResetDay : 1;
  const weeklyCategories = options.weeklyCategories || [];
  const storePrefix = (!crossPod && storeId) ? `${storeId}::` : '';

  const { dateStr, hour, runId, cycleId, dailyCycleId, weeklyCycleId, now } = getIstContext(
    options.overrideDate,
    options.overrideHour,
    refreshCycle,
    resetDay
  );

  const storeCycleKey = crossPod ? 'cross-pod' : (storeId || 'default');
  cache.storeCycles = cache.storeCycles || {};
  const sCycle = cache.storeCycles[storeCycleKey] || {
    lastDate: cache.lastDate,
    lastRunHour: cache.lastRunHour,
    lastCycleId: cache.lastCycleId,
    lastDailyCycleId: cache.lastDailyCycleId,
    lastWeeklyCycleId: cache.lastWeeklyCycleId
  };

  const isDailyFirstRun = (sCycle.lastDailyCycleId !== dailyCycleId)
    || (!sCycle.lastDailyCycleId && sCycle.lastDate !== dateStr)
    || ((hour === 9 || hour === 10) && (sCycle.lastRunHour === null || sCycle.lastRunHour < 9));

  const isWeeklyFirstRun = (sCycle.lastWeeklyCycleId !== weeklyCycleId)
    || (!sCycle.lastWeeklyCycleId && sCycle.lastCycleId !== cycleId && refreshCycle === 'weekly');

  let totalMetCriteria = 0;
  let discardedByBrandThreshold = 0;
  let discardedByBrandPriceCap = 0;

  let envBrandDiscounts = {};
  if (process.env.BRAND_MIN_DISCOUNTS) {
    try {
      envBrandDiscounts = JSON.parse(process.env.BRAND_MIN_DISCOUNTS);
    } catch (e) {
      console.warn('[DealTracker] Could not parse BRAND_MIN_DISCOUNTS env var:', e.message);
    }
  }
  const brandThresholds = {
    ...(config.brandThresholds || {}),
    ...(options.brandThresholds || {}),
    ...envBrandDiscounts
  };

  const brandMaxPrices = {
    ...(config.brandMaxPrices || {}),
    ...(options.brandMaxPrices || {})
  };

  // Phase 1: Filter qualifying items and group by canonical key (deduplicating across pods in crossPod mode)
  const groupedDeals = new Map();

  for (const item of items) {
    if (!item || !Number.isFinite(item.price) || item.price <= 0 || !Number.isFinite(item.mrp) || item.mrp <= 0) {
      continue;
    }

    let threshold = 70;
    const itemMin = (item.minDiscount !== undefined && item.minDiscount !== null)
      ? item.minDiscount
      : ((item.threshold !== undefined && item.threshold !== null) ? item.threshold : null);

    if (options.forceThreshold && typeof minDiscount === 'number') {
      threshold = itemMin !== null ? Math.max(minDiscount, itemMin) : minDiscount;
    } else if (itemMin !== null) {
      threshold = itemMin;
    } else if (options.categoryThresholds && options.categoryThresholds[item.category]) {
      threshold = options.categoryThresholds[item.category];
    } else if (typeof minDiscount === 'object' && minDiscount !== null) {
      threshold = item.dealType === 'essential'
        ? (minDiscount.essentials || 70)
        : (minDiscount.nonEssentials || 70);
    } else if (typeof minDiscount === 'number') {
      threshold = minDiscount;
    }

    if (item.discount < threshold) continue;

    const brandMatch = getBrandThresholdMatch(item, brandThresholds);
    if (brandMatch && item.discount < brandMatch.threshold) {
      discardedByBrandThreshold++;
      continue;
    }

    const brandPriceCapMatch = getBrandMaxPriceMatch(item, brandMaxPrices);
    if (brandPriceCapMatch && item.price > brandPriceCapMatch.maxPrice) {
      discardedByBrandPriceCap++;
      continue;
    }

    const rawItemKey = getCanonicalItemKey(item);
    if (!rawItemKey) continue;
    const itemKey = `${storePrefix}${rawItemKey}`;

    const itemStoreId = String(item.storeId || storeId || 'default').trim();
    const itemStoreName = item.storeName || storeName || (itemStoreId !== 'default' ? `Pod ${itemStoreId}` : 'Instamart');

    if (!groupedDeals.has(itemKey)) {
      groupedDeals.set(itemKey, {
        bestItem: { ...item, storeId: itemStoreId, storeName: itemStoreName },
        podOffers: new Map()
      });
    }

    const group = groupedDeals.get(itemKey);
    const enrichedOffer = {
      ...item,
      storeId: itemStoreId,
      storeName: itemStoreName
    };

    const existingPodOffer = group.podOffers.get(itemStoreId);
    if (isBetterOffer(enrichedOffer, existingPodOffer)) {
      group.podOffers.set(itemStoreId, enrichedOffer);
    }

    if (isBetterOffer(enrichedOffer, group.bestItem)) {
      group.bestItem = enrichedOffer;
    }
  }

  totalMetCriteria = groupedDeals.size;

  // Phase 2: Evaluate cache, cooldowns, and alert eligibility for each deduplicated winner
  for (const [itemKey, group] of groupedDeals.entries()) {
    const item = group.bestItem;

    // Build sorted list of other pods that also have this item on deal
    const otherPods = Array.from(group.podOffers.values())
      .filter((offer) => offer.storeId !== item.storeId)
      .sort((a, b) => (a.price - b.price) || (b.discount - a.discount))
      .map((offer) => ({
        storeId: offer.storeId,
        storeName: offer.storeName,
        price: offer.price,
        mrp: offer.mrp,
        discount: offer.discount
      }));

    const isItemWeekly = (weeklyCategories && (
      weeklyCategories.includes(item.category) ||
      (item.superCategory && weeklyCategories.includes(item.superCategory))
    )) || (refreshCycle === 'weekly');
    const itemCycle = isItemWeekly ? 'weekly' : 'daily';
    const itemCycleId = isItemWeekly ? weeklyCycleId : dailyCycleId;
    const isFirstRunOfItemCycle = isItemWeekly ? isWeeklyFirstRun : isDailyFirstRun;

    const prev = cache.items[itemKey];
    const prevAlertedDisc = prev ? (prev.lastAlertedDiscount !== undefined ? prev.lastAlertedDiscount : prev.discount) : null;
    const prevAlertedPrice = prev ? (prev.lastAlertedPrice !== undefined ? prev.lastAlertedPrice : prev.price) : null;

    const isBetterThanLastAlert = prev && (
      (prevAlertedPrice !== null && item.price < prevAlertedPrice) ||
      (prevAlertedDisc !== null && item.discount > prevAlertedDisc)
    );
    const isDiscountChange = prev && prevAlertedDisc !== null && (item.discount !== prevAlertedDisc);

    const alreadyAlertedInCycle = prev && (
      (prev.lastAlertedCycle && prev.lastAlertedCycle === itemCycleId) ||
      (!prev.lastAlertedCycle && itemCycle === 'daily' && prev.lastAlertedDate === dateStr)
    );

    let shouldAlert = false;
    let alertType = 'NEW_DEAL';

    if (isFirstRunOfItemCycle) {
      shouldAlert = true;
      alertType = prev ? (itemCycle === 'weekly' ? 'WEEKLY_REFRESH' : 'DAILY_DROP') : 'NEW_DEAL';
    } else if (!prev || !alreadyAlertedInCycle) {
      shouldAlert = true;
      alertType = 'NEW_DEAL';
    } else if (crossPod ? isBetterThanLastAlert : isDiscountChange) {
      shouldAlert = true;
      alertType = isBetterThanLastAlert ? 'PRICE_DROP' : 'DISCOUNT_CHANGE';
    } else {
      shouldAlert = false;
    }

    const isCooldownCandidate = isStaticCooldownCandidate(item);
    if (shouldAlert && isCooldownCandidate && prev && (prev.lastAlertedPrice !== undefined && prev.lastAlertedPrice !== null)) {
      const isPriceSameOrHigher = item.price >= prev.lastAlertedPrice;
      const lastAlertTime = prev.lastAlertedTimestamp || (prev.lastAlertedDate ? new Date(prev.lastAlertedDate).getTime() : 0);
      const daysSinceAlert = (now - lastAlertTime) / (24 * 60 * 60 * 1000);

      if (isPriceSameOrHigher && daysSinceAlert < 30) {
        shouldAlert = false;
      }
    }

    if (shouldAlert) {
      const alertObj = {
        ...item,
        storeId: item.storeId || null,
        storeName: item.storeName || null,
        otherPods,
        alertType,
        prevPrice: prevAlertedPrice,
        prevDiscount: prevAlertedDisc,
        campaignKey,
        dealType: item.dealType || campaignKey,
        searchQuery: item.searchQuery || ''
      };
      alertList.push(alertObj);

      cache.items[itemKey] = {
        name: item.name,
        storeId: item.storeId || null,
        storeName: item.storeName || null,
        otherPodsCount: otherPods.length,
        category: item.category || '',
        superCategory: item.superCategory || '',
        podId: item.podId || null,
        skuId: item.skuId || null,
        productId: item.productId || null,
        parentProductId: item.parentProductId || null,
        itemLink: item.itemLink || null,
        price: item.price,
        mrp: item.mrp,
        discount: item.discount,
        lastAlertedPrice: item.price,
        lastAlertedDiscount: item.discount,
        lastAlertedDate: dateStr,
        lastAlertedTimestamp: now,
        lastAlertedHour: hour,
        lastAlertedCycle: itemCycleId,
        lastSeenRunId: runId,
        firstSeen: prev ? prev.firstSeen : now,
        lastSeen: now
      };
    } else {
      if (!cache.items[itemKey]) {
        cache.items[itemKey] = {
          name: item.name,
          storeId: item.storeId || null,
          storeName: item.storeName || null,
          otherPodsCount: otherPods.length,
          category: item.category || '',
          superCategory: item.superCategory || '',
          podId: item.podId || null,
          skuId: item.skuId || null,
          productId: item.productId || null,
          parentProductId: item.parentProductId || null,
          itemLink: item.itemLink || null,
          price: item.price,
          mrp: item.mrp,
          discount: item.discount,
          lastAlertedPrice: null,
          lastAlertedDiscount: null,
          lastAlertedDate: null,
          lastAlertedHour: null,
          lastAlertedCycle: null,
          lastSeenRunId: runId,
          firstSeen: now,
          lastSeen: now
        };
      } else {
        cache.items[itemKey].lastSeenRunId = runId;
        cache.items[itemKey].price = item.price;
        cache.items[itemKey].discount = item.discount;
        cache.items[itemKey].storeId = item.storeId || cache.items[itemKey].storeId;
        cache.items[itemKey].storeName = item.storeName || cache.items[itemKey].storeName;
        cache.items[itemKey].lastSeen = now;
      }
    }
  }

  alertList.sort((a, b) => (b.discount - a.discount) || (a.price - b.price));

  const suppressedCount = Math.max(0, totalMetCriteria - alertList.length);
  const logLabel = crossPod ? 'ALL-PODS-MERGED' : (storeName ? `${storeName} (${storeId})` : (storeId || 'default'));
  console.log(`[DealTracker:${campaignKey} | ${logLabel}] Raw Items: ${items.length} | Unique Qualifying: ${totalMetCriteria} | Brand Filtered: ${discardedByBrandThreshold} | Price Capped: ${discardedByBrandPriceCap} | Alerts: ${alertList.length} | Suppressed: ${suppressedCount}`);

  cache.lastDate = dateStr;
  cache.lastRunHour = hour;
  cache.lastRunId = runId;
  cache.lastCycleId = cycleId;
  cache.lastDailyCycleId = dailyCycleId;
  cache.lastWeeklyCycleId = weeklyCycleId;

  cache.storeCycles[storeCycleKey] = {
    lastDate: dateStr,
    lastRunHour: hour,
    lastCycleId: cycleId,
    lastDailyCycleId: dailyCycleId,
    lastWeeklyCycleId: weeklyCycleId
  };

  cache.lastRuns = cache.lastRuns || {};
  cache.lastRuns[`${runId}-${storeCycleKey}`] = {
    timestamp: now,
    storeId: crossPod ? 'merged' : (storeId || null),
    storeName: crossPod ? 'All Pods' : (storeName || null),
    cycleId,
    refreshCycle,
    totalItems: items.length,
    uniqueQualifying: totalMetCriteria,
    alertsFound: alertList.length,
    suppressedCount
  };

  const runKeys = Object.keys(cache.lastRuns || {});
  if (runKeys.length > 150) {
    runKeys.sort((a, b) => (cache.lastRuns[a].timestamp || 0) - (cache.lastRuns[b].timestamp || 0));
    const excess = runKeys.length - 150;
    for (let i = 0; i < excess; i++) {
      delete cache.lastRuns[runKeys[i]];
    }
  }

  const SIXTY_DAYS_MS = 60 * 24 * 60 * 60 * 1000;
  for (const [key, itm] of Object.entries(cache.items || {})) {
    if (now - (itm.lastSeen || 0) > SIXTY_DAYS_MS) {
      delete cache.items[key];
    }
  }

  saveCache(cache, campaignKey, storeId);
  return alertList;
}

function getCachedDeals(campaignKey = 'default', minDiscount = 0, storeId = '') {
  const cache = loadCache(campaignKey, storeId);
  const result = [];
  for (const [key, val] of Object.entries(cache.items || {})) {
    if (val.discount >= minDiscount) {
      result.push(val);
    }
  }
  result.sort((a, b) => b.discount - a.discount);
  return result;
}

module.exports = {
  loadCache,
  saveCache,
  findAlertWorthyDeals,
  getBrandThresholdMatch,
  getBrandMaxPriceMatch,
  getCanonicalItemKey,
  normalizeProductName,
  getCachedDeals,
  getIstContext
};
