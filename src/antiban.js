/**
 * Check whether an incoming message should be skipped because it predates startup
 * or is older than maxMessageAgeSeconds.
 */
export function isMessageTooOld({
  messageTimestampSec,
  botStartedAtSec,
  nowSec = Math.floor(Date.now() / 1000),
  maxMessageAgeSeconds = 45,
}) {
  const ts = Number(messageTimestampSec);
  if (!Number.isFinite(ts) || ts <= 0) return false;
  // Allow 3 seconds of clock skew before botStartedAtSec, reject older offline backlog
  if (ts < botStartedAtSec - 3) return true;
  if (nowSec - ts > Math.max(5, Number(maxMessageAgeSeconds) || 45)) return true;
  return false;
}

/**
 * Compute a natural human-like delay before sending a reply, scaled slightly by reply length.
 */
export function computeTypingDelayMs(replyText, minDelayMs = 2000, maxDelayMs = 6000, rng = Math.random) {
  const low = Math.max(500, Number(minDelayMs) || 2000);
  const high = Math.max(low, Number(maxDelayMs) || 6000);
  const base = low + rng() * (high - low);
  const charBonus = Math.min(2500, Math.floor(String(replyText || '').length * 14));
  return Math.round(base + charBonus);
}

/**
 * Heuristic check to avoid replying to obvious automated bots / business auto-replies / OTPs.
 */
export function isLikelyAutomatedMessage(text) {
  if (!text || typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;

  const patterns = [
    /^\[(?:auto[- ]?reply|bot|automated)\]/i,
    /^(?:🤖|⚙️)\s/,
    /this is an automated (?:message|reply|response)/i,
    /please do not reply to this (?:message|number)/i,
    /reply\s+(?:1|2|3|stop|unsubscribe)\s+to/i,
    /رسالة تلقائية|رد تلقائي|رد آلي|يرجى عدم الرد على هذه الرسالة/,
    /(?:verification|otp|security)\s+code\s*(?:is|:)?\s*\d{4,8}/i,
    /رمز التحقق|كود التحقق|كود التفعيل/,
  ];

  return patterns.some((re) => re.test(trimmed));
}

/**
 * Sliding-window per-chat rate limiter.
 */
export class ChatRateLimiter {
  constructor(maxRepliesPerMinute = 6) {
    this.maxRepliesPerMinute = Math.max(1, Number(maxRepliesPerMinute) || 6);
    this.timestampsByChat = new Map();
  }

  canReply(chatId, nowMs = Date.now()) {
    const windowStart = nowMs - 60_000;
    const list = (this.timestampsByChat.get(chatId) || []).filter((t) => t > windowStart);
    this.timestampsByChat.set(chatId, list);
    return list.length < this.maxRepliesPerMinute;
  }

  recordReply(chatId, nowMs = Date.now()) {
    const windowStart = nowMs - 60_000;
    const list = (this.timestampsByChat.get(chatId) || []).filter((t) => t > windowStart);
    list.push(nowMs);
    this.timestampsByChat.set(chatId, list);
  }
}

/**
 * Tracks message IDs sent by the bot itself (with automatic TTL expiry) to guarantee
 * zero reply loops and to detect direct replies to the bot in group chats.
 */
export class SentMessageTracker {
  constructor(ttlMs = 30 * 60_000) {
    this.ttlMs = ttlMs;
    this.entries = new Map();
  }

  add(messageId, nowMs = Date.now()) {
    if (!messageId) return;
    this.entries.set(messageId, nowMs);
    this._prune(nowMs);
  }

  has(messageId, nowMs = Date.now()) {
    if (!messageId) return false;
    const ts = this.entries.get(messageId);
    if (!ts) return false;
    if (nowMs - ts > this.ttlMs) {
      this.entries.delete(messageId);
      return false;
    }
    return true;
  }

  _prune(nowMs) {
    if (this.entries.size < 200) return;
    for (const [id, ts] of this.entries.entries()) {
      if (nowMs - ts > this.ttlMs) this.entries.delete(id);
    }
  }
}

/**
 * Debounce rapid consecutive incoming messages from the same chat into a single batched turn.
 */
export class ChatDebouncer {
  constructor(debounceMs = 2800, onFlush) {
    this.debounceMs = Math.max(0, Number(debounceMs) || 2800);
    this.onFlush = onFlush;
    this.buckets = new Map();
  }

  push(chatId, item) {
    let bucket = this.buckets.get(chatId);
    if (!bucket) {
      bucket = { items: [], timer: null };
      this.buckets.set(chatId, bucket);
    }
    bucket.items.push(item);

    if (bucket.timer) {
      clearTimeout(bucket.timer);
    }

    bucket.timer = setTimeout(() => {
      this.buckets.delete(chatId);
      const batch = bucket.items;
      if (batch.length > 0) {
        Promise.resolve(this.onFlush(chatId, batch)).catch(() => {});
      }
    }, this.debounceMs);
  }

  clearAll() {
    for (const bucket of this.buckets.values()) {
      if (bucket.timer) clearTimeout(bucket.timer);
    }
    this.buckets.clear();
  }
}
