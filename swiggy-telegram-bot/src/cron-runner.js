require('dotenv').config();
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
let storeFilterArg = process.env.SWIGGY_TARGET_STORE || '';

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--skip-sync') {
    skipSync = true;
  } else if (arg === '--store' && args[i + 1]) {
    storeFilterArg = String(args[++i]).trim();
  } else if (arg.startsWith('--store=')) {
    storeFilterArg = arg.slice('--store='.length).trim();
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

if (stores.length === 0) {
  console.error('❌ FATAL: No stores configured or matched! Check "stores" in config.json or --store flag.');
  process.exit(1);
}

async function syncToHourMark(skip = false, targetBufferSecs = 30) {
  if (skip) {
    console.log('[Sync] Synchronization skipped via --skip-sync.');
    return;
  }

  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(Date.now() + istOffsetMs);
  const mins = istNow.getUTCMinutes();
  const secs = istNow.getUTCSeconds();
  const ms = istNow.getUTCMilliseconds();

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
    console.log(`[Sync] Running immediately at ${String(istNow.getUTCHours()).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')} IST.`);
  }
}

async function runSubcategoryCampaign(campaignKey, campaignCfg, options = {}) {
  const { bot, chatId, storeConfig, threshold, timeString, forceThreshold = false } = options;
  const name = campaignCfg.name || campaignKey;
  const tag = campaignCfg.tag || '';
  const headerName = tag ? `${tag} ${name}` : name;
  const storeLabel = `${storeConfig.name} (${storeConfig.sid})`;
  const subcategories = campaignCfg.subcategories || [];
  const searchKeywords = campaignCfg.searchKeywords || [];

  console.log(`\n--- [${storeLabel}] Running ${name} (${subcategories.length} Subcategories, ${searchKeywords.length} Search Keywords) ---`);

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
        console.log(`[${campaignKey} | ${storeConfig.name}] Scraped ${items.length} items.`);
        break;
      } else {
        console.warn(`[${campaignKey} | ${storeConfig.name}] Attempt ${attempts}/${maxAttempts}: Swiggy returned 0 items.`);
      }
    } catch (e) {
      console.error(`[${campaignKey} | ${storeConfig.name}] Attempt ${attempts}/${maxAttempts} error:`, e.message);
    }

    if (attempts < maxAttempts) {
      const waitSecs = 60;
      console.log(`[${campaignKey} | ${storeConfig.name}] ⏳ Waiting ${waitSecs}s before retry ${attempts + 1}/${maxAttempts}...`);
      await sleep(waitSecs * 1000);
    }
  }

  if (items.length > 0) {
    const refreshCycle = campaignCfg.refreshCycle || 'daily';
    const weeklyResetDay = campaignCfg.weeklyResetDay !== undefined ? campaignCfg.weeklyResetDay : 1;
    const weeklyCategories = campaignCfg.weeklyCategories || config.weeklyCategories || ['Electronics and Appliances'];
    const alerts = findAlertWorthyDeals(items, threshold, campaignKey, {
      storeId: storeConfig.sid,
      storeName: storeConfig.name,
      refreshCycle,
      weeklyResetDay,
      weeklyCategories,
      forceThreshold: Boolean(forceThreshold)
    });
    console.log(`[${campaignKey} | ${storeConfig.name}] Found ${alerts.length} alert-worthy deals (≥ ${threshold}% OFF).`);
    if (bot && chatId && alerts.length > 0) {
      await sendBatchAlerts(bot, chatId, alerts, {
        timeString,
        workerInfo: headerName,
        storeName: storeConfig.name
      });
    }
    return true;
  } else {
    console.error(`[${campaignKey} | ${storeConfig.name}] All retry attempts failed or returned 0 items.`);
    return false;
  }
}

function resolveWorkerFlags(modeString, isWithinHours) {
  const flags = {
    fresh: false,
    grocery: false,
    treats: false,
    munchies: false,
    beverages: false,
    personal: false,
    lifestyle: false,
    household: false,
    clearance: false,
    noice: false
  };

  const tokens = String(modeString || 'auto')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  for (const token of tokens) {
    if (token === 'fresh' || token === 'produce') flags.fresh = true;
    else if (token === 'grocery' || token === 'staples') flags.grocery = true;
    else if (token === 'essentials' || token === 'keywords' || token === 'aisles') {
      flags.fresh = true;
      flags.grocery = true;
    } else if (token === 'treats' || token === 'sweets') flags.treats = true;
    else if (token === 'munchies' || token === 'snacks') flags.munchies = true;
    else if (token === 'beverages' || token === 'drinks' || token === 'juices') flags.beverages = true;
    else if (token === 'personal' || token === 'personalcare') flags.personal = true;
    else if (token === 'lifestyle' || token === 'baby') flags.lifestyle = true;
    else if (token === 'household' || token === 'cleaning') flags.household = true;
    else if (token === 'clearance') flags.clearance = true;
    else if (token === 'noice') flags.noice = true;
    else if (token === 'group1' || token === 'g1') {
      flags.fresh = flags.grocery = flags.personal = true;
    } else if (token === 'group2' || token === 'g2') {
      flags.treats = flags.munchies = flags.beverages = true;
    } else if (token === 'group3' || token === 'g3') {
      flags.lifestyle = flags.household = flags.clearance = true;
    } else if (token === 'auto' && isWithinHours) {
      flags.fresh = flags.grocery = flags.treats = flags.munchies = flags.beverages = flags.personal = flags.lifestyle = flags.household = flags.clearance = true;
    }
  }

  return flags;
}

