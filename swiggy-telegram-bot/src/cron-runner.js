require('dotenv').config();
const fs = require('fs');
const path = require('path');
const TelegramBot = require('node-telegram-bot-api');
const config = require('../config.json');
const { fetchEssentialAisleDeals, fetchNoiceDeals } = require('./swiggyApi');
const { findAlertWorthyDeals } = require('./dealTracker');
const { sendBatchAlerts } = require('./notifier');
const { getUser } = require('./userManager');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const token = process.env.TELEGRAM_BOT_TOKEN;
const chatId = process.env.TELEGRAM_CHAT_ID;
const minDiscount = parseInt(process.env.MIN_DISCOUNT_PERCENT, 10) || config.minDiscount || 70;

const CAMPAIGN_ORDER = [
  'fresh',
  'grocery',
  'treats',
  'munchies',
  'beverages',
  'personalCare',
  'lifestyle',
  'household',
  'clearance',
  'noice'
];

function resolveStores() {
  let rawStores = [];

  // 1. Optional GitHub Secret override: SWIGGY_STORES='[{"name":"Home","sid":"1404584"},...]'
  if (process.env.SWIGGY_STORES) {
    try {
      const parsed = JSON.parse(process.env.SWIGGY_STORES);
      if (Array.isArray(parsed) && parsed.length > 0) {
        rawStores = parsed;
      }
    } catch (e) {
      console.warn('[CronRunner] Could not parse SWIGGY_STORES env var:', e.message);
    }
  }

  // 2. Multi-store array in config.json
  if (rawStores.length === 0 && Array.isArray(config.stores) && config.stores.length > 0) {
    rawStores = config.stores;
  }

  // 3. Fallback to single store env vars / config.store
  if (rawStores.length === 0) {
    const singleSid = process.env.SWIGGY_STORE_ID || config.store?.sid || '';
    if (singleSid) {
      rawStores = [{
        name: 'Default Store',
        sid: singleSid,
        pid: process.env.SWIGGY_PRIMARY_STORE_ID || config.store?.pid || singleSid,
        secid: process.env.SWIGGY_SECONDARY_STORE_ID || config.store?.secid || ''
      }];
    }
  }

  return rawStores
    .filter((s) => s && String(s.sid || '').trim())
    .map((s, idx) => {
      const sid = String(s.sid).trim();
      return {
        name: (s.name || `Store ${idx + 1}`).trim(),
        sid,
        pid: String(s.pid || sid).trim(),
        secid: String(s.secid || '').trim()
      };
    });
}

// Parse command line arguments
const args = process.argv.slice(2);
let modeArg = 'auto';
let skipSync = false;
let collectOnly = false;
let outputPath = '';
let mergeDir = '';
let storeFilterArg = process.env.SWIGGY_TARGET_STORE || '';

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--skip-sync') {
    skipSync = true;
  } else if (arg === '--collect-only') {
    collectOnly = true;
  } else if (arg === '--store' && args[i + 1]) {
    storeFilterArg = String(args[++i]).trim();
  } else if (arg.startsWith('--store=')) {
    storeFilterArg = arg.slice('--store='.length).trim();
  } else if (arg === '--output' && args[i + 1]) {
    outputPath = String(args[++i]).trim();
  } else if (arg.startsWith('--output=')) {
    outputPath = arg.slice('--output='.length).trim();
  } else if (arg === '--merge-dir' && args[i + 1]) {
    mergeDir = String(args[++i]).trim();
  } else if (arg.startsWith('--merge-dir=')) {
    mergeDir = arg.slice('--merge-dir='.length).trim();
  } else if (!arg.startsWith('--')) {
    modeArg = arg.toLowerCase();
  }
}

const allConfiguredStores = resolveStores();
let stores = allConfiguredStores;

if (storeFilterArg) {
  const requestedIds = storeFilterArg
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const matched = [];
  for (const req of requestedIds) {
    const found = allConfiguredStores.find(
      (s) => s.sid === req || s.name.toLowerCase() === req.toLowerCase()
    );
    if (found) {
      matched.push(found);
    } else if (/^\d{4,}$/.test(req)) {
      matched.push({
        name: `Store (${req})`,
        sid: req,
        pid: req,
        secid: ''
      });
    } else {
      console.warn(`[CronRunner] Requested store "${req}" not found in config.`);
    }
  }
  stores = matched;
}

