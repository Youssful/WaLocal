import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_CONFIG,
  composeLmStudioBaseUrl,
  deepMerge,
  maskSecret,
  parseLmStudioHostPort,
} from './config.js';

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function normalizePersonaLookup(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي');
}

function sanitizePersonaFields(raw = {}, fallback = DEFAULT_CONFIG.persona) {
  const base = fallback || DEFAULT_CONFIG.persona;
  return {
    displayName: raw.displayName !== undefined ? String(raw.displayName).trim().slice(0, 80) : (base.displayName || ''),
    description: raw.description !== undefined ? String(raw.description).trim().slice(0, 4000) : (base.description || ''),
    topic: raw.topic !== undefined ? String(raw.topic).trim().slice(0, 4000) : (base.topic || ''),
    stayOnTopic: raw.stayOnTopic !== undefined ? Boolean(raw.stayOnTopic) : Boolean(base.stayOnTopic),
    offTopicBehavior: VALID_OFF_TOPIC.has(raw.offTopicBehavior) ? raw.offTopicBehavior : (base.offTopicBehavior || 'check_later'),
    replyLength: VALID_REPLY_LENGTH.has(raw.replyLength) ? raw.replyLength : (base.replyLength || 'short'),
    emojiUsage: VALID_EMOJI_USAGE.has(raw.emojiUsage) ? raw.emojiUsage : (base.emojiUsage || 'few'),
    languageMode: VALID_LANGUAGE_MODE.has(raw.languageMode) ? raw.languageMode : (base.languageMode || 'match'),
  };
}

