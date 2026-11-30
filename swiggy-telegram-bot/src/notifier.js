const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function shortStoreName(name) {
  return String(name || '')
    .replace(/\s*\(Pod\s*\d+\)\s*$/i, '')
    .trim();
}

function formatLocationLine(deal) {
  const bestStore = deal.storeName ? escapeHtml(deal.storeName) : '';
  const otherPods = Array.isArray(deal.otherPods) ? deal.otherPods : [];

  if (!bestStore && otherPods.length === 0) {
    return '';
  }

  if (otherPods.length > 0) {
    const othersText = otherPods
      .map((p) => {
        const label = escapeHtml(shortStoreName(p.storeName || p.storeId || 'Other Pod'));
        return `${label} ₹${p.price} (${p.discount}%)`;
      })
      .join(' • ');

    return `📍 <b>Best at: ${bestStore || 'Best Pod'}</b> <i>(Also: ${othersText})</i>\n`;
  }

  return `📍 <b>${bestStore}</b>\n`;
}

function formatCompactItem(deal, index = null) {
  const directUrl = deal.itemLink || deal.searchLink || `https://www.swiggy.com/instamart/search?custom_back=true&query=${encodeURIComponent(deal.name)}`;
  const safeUrl = directUrl.replace(/"/g, '%22');
  const num = index !== null ? `${index}. ` : '• ';
  const packText = String(deal.pack || '').trim();
  const qtyLine = packText ? `📦 Qty: <b>${escapeHtml(packText)}</b>\n` : '';
  const locationLine = formatLocationLine(deal);

  return (
`${num}<b>${escapeHtml(deal.name)}</b>
${qtyLine}MRP: ₹${deal.mrp} | Price: ₹${deal.price} | <b>${deal.discount}% OFF</b>
${locationLine}<a href="${safeUrl}">Click here</a>`
  );
}

function formatDealMessage(deal) {
  return formatCompactItem(deal);
}

function extractRetryAfterSeconds(err) {
  const paramRetry = err?.response?.body?.parameters?.retry_after;
  if (typeof paramRetry === 'number' && paramRetry > 0) {
    return paramRetry;
  }
  const msg = String(err?.message || '');
  const match = msg.match(/retry after\s+(\d+)/i);
  if (match) {
    return parseInt(match[1], 10);
  }
  return null;
}

async function sendMessageWithRetry(bot, chatId, text, options = {}, maxRetries = 4) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await bot.sendMessage(chatId, text, options);
      return true;
    } catch (err) {
      const statusCode = err?.response?.statusCode || err?.response?.body?.error_code;
      const errMsg = String(err?.message || '');
      const isRateLimit = statusCode === 429 || /429|Too Many Requests|retry after/i.test(errMsg);
      const isTransientNet = ['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'EFATAL'].includes(err?.code);

      if ((isRateLimit || isTransientNet) && attempt < maxRetries) {
        const retryAfter = extractRetryAfterSeconds(err);
        const waitSec = retryAfter ? (retryAfter + 1) : (attempt * 4);
        const jitterMs = 500 + Math.floor(Math.random() * 1200);
        console.warn(`[Notifier] Telegram ${isRateLimit ? '429 rate limit' : 'network error'} (attempt ${attempt}/${maxRetries}). Waiting ${waitSec}s...`);
        await sleep(waitSec * 1000 + jitterMs);
        continue;
      }

      console.error('[Notifier] Failed to send Telegram message:', errMsg);
      return false;
    }
  }
  return false;
}

async function sendDealAlert(bot, chatId, deal) {
  const text = formatCompactItem(deal);
  return sendMessageWithRetry(bot, chatId, text, {
    parse_mode: 'HTML',
    disable_web_page_preview: true
  });
}

async function sendBatchAlerts(bot, chatId, deals, options = {}) {
  if (!deals || !deals.length) return;
  console.log(`[Notifier] Sending ${deals.length} deals in consolidated message(s) to chat ${chatId}…`);

  let locationTag = '';
  if (options.crossPod) {
    const countLabel = options.podCount ? `All ${options.podCount} Pods` : 'All Pods';
    locationTag = `📍 ${countLabel} • `;
  } else if (options.storeName) {
    locationTag = `📍 ${escapeHtml(options.storeName)} • `;
  }

  const timeTag = options.timeString ? ` • ${escapeHtml(options.timeString)}` : '';
  const workerLabel = options.workerInfo ? escapeHtml(options.workerInfo) : 'Instamart Deals';
  const headerTag = `<b>[${locationTag}${workerLabel} • ${deals.length} Found${timeTag}]</b>\n\n`;

  const messages = [];
  let currentMsg = headerTag;

  for (let i = 0; i < deals.length; i++) {
    const itemText = formatCompactItem(deals[i], i + 1) + '\n\n';

    if ((currentMsg + itemText).length > 3800) {
      messages.push(currentMsg.trim());
      currentMsg = itemText;
    } else {
      currentMsg += itemText;
    }
  }

  if (currentMsg.trim()) {
    messages.push(currentMsg.trim());
  }

  for (let i = 0; i < messages.length; i++) {
    await sendMessageWithRetry(bot, chatId, messages[i], {
      parse_mode: 'HTML',
      disable_web_page_preview: true
    });
    if (i < messages.length - 1) {
      await sleep(1500);
    }
  }
}

module.exports = {
  formatCompactItem,
  formatDealMessage,
  sendDealAlert,
  sendBatchAlerts
};