if (!mergeDir && stores.length === 0) {
  console.error('❌ FATAL: No stores configured or matched! Check "stores" in config.json or --store flag.');
  process.exit(1);
}

function getTimeStringIST() {
  const timeFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  });
  return timeFormatter.format(new Date()) + ' IST';
}

function getIstClock() {
  const now = new Date();
  const istOffset = 5.5 * 60 * 60 * 1000;
  const istDate = new Date(now.getTime() + istOffset);
  return {
    istDate,
    hours: istDate.getUTCHours(),
    minutes: istDate.getUTCMinutes(),
    seconds: istDate.getUTCSeconds(),
    ms: istDate.getUTCMilliseconds()
  };
}

async function syncToHourMark(skip = false, targetBufferSecs = 30) {
  if (skip) {
    console.log('[Sync] Synchronization skipped via --skip-sync.');
    return;
  }

  const { hours, minutes: mins, seconds: secs, ms } = getIstClock();

  const isGitHubScheduled = process.env.GITHUB_EVENT_NAME === 'schedule';
  if (isGitHubScheduled) {
    const delayMins = (mins >= 30) ? (mins - 30) : mins;
    if (delayMins > 25) {
      console.warn(`[Sync] ⚠️ GitHub Actions runner queue was delayed by ~${delayMins}m past the target slot (:01/:31).`);
      console.warn(`[Sync] Aborting stale scheduled run to avoid sending outdated deals.`);
      process.exit(0);
    }
  }

  if (mins >= 55 && mins <= 59) {
    const minsLeft = 60 - mins;
    const msToWait = (minsLeft * 60 * 1000) - (secs * 1000) - ms + (targetBufferSecs * 1000);
    if (msToWait > 0 && msToWait <= 6 * 60 * 1000) {
      console.log(`[Sync] Waiting ${(msToWait / 1000).toFixed(1)}s until :00:${String(targetBufferSecs).padStart(2, '0')} IST...`);
      await sleep(msToWait);
    }
  } else if (mins >= 25 && mins <= 29) {
    const minsLeft = 30 - mins;
    const msToWait = (minsLeft * 60 * 1000) - (secs * 1000) - ms + (targetBufferSecs * 1000);
    if (msToWait > 0 && msToWait <= 6 * 60 * 1000) {
      console.log(`[Sync] Waiting ${(msToWait / 1000).toFixed(1)}s until :30:${String(targetBufferSecs).padStart(2, '0')} IST...`);
      await sleep(msToWait);
    }
  } else {
    console.log(`[Sync] Running immediately at ${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')} IST.`);
  }
}

