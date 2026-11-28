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

const stores = resolveStores();

if (stores.length === 0) {
  console.error('❌ FATAL: No stores configured! Add "stores" in config.json or set SWIGGY_STORE_ID.');
  process.exit(1);
}

// Parse command line arguments
const args = process.argv.slice(2);
let mode = 'auto';
let skipSync = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--skip-sync') {
    skipSync = true;
  } else if (!arg.startsWith('--')) {
    mode = arg.toLowerCase();
  }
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

async function main() {
  console.log(`[CronRunner] Mode: ${mode.toUpperCase()} | Tracking ${stores.length} Store(s): ${stores.map(s => `${s.name} [${s.sid}]`).join(', ')}`);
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

  let runFresh = false;
  let runGrocery = false;
  let runTreats = false;
  let runMunchies = false;
  let runBeverages = false;
  let runPersonal = false;
  let runLifestyle = false;
  let runHousehold = false;
  let runClearance = false;
  let runNoice = false;

  if (mode === 'fresh' || mode === 'produce') runFresh = true;
  else if (mode === 'grocery' || mode === 'staples') runGrocery = true;
  else if (mode === 'essentials' || mode === 'keywords' || mode === 'aisles') { runFresh = true; runGrocery = true; }
  else if (mode === 'treats' || mode === 'sweets') runTreats = true;
  else if (mode === 'munchies' || mode === 'snacks') runMunchies = true;
  else if (mode === 'lifestyle' || mode === 'baby') runLifestyle = true;
  else if (mode === 'household' || mode === 'cleaning') runHousehold = true;
  else if (mode === 'clearance') runClearance = true;
  else if (mode === 'beverages' || mode === 'drinks' || mode === 'juices') runBeverages = true;
  else if (mode === 'personal' || mode === 'personalcare') runPersonal = true;
  else if (mode === 'noice') runNoice = true;
  else if (isWithinHours) {
    runFresh = runGrocery = runTreats = runMunchies = runBeverages = runPersonal = runLifestyle = runHousehold = runClearance = true;
  }

  const user = chatId ? getUser(chatId, stores[0]) : null;
  const userDiscounts = user?.workerDiscounts || {};
  const campaigns = config.campaigns || {};
  let anyWorkerFailed = false;

  for (let sIdx = 0; sIdx < stores.length; sIdx++) {
    const activeStore = stores[sIdx];
    console.log(`\n====================================================`);
    console.log(`🏪 Location ${sIdx + 1}/${stores.length}: ${activeStore.name} (Pod: ${activeStore.sid})`);
    console.log(`====================================================`);

    if (runFresh) {
      const cfg = campaigns.fresh || campaigns.essentials || {};
      const envVal = process.env.FRESH_MIN_DISCOUNT || process.env.ESSENTIALS_MIN_DISCOUNT;
      const userVal = userDiscounts.fresh || userDiscounts.essentials;
      const threshold = parseInt(envVal || userVal, 10) || cfg.minDiscount || 60;
      const ok = await runSubcategoryCampaign('fresh', cfg, {
        bot, chatId, storeConfig: activeStore, threshold, forceThreshold: Boolean(envVal || userVal), timeString
      });
      if (!ok) anyWorkerFailed = true;
    }

    if (runGrocery) {
      const cfg = campaigns.grocery || campaigns.essentials || {};
      const envVal = process.env.GROCERY_MIN_DISCOUNT || process.env.ESSENTIALS_MIN_DISCOUNT;
      const userVal = userDiscounts.grocery || userDiscounts.essentials;
      const threshold = parseInt(envVal || userVal, 10) || cfg.minDiscount || 60;
      const ok = await runSubcategoryCampaign('grocery', cfg, {
        bot, chatId, storeConfig: activeStore, threshold, forceThreshold: Boolean(envVal || userVal), timeString
      });
      if (!ok) anyWorkerFailed = true;
    }

    if (runTreats) {
      const cfg = campaigns.treats || {};
      const envVal = process.env.TREATS_MIN_DISCOUNT;
      const userVal = userDiscounts.treats;
      const threshold = parseInt(envVal || userVal, 10) || cfg.minDiscount || 70;
      const ok = await runSubcategoryCampaign('treats', cfg, {
        bot, chatId, storeConfig: activeStore, threshold, forceThreshold: Boolean(envVal || userVal), timeString
      });
      if (!ok) anyWorkerFailed = true;
    }

    if (runMunchies) {
      const cfg = campaigns.munchies || campaigns.treats || {};
      const envVal = process.env.MUNCHIES_MIN_DISCOUNT || process.env.TREATS_MIN_DISCOUNT;
      const userVal = userDiscounts.munchies;
      const threshold = parseInt(envVal || userVal, 10) || cfg.minDiscount || 70;
      const ok = await runSubcategoryCampaign('munchies', cfg, {
        bot, chatId, storeConfig: activeStore, threshold, forceThreshold: Boolean(envVal || userVal), timeString
      });
      if (!ok) anyWorkerFailed = true;
    }

    if (runBeverages) {
      const cfg = campaigns.beverages || {};
      const envVal = process.env.BEVERAGES_MIN_DISCOUNT;
      const userVal = userDiscounts.beverages;
      const threshold = parseInt(envVal || userVal, 10) || cfg.minDiscount || 70;
      const ok = await runSubcategoryCampaign('beverages', cfg, {
        bot, chatId, storeConfig: activeStore, threshold, forceThreshold: Boolean(envVal || userVal), timeString
      });
      if (!ok) anyWorkerFailed = true;
    }

    if (runPersonal) {
      const cfg = campaigns.personalCare || campaigns.personal || {};
      const envVal = process.env.PERSONAL_MIN_DISCOUNT || process.env.PERSONALCARE_MIN_DISCOUNT;
      const userVal = userDiscounts.personalCare || userDiscounts.personal;
      const threshold = parseInt(envVal || userVal, 10) || cfg.minDiscount || 70;
      const ok = await runSubcategoryCampaign('personalCare', cfg, {
        bot, chatId, storeConfig: activeStore, threshold, forceThreshold: Boolean(envVal || userVal), timeString
      });
      if (!ok) anyWorkerFailed = true;
    }

    if (runLifestyle) {
      const cfg = campaigns.lifestyle || {};
      const envVal = process.env.LIFESTYLE_MIN_DISCOUNT;
      const userVal = userDiscounts.lifestyle;
      const threshold = parseInt(envVal || userVal, 10) || cfg.minDiscount || 85;
      const ok = await runSubcategoryCampaign('lifestyle', cfg, {
        bot, chatId, storeConfig: activeStore, threshold, forceThreshold: Boolean(envVal || userVal), timeString
      });
      if (!ok) anyWorkerFailed = true;
    }

    if (runHousehold) {
      const cfg = campaigns.household || campaigns.cleaning || {};
      const envVal = process.env.HOUSEHOLD_MIN_DISCOUNT || process.env.CLEANING_MIN_DISCOUNT;
      const userVal = userDiscounts.household;
      const threshold = parseInt(envVal || userVal, 10) || cfg.minDiscount || 70;
      const ok = await runSubcategoryCampaign('household', cfg, {
        bot, chatId, storeConfig: activeStore, threshold, forceThreshold: Boolean(envVal || userVal), timeString
      });
      if (!ok) anyWorkerFailed = true;
    }

    if (runClearance) {
      const cfg = campaigns.clearance || {};
      const envVal = process.env.CLEARANCE_MIN_DISCOUNT;
      const userVal = userDiscounts.clearance;
      const threshold = parseInt(envVal || userVal, 10) || cfg.minDiscount || 89;
      const ok = await runSubcategoryCampaign('clearance', cfg, {
        bot, chatId, storeConfig: activeStore, threshold, forceThreshold: Boolean(envVal || userVal), timeString
      });
      if (!ok) anyWorkerFailed = true;
    }

    if (runNoice) {
      const cfg = campaigns.noice || {};
      const noiceThreshold = parseInt(process.env.NOICE_MIN_DISCOUNT, 10) || cfg.minDiscount || minDiscount || 50;
      try {
        const items = await fetchNoiceDeals(activeStore);
        if (!items || items.length === 0) {
          anyWorkerFailed = true;
        } else {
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
        }
      } catch (e) {
        console.error(`[NOICE | ${activeStore.name}] Error:`, e.message);
        anyWorkerFailed = true;
      }
    }

    // Brief cooldown between store pods to avoid CloudFront WAF rate limits
    if (sIdx < stores.length - 1) {
      console.log(`[CronRunner] Cooling down 3s before next store pod...`);
      await sleep(3000);
    }
  }

  if (anyWorkerFailed) {
    console.error('\n[CronRunner] One or more store scans failed. Exiting with code 1 for auto-retry.');
    process.exit(1);
  }

  console.log('\n[CronRunner] All 5 store scans finished successfully.');
}

main().catch((err) => {
  console.error('[CronRunner] Fatal error:', err);
  process.exit(1);
});
