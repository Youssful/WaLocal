import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_CONFIG = {
  ownerNumber: '',
  defaultCountryCode: '20',
  whitelist: [],
  groupWhitelist: [],
  lmStudio: {
    baseUrl: 'http://localhost:1234/v1',
    model: 'qwen2.5-vl-7b-instruct',
    apiKey: 'lm-studio',
    temperature: 0.7,
    maxTokens: 350,
    requestTimeoutMs: 90000,
    maxRetries: 3,
    retryBaseDelayMs: 1500,
  },
  antiBan: {
    minDelayMs: 2000,
    maxDelayMs: 6000,
    maxRepliesPerMinute: 6,
    maxMessageAgeSeconds: 45,
    debounceMs: 2800,
    maxReplyCharsPerMessage: 450,
    maxSplitMessages: 2,
  },
  memory: {
    contextMessages: 12,
    summarizeThreshold: 24,
    keepRecentAfterSummary: 8,
    maxSummaryWords: 120,
  },
  groups: {
    enabled: true,
    contextMessages: 20,
  },
  whisper: {
    enabled: true,
    model: 'onnx-community/whisper-small',
    language: 'arabic',
    preloadOnStart: false,
  },
  media: {
    maxImageDimension: 1024,
    imageQuality: 82,
    maxVideoSizeMB: 25,
    videoMaxFrames: 3,
    unsupportedMediaMode: 'ignore',
    unsupportedMediaReply: 'معلش مش بقدر افتح الملف ده دلوقتي، ابعتلي كلام أو صورة أو فيديو أو فويس نوت',
  },
  commands: {
    prefix: '/',
    allowInAnyChat: true,
    sendHelpOnConnect: true,
  },
  agent: {
    allowReactions: true,
    allowSilent: true,
    allowAiSplit: true,
    maxAiSplitMessages: 4,
  },
  takeover: {
    pauseMinutes: 30,
  },
  persona: {
    displayName: '',
    description: '',
    topic: '',
    stayOnTopic: false,
    offTopicBehavior: 'check_later',
    replyLength: 'short',
    emojiUsage: 'few',
    languageMode: 'match',
  },
  chats: {
    privateMode: 'whitelist',
  },
  gui: {
    enabled: true,
    port: 3030,
    openBrowserOnStart: true,
    password: '',
  },
  logging: {
    level: 'info',
    maxFileSizeMB: 5,
    maxFiles: 14,
  },
};

/**
 * Parse host and port out of an LM Studio baseUrl (e.g. "http://192.168.1.10:1234/v1").
 */
export function parseLmStudioHostPort(baseUrl = 'http://localhost:1234/v1') {
  try {
    const u = new URL(String(baseUrl || 'http://localhost:1234/v1'));
    const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
    return {
      protocol: u.protocol === 'https:' ? 'https' : 'http',
      host: u.hostname || 'localhost',
      port: Number.isFinite(port) && port > 0 ? port : 1234,
    };
  } catch {
    return { protocol: 'http', host: 'localhost', port: 1234 };
  }
}

/**
 * Compose a normalized LM Studio /v1 baseUrl from host/IP and port.
 */
export function composeLmStudioBaseUrl(host, port, protocol = 'http') {
  const cleanHost = String(host || 'localhost').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  const cleanPort = Number(port);
  const proto = protocol === 'https' ? 'https' : 'http';
  if (!cleanHost) return 'http://localhost:1234/v1';
  if (!Number.isFinite(cleanPort) || cleanPort < 1 || cleanPort > 65535) {
    return `${proto}://${cleanHost}:1234/v1`;
  }
  return `${proto}://${cleanHost}:${Math.round(cleanPort)}/v1`;
}

/**
 * Mask a secret/API key so only its last 4 characters are shown in UI responses.
 */
export function maskSecret(value) {
  const str = String(value || '');
  if (!str) return '';
  if (str.length <= 4) return '••••';
  return `••••${str.slice(-4)}`;
}

/**
 * Normalize a phone number or WhatsApp JID into digits-only international format.
 * Examples: "+20 10-1234-5678", "01012345678", "201012345678:12@s.whatsapp.net" -> "201012345678"
 */
export function normalizePhone(input, defaultCountryCode = '20') {
  if (!input || typeof input !== 'string') return '';
  const beforeAt = input.split('@')[0];
  const beforeDevice = beforeAt.split(':')[0];
  let digits = beforeDevice.replace(/\D/g, '');
  if (!digits) return '';

  // Strip leading 00 international prefix
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }

  // Handle Egyptian / local leading 0 numbers (e.g. 010xxxxxxxx -> 2010xxxxxxxx)
  if (defaultCountryCode && digits.startsWith('0') && digits.length >= 9 && digits.length <= 12) {
    digits = `${defaultCountryCode}${digits.slice(1)}`;
  }

  return digits;
}

/**
 * Normalize a WhatsApp @username handle into lowercase "@handle" format.
 * WhatsApp usernames are 3-30 chars of lowercase letters, digits, dots, or underscores,
 * and contain at least one letter (to avoid confusion with phone numbers).
 */