function getCampaignSettings(campaignKey, campaigns, userDiscounts) {
  let cfg = {};
  let envVal = null;
  let userVal = null;
  let defaultThreshold = 70;
  let defaultRefresh = 'daily';

  switch (campaignKey) {
    case 'fresh':
      cfg = campaigns.fresh || campaigns.essentials || {};
      envVal = process.env.FRESH_MIN_DISCOUNT || process.env.ESSENTIALS_MIN_DISCOUNT;
      userVal = userDiscounts.fresh || userDiscounts.essentials;
      defaultThreshold = 60;
      break;
    case 'grocery':
      cfg = campaigns.grocery || campaigns.essentials || {};
      envVal = process.env.GROCERY_MIN_DISCOUNT || process.env.ESSENTIALS_MIN_DISCOUNT;
      userVal = userDiscounts.grocery || userDiscounts.essentials;
      defaultThreshold = 60;
      break;
    case 'treats':
      cfg = campaigns.treats || {};
      envVal = process.env.TREATS_MIN_DISCOUNT;
      userVal = userDiscounts.treats;
      defaultThreshold = 70;
      break;
    case 'munchies':
      cfg = campaigns.munchies || campaigns.treats || {};
      envVal = process.env.MUNCHIES_MIN_DISCOUNT || process.env.TREATS_MIN_DISCOUNT;
      userVal = userDiscounts.munchies;
      defaultThreshold = 70;
      break;
    case 'beverages':
      cfg = campaigns.beverages || {};
      envVal = process.env.BEVERAGES_MIN_DISCOUNT;
      userVal = userDiscounts.beverages;
      defaultThreshold = 70;
      break;
    case 'personalCare':
      cfg = campaigns.personalCare || campaigns.personal || {};
      envVal = process.env.PERSONAL_MIN_DISCOUNT || process.env.PERSONALCARE_MIN_DISCOUNT;
      userVal = userDiscounts.personalCare || userDiscounts.personal;
      defaultThreshold = 70;
      break;
    case 'lifestyle':
      cfg = campaigns.lifestyle || {};
      envVal = process.env.LIFESTYLE_MIN_DISCOUNT;
      userVal = userDiscounts.lifestyle;
      defaultThreshold = 85;
      defaultRefresh = 'weekly';
      break;
    case 'household':
      cfg = campaigns.household || campaigns.cleaning || {};
      envVal = process.env.HOUSEHOLD_MIN_DISCOUNT || process.env.CLEANING_MIN_DISCOUNT;
      userVal = userDiscounts.household;
      defaultThreshold = 70;
      break;
    case 'clearance':
      cfg = campaigns.clearance || {};
      envVal = process.env.CLEARANCE_MIN_DISCOUNT;
      userVal = userDiscounts.clearance;
      defaultThreshold = 89;
      break;
    case 'noice':
      cfg = campaigns.noice || {};
      envVal = process.env.NOICE_MIN_DISCOUNT;
      userVal = null;
      defaultThreshold = minDiscount || 50;
      defaultRefresh = 'weekly';
      break;
    default:
      cfg = campaigns[campaignKey] || {};
      break;
  }

  const name = cfg.name || (campaignKey === 'noice' ? 'The NOICE Store' : campaignKey);
  const tag = cfg.tag || (campaignKey === 'noice' ? '✨' : '');
  const headerName = tag ? `${tag} ${name}` : name;
  const threshold = parseInt(envVal || userVal, 10) || cfg.minDiscount || defaultThreshold;
  const forceThreshold = campaignKey === 'noice' ? false : Boolean(envVal || userVal);

  return {
    cfg,
    name,
    headerName,
    threshold,
    forceThreshold,
    refreshCycle: cfg.refreshCycle || defaultRefresh,
    weeklyResetDay: cfg.weeklyResetDay !== undefined ? cfg.weeklyResetDay : 1,
    weeklyCategories: cfg.weeklyCategories || config.weeklyCategories || ['Electronics and Appliances']
  };
}

function resolveWorkerFlags(modeString, isWithinHours) {
  const flags = {
    fresh: false,
    grocery: false,
    treats: false,
    munchies: false,
    beverages: false,
    personalCare: false,
    lifestyle: false,
    household: false,
    clearance: false,
    noice: false
  };

  const tokens = String(modeString || 'auto')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  for (const tk of tokens) {
    if (tk === 'fresh' || tk === 'produce') flags.fresh = true;
    else if (tk === 'grocery' || tk === 'staples') flags.grocery = true;
    else if (tk === 'essentials' || tk === 'keywords' || tk === 'aisles') {
      flags.fresh = true;
      flags.grocery = true;
    } else if (tk === 'treats' || tk === 'sweets') flags.treats = true;
    else if (tk === 'munchies' || tk === 'snacks') flags.munchies = true;
    else if (tk === 'beverages' || tk === 'drinks' || tk === 'juices') flags.beverages = true;
    else if (tk === 'personal' || tk === 'personalcare') flags.personalCare = true;
    else if (tk === 'lifestyle' || tk === 'baby') flags.lifestyle = true;
    else if (tk === 'household' || tk === 'cleaning') flags.household = true;
    else if (tk === 'clearance') flags.clearance = true;
    else if (tk === 'noice') flags.noice = true;
    else if (tk === 'group1' || tk === 'g1') {
      flags.fresh = flags.grocery = flags.personalCare = true;
    } else if (tk === 'group2' || tk === 'g2') {
      flags.treats = flags.munchies = flags.beverages = true;
    } else if (tk === 'group3' || tk === 'g3') {
      flags.lifestyle = flags.household = flags.clearance = true;
    } else if (tk === 'auto' && isWithinHours) {
      flags.fresh = flags.grocery = flags.treats = flags.munchies = flags.beverages = flags.personalCare = flags.lifestyle = flags.household = flags.clearance = true;
    }
  }

  return flags;
}