function isValidHost(host) {
  if (typeof host !== 'string') return false;
  const trimmed = host.trim();
  if (!trimmed || trimmed.length > 253) return false;
  if (/\s|[/?#@\\]/.test(trimmed)) return false;
  return /^[a-zA-Z0-9._:-]+$/.test(trimmed);
}

const VALID_OFF_TOPIC = new Set(['check_later', 'brief', 'ignore']);
const VALID_REPLY_LENGTH = new Set(['very_short', 'short', 'medium']);
const VALID_EMOJI_USAGE = new Set(['none', 'few', 'many']);
const VALID_LANGUAGE_MODE = new Set(['match', 'egyptian']);
const VALID_PRIVATE_MODE = new Set(['whitelist', 'everyone', 'off']);
const VALID_UNSUPPORTED_MEDIA = new Set(['ignore', 'reply']);
const VALID_LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error']);

const RESETTABLE_SECTIONS = new Set([
  'lmStudio',
  'persona',
  'chats',
  'antiBan',
  'memory',
  'groups',
  'whisper',
  'media',
  'takeover',
  'commands',
  'agent',
  'gui',
  'logging',
]);

/**
 * Validate a partial settings patch and return `{ ok, errors, clean }`.
 * All error messages are clear Egyptian-friendly Arabic for direct display in the GUI.
 */
export function validateSettingsPatch(patch, currentConfig) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, errors: ['بيانات الإعدادات غير صالحة.'], clean: {} };
  }

  const errors = [];
  const clean = {};

  if (patch.lmStudio !== undefined) {
    if (!patch.lmStudio || typeof patch.lmStudio !== 'object') {
      errors.push('إعدادات LM Studio غير صالحة.');
    } else {
      const lm = patch.lmStudio;
      const out = {};

      if (lm.host !== undefined || lm.port !== undefined) {
        const currentHP = parseLmStudioHostPort(currentConfig.lmStudio?.baseUrl);
        const host = lm.host !== undefined ? String(lm.host).trim() : currentHP.host;
        const port = lm.port !== undefined ? Number(lm.port) : currentHP.port;
        if (!isValidHost(host)) {
          errors.push('عنوان السيرفر (Host/IP) غير صحيح، مثلاً localhost أو 192.168.1.5.');
        } else if (!Number.isInteger(port) || port < 1 || port > 65535) {
          errors.push('رقم البورت لازم يكون رقم صحيح بين 1 و 65535.');
        } else {
          out.baseUrl = composeLmStudioBaseUrl(host, port, lm.protocol || currentHP.protocol);
        }
      } else if (lm.baseUrl !== undefined) {
        try {
          const parsed = new URL(String(lm.baseUrl).trim());
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            errors.push('رابط LM Studio لازم يبدأ بـ http:// أو https://.');
          } else {
            out.baseUrl = String(lm.baseUrl).trim().replace(/\/+$/, '');
          }
        } catch {
          errors.push('رابط LM Studio غير صحيح.');
        }
      }

      if (lm.apiKey !== undefined && lm.apiKey !== null) {
        const keyStr = String(lm.apiKey).trim();
        // Keep existing key if user left masked sentinel untouched
        if (!keyStr.startsWith('••••')) {
          out.apiKey = keyStr;
        }
      }

      if (lm.model !== undefined) {
        const modelStr = String(lm.model).trim();
        if (!modelStr) {
          errors.push('اسم الموديل مينفعش يكون فاضي.');
        } else if (modelStr.length > 200) {
          errors.push('اسم الموديل طويل جداً.');
        } else {
          out.model = modelStr;
        }
      }

      if (lm.temperature !== undefined) {
        const t = Number(lm.temperature);
        if (!Number.isFinite(t) || t < 0 || t > 2) {
          errors.push('درجة الحرارة (Temperature) لازم تكون بين 0 و 2.');
        } else {
          out.temperature = Math.round(t * 100) / 100;
        }
      }

      if (lm.maxTokens !== undefined) {
        const mt = Number(lm.maxTokens);
        if (!Number.isInteger(mt) || mt < 32 || mt > 4096) {
          errors.push('الحد الأقصى للرموز (Max Tokens) لازم يكون بين 32 و 4096.');
        } else {
          out.maxTokens = mt;
        }
      }

      if (lm.requestTimeoutMs !== undefined) {
        const to = Number(lm.requestTimeoutMs);
        if (!Number.isInteger(to) || to < 5000 || to > 300000) {
          errors.push('مهلة الانتظار (Timeout) لازم تكون بين 5000 و 300000 مللي ثانية.');
        } else {
          out.requestTimeoutMs = to;
        }
      }

      if (lm.maxRetries !== undefined) {
        const mr = Number(lm.maxRetries);
        if (!Number.isInteger(mr) || mr < 0 || mr > 10) {
          errors.push('عدد المحاولات (Max Retries) لازم يكون بين 0 و 10.');
        } else {
          out.maxRetries = mr;
        }
      }

      if (Object.keys(out).length > 0) clean.lmStudio = out;
    }
  }

  if (patch.persona !== undefined) {
    if (!patch.persona || typeof patch.persona !== 'object') {
      errors.push('بيانات الشخصية غير صالحة.');
    } else {
      const p = patch.persona;
      const out = {};
      if (p.displayName !== undefined) out.displayName = String(p.displayName).trim().slice(0, 80);
      if (p.description !== undefined) out.description = String(p.description).trim().slice(0, 4000);
      if (p.topic !== undefined) out.topic = String(p.topic).trim().slice(0, 4000);
      if (p.stayOnTopic !== undefined) out.stayOnTopic = Boolean(p.stayOnTopic);
      if (p.offTopicBehavior !== undefined) {
        if (!VALID_OFF_TOPIC.has(p.offTopicBehavior)) {
          errors.push('اختيار التعامل مع الرسائل خارج الموضوع غير صحيح.');
        } else {
          out.offTopicBehavior = p.offTopicBehavior;
        }
      }
      if (p.replyLength !== undefined) {
        if (!VALID_REPLY_LENGTH.has(p.replyLength)) {
          errors.push('اختيار طول الرد غير صحيح.');
        } else {
          out.replyLength = p.replyLength;
        }
      }
      if (p.emojiUsage !== undefined) {
        if (!VALID_EMOJI_USAGE.has(p.emojiUsage)) {
          errors.push('اختيار استخدام الإيموجي غير صحيح.');
        } else {
          out.emojiUsage = p.emojiUsage;
        }
      }
      if (p.languageMode !== undefined) {
        if (!VALID_LANGUAGE_MODE.has(p.languageMode)) {
          errors.push('اختيار اللغة غير صحيح.');
        } else {
          out.languageMode = p.languageMode;
        }
      }
      if (Object.keys(out).length > 0) clean.persona = out;
    }
  }

  if (patch.chats !== undefined) {
    if (!patch.chats || typeof patch.chats !== 'object') {
      errors.push('إعدادات الشاتات غير صالحة.');
    } else {
      const out = {};
      if (patch.chats.privateMode !== undefined) {
        if (!VALID_PRIVATE_MODE.has(patch.chats.privateMode)) {
          errors.push('وضع الشاتات الخاصة لازم يكون: whitelist أو everyone أو off.');
        } else {
          out.privateMode = patch.chats.privateMode;
        }
      }
      if (Object.keys(out).length > 0) clean.chats = out;
    }
  }

  if (patch.antiBan !== undefined) {
    if (!patch.antiBan || typeof patch.antiBan !== 'object') {
      errors.push('إعدادات الحماية من الحظر غير صالحة.');
    } else {
      const ab = patch.antiBan;
      const out = {};
      const minD = ab.minDelayMs !== undefined ? Number(ab.minDelayMs) : currentConfig.antiBan.minDelayMs;
      const maxD = ab.maxDelayMs !== undefined ? Number(ab.maxDelayMs) : currentConfig.antiBan.maxDelayMs;

      if (ab.minDelayMs !== undefined) {
        if (!Number.isInteger(minD) || minD < 500 || minD > 30000) {
          errors.push('أقل وقت انتظار قبل الرد لازم يكون بين 500 و 30000 مللي ثانية.');
        } else {
          out.minDelayMs = minD;
        }
      }
      if (ab.maxDelayMs !== undefined) {
        if (!Number.isInteger(maxD) || maxD < 500 || maxD > 60000) {
          errors.push('أقصى وقت انتظار قبل الرد لازم يكون بين 500 و 60000 مللي ثانية.');
        } else if (maxD < minD) {
          errors.push('أقصى وقت انتظار لازم يكون أكبر من أو يساوي أقل وقت انتظار.');
        } else {
          out.maxDelayMs = maxD;
        }
      }
      if (ab.maxRepliesPerMinute !== undefined) {
        const v = Number(ab.maxRepliesPerMinute);
        if (!Number.isInteger(v) || v < 1 || v > 60) {
          errors.push('الحد الأقصى للردود في الدقيقة لازم يكون بين 1 و 60.');
        } else {
          out.maxRepliesPerMinute = v;
        }
      }
      if (ab.debounceMs !== undefined) {
        const v = Number(ab.debounceMs);
        if (!Number.isInteger(v) || v < 0 || v > 15000) {
          errors.push('وقت تجميع الرسائل المتتالية (Debounce) لازم يكون بين 0 و 15000 مللي ثانية.');
        } else {
          out.debounceMs = v;
        }
      }
      if (ab.maxMessageAgeSeconds !== undefined) {
        const v = Number(ab.maxMessageAgeSeconds);
        if (!Number.isInteger(v) || v < 5 || v > 600) {
          errors.push('أقصى عمر للرسالة لازم يكون بين 5 و 600 ثانية.');
        } else {
          out.maxMessageAgeSeconds = v;
        }
      }
      if (ab.maxReplyCharsPerMessage !== undefined) {
        const v = Number(ab.maxReplyCharsPerMessage);
        if (!Number.isInteger(v) || v < 100 || v > 2000) {
          errors.push('أقصى عدد حروف في الرسالة الواحدة لازم يكون بين 100 و 2000.');
        } else {
          out.maxReplyCharsPerMessage = v;
        }
      }
      if (ab.maxSplitMessages !== undefined) {
        const v = Number(ab.maxSplitMessages);
        if (!Number.isInteger(v) || v < 1 || v > 4) {
          errors.push('أقصى عدد رسائل عند التقسيم لازم يكون بين 1 و 4.');
        } else {
          out.maxSplitMessages = v;
        }
      }
      if (Object.keys(out).length > 0) clean.antiBan = out;
    }
  }

  if (patch.memory !== undefined) {
    if (!patch.memory || typeof patch.memory !== 'object') {
      errors.push('إعدادات الذاكرة غير صالحة.');
    } else {
      const m = patch.memory;
      const out = {};
      if (m.contextMessages !== undefined) {
        const v = Number(m.contextMessages);
        if (!Number.isInteger(v) || v < 2 || v > 50) {
          errors.push('عدد رسائل السياق لازم يكون بين 2 و 50.');
        } else {
          out.contextMessages = v;
        }
      }
      if (m.summarizeThreshold !== undefined) {
        const v = Number(m.summarizeThreshold);
        if (!Number.isInteger(v) || v < 6 || v > 100) {
          errors.push('حد التلخيص التلقائي لازم يكون بين 6 و 100 رسالة.');
        } else {
          out.summarizeThreshold = v;
        }
      }
      if (m.keepRecentAfterSummary !== undefined) {
        const v = Number(m.keepRecentAfterSummary);
        if (!Number.isInteger(v) || v < 2 || v > 30) {
          errors.push('عدد الرسائل المحفوظة بعد التلخيص لازم يكون بين 2 و 30.');
        } else {
          out.keepRecentAfterSummary = v;
        }
      }
      if (m.maxSummaryWords !== undefined) {
        const v = Number(m.maxSummaryWords);
        if (!Number.isInteger(v) || v < 40 || v > 400) {
          errors.push('الحد الأقصى لكلمات الملخص لازم يكون بين 40 و 400 كلمة.');
        } else {
          out.maxSummaryWords = v;
        }
      }
      if (Object.keys(out).length > 0) clean.memory = out;
    }
  }

  if (patch.groups !== undefined) {
    if (!patch.groups || typeof patch.groups !== 'object') {
      errors.push('إعدادات الجروبات غير صالحة.');
    } else {
      const out = {};
      if (patch.groups.enabled !== undefined) out.enabled = Boolean(patch.groups.enabled);
      if (patch.groups.contextMessages !== undefined) {
        const v = Number(patch.groups.contextMessages);
        if (!Number.isInteger(v) || v < 3 || v > 30) {
          errors.push('عدد رسائل سياق الجروب لازم يكون بين 3 و 30.');
        } else {
          out.contextMessages = v;
        }
      }
      if (Object.keys(out).length > 0) clean.groups = out;
    }
  }

  if (patch.whisper !== undefined) {
    if (!patch.whisper || typeof patch.whisper !== 'object') {
      errors.push('إعدادات الفويس نوت غير صالحة.');
    } else {
      const out = {};
      if (patch.whisper.enabled !== undefined) out.enabled = Boolean(patch.whisper.enabled);
      if (patch.whisper.model !== undefined) {
        const modelStr = String(patch.whisper.model).trim();
        if (!modelStr || modelStr.length > 160) {
          errors.push('اسم موديل Whisper غير صحيح.');
        } else {
          out.model = modelStr;
        }
      }
      if (patch.whisper.language !== undefined) {
        const lang = patch.whisper.language === null ? null : String(patch.whisper.language).trim();
        out.language = lang || null;
      }
      if (patch.whisper.preloadOnStart !== undefined) {
        out.preloadOnStart = Boolean(patch.whisper.preloadOnStart);
      }
      if (Object.keys(out).length > 0) clean.whisper = out;
    }
  }

  if (patch.media !== undefined) {
    if (!patch.media || typeof patch.media !== 'object') {
      errors.push('إعدادات الصور والوسائط غير صالحة.');
    } else {
      const out = {};
      if (patch.media.maxImageDimension !== undefined) {
        const v = Number(patch.media.maxImageDimension);
        if (!Number.isInteger(v) || v < 256 || v > 2048) {
          errors.push('أقصى مقاس للصورة لازم يكون بين 256 و 2048 بكسل.');
        } else {
          out.maxImageDimension = v;
        }
      }
      if (patch.media.imageQuality !== undefined) {
        const v = Number(patch.media.imageQuality);
        if (!Number.isInteger(v) || v < 40 || v > 95) {
          errors.push('جودة ضغط الصورة لازم تكون بين 40 و 95.');
        } else {
          out.imageQuality = v;
        }
      }
      if (patch.media.unsupportedMediaMode !== undefined) {
        if (!VALID_UNSUPPORTED_MEDIA.has(patch.media.unsupportedMediaMode)) {
          errors.push('وضع الوسائط غير المدعومة لازم يكون ignore أو reply.');
        } else {
          out.unsupportedMediaMode = patch.media.unsupportedMediaMode;
        }
      }
      if (patch.media.unsupportedMediaReply !== undefined) {
        out.unsupportedMediaReply = String(patch.media.unsupportedMediaReply).trim().slice(0, 300);
      }
      if (Object.keys(out).length > 0) clean.media = out;
    }
  }

  if (patch.takeover !== undefined) {
    if (!patch.takeover || typeof patch.takeover !== 'object') {
      errors.push('إعدادات الاستلام اليدوي غير صالحة.');
    } else {
      const out = {};
      if (patch.takeover.pauseMinutes !== undefined) {
        const v = Number(patch.takeover.pauseMinutes);
        if (!Number.isInteger(v) || v < 0 || v > 1440) {
          errors.push('مدة إيقاف البوت عند الرد اليدوي لازم تكون بين 0 و 1440 دقيقة.');
        } else {
          out.pauseMinutes = v;
        }
      }
      if (Object.keys(out).length > 0) clean.takeover = out;
    }
  }

  if (patch.commands !== undefined) {
    if (!patch.commands || typeof patch.commands !== 'object') {
      errors.push('إعدادات الأوامر غير صالحة.');
    } else {
      const out = {};
      if (patch.commands.allowInAnyChat !== undefined) {
        out.allowInAnyChat = Boolean(patch.commands.allowInAnyChat);
      }
      if (patch.commands.sendHelpOnConnect !== undefined) {
        out.sendHelpOnConnect = Boolean(patch.commands.sendHelpOnConnect);
      }
      if (patch.commands.prefix !== undefined) {
        const pre = String(patch.commands.prefix).trim();
        if (!pre || pre.length > 3) {
          errors.push('رمز بداية الأوامر لازم يكون من حرف إلى 3 حروف (مثل /).');
        } else {
          out.prefix = pre;
        }
      }
      if (Object.keys(out).length > 0) clean.commands = out;
    }
  }

  if (patch.agent !== undefined) {
    if (!patch.agent || typeof patch.agent !== 'object') {
      errors.push('إعدادات الوكيل الذكي (Agent) غير صالحة.');
    } else {
      const a = patch.agent;
      const out = {};
      if (a.allowReactions !== undefined) out.allowReactions = Boolean(a.allowReactions);
      if (a.allowSilent !== undefined) out.allowSilent = Boolean(a.allowSilent);
      if (a.allowAiSplit !== undefined) out.allowAiSplit = Boolean(a.allowAiSplit);
      if (a.maxAiSplitMessages !== undefined) {
        const v = Number(a.maxAiSplitMessages);
        if (!Number.isInteger(v) || v < 1 || v > 6) {
          errors.push('أقصى عدد رسائل يمكن للذكاء الاصطناعي تقسيم رده إليها لازم يكون بين 1 و 6.');
        } else {
          out.maxAiSplitMessages = v;
        }
      }
      if (Object.keys(out).length > 0) clean.agent = out;
    }
  }

  if (patch.gui !== undefined) {
    if (!patch.gui || typeof patch.gui !== 'object') {
      errors.push('إعدادات لوحة التحكم غير صالحة.');
    } else {
      const out = {};
      if (patch.gui.openBrowserOnStart !== undefined) {
        out.openBrowserOnStart = Boolean(patch.gui.openBrowserOnStart);
      }
      if (patch.gui.port !== undefined) {
        const p = Number(patch.gui.port);
        if (!Number.isInteger(p) || p < 1024 || p > 65535) {
          errors.push('بورت لوحة التحكم لازم يكون بين 1024 و 65535.');
        } else {
          out.port = p;
        }
      }
      if (patch.gui.password !== undefined && patch.gui.password !== null) {
        const pw = String(patch.gui.password);
        if (pw !== '••••••••') {
          out.password = pw.slice(0, 128);
        }
      }
      if (Object.keys(out).length > 0) clean.gui = out;
    }
  }

  if (patch.logging !== undefined) {
    if (!patch.logging || typeof patch.logging !== 'object') {
      errors.push('إعدادات السجلات غير صالحة.');
    } else {
      const out = {};
      if (patch.logging.level !== undefined) {
        if (!VALID_LOG_LEVELS.has(patch.logging.level)) {
          errors.push('مستوى التسجيل غير صحيح.');
        } else {
          out.level = patch.logging.level;
        }
      }
      if (Object.keys(out).length > 0) clean.logging = out;
    }
  }

  return { ok: errors.length === 0, errors, clean };
}