async function main() {
  console.log(`[CronRunner] Mode: ${modeArg.toUpperCase()} | Tracking ${stores.length} Store(s): ${stores.map((s) => `${s.name} [${s.sid}]`).join(', ')}`);
  const brandCount = Object.keys(config.brandThresholds || {}).length;
  if (brandCount > 0) {
    console.log(`[CronRunner] 🏷️ Brand Threshold Filter Active (${brandCount} brand rules loaded).`);
  }

  await syncToHourMark(skipSync);

  let bot = null;
  if (token && token !== 'your_bot_token_here') {
    bot = new TelegramBot(token, { polling: false });
  } else {
    console.warn('[CronRunner] No TELEGRAM_BOT_TOKEN configured. Will scrape and cache without sending Telegram alerts.');
  }

  const now = new Date();
  const istOffset = 5.5 * 60 * 60 * 1000;
  const istDate = new Date(now.getTime() + istOffset);
  const istHours = istDate.getUTCHours();
  const istMinutes = istDate.getUTCMinutes();

  const timeFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  });
  const timeString = timeFormatter.format(new Date()) + ' IST';

  const isWithinHours = (istHours >= 9 && istHours <= 23) || (istHours === 0 && istMinutes <= 15);
  const isGitHubScheduled = process.env.GITHUB_EVENT_NAME === 'schedule';

  if (isGitHubScheduled && !isWithinHours) {
    console.log(`[CronRunner] Outside active operating window (9:01 AM - 12:01 AM IST). Exiting.`);
    process.exit(0);
  }

  const flags = resolveWorkerFlags(modeArg, isWithinHours);
  const user = chatId ? getUser(chatId, stores[0]) : null;
  const userDiscounts = user?.workerDiscounts || {};
  const campaigns = config.campaigns || {};
  let anyWorkerFailed = false;

  for (let sIdx = 0; sIdx < stores.length; sIdx++) {
    const activeStore = stores[sIdx];
    console.log(`\n====================================================`);
    console.log(`🏪 Location ${sIdx + 1}/${stores.length}: ${activeStore.name} (Pod: ${activeStore.sid})`);
    console.log(`====================================================`);

    const tasks = [];

    if (flags.fresh) {
      const cfg = campaigns.fresh || campaigns.essentials || {};
      const envVal = process.env.FRESH_MIN_DISCOUNT || process.env.ESSENTIALS_MIN_DISCOUNT;
      const userVal = userDiscounts.fresh || userDiscounts.essentials;
      tasks.push(() => runSubcategoryCampaign('fresh', cfg, {
        bot, chatId, storeConfig: activeStore,
        threshold: parseInt(envVal || userVal, 10) || cfg.minDiscount || 60,
        forceThreshold: Boolean(envVal || userVal),
        timeString
      }));
    }

    if (flags.grocery) {
      const cfg = campaigns.grocery || campaigns.essentials || {};
      const envVal = process.env.GROCERY_MIN_DISCOUNT || process.env.ESSENTIALS_MIN_DISCOUNT;
      const userVal = userDiscounts.grocery || userDiscounts.essentials;
      tasks.push(() => runSubcategoryCampaign('grocery', cfg, {
        bot, chatId, storeConfig: activeStore,
        threshold: parseInt(envVal || userVal, 10) || cfg.minDiscount || 60,
        forceThreshold: Boolean(envVal || userVal),
        timeString
      }));
    }

    if (flags.treats) {
      const cfg = campaigns.treats || {};
      const envVal = process.env.TREATS_MIN_DISCOUNT;
      const userVal = userDiscounts.treats;
      tasks.push(() => runSubcategoryCampaign('treats', cfg, {
        bot, chatId, storeConfig: activeStore,
        threshold: parseInt(envVal || userVal, 10) || cfg.minDiscount || 70,
        forceThreshold: Boolean(envVal || userVal),
        timeString
      }));
    }

    if (flags.munchies) {
      const cfg = campaigns.munchies || campaigns.treats || {};
      const envVal = process.env.MUNCHIES_MIN_DISCOUNT || process.env.TREATS_MIN_DISCOUNT;
      const userVal = userDiscounts.munchies;
      tasks.push(() => runSubcategoryCampaign('munchies', cfg, {
        bot, chatId, storeConfig: activeStore,
        threshold: parseInt(envVal || userVal, 10) || cfg.minDiscount || 70,
        forceThreshold: Boolean(envVal || userVal),
        timeString
      }));
    }

    if (flags.beverages) {
      const cfg = campaigns.beverages || {};
      const envVal = process.env.BEVERAGES_MIN_DISCOUNT;
      const userVal = userDiscounts.beverages;
      tasks.push(() => runSubcategoryCampaign('beverages', cfg, {
        bot, chatId, storeConfig: activeStore,
        threshold: parseInt(envVal || userVal, 10) || cfg.minDiscount || 70,
        forceThreshold: Boolean(envVal || userVal),
        timeString
      }));
    }

    if (flags.personal) {
      const cfg = campaigns.personalCare || campaigns.personal || {};
      const envVal = process.env.PERSONAL_MIN_DISCOUNT || process.env.PERSONALCARE_MIN_DISCOUNT;
      const userVal = userDiscounts.personalCare || userDiscounts.personal;
      tasks.push(() => runSubcategoryCampaign('personalCare', cfg, {
        bot, chatId, storeConfig: activeStore,
        threshold: parseInt(envVal || userVal, 10) || cfg.minDiscount || 70,
        forceThreshold: Boolean(envVal || userVal),
        timeString
      }));
    }

    if (flags.lifestyle) {
      const cfg = campaigns.lifestyle || {};
      const envVal = process.env.LIFESTYLE_MIN_DISCOUNT;
      const userVal = userDiscounts.lifestyle;
      tasks.push(() => runSubcategoryCampaign('lifestyle', cfg, {
        bot, chatId, storeConfig: activeStore,
        threshold: parseInt(envVal || userVal, 10) || cfg.minDiscount || 85,
        forceThreshold: Boolean(envVal || userVal),
        timeString
      }));
    }

    if (flags.household) {
      const cfg = campaigns.household || campaigns.cleaning || {};
      const envVal = process.env.HOUSEHOLD_MIN_DISCOUNT || process.env.CLEANING_MIN_DISCOUNT;
      const userVal = userDiscounts.household;
      tasks.push(() => runSubcategoryCampaign('household', cfg, {
        bot, chatId, storeConfig: activeStore,
        threshold: parseInt(envVal || userVal, 10) || cfg.minDiscount || 70,
        forceThreshold: Boolean(envVal || userVal),
        timeString
      }));
    }

    if (flags.clearance) {
      const cfg = campaigns.clearance || {};
      const envVal = process.env.CLEARANCE_MIN_DISCOUNT;
      const userVal = userDiscounts.clearance;
      tasks.push(() => runSubcategoryCampaign('clearance', cfg, {
        bot, chatId, storeConfig: activeStore,
        threshold: parseInt(envVal || userVal, 10) || cfg.minDiscount || 89,
        forceThreshold: Boolean(envVal || userVal),
        timeString
      }));
    }

    if (flags.noice) {
      const cfg = campaigns.noice || {};
      const noiceThreshold = parseInt(process.env.NOICE_MIN_DISCOUNT, 10) || cfg.minDiscount || minDiscount || 50;
      tasks.push(async () => {
        try {
          const items = await fetchNoiceDeals(activeStore);
          if (!items || items.length === 0) return false;
          const alerts = findAlertWorthyDeals(items, noiceThreshold, 'noice', {
            storeId: activeStore.sid,
            storeName: activeStore.name,
            refreshCycle: cfg.refreshCycle || 'weekly',
            weeklyResetDay: cfg.weeklyResetDay !== undefined ? cfg.weeklyResetDay : 1
          });
          if (bot && chatId && alerts.length > 0) {
            await sendBatchAlerts(bot, chatId, alerts, {
              timeString,
              workerInfo: '✨ The NOICE Store',
              storeName: activeStore.name
            });
          }
          return true;
        } catch (e) {
          console.error(`[NOICE | ${activeStore.name}] Error:`, e.message);
          return false;
        }
      });
    }

    for (let tIdx = 0; tIdx < tasks.length; tIdx++) {
      const ok = await tasks[tIdx]();
      if (!ok) anyWorkerFailed = true;

      // Brief pause between campaigns on the same runner IP
      if (tIdx < tasks.length - 1) {
        await sleep(2500);
      }
    }

    // Brief cooldown between store pods when running multiple stores locally
    if (sIdx < stores.length - 1) {
      console.log(`[CronRunner] Cooling down 3s before next store pod...`);
      await sleep(3000);
    }
  }

  if (anyWorkerFailed) {
    console.error('\n[CronRunner] One or more campaign scans failed. Exiting with code 1 for auto-retry.');
    process.exit(1);
  }

  console.log(`\n[CronRunner] All ${stores.length} store scan(s) finished successfully.`);
}

main().catch((err) => {
  console.error('[CronRunner] Fatal error:', err);
  process.exit(1);
});