export function normalizeUsername(input) {
  if (!input || typeof input !== 'string') return '';
  const trimmed = input.trim();
  if (!trimmed) return '';
  // Reject WhatsApp JIDs (phone@s.whatsapp.net, id@lid, id@g.us, etc.)
  if (/@(s\.whatsapp\.net|lid|g\.us|broadcast|newsletter)$/i.test(trimmed)) {
    return '';
  }
  const clean = trimmed.replace(/^@+/, '').toLowerCase();
  if (clean.length < 3 || clean.length > 30) return '';
  if (!/^[a-z0-9._]+$/.test(clean)) return '';
  if (!/[a-z]/.test(clean)) return '';
  return `@${clean}`;
}

/**
 * Check whether an input string represents a WhatsApp @username handle.
 */
export function isUsername(input) {
  return Boolean(normalizeUsername(input));
}

/**
 * Normalize a contact identifier that may be a phone number, @username, @lid JID, or @g.us group JID.
 * Examples:
 *   "01012345678" -> "201012345678"
 *   "@Ahmed.Dev"  -> "@ahmed.dev"
 *   "ahmed_99"    -> "@ahmed_99"
 *   "12345:2@lid" -> "12345@lid"
 *   "999@g.us"    -> "999@g.us"
 */
export function normalizeContactId(input, defaultCountryCode = '20') {
  if (!input || typeof input !== 'string') return '';
  const trimmed = input.trim();
  if (!trimmed) return '';
  if (trimmed.endsWith('@g.us')) return trimmed;
  if (trimmed.endsWith('@lid')) {
    const user = trimmed.split('@')[0].split(':')[0].trim();
    return user ? `${user}@lid` : '';
  }
  if (trimmed.endsWith('@s.whatsapp.net')) {
    return normalizePhone(trimmed, defaultCountryCode);
  }
  if (trimmed.startsWith('@') || /[a-zA-Z]/.test(trimmed)) {
    return normalizeUsername(trimmed);
  }
  return normalizePhone(trimmed, defaultCountryCode);
}

/**
 * Mask a phone number or JID so ONLY the last 4 digits are visible in logs.
 * Public @username handles are preserved as lowercase @handle (they do not expose a phone number).
 */
export function maskPhone(input) {
  if (!input || typeof input !== 'string') return '****';
  const trimmed = input.trim();
  if (trimmed.endsWith('@g.us')) {
    const id = trimmed.split('@')[0];
    return `group:**${id.slice(-4)}`;
  }
  if (trimmed.startsWith('@')) {
    const handle = normalizeUsername(trimmed);
    return handle || '****';
  }
  const digits = trimmed.split('@')[0].split(':')[0].replace(/\D/g, '');
  if (!digits) return '****';
  if (digits.length <= 4) return `***${digits}`;
  return `***${digits.slice(-4)}`;
}

/**
 * Redact any raw phone-like digit runs (8+ digits) inside arbitrary console log strings.
 */
export function redactPhonesInText(text) {
  if (typeof text !== 'string') return String(text ?? '');
  return text.replace(/(?<!\d)\+?\d{8,15}(?!\d)/g, (match) => {
    const clean = match.replace(/\D/g, '');
    return `***${clean.slice(-4)}`;
  });
}

export function deepMerge(defaults, overrides) {
  const result = { ...defaults };
  if (!overrides || typeof overrides !== 'object') return result;
  for (const [key, value] of Object.entries(overrides)) {
    if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      defaults[key] &&
      typeof defaults[key] === 'object' &&
      !Array.isArray(defaults[key])
    ) {
      result[key] = deepMerge(defaults[key], value);
    } else if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

export function loadConfig(configPath = path.resolve(process.cwd(), 'config.json')) {
  if (!fs.existsSync(configPath)) {
    throw new Error(`config.json not found at ${configPath}`);
  }
  const raw = fs.readFileSync(configPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in config.json: ${err.message}`);
  }

  const merged = deepMerge(DEFAULT_CONFIG, parsed);
  const cc = String(merged.defaultCountryCode ?? '20').replace(/\D/g, '');
  merged.defaultCountryCode = cc;
  merged.ownerNumber = normalizePhone(merged.ownerNumber, cc);
  merged.whitelist = Array.from(
    new Set(
      (Array.isArray(merged.whitelist) ? merged.whitelist : [])
        .map((n) => normalizeContactId(String(n), cc))
        .filter((id) => Boolean(id) && !id.endsWith('@g.us'))
    )
  );
  merged.groupWhitelist = Array.from(
    new Set(
      (Array.isArray(merged.groupWhitelist) ? merged.groupWhitelist : [])
        .map((g) => String(g).trim())
        .filter(Boolean)
    )
  );
  merged.lmStudio.baseUrl = String(merged.lmStudio.baseUrl || 'http://localhost:1234/v1').replace(/\/+$/, '');

  return merged;
}