async function scrapeCampaignRaw(campaignKey, campaignCfg, storeConfig) {
  const name = campaignCfg.name || campaignKey;
  const storeLabel = `${storeConfig.name} (${storeConfig.sid})`;
  const subcategories = campaignCfg.subcategories || [];
  const searchKeywords = campaignCfg.searchKeywords || [];

  if (campaignKey === 'noice') {
    console.log(`\n--- [${storeLabel}] Scraping The NOICE Store ---`);
    try {
      const items = await fetchNoiceDeals(storeConfig);
      if (items && items.length > 0) {
        return {
          ok: true,
          items: items.map((it) => ({ ...it, storeId: storeConfig.sid, storeName: storeConfig.name }))
        };
      }
      return { ok: false, items: [] };
    } catch (e) {
      console.error(`[noice | ${storeConfig.name}] Error:`, e.message);
      return { ok: false, items: [] };
    }
  }

  console.log(`\n--- [${storeLabel}] Scraping ${name} (${subcategories.length} Subcategories, ${searchKeywords.length} Search Keywords) ---`);

  let items = [];
  let attempts = 0;
  const maxAttempts = 3;

  while (attempts < maxAttempts) {
    attempts++;
    try {
      console.log(`[${campaignKey} | ${storeConfig.name}] Fetching deals (attempt ${attempts}/${maxAttempts})...`);
      items = await fetchEssentialAisleDeals(storeConfig, {
        subcategories,
        searchKeywords,
        campaignName: `${name} [${storeConfig.name}]`,
        dealType: campaignKey
      });

      if (items && items.length > 0) {
        console.log(`[${campaignKey} | ${storeConfig.name}] Scraped ${items.length} in-stock items.`);
        return {
          ok: true,
          items: items.map((it) => ({
            ...it,
            storeId: it.storeId || storeConfig.sid,
            storeName: it.storeName || storeConfig.name
          }))
        };
      }
      console.warn(`[${campaignKey} | ${storeConfig.name}] Attempt ${attempts}/${maxAttempts}: Swiggy returned 0 items.`);
    } catch (e) {
      console.error(`[${campaignKey} | ${storeConfig.name}] Attempt ${attempts}/${maxAttempts} error:`, e.message);
    }

    if (attempts < maxAttempts) {
      const waitSecs = 60;
      console.log(`[${campaignKey} | ${storeConfig.name}] ⏳ Waiting ${waitSecs}s before retry ${attempts + 1}/${maxAttempts}...`);
      await sleep(waitSecs * 1000);
    }
  }

  console.error(`[${campaignKey} | ${storeConfig.name}] All retry attempts failed or returned 0 items.`);
  return { ok: false, items: [] };
}

function collectJsonFilesRecursive(dirPath) {
  const results = [];
  if (!fs.existsSync(dirPath)) return results;

  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsonFilesRecursive(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      results.push(fullPath);
    }
  }
  return results;
}

function createTelegramBot() {
  if (token && token !== 'your_bot_token_here') {
    return new TelegramBot(token, { polling: false });
  }
  console.warn('[CronRunner] No TELEGRAM_BOT_TOKEN configured. Will cache without sending Telegram alerts.');
  return null;
}

