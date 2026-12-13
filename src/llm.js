/**
 * Remove <think>...</think> (and <thought>...</thought>) reasoning blocks produced by reasoning LLMs.
 */
export function stripThinking(rawText) {
  if (!rawText || typeof rawText !== 'string') return '';
  let text = rawText;

  // Remove complete <think>...</think> and <thought>...</thought> blocks
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  text = text.replace(/<thought>[\s\S]*?<\/thought>/gi, '');

  // If max_tokens cut off inside an unclosed <think> tag, strip from <think> to end
  text = text.replace(/<think>[\s\S]*$/gi, '');
  text = text.replace(/<thought>[\s\S]*$/gi, '');

  // Remove any stray closing tag
  text = text.replace(/<\/?(?:think|thought)>/gi, '');

  return text.trim();
}

/**
 * Split overly long LLM output into at most maxParts (default 2) natural WhatsApp messages.
 */
export function splitReply(text, maxChars = 450, maxParts = 2) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (clean.length <= maxChars || maxParts <= 1) return [clean];

  // Try splitting near the midpoint on a paragraph break first
  const paragraphs = clean.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  if (paragraphs.length >= 2) {
    const mid = Math.ceil(paragraphs.length / 2);
    const first = paragraphs.slice(0, mid).join('\n\n').trim();
    const second = paragraphs.slice(mid).join('\n\n').trim();
    if (first && second) {
      return [first, second].slice(0, maxParts);
    }
  }

  // Next, try splitting on sentence boundary near the midpoint
  const target = Math.min(maxChars, Math.floor(clean.length / 2));
  const sentenceRegex = /[.!?؟\n]+\s+/g;
  let bestSplit = -1;
  let bestDist = Infinity;
  let match;
  while ((match = sentenceRegex.exec(clean)) !== null) {
    const idx = match.index + match[0].length;
    const dist = Math.abs(idx - target);
    if (idx > 20 && idx < clean.length - 10 && dist < bestDist) {
      bestDist = dist;
      bestSplit = idx;
    }
  }

  if (bestSplit !== -1) {
    return [clean.slice(0, bestSplit).trim(), clean.slice(bestSplit).trim()].filter(Boolean).slice(0, maxParts);
  }

  // Fallback: split on whitespace nearest to target
  const spaceIdx = clean.lastIndexOf(' ', maxChars);
  if (spaceIdx > 20) {
    return [clean.slice(0, spaceIdx).trim(), clean.slice(spaceIdx + 1).trim()].filter(Boolean).slice(0, maxParts);
  }

  return [clean];
}

export const NO_REPLY_TOKEN = '[[NO_REPLY]]';
export const SPLIT_TOKEN = '[[SPLIT]]';

/**
 * Extract the first valid emoji grapheme from a raw [[REACT:...]] value.
 * Rejects plain ASCII letters/digits/words like "none" or "null".
 */
function extractFirstEmoji(rawValue) {
  const trimmed = String(rawValue || '').trim();
  if (!trimmed) return null;
  if (/^(?:none|null|no|off|empty|remove)$/i.test(trimmed)) return null;

  let segments;
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const seg = new Intl.Segmenter('en', { granularity: 'grapheme' });
    segments = Array.from(seg.segment(trimmed), (s) => s.segment.trim()).filter(Boolean);
  } else {
    segments = Array.from(trimmed).filter((ch) => ch.trim());
  }

  for (const grapheme of segments) {
    // Reject pure ASCII alphanumeric/punctuation
    if (/^[\x00-\x7F]+$/.test(grapheme)) continue;
    if (/\p{Extended_Pictographic}|\p{Emoji_Presentation}/u.test(grapheme)) {
      return grapheme;
    }
  }
  return null;
}

const CONTROL_TAG_CLEANUP_RE = /\[\[\s*(?:REACT(?:\s*:[^\]]*)?|NO_REPLY|SILENT|SPLIT|IGNORE_OFF_TOPIC)\s*\]\]/gi;

/**
 * Parse structured agent directives from an LLM reply with safe plain-text fallback.
 * Supported tags:
 *   - [[REACT:👍]]         -> react to the incoming message with a single emoji
 *   - [[NO_REPLY]]         -> stay silent (can be combined with [[REACT:❤️]] for react-only)
 *   - [[SPLIT]]            -> split into multiple sequential WhatsApp messages
 *   - [[IGNORE_OFF_TOPIC]] -> silent off-topic drop
 *
 * All known control tags are stripped so internal directives never leak to WhatsApp contacts.
 */