export class SettingsManager extends EventEmitter {
  constructor({ dataDir, baseConfig, eventBus = null }) {
    super();
    this.filePath = path.join(dataDir, 'settings.json');
    this.personasPath = path.join(dataDir, 'personas.json');
    this.baseConfig = deepClone(deepMerge(DEFAULT_CONFIG, baseConfig || {}));
    this.eventBus = eventBus;
    this.overrides = this._loadOverrides();
    // Live merged config object mutated in place so all bot modules always read fresh values
    this.config = deepMerge(this.baseConfig, this.overrides);
    this.personasData = this._loadAndMigratePersonas();
    this._syncActivePersonaIntoConfig({ saveSettings: false });
  }

  _loadAndMigratePersonas() {
    if (fs.existsSync(this.personasPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.personasPath, 'utf8'));
        const rawList = Array.isArray(parsed?.list) ? parsed.list : [];
        const cleanList = rawList
          .filter((item) => item && typeof item === 'object' && item.id && item.name)
          .map((item) => ({
            id: String(item.id).trim(),
            name: String(item.name).trim().slice(0, 60),
            ...sanitizePersonaFields(item, DEFAULT_CONFIG.persona),
            createdAt: Number(item.createdAt) || Date.now(),
            updatedAt: Number(item.updatedAt) || Date.now(),
          }));
        if (cleanList.length > 0) {
          const activeId = cleanList.some((p) => p.id === parsed.activeId)
            ? parsed.activeId
            : cleanList[0].id;
          return { activeId, list: cleanList };
        }
      } catch {
        // Fall through to clean migration from current config.persona
      }
    }

    const now = Date.now();
    const initialFields = sanitizePersonaFields(this.config.persona || {}, DEFAULT_CONFIG.persona);
    const defaultProfile = {
      id: 'default',
      name: initialFields.displayName || 'الشخصية الافتراضية',
      ...initialFields,
      createdAt: now,
      updatedAt: now,
    };
    const migrated = { activeId: defaultProfile.id, list: [defaultProfile] };
    atomicWriteJson(this.personasPath, migrated);
    return migrated;
  }

  _savePersonas() {
    atomicWriteJson(this.personasPath, this.personasData);
  }

  _syncActivePersonaIntoConfig({ saveSettings = true } = {}) {
    const active = this.personasData.list.find((p) => p.id === this.personasData.activeId) || this.personasData.list[0];
    if (!active) return;
    this.personasData.activeId = active.id;
    const fields = sanitizePersonaFields(active, DEFAULT_CONFIG.persona);
    this.config.persona = { ...(this.config.persona || {}), ...fields };
    if (saveSettings) {
      this.overrides = deepMerge(this.overrides, { persona: fields });
      atomicWriteJson(this.filePath, this.overrides);
    }
  }

  _broadcastSettingsChange(changed) {
    const safe = this.getSafePublicSettings();
    this.emit('change', this.config, changed);
    this.eventBus?.emitSettingsChanged(safe);
    return safe;
  }

  listPersonas() {
    return deepClone(this.personasData.list);
  }

  getActivePersona() {
    const found =
      this.personasData.list.find((p) => p.id === this.personasData.activeId) ||
      this.personasData.list[0] ||
      null;
    return found ? deepClone(found) : null;
  }

  getPersonasState() {
    const active = this.getActivePersona();
    return {
      activePersonaId: active ? active.id : null,
      activePersona: active,
      personas: this.listPersonas(),
    };
  }

  findPersona(query) {
    if (query === null || query === undefined) return null;
    const raw = String(query).trim();
    if (!raw) return null;
    const idxMatch = raw.match(/^#?(\d+)$/);
    if (idxMatch) {
      const idx = Number(idxMatch[1]) - 1;
      if (idx >= 0 && idx < this.personasData.list.length) {
        return this.personasData.list[idx];
      }
    }
    const byId = this.personasData.list.find((p) => p.id === raw);
    if (byId) return byId;
    const norm = normalizePersonaLookup(raw);
    return this.personasData.list.find((p) => normalizePersonaLookup(p.name) === norm) || null;
  }

  createPersona(input = {}, { activate = true } = {}) {
    const name = String(input.name || '').trim().slice(0, 60);
    if (!name) {
      return { ok: false, errors: ['اسم الشخصية مطلوب (مثلاً: شخصية الشغل أو الصحاب).'] };
    }
    const normName = normalizePersonaLookup(name);
    if (this.personasData.list.some((p) => normalizePersonaLookup(p.name) === normName)) {
      return { ok: false, errors: [`يوجد شخصية بالفعل باسم "${name}". اختار اسم تاني.`] };
    }

    const fieldCheck = validateSettingsPatch({ persona: input }, this.config);
    if (!fieldCheck.ok) {
      return { ok: false, errors: fieldCheck.errors };
    }

    const now = Date.now();
    const id = `p_${crypto.randomBytes(6).toString('hex')}`;
    const profile = {
      id,
      name,
      ...sanitizePersonaFields(input, DEFAULT_CONFIG.persona),
      createdAt: now,
      updatedAt: now,
    };
    this.personasData.list.push(profile);
    if (activate) {
      this.personasData.activeId = profile.id;
      this._syncActivePersonaIntoConfig({ saveSettings: true });
    }
    this._savePersonas();
    const settings = this._broadcastSettingsChange({ persona: this.config.persona });
    return {
      ok: true,
      persona: deepClone(profile),
      ...this.getPersonasState(),
      settings,
    };
  }

  updatePersona(idOrQuery, patch = {}) {
    const target = this.findPersona(idOrQuery);
    if (!target) {
      return { ok: false, errors: ['الشخصية المطلوبة غير موجودة.'] };
    }

    if (patch.name !== undefined) {
      const nextName = String(patch.name).trim().slice(0, 60);
      if (!nextName) {
        return { ok: false, errors: ['اسم الشخصية مينفعش يكون فاضي.'] };
      }
      const normNext = normalizePersonaLookup(nextName);
      const conflict = this.personasData.list.find(
        (p) => p.id !== target.id && normalizePersonaLookup(p.name) === normNext
      );
      if (conflict) {
        return { ok: false, errors: [`يوجد شخصية أخرى بالفعل باسم "${nextName}".`] };
      }
      target.name = nextName;
    }

    const fieldCheck = validateSettingsPatch({ persona: patch }, this.config);
    if (!fieldCheck.ok) {
      return { ok: false, errors: fieldCheck.errors };
    }
    if (fieldCheck.clean.persona) {
      Object.assign(target, fieldCheck.clean.persona);
    }
    target.updatedAt = Date.now();

    if (target.id === this.personasData.activeId) {
      this._syncActivePersonaIntoConfig({ saveSettings: true });
    }
    this._savePersonas();
    const settings = this._broadcastSettingsChange({ persona: this.config.persona });
    return {
      ok: true,
      persona: deepClone(target),
      ...this.getPersonasState(),
      settings,
    };
  }

  selectPersona(idOrQuery) {
    const target = this.findPersona(idOrQuery);
    if (!target) {
      return { ok: false, errors: ['الشخصية المطلوبة غير موجودة.'] };
    }
    this.personasData.activeId = target.id;
    this._syncActivePersonaIntoConfig({ saveSettings: true });
    this._savePersonas();
    const settings = this._broadcastSettingsChange({ persona: this.config.persona });
    return {
      ok: true,
      persona: deepClone(target),
      ...this.getPersonasState(),
      settings,
    };
  }

  deletePersona(idOrQuery) {
    if (this.personasData.list.length <= 1) {
      return { ok: false, errors: ['مينفعش تحذف آخر شخصية — لازم يكون فيه شخصية واحدة على الأقل.'] };
    }
    const target = this.findPersona(idOrQuery);
    if (!target) {
      return { ok: false, errors: ['الشخصية المطلوبة غير موجودة.'] };
    }
    this.personasData.list = this.personasData.list.filter((p) => p.id !== target.id);
    if (this.personasData.activeId === target.id) {
      this.personasData.activeId = this.personasData.list[0].id;
      this._syncActivePersonaIntoConfig({ saveSettings: true });
    }
    this._savePersonas();
    const settings = this._broadcastSettingsChange({ persona: this.config.persona });
    return {
      ok: true,
      deleted: deepClone(target),
      ...this.getPersonasState(),
      settings,
    };
  }

  _loadOverrides() {
    if (!fs.existsSync(this.filePath)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  _applyMergedInPlace() {
    const merged = deepMerge(this.baseConfig, this.overrides);
    for (const key of Object.keys(this.config)) {
      if (!(key in merged)) delete this.config[key];
    }
    for (const [key, value] of Object.entries(merged)) {
      if (
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        this.config[key] &&
        typeof this.config[key] === 'object' &&
        !Array.isArray(this.config[key])
      ) {
        for (const subKey of Object.keys(this.config[key])) {
          if (!(subKey in value)) delete this.config[key][subKey];
        }
        Object.assign(this.config[key], value);
      } else {
        this.config[key] = value;
      }
    }
  }

  getConfig() {
    return this.config;
  }

  update(patch) {
    const result = validateSettingsPatch(patch, this.config);
    if (!result.ok) {
      return { ok: false, errors: result.errors };
    }
    this.overrides = deepMerge(this.overrides, result.clean);
    atomicWriteJson(this.filePath, this.overrides);
    this._applyMergedInPlace();

    if (result.clean.persona && this.personasData?.list?.length) {
      const active = this.personasData.list.find((p) => p.id === this.personasData.activeId);
      if (active) {
        Object.assign(active, result.clean.persona);
        active.updatedAt = Date.now();
        this._savePersonas();
      }
    }

    const safe = this.getSafePublicSettings();
    this.emit('change', this.config, result.clean);
    this.eventBus?.emitSettingsChanged(safe);
    return { ok: true, settings: safe, changed: result.clean };
  }

  resetSection(sectionName) {
    if (!RESETTABLE_SECTIONS.has(sectionName)) {
      return { ok: false, errors: ['القسم المطلوب إعادة ضبطه غير موجود.'] };
    }
    if (sectionName in this.overrides) {
      delete this.overrides[sectionName];
      atomicWriteJson(this.filePath, this.overrides);
    }
    this._applyMergedInPlace();
    if (sectionName === 'persona' && this.personasData?.list?.length) {
      const active = this.personasData.list.find((p) => p.id === this.personasData.activeId);
      if (active) {
        Object.assign(active, sanitizePersonaFields(this.config.persona, DEFAULT_CONFIG.persona));
        active.updatedAt = Date.now();
        this._savePersonas();
      }
    }
    const safe = this.getSafePublicSettings();
    this.emit('change', this.config, { [sectionName]: this.config[sectionName] });
    this.eventBus?.emitSettingsChanged(safe);
    return { ok: true, settings: safe };
  }

  /**
   * Return settings safe to send to the browser GUI (never exposes raw API key or GUI password).
   */
  getSafePublicSettings() {
    const cfg = deepClone(this.config);
    const hp = parseLmStudioHostPort(cfg.lmStudio?.baseUrl);
    const rawApiKey = cfg.lmStudio?.apiKey || '';
    const rawPassword = cfg.gui?.password || '';

    return {
      defaultCountryCode: cfg.defaultCountryCode,
      lmStudio: {
        baseUrl: cfg.lmStudio.baseUrl,
        host: hp.host,
        port: hp.port,
        protocol: hp.protocol,
        model: cfg.lmStudio.model,
        hasApiKey: Boolean(rawApiKey),
        apiKeyMasked: maskSecret(rawApiKey),
        temperature: cfg.lmStudio.temperature,
        maxTokens: cfg.lmStudio.maxTokens,
        requestTimeoutMs: cfg.lmStudio.requestTimeoutMs,
        maxRetries: cfg.lmStudio.maxRetries,
        retryBaseDelayMs: cfg.lmStudio.retryBaseDelayMs,
      },
      persona: cfg.persona,
      activePersonaId: this.personasData?.activeId || null,
      personas: this.personasData ? deepClone(this.personasData.list) : [],
      chats: cfg.chats,
      antiBan: cfg.antiBan,
      memory: cfg.memory,
      groups: cfg.groups,
      whisper: cfg.whisper,
      media: cfg.media,
      takeover: cfg.takeover,
      commands: cfg.commands,
      agent: cfg.agent,
      gui: {
        enabled: cfg.gui.enabled,
        port: cfg.gui.port,
        openBrowserOnStart: cfg.gui.openBrowserOnStart,
        hasPassword: Boolean(rawPassword),
      },
      logging: cfg.logging,
    };
  }
}