async function runMergeAndNotify(dirPath) {
  console.log(`[CronRunner] MERGE MODE | Reading scraped pod artifacts from: ${dirPath}`);
  const brandCount = Object.keys(config.brandThresholds || {}).length;
  if (brandCount > 0) {
    console.log(`[CronRunner] 🏷️ Brand Threshold Filter Active (${brandCount} brand rules loaded).`);
  }

  const jsonFiles = collectJsonFilesRecursive(dirPath);
  if (jsonFiles.length === 0) {
    console.warn(`[CronRunner] No artifact JSON files found in "${dirPath}". Nothing to merge (possibly outside operating hours or all scrapes aborted).`);
    return;
  }

  console.log(`[CronRunner] Found ${jsonFiles.length} artifact file(s). Merging across all pods...`);

  const mergedByCampaign = {};
  const contributingStoreIds = new Set();
  const failedRecords = [];

  for (const filePath of jsonFiles) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed.stores)) {
        for (const s of parsed.stores) {
          if (s?.sid) contributingStoreIds.add(String(s.sid));
        }
      }
      if (Array.isArray(parsed.failed)) {
        failedRecords.push(...parsed.failed);
      }
      const campaignMap = parsed.campaigns || {};
      for (const [cKey, items] of Object.entries(campaignMap)) {
        if (!Array.isArray(items) || items.length === 0) continue;
        if (!mergedByCampaign[cKey]) mergedByCampaign[cKey] = [];
        for (const item of items) {
          if (item?.storeId) contributingStoreIds.add(String(item.storeId));
          mergedByCampaign[cKey].push(item);
        }
      }
    } catch (e) {
      console.warn(`[CronRunner] Failed to parse artifact ${filePath}:`, e.message);
    }
  }

  const podCount = contributingStoreIds.size || allConfiguredStores.length;
  console.log(`[CronRunner] Merged data from ${podCount} store pod(s). Campaigns with data: ${Object.keys(mergedByCampaign).join(', ') || 'none'}`);
  if (failedRecords.length > 0) {
    console.warn(`[CronRunner] ⚠️ ${failedRecords.length} pod-campaign scrape(s) had errors in Stage 1.`);
  }

  const bot = createTelegramBot();
  const timeString = getTimeStringIST();
  const user = chatId ? getUser(chatId, allConfiguredStores[0] || {}) : null;
  const userDiscounts = user?.workerDiscounts || {};
  const campaigns = config.campaigns || {};

  let totalAlertsSent = 0;

  for (const campaignKey of CAMPAIGN_ORDER) {
    const campaignItems = mergedByCampaign[campaignKey];
    if (!campaignItems || campaignItems.length === 0) continue;

    const settings = getCampaignSettings(campaignKey, campaigns, userDiscounts);
    const alerts = findAlertWorthyDeals(campaignItems, settings.threshold, campaignKey, {
      crossPod: true,
      refreshCycle: settings.refreshCycle,
      weeklyResetDay: settings.weeklyResetDay,
      weeklyCategories: settings.weeklyCategories,
      forceThreshold: settings.forceThreshold
    });

    console.log(`[Merge | ${campaignKey}] ${campaignItems.length} raw pod items -> ${alerts.length} unique best-price alert(s) (≥ ${settings.threshold}% OFF).`);

    if (bot && chatId && alerts.length > 0) {
      await sendBatchAlerts(bot, chatId, alerts, {
        timeString,
        workerInfo: settings.headerName,
        crossPod: true,
        podCount
      });
      totalAlertsSent += alerts.length;
    }
  }

  console.log(`\n[CronRunner] Merge & notify complete. Total unique cross-pod deals alerted: ${totalAlertsSent}.`);
}