export function parseAgentResponse(
  rawText,
  {
    allowReactions = true,
    allowSilent = true,
    allowAiSplit = true,
    maxMessages = 4,
    maxCharsPerMessage = 0,
  } = {}
) {
  const cleaned = stripThinking(rawText || '');
  if (!cleaned) {
    return {
      reaction: null,
      messages: [],
      noReply: true,
      offTopicIgnored: false,
    };
  }

  if (/\[\[\s*IGNORE_OFF_TOPIC\s*\]\]/i.test(cleaned)) {
    return {
      reaction: null,
      messages: [],
      noReply: true,
      offTopicIgnored: true,
    };
  }

  // Extract first [[REACT:...]] directive and strip all reaction directives
  let reaction = null;
  const reactMatch = cleaned.match(/\[\[\s*REACT\s*:\s*([^\]]+)\s*\]\]/i);
  if (reactMatch && allowReactions) {
    reaction = extractFirstEmoji(reactMatch[1]);
  }
  let body = cleaned.replace(/\[\[\s*REACT(?:\s*:[^\]]*)?\s*\]\]/gi, '').trim();

  // Detect explicit [[NO_REPLY]] / [[SILENT]]
  const hasNoReplyTag = /\[\[\s*(?:NO_REPLY|SILENT)\s*\]\]/i.test(body);
  body = body.replace(/\[\[\s*(?:NO_REPLY|SILENT)\s*\]\]/gi, '').trim();

  if (hasNoReplyTag && allowSilent) {
    return {
      reaction,
      messages: [],
      noReply: true,
      offTopicIgnored: false,
    };
  }

  const cap = Math.max(1, Math.min(6, Number(maxMessages) || 4));
  let parts = [];

  if (allowAiSplit && /\[\[\s*SPLIT\s*\]\]/i.test(body)) {
    const rawParts = body
      .split(/\[\[\s*SPLIT\s*\]\]/gi)
      .map((p) => p.replace(CONTROL_TAG_CLEANUP_RE, '').trim())
      .filter(Boolean);

    if (rawParts.length <= cap) {
      parts = rawParts;
    } else {
      parts = [
        ...rawParts.slice(0, cap - 1),
        rawParts.slice(cap - 1).join('\n').trim(),
      ].filter(Boolean);
    }
  } else {
    const single = body
      .replace(/\[\[\s*SPLIT\s*\]\]/gi, '\n')
      .replace(CONTROL_TAG_CLEANUP_RE, '')
      .trim();
    if (single) {
      if (maxCharsPerMessage > 0 && single.length > maxCharsPerMessage) {
        parts = splitReply(single, maxCharsPerMessage, Math.min(cap, 2));
      } else {
        parts = [single];
      }
    }
  }

  // If the AI split a reply, still softly guard overly huge individual bubbles if requested
  if (maxCharsPerMessage > 0 && parts.length > 0 && parts.length < cap) {
    const expanded = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const remainingSlots = cap - expanded.length - (parts.length - i - 1);
      if (part.length > maxCharsPerMessage && remainingSlots >= 2) {
        expanded.push(...splitReply(part, maxCharsPerMessage, Math.min(2, remainingSlots)));
      } else {
        expanded.push(part);
      }
    }
    parts = expanded.slice(0, cap);
  }

  return {
    reaction,
    messages: parts,
    noReply: parts.length === 0,
    offTopicIgnored: false,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class LMStudioClient {
  constructor({ config, logger, healthCacheTtlMs = 10_000 }) {
    this.config = config;
    this.logger = logger;
    this.healthCacheTtlMs = Math.max(1000, Number(healthCacheTtlMs) || 10_000);
    this._queue = Promise.resolve();
    this._pendingCount = 0;
    this._healthCache = null;
  }

  getPendingCount() {
    return this._pendingCount;
  }

  /**
   * Sequential queue so only ONE LLM generation runs at a time on limited local hardware.
   */
  enqueue(taskFn) {
    this._pendingCount += 1;
    const run = this._queue.then(
      () => taskFn(),
      () => taskFn()
    );
    this._queue = run.finally(() => {
      this._pendingCount = Math.max(0, this._pendingCount - 1);
    });
    return run;
  }

  /**
   * Check LM Studio reachability via /models.
   * Pass { useCache: true } to reuse a cached result for ~10s before typing/generating.
   */
  async checkHealth({ useCache = false, cacheTtlMs = this.healthCacheTtlMs } = {}) {
    const now = Date.now();
    if (useCache && this._healthCache && now - this._healthCache.checkedAt < cacheTtlMs) {
      return {
        online: this._healthCache.online,
        models: [...this._healthCache.models],
        error: this._healthCache.error,
        cached: true,
      };
    }

    const url = `${this.config.lmStudio.baseUrl}/models`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.config.lmStudio.apiKey || 'lm-studio'}`,
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        const result = { online: false, models: [], error: `HTTP ${res.status}`, cached: false };
        this._healthCache = { ...result, checkedAt: Date.now() };
        return result;
      }
      const data = await res.json();
      const models = Array.isArray(data?.data) ? data.data.map((m) => m.id).filter(Boolean) : [];
      const result = { online: true, models, cached: false };
      this._healthCache = { ...result, error: undefined, checkedAt: Date.now() };
      return result;
    } catch (err) {
      const result = {
        online: false,
        models: [],
        error: err?.name === 'AbortError' ? 'timeout' : err?.cause?.code || err?.message || 'offline',
        cached: false,
      };
      this._healthCache = { ...result, checkedAt: Date.now() };
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Send a queued chat completion request to LM Studio with exponential backoff retries.
   * Returns stripped reply string, or null if LM Studio is offline/unreachable (never throws).
   */
  async complete(messages, { model, temperature, maxTokens } = {}) {
    return this.enqueue(async () => {
      const url = `${this.config.lmStudio.baseUrl}/chat/completions`;
      const maxRetries = Math.max(0, Number(this.config.lmStudio.maxRetries) || 3);
      const baseDelay = Math.max(250, Number(this.config.lmStudio.retryBaseDelayMs) || 1500);
      const timeoutMs = Math.max(5000, Number(this.config.lmStudio.requestTimeoutMs) || 90000);

      const payload = {
        model: model || this.config.lmStudio.model,
        messages,
        temperature: temperature ?? this.config.lmStudio.temperature ?? 0.7,
        max_tokens: maxTokens ?? this.config.lmStudio.maxTokens ?? 350,
        stream: false,
      };

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const res = await fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${this.config.lmStudio.apiKey || 'lm-studio'}`,
            },
            body: JSON.stringify(payload),
            signal: controller.signal,
          });
          clearTimeout(timer);

          if (!res.ok) {
            const errBody = await res.text().catch(() => '');
            const retryable = res.status >= 500 || res.status === 429;
            if (retryable && attempt < maxRetries) {
              const waitMs = baseDelay * Math.pow(2, attempt);
              this.logger?.warn(`LM Studio HTTP ${res.status}; retrying in ${waitMs}ms (attempt ${attempt + 1}/${maxRetries})`);
              await sleep(waitMs);
              continue;
            }
            this.logger?.error(`LM Studio request failed (HTTP ${res.status}): ${errBody.slice(0, 200)}`);
            return null;
          }

          const data = await res.json();
          const rawContent = data?.choices?.[0]?.message?.content;
          if (typeof rawContent !== 'string') {
            this.logger?.warn('LM Studio returned empty or non-string content.');
            return null;
          }

          this._healthCache = {
            online: true,
            models: this._healthCache?.models || [],
            error: undefined,
            checkedAt: Date.now(),
          };
          const cleaned = stripThinking(rawContent);
          return cleaned || null;
        } catch (err) {
          clearTimeout(timer);
          const reason = err?.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : err?.cause?.code || err?.message || 'network error';
          if (attempt < maxRetries) {
            const waitMs = baseDelay * Math.pow(2, attempt);
            this.logger?.warn(`LM Studio unreachable (${reason}); retry ${attempt + 1}/${maxRetries} in ${waitMs}ms`);
            await sleep(waitMs);
            continue;
          }
          this._healthCache = {
            online: false,
            models: [],
            error: reason,
            checkedAt: Date.now(),
          };
          this.logger?.warn(`LM Studio offline or failed after ${maxRetries + 1} attempts (${reason}). Staying silent.`);
          return null;
        }
      }
      return null;
    });
  }
}