async function main() {
  // Stage 2: Cross-pod merge & Telegram delivery
  if (mergeDir) {
    await runMergeAndNotify(mergeDir);
    return;
  }

  console.log(`[CronRunner] Mode: ${modeArg.toUpperCase()}${collectOnly ? ' (COLLECT-ONLY)' : ''} | Tracking ${stores.length} Store(s): ${stores.map((s) => `${s.name} [${s.sid}]`).join(', ')}`);
  const brandCount = Object.keys(config.brandThresholds || {}).length;
  if (brandCount > 0) {
    console.log(`[CronRunner] 🏷️ Brand Threshold Filter Active (${brandCount} brand rules loaded).`);
  }

  await syncToHourMark(skipSync);

  const { hours: istHours, minutes: istMinutes } = getIstClock();
  const isWithinHours = (istHours >= 9 && istHours <= 23) || (istHours === 0 && istMinutes <= 15);
  const isGitHubScheduled = process.env.GITHUB_EVENT_NAME === 'schedule';

  if (isGitHubScheduled && !isWithinHours) {
    console.log(`[CronRunner] Outside active operating window (9:01 AM - 12:01 AM IST). Exiting.`);
    process.exit(0);
  }

  const flags = resolveWorkerFlags(modeArg, isWithinHours);
  const activeCampaignKeys = CAMPAIGN_ORDER.filter((key) => flags[key]);
  const campaigns = config.campaigns || {};

  const collectedByCampaign = {};
  const failedRecords = [];
  let anyWorkerFailed = false;

  for (let sIdx = 0; sIdx < stores.length; sIdx++) {
    const activeStore = stores[sIdx];
    console.log(`\n====================================================`);
    console.log(`🏪 Location ${sIdx + 1}/${stores.length}: ${activeStore.name} (Pod: ${activeStore.sid})`);
    console.log(`====================================================`);

    for (let cIdx = 0; cIdx < activeCampaignKeys.length; cIdx++) {
      const campaignKey = activeCampaignKeys[cIdx];
      const settings = getCampaignSettings(campaignKey, campaigns, {});
      const res = await scrapeCampaignRaw(campaignKey, settings.cfg, activeStore);

      if (res.ok && res.items.length > 0) {
        if (!collectedByCampaign[campaignKey]) collectedByCampaign[campaignKey] = [];
        collectedByCampaign[campaignKey].push(...res.items);
      } else {
        anyWorkerFailed = true;
        failedRecords.push({
          campaignKey,
          storeId: activeStore.sid,
          storeName: activeStore.name
        });
      }

      // Brief pause between campaigns on the same runner IP
      if (cIdx < activeCampaignKeys.length - 1) {
        await sleep(2500);
      }
    }

    if (sIdx < stores.length - 1) {
      console.log(`[CronRunner] Cooling down 3s before next store pod...`);
      await sleep(3000);
    }
  }

  // Stage 1: Write JSON artifact and exit (Stage 2 merges all pods & sends alerts)
  if (collectOnly) {
    const targetFile = outputPath || path.join(__dirname, '..', 'artifacts', `scrape-${stores.map((s) => s.sid).join('-')}.json`);
    const dir = path.dirname(targetFile);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const payload = {
      generatedAt: Date.now(),
      mode: modeArg,
      stores: stores.map((s) => ({ sid: s.sid, name: s.name })),
      campaigns: collectedByCampaign,
      failed: failedRecords
    };
    fs.writeFileSync(targetFile, JSON.stringify(payload), 'utf8');
    const totalSaved = Object.values(collectedByCampaign).reduce((sum, arr) => sum + arr.length, 0);
    console.log(`\n[CronRunner] Saved ${totalSaved} scraped in-stock items to ${targetFile}.`);

    if (anyWorkerFailed) {
      console.error('[CronRunner] One or more campaign scrapes failed. Exiting with code 1 for auto-retry.');
      process.exit(1);
    }
    return;
  }

  // Local / direct run: Deduplicate across all scanned stores and notify immediately
  const bot = createTelegramBot();
  const timeString = getTimeStringIST();
  const user = chatId ? getUser(chatId, stores[0]) : null;
  const userDiscounts = user?.workerDiscounts || {};
  const useCrossPod = stores.length > 1;

  for (const campaignKey of activeCampaignKeys) {
    const campaignItems = collectedByCampaign[campaignKey] || [];
    if (campaignItems.length === 0) continue;

    const settings = getCampaignSettings(campaignKey, campaigns, userDiscounts);
    const alerts = findAlertWorthyDeals(campaignItems, settings.threshold, campaignKey, {
      crossPod: useCrossPod,
      storeId: useCrossPod ? '' : stores[0].sid,
      storeName: useCrossPod ? '' : stores[0].name,
      refreshCycle: settings.refreshCycle,
      weeklyResetDay: settings.weeklyResetDay,
      weeklyCategories: settings.weeklyCategories,
      forceThreshold: settings.forceThreshold
    });

    console.log(`[${campaignKey}] Found ${alerts.length} alert-worthy deal(s) (≥ ${settings.threshold}% OFF).`);

    if (bot && chatId && alerts.length > 0) {
      await sendBatchAlerts(bot, chatId, alerts, {
        timeString,
        workerInfo: settings.headerName,
        storeName: useCrossPod ? null : stores[0].name,
        crossPod: useCrossPod,
        podCount: stores.length
      });
    }
  }

  if (anyWorkerFailed) {
    console.error('\n[CronRunner] One or more campaign scans failed. Exiting with code 1.');
    process.exit(1);
  }

  console.log(`\n[CronRunner] All ${stores.length} store scan(s) finished successfully.`);
}

main().catch((err) => {
  console.error('[CronRunner] Fatal error:', err);
  process.exit(1);
});
