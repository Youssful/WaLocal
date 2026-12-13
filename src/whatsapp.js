import fs from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import { maskPhone, normalizePhone, normalizeUsername } from './config.js';
import {
  ChatDebouncer,
  ChatRateLimiter,
  SentMessageTracker,
  computeTypingDelayMs,
  isLikelyAutomatedMessage,
  isMessageTooOld,
} from './antiban.js';
import { buildWelcomeConnectMessage, executeOwnerCommand } from './commands.js';
import { parseAgentResponse } from './llm.js';
import {
  extractAtDigitTokens,
  extractAtUsernameTokens,
  extractBareUserId,
  extractIncomingMessage,
  extractInlineLidPhonePair,
  isBotMentionedOrReplied,
  isLidJid,
  isOwnerSelfChat,
  normalizeLidKey,
} from './parser.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const PROCESSED_ID_MAX = 500;
const PROCESSED_ID_TTL_MS = 10 * 60_000;

export class WhatsAppBot {
  constructor({
    config,
    dataDir,
    logger,
    stateStore,
    memoryStore,
    promptManager,
    llmClient,
    mediaProcessor,
    eventBus = null,
    chatRegistry = null,
    settingsManager = null,
  }) {
    this.config = config;
    this.dataDir = dataDir;
    this.authDir = path.join(dataDir, 'auth');
    this.ownIdsPath = path.join(dataDir, 'own-ids.json');
    this.logger = logger;
    this.stateStore = stateStore;
    this.memoryStore = memoryStore;
    this.promptManager = promptManager;
    this.llmClient = llmClient;
    this.mediaProcessor = mediaProcessor;
    this.eventBus = eventBus;
    this.chatRegistry = chatRegistry;
    this.settingsManager = settingsManager;

    this.sock = null;
    this.authState = null;
    this.startedAtMs = Date.now();
    this.botStartedAtSec = Math.floor(this.startedAtMs / 1000);
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this._startupRefreshTimer = null;
    this.isStopping = false;
    this._isLoggingOut = false;
    this._isReconnecting = false;
    this._hadSavedSessionOnStart = false;
    this._didStartupRefresh = false;
    this._sentStartupHelp = false;
    this._sendingStartupHelp = false;
    this._startupHelpTimer = null;
    this._learnedSelfChatJid = '';
    this._lastDecryptWarnMs = 0;
    this._warnedOwnerMismatch = false;

    this.connectionState = 'disconnected'; // disconnected | connecting | qr | connected
    this.currentQr = null;

    this.rateLimiter = new ChatRateLimiter(config.antiBan.maxRepliesPerMinute);
    this.sentTracker = new SentMessageTracker();
    this.processedIds = new Map();
    this.lidToPhoneCache = new Map();
    this.lidToUsernameCache = new Map();
    this.senderNameCache = new Map();
    this.ownIdentitySet = new Set();
    this._loadOwnIdentitySet();

    this.debouncer = new ChatDebouncer(config.antiBan.debounceMs, (chatId, batch) =>
      this._processBatchedChat(chatId, batch)
    );

    if (this.settingsManager) {
      this.settingsManager.on('change', () => this.applyLiveSettings());
    }
  }

  /**
   * Apply updated live settings without restarting the bot.
   */
  applyLiveSettings() {
    this.rateLimiter.maxRepliesPerMinute = Math.max(1, Number(this.config.antiBan?.maxRepliesPerMinute) || 6);
    this.debouncer.debounceMs = Math.max(0, Number(this.config.antiBan?.debounceMs) || 2800);
    if (this.llmClient) {
      this.llmClient._healthCache = null;
    }
    this.logger?.setLevel?.(this.config.logging?.level || 'info');
    this._emitStatus();
  }

  /**
   * Once connected, the logged-in account (sock.user.id) is the source of truth for the owner number.
   * config.ownerNumber is used only as a fallback before connection opens.
   */
  _getEffectiveOwnerNumber() {
    const sockId = this.sock?.user?.id || '';
    if (sockId && !isLidJid(sockId)) {
      const loggedIn = normalizePhone(sockId, this.config.defaultCountryCode);
      if (loggedIn) return loggedIn;
    }
    return this.config.ownerNumber || '';
  }

  _getLoggedInNumber() {
    const sockId = this.sock?.user?.id || '';
    if (sockId && !isLidJid(sockId)) {
      return normalizePhone(sockId, this.config.defaultCountryCode);
    }
    return '';
  }

  _getBotLid() {
    if (this.sock?.user?.lid) return this.sock.user.lid;
    if (isLidJid(this.sock?.user?.id)) return this.sock.user.id;
    if (this.authState?.creds?.me?.lid) return this.authState.creds.me.lid;
    if (isLidJid(this.authState?.creds?.me?.id)) return this.authState.creds.me.id;
    return '';
  }

  /**
   * Load persisted own identity IDs (bare user parts of own phone/LIDs) from data/own-ids.json and merge on startup.
   */
  _loadOwnIdentitySet() {
    if (this.config.ownerNumber) {
      const bareOwner = extractBareUserId(this.config.ownerNumber);
      if (bareOwner) this.ownIdentitySet.add(bareOwner);
    }
    try {
      if (!fs.existsSync(this.ownIdsPath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.ownIdsPath, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.ids) ? parsed.ids : [];
      for (const item of list) {
        if (typeof item === 'string' && item.trim().startsWith('@')) {
          const handle = normalizeUsername(item);
          if (handle) this.ownIdentitySet.add(handle);
          continue;
        }
        const bare = extractBareUserId(item);
        if (bare) this.ownIdentitySet.add(bare);
      }
    } catch {
      // Ignore corrupt/unreadable own-ids.json; will be rebuilt cleanly
    }
  }

  /**
   * Atomically persist ownIdentitySet to data/own-ids.json.
   */
  _saveOwnIdentitySet() {
    try {
      fs.mkdirSync(path.dirname(this.ownIdsPath), { recursive: true });
      const tmpPath = `${this.ownIdsPath}.tmp`;
      const payload = {
        ids: Array.from(this.ownIdentitySet),
        updatedAt: new Date().toISOString(),
      };
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.ownIdsPath);
    } catch (err) {
      this.logger?.warn?.(`Failed to persist own-ids.json: ${err.message}`);
    }
  }

  _addOwnId(rawId) {
    if (typeof rawId === 'string' && rawId.trim().startsWith('@')) {
      const handle = normalizeUsername(rawId);
      if (!handle || this.ownIdentitySet.has(handle)) return false;
      this.ownIdentitySet.add(handle);
      return true;
    }
    const bare = extractBareUserId(rawId);
    if (!bare || this.ownIdentitySet.has(bare)) return false;
    this.ownIdentitySet.add(bare);
    return true;
  }

  /**
   * Learn an own identity ID on the fly (e.g. from a fromMe group message's key.participant) and persist immediately.
   */
  _learnOwnIdentity(rawId) {
    if (!this._addOwnId(rawId)) return false;
    this._saveOwnIdentitySet();
    this.logger?.debug?.(`Learned own identity ID (${maskPhone(String(rawId))}).`);
    return true;
  }

  _clearOwnIdentitySet() {
    this.ownIdentitySet.clear();
    if (this.config.ownerNumber) {
      this._addOwnId(this.config.ownerNumber);
    }
    try {
      if (fs.existsSync(this.ownIdsPath)) {
        fs.unlinkSync(this.ownIdsPath);
      }
    } catch {
      // Non-fatal
    }
  }

  /**
   * Return masked (last 4 digits only) entries of the own identity set for logs and diagnostics.
   */
  _getMaskedOwnIds() {
    return Array.from(this.ownIdentitySet).map((id) => maskPhone(id));
  }

  /**
   * Recompute the own identity set from sock.user, authState.creds.me, effective owner number,
   * and (if available in Baileys) sock.signalRepository.lidMapping.getLIDForPN.
   */
  async _recomputeOwnIdentitySet({ persist = true } = {}) {
    let changed = false;

    const candidates = [
      this.sock?.user?.id,
      this.sock?.user?.lid,
      this.sock?.user?.username ? normalizeUsername(this.sock.user.username) : '',
      this.authState?.creds?.me?.id,
      this.authState?.creds?.me?.lid,
      this.authState?.creds?.me?.username ? normalizeUsername(this.authState.creds.me.username) : '',
      this._getEffectiveOwnerNumber(),
    ];

    for (const cand of candidates) {
      try {
        if (cand && this._addOwnId(cand)) {
          changed = true;
        }
      } catch {
        // Defensive
      }
    }

    const ownerNum = this._getEffectiveOwnerNumber();
    try {
      const lidMapping = this.sock?.signalRepository?.lidMapping;
      if (lidMapping && typeof lidMapping.getLIDForPN === 'function' && ownerNum) {
        const ownPnJid = `${ownerNum}@s.whatsapp.net`;
        let mappedLid = await lidMapping.getLIDForPN(ownPnJid);
        if (!mappedLid && this.sock?.user?.id && !isLidJid(this.sock.user.id) && this.sock.user.id !== ownPnJid) {
          mappedLid = await lidMapping.getLIDForPN(this.sock.user.id);
        }
        if (mappedLid) {
          if (this._addOwnId(mappedLid)) {
            changed = true;
          }
          const bareLid = extractBareUserId(mappedLid);
          if (bareLid) {
            this._cacheLidMapping(`${bareLid}@lid`, ownerNum);
          }
        }
      }
    } catch {
      // Defensive: getLIDForPN unavailable or failed
    }

    const botLid = this._getBotLid();
    if (botLid && ownerNum) {
      this._cacheLidMapping(botLid, ownerNum);
    }

    if (changed && persist) {
      this._saveOwnIdentitySet();
    }
    return changed;
  }

  getStatusSnapshot() {
    const loggedIn = this._getLoggedInNumber();
    return {
      connectionState: this.connectionState,
      loggedInNumber: loggedIn,
      loggedInMasked: loggedIn ? maskPhone(loggedIn) : '',
      hasQr: Boolean(this.currentQr),
      paused: this.stateStore.isPaused(),
      activeModel: this.stateStore.getActiveModel(),
      queuePending: this.llmClient.getPendingCount(),
      uptimeMs: Date.now() - this.startedAtMs,
      startedAtMs: this.startedAtMs,
    };
  }

  getCurrentQr() {
    return this.currentQr;
  }

  _emitStatus() {
    this.eventBus?.emitStatus(this.getStatusSnapshot());
  }

  _pushIgnored({ chatJid, chatName = '', preview = '', reason, reasonCode }) {
    this.eventBus?.pushFeed({
      type: 'ignored',
      chatJid,
      chatName,
      preview,
      reason,
      reasonCode,
      level: 'info',
    });
  }

  /**
   * Derive the owner's self-chat JID from the logged-in account so command replies NEVER leak to other chats.
   */
  _getOwnerSelfChatJid(commandOriginJid = '', isOriginSelfChat = false) {
    if (isOriginSelfChat && commandOriginJid) {
      this._learnedSelfChatJid = commandOriginJid;
      return commandOriginJid;
    }
    if (this._learnedSelfChatJid) {
      return this._learnedSelfChatJid;
    }
    const sockId = this.sock?.user?.id || '';
    if (sockId && !isLidJid(sockId)) {
      const norm = normalizePhone(sockId, this.config.defaultCountryCode);
      if (norm) return `${norm}@s.whatsapp.net`;
    }
    const botLid = this._getBotLid();
    if (botLid) {
      const cleanLid = normalizeLidKey(botLid);
      if (cleanLid) return cleanLid;
    }
    const fallback = this._getEffectiveOwnerNumber();
    return fallback ? `${fallback}@s.whatsapp.net` : null;
  }

  _getOwnerSelfChatCandidates() {
    const out = [];
    const add = (jid) => {
      if (jid && !out.includes(jid)) out.push(jid);
    };
    if (this._learnedSelfChatJid) add(this._learnedSelfChatJid);
    const sockId = this.sock?.user?.id || '';
    if (sockId && !isLidJid(sockId)) {
      const norm = normalizePhone(sockId, this.config.defaultCountryCode);
      if (norm) add(`${norm}@s.whatsapp.net`);
    }
    const botLid = this._getBotLid();
    if (botLid) {
      const cleanLid = normalizeLidKey(botLid);
      if (cleanLid) add(cleanLid);
    }
    const fallback = this._getEffectiveOwnerNumber();
    if (fallback) add(`${fallback}@s.whatsapp.net`);
    return out;
  }

  /**
   * Track processed incoming message IDs (bounded to 500 entries, 10 minute TTL) to prevent duplicates.
   */
  _isDuplicateIncomingId(messageId, nowMs = Date.now()) {
    if (!messageId) return false;
    for (const [id, ts] of this.processedIds.entries()) {
      if (nowMs - ts > PROCESSED_ID_TTL_MS) {
        this.processedIds.delete(id);
      }
    }
    if (this.processedIds.has(messageId)) {
      return true;
    }
    if (this.processedIds.size >= PROCESSED_ID_MAX) {
      const oldestKey = this.processedIds.keys().next().value;
      if (oldestKey !== undefined) {
        this.processedIds.delete(oldestKey);
      }
    }
    this.processedIds.set(messageId, nowMs);
    return false;
  }

  _cacheLidMapping(lid, phone) {
    const cleanLid = normalizeLidKey(lid);
    const cleanPhone = normalizePhone(phone, this.config.defaultCountryCode);
    if (cleanLid && cleanPhone) {
      this.lidToPhoneCache.set(cleanLid, cleanPhone);
    }
  }

  _cacheLidUsername(lid, rawUsername) {
    const cleanLid = normalizeLidKey(lid);
    const handle = normalizeUsername(rawUsername);
    if (cleanLid && handle) {
      this.lidToUsernameCache.set(cleanLid, handle);
    }
  }

  _getCachedUsername(jid, inlineUsername = '') {
    const inline = normalizeUsername(inlineUsername);
    if (inline) {
      if (isLidJid(jid)) this._cacheLidUsername(jid, inline);
      return inline;
    }
    const cleanLid = normalizeLidKey(jid);
    if (cleanLid && this.lidToUsernameCache.has(cleanLid)) {
      return this.lidToUsernameCache.get(cleanLid);
    }
    return '';
  }

  /**
   * Resolve a JID (including @lid) to a normalized phone number using:
   * 1. Direct PN JID (@s.whatsapp.net)
   * 2. Inline Baileys key fields (senderPn, participantPn, remoteJidAlt, participantAlt)
   * 3. In-memory LID-to-phone cache
   * 4. sock.signalRepository.lidMapping.getPNForLID (when available in the installed Baileys version)
   */
  async _resolveJidToPhone(jid, inlinePhone = '') {
    if (!jid || typeof jid !== 'string' || jid.endsWith('@g.us')) return '';

    const cc = this.config.defaultCountryCode;
    if (!isLidJid(jid)) {
      return normalizePhone(jid, cc);
    }

    const lidKey = normalizeLidKey(jid);
    if (inlinePhone) {
      const norm = normalizePhone(inlinePhone, cc);
      if (norm) {
        this._cacheLidMapping(lidKey, norm);
        return norm;
      }
    }

    if (lidKey && this.lidToPhoneCache.has(lidKey)) {
      return this.lidToPhoneCache.get(lidKey);
    }

    try {
      const lidMapping = this.sock?.signalRepository?.lidMapping;
      if (lidMapping && typeof lidMapping.getPNForLID === 'function') {
        const resolved = (await lidMapping.getPNForLID(jid)) || (lidKey ? await lidMapping.getPNForLID(lidKey) : null);
        if (resolved) {
          const norm = normalizePhone(String(resolved), cc);
          if (norm) {
            this._cacheLidMapping(lidKey, norm);
            return norm;
          }
        }
      }
    } catch {
      // Defensive: signalRepository.lidMapping lookup failed or unavailable
    }

    return '';
  }

  async start() {
    this.isStopping = false;
    fs.mkdirSync(this.authDir, { recursive: true });
    await this._connect();
  }

  async stop() {
    this.isStopping = true;
    this.debouncer.clearAll();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this._startupRefreshTimer) {
      clearTimeout(this._startupRefreshTimer);
      this._startupRefreshTimer = null;
    }
    if (this._startupHelpTimer) {
      clearTimeout(this._startupHelpTimer);
      this._startupHelpTimer = null;
    }
    try {
      this.sock?.end(undefined);
    } catch {
      // Ignore shutdown close error
    }
    this.sock = null;
    this.currentQr = null;
    this.connectionState = 'disconnected';
    this._emitStatus();
  }

  /**
   * Logout current WhatsApp session, wipe data/auth, and immediately reconnect to generate a fresh QR.
   */
  async logoutAndReconnect() {
    if (this._isLoggingOut) {
      return { ok: false, error: 'جاري تسجيل الخروج بالفعل، انتظر لحظة.' };
    }
    this._isLoggingOut = true;
    try {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (this._startupRefreshTimer) {
        clearTimeout(this._startupRefreshTimer);
        this._startupRefreshTimer = null;
      }
      if (this._startupHelpTimer) {
        clearTimeout(this._startupHelpTimer);
        this._startupHelpTimer = null;
      }
      this._didStartupRefresh = true;
      this._sentStartupHelp = false;
      this._sendingStartupHelp = false;
      this._learnedSelfChatJid = '';
      this.debouncer.clearAll();
      try {
        await this.sock?.logout();
      } catch {
        // Socket may already be closed
      }
      try {
        this.sock?.end(undefined);
      } catch {
        // Ignore close error
      }
      this.sock = null;
      this.authState = null;
      this.currentQr = null;
      this.connectionState = 'connecting';
      this._warnedOwnerMismatch = false;
      this.reconnectAttempts = 0;

      try {
        fs.rmSync(this.authDir, { recursive: true, force: true });
      } catch (err) {
        this.logger.error(`Failed to clear auth folder: ${err.message}`);
      }
      this._clearOwnIdentitySet();

      this.eventBus?.emitQr({ qr: null });
      this._emitStatus();
      this.eventBus?.pushFeed({
        type: 'system',
        preview: 'تم تسجيل الخروج من واتساب ومسح الجلسة — جاري تجهيز كود QR جديد...',
        level: 'info',
      });

      this._scheduleReconnect(1000);
      return { ok: true };
    } finally {
      this._isLoggingOut = false;
    }
  }

  /**
   * Reconnect the WhatsApp WebSocket cleanly WITHOUT logging out or deleting data/auth or data/own-ids.json.
   */
  async reconnectWithoutLogout({ silent = false } = {}) {
    if (this._isLoggingOut) {
      return { ok: false, error: 'جاري تسجيل الخروج حالياً، انتظر لحظة.' };
    }
    if (this._isReconnecting) {
      return { ok: false, error: 'جاري إعادة الاتصال بالفعل، انتظر لحظة.' };
    }
    this._isReconnecting = true;
    try {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (this._startupRefreshTimer) {
        clearTimeout(this._startupRefreshTimer);
        this._startupRefreshTimer = null;
      }
      this.debouncer.clearAll();
      try {
        this.sock?.end(undefined);
      } catch {
        // Ignore close error
      }
      this.sock = null;
      this.currentQr = null;
      this.connectionState = 'connecting';
      this.reconnectAttempts = 0;

      this.eventBus?.emitQr({ qr: null });
      this._emitStatus();
      if (!silent) {
        this.eventBus?.pushFeed({
          type: 'system',
          preview: 'جاري إعادة الاتصال بواتساب بدون مسح الجلسة (بدون QR)...',
          level: 'info',
        });
      }

      this._scheduleReconnect(800);
      return { ok: true };
    } finally {
      this._isReconnecting = false;
    }
  }

  _rememberSenderName(rawId, name) {
    const cleanName = typeof name === 'string' ? name.trim().slice(0, 60) : '';
    const bare = extractBareUserId(rawId);
    if (!cleanName || !bare) return;
    if (this.senderNameCache.size >= 500 && !this.senderNameCache.has(bare)) {
      const oldest = this.senderNameCache.keys().next().value;
      if (oldest !== undefined) this.senderNameCache.delete(oldest);
    }
    this.senderNameCache.set(bare, cleanName);
  }

  _formatMessageSummary(kind, text = '', meta = {}) {
    const cleanText = String(text || '').trim();
    if (kind === 'image') return cleanText ? `[صورة] ${cleanText}` : '[صورة]';
    if (kind === 'sticker') return meta?.isAnimated ? '[ستيكر متحرك]' : '[ستيكر]';
    if (kind === 'video') {
      const tag = meta?.isGif
        ? '[GIF]'
        : `[فيديو${meta?.durationSec ? ` ${Math.round(meta.durationSec)}ث` : ''}]`;
      return cleanText ? `${tag} ${cleanText}` : tag;
    }
    if (kind === 'audio') {
      const tag = `[فويس نوت${meta?.durationSec ? ` ${Math.round(meta.durationSec)}ث` : ''}]`;
      return cleanText ? `${tag} ${cleanText}` : tag;
    }
    if (kind === 'document') {
      const tag = `[ملف${meta?.fileName ? `: ${meta.fileName}` : ''}]`;
      return cleanText ? `${tag} ${cleanText}` : tag;
    }
    return cleanText;
  }

  _resolveQuotedAuthorName(chatJid, quoted) {
    if (!quoted) return '';
    const barePart = extractBareUserId(quoted.participant);
    if (barePart && this.ownIdentitySet.has(barePart)) {
      return 'أنت (المالك/البوت)';
    }
    if (quoted.stanzaId && this.sentTracker.has(quoted.stanzaId)) {
      return 'أنت (المالك/البوت)';
    }
    if (chatJid && chatJid.endsWith('@g.us') && quoted.stanzaId) {
      const cached = this.memoryStore.findGroupMessageById(chatJid, quoted.stanzaId);
      if (cached?.senderName) return cached.senderName;
    }
    if (barePart && this.senderNameCache.has(barePart)) {
      return this.senderNameCache.get(barePart);
    }
    if (quoted.participant) {
      return maskPhone(quoted.participant);
    }
    return 'شخص';
  }

  async _downloadRawMediaBuffer(innerMessage, remoteJid, messageId = '', participant = '') {
    if (!this.sock || !innerMessage) return null;
    const target = {
      key: {
        remoteJid,
        id: messageId || undefined,
        participant: participant || undefined,
      },
      message: innerMessage,
    };
    return downloadMediaMessage(
      target,
      'buffer',
      {},
      { logger: pino({ level: 'silent' }), reuploadRequest: this.sock.updateMediaMessage }
    );
  }

  async _prepareQuotedVisual(parsed, quotedAuthorName) {
    const quoted = parsed?.quoted;
    if (!quoted || !this.mediaProcessor) return null;
    if (quoted.kind !== 'image' && quoted.kind !== 'sticker' && quoted.kind !== 'video') {
      return null;
    }

    const maxVideoBytes = Math.max(5, Number(this.config.media?.maxVideoSizeMB) || 25) * 1024 * 1024;

    // 1. Try downloading the full quoted media when available & within size limits
    if (quoted.innerMessage && (quoted.kind !== 'video' || !quoted.fileLength || quoted.fileLength <= maxVideoBytes)) {
      try {
        const buf = await this._downloadRawMediaBuffer(
          quoted.innerMessage,
          parsed.remoteJid,
          quoted.stanzaId,
          quoted.participant
        );
        if (buf && buf.length > 0) {
          if (quoted.kind === 'image') {
            const url = await this.mediaProcessor.prepareImageDataUrl(buf, { maxDimOverride: 768 });
            if (url) return { url, label: `Quoted image from ${quotedAuthorName}` };
          } else if (quoted.kind === 'sticker') {
            const url = await this.mediaProcessor.prepareStickerDataUrl(buf);
            if (url) return { url, label: `Quoted sticker from ${quotedAuthorName}` };
          } else if (quoted.kind === 'video') {
            const frames = await this.mediaProcessor.extractVideoFrames(buf, {
              durationSec: quoted.durationSec,
              maxFrames: 1,
            });
            if (frames.length > 0) {
              const kindLbl = quoted.isGif ? 'GIF' : 'video';
              return { url: frames[0], label: `Quoted ${kindLbl} frame from ${quotedAuthorName}` };
            }
          }
        }
      } catch {
        // Fall through to embedded jpegThumbnail when quoted media is expired or unreachable
      }
    }

    // 2. Fallback to embedded jpegThumbnail inside contextInfo.quotedMessage
    if (quoted.jpegThumbnail) {
      const thumbUrl = await this.mediaProcessor.prepareThumbnailDataUrl(quoted.jpegThumbnail);
      if (thumbUrl) {
        return { url: thumbUrl, label: `Quoted ${quoted.kind} thumbnail from ${quotedAuthorName}` };
      }
    }
    return null;
  }

  /**
   * Build a quiet Pino logger for Baileys that suppresses raw noise while surfacing
   * Signal decryption / session errors (e.g. Bad MAC, SessionError) to the log and live feed.
   */
  _createBaileysLogger() {
    const stream = {
      write: (chunk) => {
        try {
          const text = typeof chunk === 'string' ? chunk : String(chunk || '');
          let combined = text;
          try {
            const obj = JSON.parse(text);
            combined = [obj.msg, obj.err?.message, obj.err?.name, obj.error].filter(Boolean).join(' ');
          } catch {
            // Non-JSON line
          }
          if (!/(failed to decrypt|bad mac|sessionerror|no session|invalid prekey|decrypt)/i.test(combined)) {
            return;
          }
          const now = Date.now();
          if (now - this._lastDecryptWarnMs < 30_000) return;
          this._lastDecryptWarnMs = now;
          this.logger?.warn?.(
            'Baileys reported a message decryption/session error (Bad MAC / SessionError). Try reconnecting or re-linking if messages stop arriving.',
            undefined,
            { skipFeed: true }
          );
          this.eventBus?.pushFeed({
            type: 'error',
            level: 'warn',
            preview:
              'تنبيه: فشل فك تشفير رسالة واردة من واتساب (جلسة معلّقة). جرّب «إعادة اتصال (بدون QR)»، ولو الرسايل لسه مش بتوصل اعمل تسجيل خروج وامسح QR جديد.',
            reasonCode: 'decrypt_error',
          });
        } catch {
          // Never throw from logger stream
        }
      },
    };
    try {
      return pino({ level: 'warn' }, stream);
    } catch {
      return pino({ level: 'silent' });
    }
  }

  /**
   * Fetch all participating WhatsApp groups from Baileys and sync into ChatRegistry.
   */
  async refreshGroups() {
    if (!this.sock || this.connectionState !== 'connected') {
      return { ok: false, error: 'واتساب غير متصل حالياً — اربط الحساب الأول.' };
    }
    try {
      const groups = await this.sock.groupFetchAllParticipating();
      const count = this.chatRegistry ? this.chatRegistry.syncParticipatingGroups(groups) : 0;
      return { ok: true, count };
    } catch (err) {
      this.logger.warn(`Failed to fetch groups: ${err.message}`);
      return { ok: false, error: `تعذر جلب الجروبات من واتساب: ${err.message}` };
    }
  }

  async _connect() {
    if (this.isStopping) return;

    this.connectionState = 'connecting';
    this._emitStatus();

    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    this.authState = state;
    if (!this._didStartupRefresh && state?.creds?.registered === true) {
      this._hadSavedSessionOnStart = true;
    }
    const { version } = await fetchLatestBaileysVersion();
    const baileysLogger = this._createBaileysLogger();

    const sock = makeWASocket({
      version,
      logger: baileysLogger,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, baileysLogger),
      },
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
    });

    this.sock = sock;
    await this._recomputeOwnIdentitySet().catch(() => {});

    sock.ev.on('creds.update', async () => {
      try {
        await saveCreds();
      } catch (err) {
        this.logger.error(`Failed to save WhatsApp creds: ${err.message}`);
      }
      await this._recomputeOwnIdentitySet().catch(() => {});
    });

    // Opportunistically cache LID <-> phone mappings and contact names delivered via contacts sync events
    const ingestContacts = (contacts) => {
      if (!Array.isArray(contacts)) return;
      for (const c of contacts) {
        if (!c || typeof c !== 'object') continue;
        if (isLidJid(c.lid) && c.id && !isLidJid(c.id)) {
          this._cacheLidMapping(c.lid, c.id);
        } else if (isLidJid(c.id) && c.phoneNumber) {
          this._cacheLidMapping(c.id, c.phoneNumber);
        }
        const handle = normalizeUsername(c.username || '');
        if (handle) {
          if (isLidJid(c.lid)) this._cacheLidUsername(c.lid, handle);
          if (isLidJid(c.id)) this._cacheLidUsername(c.id, handle);
        }
        const label = c.notify || c.name || handle || '';
        if (label) {
          if (c.id) this._rememberSenderName(c.id, label);
          if (c.lid) this._rememberSenderName(c.lid, label);
          if (c.phoneNumber) this._rememberSenderName(c.phoneNumber, label);
        }
      }
    };
    sock.ev.on('contacts.upsert', ingestContacts);
    sock.ev.on('contacts.update', ingestContacts);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.currentQr = qr;
        this.connectionState = 'qr';
        this.logger.info('Scan this QR code with WhatsApp (Linked Devices -> Link a Device) or from the web dashboard:');
        qrcode.generate(qr, { small: true });
        this.eventBus?.emitQr({ qr });
        this._emitStatus();
      }

      if (connection === 'open') {
        this.reconnectAttempts = 0;
        this.currentQr = null;
        this.connectionState = 'connected';
        await this._recomputeOwnIdentitySet();
        const ownerNum = this._getEffectiveOwnerNumber();

        if (
          !this._warnedOwnerMismatch &&
          this.config.ownerNumber &&
          ownerNum &&
          this.config.ownerNumber !== ownerNum
        ) {
          this._warnedOwnerMismatch = true;
          this.logger.warn(
            `Configured ownerNumber (${maskPhone(this.config.ownerNumber)}) differs from logged-in account (${maskPhone(ownerNum)}). Using logged-in account.`
          );
        }

        const maskedOwnIds = this._getMaskedOwnIds();
        this.logger.info(`WhatsApp connected as ${maskPhone(ownerNum)}. Ready to listen.`);
        this.logger.info(
          `Own identity set (${maskedOwnIds.length}): [${maskedOwnIds.join(', ') || 'none'}]`
        );
        this.eventBus?.emitQr({ qr: null });
        this._emitStatus();
        this.eventBus?.pushFeed({
          type: 'system',
          preview: `تم الاتصال بواتساب بنجاح (${maskPhone(ownerNum)}).`,
          level: 'info',
        });

        // Automatic one-time gentle socket refresh on cold start when resuming a saved session
        // (avoids Baileys silent stale socket where connection opens but live messages don't fire until reconnect)
        if (this._hadSavedSessionOnStart && !this._didStartupRefresh) {
          this._didStartupRefresh = true;
          this.logger.info('Resumed saved WhatsApp session — performing one-time startup connection refresh...');
          this._emitStatus();
          if (this._startupRefreshTimer) clearTimeout(this._startupRefreshTimer);
          this._startupRefreshTimer = setTimeout(() => {
            this._startupRefreshTimer = null;
            if (!this.isStopping && !this._isLoggingOut) {
              this.reconnectWithoutLogout({ silent: true }).catch((err) => {
                this.logger.warn(`Startup connection refresh failed: ${err.message}`);
              });
            }
          }, 2000);
          this._startupRefreshTimer.unref?.();
          return;
        }

        // Populate groups list in the background after connect
        this.refreshGroups().catch(() => {});

        // Send owner commands guide once per session to the owner's "You" self-chat
        // Wait briefly so Signal encryption sessions stabilize after connection === 'open'
        if (!this._sentStartupHelp && this.config.commands?.sendHelpOnConnect !== false) {
          if (this._startupHelpTimer) clearTimeout(this._startupHelpTimer);
          const delayMs = Number.isFinite(Number(this._startupHelpDelayMs)) ? Number(this._startupHelpDelayMs) : 2500;
          this._startupHelpTimer = setTimeout(() => {
            this._startupHelpTimer = null;
            if (!this.isStopping && !this._isLoggingOut && this.connectionState === 'connected') {
              this.sendHelpToSelfChat({ force: false }).catch((err) => {
                this.logger.warn(`Failed to send startup commands guide to self-chat: ${err.message}`);
              });
            }
          }, Math.max(0, delayMs));
          this._startupHelpTimer.unref?.();
        }
      }

      if (connection === 'close') {
        if (this.isStopping || this._isLoggingOut || this._isReconnecting) return;
        if (this.sock && this.sock !== sock) return;
        this.currentQr = null;
        this.connectionState = 'disconnected';
        this.eventBus?.emitQr({ qr: null });
        this._emitStatus();

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;

        if (loggedOut) {
          this.logger.warn('WhatsApp session logged out. Clearing saved auth and requesting a new QR code...');
          try {
            fs.rmSync(this.authDir, { recursive: true, force: true });
          } catch (err) {
            this.logger.error(`Failed to clear auth folder: ${err.message}`);
          }
          this._clearOwnIdentitySet();
          this.reconnectAttempts = 0;
          this._scheduleReconnect(2000);
        } else {
          this.reconnectAttempts += 1;
          const backoffMs = Math.min(30_000, 2000 * Math.pow(1.6, this.reconnectAttempts - 1));
          this.logger.warn(
            `WhatsApp disconnected (code ${statusCode ?? 'unknown'}). Reconnecting in ${Math.round(backoffMs / 1000)}s...`
          );
          this._scheduleReconnect(backoffMs);
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      // Only handle real-time incoming messages; ignore offline history sync batches
      if (type !== 'notify' || !Array.isArray(messages)) return;

      for (const rawMsg of messages) {
        try {
          await this._handleRawMessage(rawMsg);
        } catch (err) {
          this.logger.error(`Error handling message: ${err.message}`);
        }
      }
    });
  }

  _scheduleReconnect(delayMs) {
    if (this.isStopping) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this._connect().catch((err) => {
        this.logger.error(`Reconnect failed: ${err.message}`);
        this._scheduleReconnect(10_000);
      });
    }, delayMs);
  }

  async _sendText(jid, text, quotedRaw = null) {
    if (!this.sock || !text) return null;
    const options = quotedRaw ? { quoted: quotedRaw } : undefined;
    const sent = await this.sock.sendMessage(jid, { text }, options);
    if (sent?.key?.id) {
      this.sentTracker.add(sent.key.id);
    }
    return sent;
  }

  async _sendReaction(jid, targetKey, emoji) {
    if (!this.sock || !jid || !targetKey || !emoji) return false;
    try {
      const sent = await this.sock.sendMessage(jid, {
        react: { text: emoji, key: targetKey },
      });
      if (sent?.key?.id) {
        this.sentTracker.add(sent.key.id);
      }
      return true;
    } catch (err) {
      this.logger.warn(`Failed to send emoji reaction in ${maskPhone(jid)}: ${err.message}`);
      return false;
    }
  }

  async sendHelpToSelfChat({ force = false } = {}) {
    if (!force && this._sentStartupHelp) return { ok: true, skipped: true };
    if (!force && this.config.commands?.sendHelpOnConnect === false) return { ok: true, skipped: true };
    if (this._sendingStartupHelp) return { ok: false, error: 'جاري إرسال قائمة الأوامر بالفعل...' };
    if (!this.sock || this.connectionState !== 'connected') {
      return { ok: false, error: 'واتساب غير متصل حالياً.' };
    }

    const candidates = this._getOwnerSelfChatCandidates();
    if (candidates.length === 0) {
      return { ok: false, error: 'تعذر تحديد شاتك الخاص (You) — تأكد من اكتمال الاتصال.' };
    }

    this._sendingStartupHelp = true;
    try {
      const prefix = this.config.commands?.prefix || '/';
      let lmOnline = null;
      try {
        const health = await this.llmClient.checkHealth({ useCache: true });
        lmOnline = Boolean(health?.online);
      } catch {
        lmOnline = null;
      }
      const welcomeText = buildWelcomeConnectMessage(prefix, {
        activeModel: this.stateStore.getActiveModel(),
        lmOnline,
        privateMode: this.config.chats?.privateMode || 'whitelist',
        paused: this.stateStore.isPaused(),
      });

      let lastErr = null;
      const maxRounds = force ? 1 : 2;
      for (let round = 0; round < maxRounds; round++) {
        if (round > 0) {
          await sleep(2500);
          if (this.isStopping || !this.sock || this.connectionState !== 'connected') break;
        }
        for (const targetJid of candidates) {
          try {
            await this._sendText(targetJid, welcomeText);
            this._sentStartupHelp = true;
            this._learnedSelfChatJid = targetJid;
            this.logger.info(`Sent startup owner commands guide to self-chat (${maskPhone(targetJid)}).`);
            this.eventBus?.pushFeed({
              type: 'system',
              preview: `تم إرسال قائمة الأوامر التلقائية إلى شاتك الخاص (You) (${maskPhone(targetJid)}).`,
              level: 'info',
            });
            return { ok: true, target: maskPhone(targetJid) };
          } catch (err) {
            lastErr = err;
            this.logger.warn(`Could not send startup commands to ${maskPhone(targetJid)}: ${err.message}`);
          }
        }
      }

      const reason = lastErr?.message || 'unknown error';
      this.eventBus?.pushFeed({
        type: 'error',
        level: 'warn',
        preview: `تعذر إرسال رسالة الأوامر لشاتك الخاص (You): ${reason}. ابعت /help في شات You أو اضغط زر الإرسال في لوحة التحكم.`,
        reasonCode: 'startup_help_failed',
      });
      return { ok: false, error: `تعذر إرسال الرسالة: ${reason}` };
    } finally {
      this._sendingStartupHelp = false;
    }
  }

  async _sendStartupHelpIfNeeded() {
    const res = await this.sendHelpToSelfChat({ force: false });
    return Boolean(res.ok && !res.skipped);
  }

  async _handleRawMessage(rawMsg) {
    // Learn own identity on the fly whenever a fromMe message arrives in a group with key.participant
    if (
      rawMsg?.key?.fromMe &&
      typeof rawMsg.key.remoteJid === 'string' &&
      rawMsg.key.remoteJid.endsWith('@g.us')
    ) {
      if (rawMsg.key.participant) {
        this._learnOwnIdentity(rawMsg.key.participant);
      }
      if (rawMsg.key.participantLid) {
        this._learnOwnIdentity(rawMsg.key.participantLid);
      }
    }

    const parsed = extractIncomingMessage(rawMsg);
    if (!parsed) return;

    const previewLabel =
      parsed.text ||
      (parsed.kind === 'image' ? '[صورة]' : parsed.kind === 'audio' ? '[فويس نوت]' : `[${parsed.kind}]`);

    // Never process messages sent by this bot itself (prevents reply & command loops)
    if (this.sentTracker.has(parsed.id)) return;

    // Skip duplicate incoming message IDs (bounded 500 entries, 10 min TTL)
    if (this._isDuplicateIncomingId(parsed.id)) {
      if (!parsed.fromMe) {
        this._pushIgnored({
          chatJid: parsed.remoteJid,
          chatName: parsed.pushName,
          preview: previewLabel,
          reason: 'رسالة مكررة (Duplicate ID)',
          reasonCode: 'duplicate',
        });
      }
      return;
    }

    // Ignore old backlog messages received while offline
    if (
      isMessageTooOld({
        messageTimestampSec: parsed.timestampSec,
        botStartedAtSec: this.botStartedAtSec,
        maxMessageAgeSeconds: this.config.antiBan.maxMessageAgeSeconds,
      })
    ) {
      this.logger.debug(`Skipped old message in ${maskPhone(parsed.remoteJid)}`);
      if (!parsed.fromMe) {
        this._pushIgnored({
          chatJid: parsed.remoteJid,
          chatName: parsed.pushName,
          preview: previewLabel,
          reason: 'رسالة قديمة قبل تشغيل البوت',
          reasonCode: 'too_old',
        });
      }
      return;
    }

    // Cache any inline LID <-> phone pair attached to the message key
    const inlinePair = extractInlineLidPhonePair(parsed, this.config.defaultCountryCode);
    if (inlinePair.lid && inlinePair.phone) {
      this._cacheLidMapping(inlinePair.lid, inlinePair.phone);
    }

    const ownerNumber = this._getEffectiveOwnerNumber();
    const botLid = this._getBotLid();
    const prefix = this.config.commands.prefix || '/';

    // Resolve remote chat phone if private chat arrived as @lid
    const resolvedRemotePhone = !parsed.isGroup
      ? await this._resolveJidToPhone(parsed.remoteJid, inlinePair.phone)
      : '';

    // Owner messages (fromMe === true): handle commands OR trigger manual takeover pause
    if (parsed.fromMe) {
      const inSelfChat = isOwnerSelfChat({
        remoteJid: parsed.remoteJid,
        ownerNumber,
        botLid,
        ownIdentitySet: this.ownIdentitySet,
        resolvedRemotePhone,
        defaultCountryCode: this.config.defaultCountryCode,
      });

      const allowedHere = inSelfChat || Boolean(this.config.commands.allowInAnyChat);
      if (allowedHere && parsed.kind === 'text' && parsed.text.startsWith(prefix)) {
        const reply = await executeOwnerCommand({
          text: parsed.text,
          stateStore: this.stateStore,
          memoryStore: this.memoryStore,
          llmClient: this.llmClient,
          config: this.config,
          startedAtMs: this.startedAtMs,
          settingsManager: this.settingsManager,
          chatRegistry: this.chatRegistry,
          promptManager: this.promptManager,
          bot: this,
          eventBus: this.eventBus,
        });
        if (reply) {
          this.logger.info(`CMD <- owner: "${parsed.text}"`);
          this.eventBus?.pushFeed({
            type: 'command',
            chatJid: parsed.remoteJid,
            chatName: 'أنت',
            preview: parsed.text,
            level: 'info',
          });
          this._emitStatus();
          const targetSelfJid = this._getOwnerSelfChatJid(parsed.remoteJid, inSelfChat);
          if (targetSelfJid) {
            await this._sendText(targetSelfJid, reply);
          }
          return;
        }
      }

      // Record owner's manual group messages in rolling group context so AI stays aware of what the owner said
      if (parsed.isGroup && !inSelfChat) {
        const ownerSummary = this._formatMessageSummary(parsed.kind, parsed.text, parsed.mediaMeta);
        if (ownerSummary) {
          const replyToName = parsed.quoted ? this._resolveQuotedAuthorName(parsed.remoteJid, parsed.quoted) : '';
          const replyToPreview = parsed.quoted
            ? this._formatMessageSummary(parsed.quoted.kind, parsed.quoted.text, parsed.quoted)
            : '';
          this.memoryStore.recordGroupMessage(parsed.remoteJid, {
            messageId: parsed.id,
            senderName: 'Me',
            senderJid: ownerNumberJid(ownerNumber),
            senderKey: ownerNumber || 'me',
            kind: parsed.kind,
            isFromOwner: true,
            replyToName,
            replyToPreview,
            text: ownerSummary,
          });
        }
      }

      // Manual takeover: owner typed a non-command message manually from their phone in a non-self chat
      if (!inSelfChat) {
        const pauseMinutes = this.stateStore.getTakeoverMinutes();
        if (pauseMinutes > 0) {
          const remoteUsername = !parsed.isGroup ? this._getCachedUsername(parsed.remoteJid, '') : '';
          const remoteLidKey = !parsed.isGroup && isLidJid(parsed.remoteJid) ? normalizeLidKey(parsed.remoteJid) : '';
          const takeoverKey = parsed.isGroup
            ? parsed.remoteJid
            : (resolvedRemotePhone || remoteUsername || (remoteLidKey && this.stateStore.isWhitelisted(remoteLidKey) ? remoteLidKey : ''));
          if (takeoverKey) {
            this.stateStore.setTakeoverPause(takeoverKey, pauseMinutes);
            this.logger.info(
              `Manual takeover detected in ${maskPhone(takeoverKey)}; pausing auto-replies for ${pauseMinutes}m.`
            );
            this.eventBus?.pushFeed({
              type: 'system',
              chatJid: parsed.remoteJid,
              preview: `ردك اليدوي أوقف البوت مؤقتاً في الشات لمدة ${pauseMinutes} دقيقة.`,
              level: 'info',
            });
            this.eventBus?.emitChatsChanged();
          } else {
            this.logger.debug(`Unresolved LID for manual takeover in ${maskPhone(parsed.remoteJid)}; skipping takeover pause.`);
          }
        }
      }
      return;
    }

    // Resolve sender phone & optional WhatsApp @username (best-effort for groups; private chats support phone, @username, or whitelisted @lid)
    const senderPhone = parsed.isGroup
      ? await this._resolveJidToPhone(parsed.senderJid, inlinePair.phone)
      : resolvedRemotePhone;
    const senderLid = isLidJid(parsed.senderJid) ? normalizeLidKey(parsed.senderJid) : '';
    const senderUsername = this._getCachedUsername(parsed.senderJid, parsed.senderUsername);
    const privateCandidateIds = !parsed.isGroup
      ? [senderPhone, senderUsername, senderLid].filter(Boolean)
      : [];
    const privateContactKey = !parsed.isGroup
      ? (senderPhone || senderUsername || senderLid)
      : '';

    // In groups, fall back to @username or participant LID when phone cannot be resolved
    const senderKey = parsed.isGroup
      ? (senderPhone || senderUsername || senderLid || parsed.senderJid)
      : privateContactKey;

    // Cache sender pushName (or @username) so future quoted replies can show real names instead of masked IDs
    const cacheableName = parsed.pushName || senderUsername;
    if (cacheableName) {
      if (parsed.senderJid) this._rememberSenderName(parsed.senderJid, cacheableName);
      if (senderPhone) this._rememberSenderName(senderPhone, cacheableName);
      if (senderKey) this._rememberSenderName(senderKey, cacheableName);
    }

    // Track group in registry and rolling buffer so group context captures EVERY message (including media & replies)
    if (parsed.isGroup) {
      this.chatRegistry?.touchGroup(parsed.remoteJid, { timestamp: Date.now() });
      const summaryPreview = this._formatMessageSummary(parsed.kind, parsed.text, parsed.mediaMeta);
      if (summaryPreview) {
        const replyToName = parsed.quoted ? this._resolveQuotedAuthorName(parsed.remoteJid, parsed.quoted) : '';
        const replyToPreview = parsed.quoted
          ? this._formatMessageSummary(parsed.quoted.kind, parsed.quoted.text, parsed.quoted)
          : '';
        this.memoryStore.recordGroupMessage(parsed.remoteJid, {
          messageId: parsed.id,
          senderName: parsed.pushName || senderUsername || maskPhone(senderKey),
          senderJid: senderKey,
          senderKey,
          kind: parsed.kind,
          isFromOwner: false,
          replyToName,
          replyToPreview,
          text: summaryPreview,
        });
      }
    }

    // Track private contact in dashboard registry (supports phone, @username, and username-only @lid contacts)
    if (!parsed.isGroup && privateContactKey) {
      this.chatRegistry?.touchPrivateContact(privateContactKey, {
        name: parsed.pushName || senderUsername,
        username: senderUsername,
        lid: senderLid,
        preview: previewLabel,
        timestamp: Date.now(),
      });
    }

    // Global pause check
    if (this.stateStore.isPaused()) {
      this._pushIgnored({
        chatJid: parsed.remoteJid,
        chatName: parsed.pushName || senderUsername,
        preview: previewLabel,
        reason: 'البوت متوقف بالكامل',
        reasonCode: 'paused_global',
      });
      return;
    }

    const privateMode = this.config.chats?.privateMode || 'whitelist';
    const isPrivateWhitelisted = !parsed.isGroup && privateCandidateIds.some((id) => this.stateStore.isWhitelisted(id));
    const isPrivateExplicitlyDisabled = !parsed.isGroup && privateCandidateIds.some((id) => this.chatRegistry?.isContactExplicitlyDisabled(id));

    if (!parsed.isGroup && isLidJid(parsed.remoteJid) && !senderPhone && !senderUsername && !isPrivateWhitelisted) {
      this.logger.debug(`Unresolved LID in private chat ${maskPhone(parsed.remoteJid)}; ignoring message.`);
      this._pushIgnored({
        chatJid: parsed.remoteJid,
        chatName: parsed.pushName,
        preview: previewLabel,
        reason: 'تعذر فك رقم LID للشات (تقدر تفعّله من قائمة الشاتات في لوحة التحكم أو بإضافة @username)',
        reasonCode: 'unresolved_lid',
      });
      return;
    }

    // Per-contact permanent pause and manual takeover pause checks
    const chatPauseKey = parsed.isGroup ? parsed.remoteJid : privateContactKey;
    const pauseIdsToCheck = parsed.isGroup
      ? [senderPhone, senderUsername].filter(Boolean)
      : privateCandidateIds;
    if (pauseIdsToCheck.some((id) => this.stateStore.isContactPaused(id))) {
      this._pushIgnored({
        chatJid: parsed.remoteJid,
        chatName: parsed.pushName || senderUsername,
        preview: previewLabel,
        reason: 'الشات موقوف مؤقتاً من الإعدادات',
        reasonCode: 'paused_contact',
      });
      return;
    }
    const takeoverIdsToCheck = parsed.isGroup ? [parsed.remoteJid] : privateCandidateIds;
    if (takeoverIdsToCheck.some((id) => this.stateStore.isTakeoverPaused(id))) {
      this._pushIgnored({
        chatJid: parsed.remoteJid,
        chatName: parsed.pushName || senderUsername,
        preview: previewLabel,
        reason: 'إيقاف تلقائي بسبب ردك اليدوي (Takeover)',
        reasonCode: 'takeover_pause',
      });
      return;
    }

    // Routing gate: Private chats vs Group chats
    if (!parsed.isGroup) {
      if (privateMode === 'off') {
        this._pushIgnored({
          chatJid: parsed.remoteJid,
          chatName: parsed.pushName || senderUsername,
          preview: previewLabel,
          reason: 'الرد على الشاتات الخاصة معطّل',
          reasonCode: 'private_off',
        });
        return;
      }
      if (privateMode === 'whitelist' && !isPrivateWhitelisted) {
        this._pushIgnored({
          chatJid: parsed.remoteJid,
          chatName: parsed.pushName || senderUsername,
          preview: previewLabel,
          reason: 'الرقم/المستخدم غير مفعّل في القائمة المسموحة',
          reasonCode: 'not_whitelisted',
        });
        return;
      }
      if (privateMode === 'everyone' && isPrivateExplicitlyDisabled) {
        this._pushIgnored({
          chatJid: parsed.remoteJid,
          chatName: parsed.pushName || senderUsername,
          preview: previewLabel,
          reason: 'الشات معطّل من لوحة التحكم',
          reasonCode: 'contact_disabled',
        });
        return;
      }
    } else {
      if (!this.config.groups.enabled) {
        this._pushIgnored({
          chatJid: parsed.remoteJid,
          chatName: parsed.pushName,
          preview: previewLabel,
          reason: 'الجروبات معطّلة من الإعدادات',
          reasonCode: 'group_off',
        });
        return;
      }

      // Per-group mode from ChatRegistry (defaults to 'off'; legacy groupWhitelist migrated to 'mention')
      const groupMode = this.chatRegistry
        ? this.chatRegistry.getGroupMode(parsed.remoteJid)
        : (this.config.groupWhitelist.length === 0 || this.config.groupWhitelist.includes(parsed.remoteJid) ? 'mention' : 'off');

      if (groupMode === 'off') {
        this._pushIgnored({
          chatJid: parsed.remoteJid,
          chatName: parsed.pushName,
          preview: previewLabel,
          reason: 'الجروب معطّل (فعّله من تبويب الشاتات والجروبات)',
          reasonCode: 'group_off',
        });
        return;
      }

      if (groupMode === 'mention') {
        const triggered = isBotMentionedOrReplied({
          contextInfo: parsed.contextInfo,
          text: parsed.text,
          ownIdentitySet: this.ownIdentitySet,
          ownerNumber,
          botLid,
          sentMessageTracker: this.sentTracker,
          defaultCountryCode: this.config.defaultCountryCode,
        });
        if (!triggered) {
          this._pushIgnored({
            chatJid: parsed.remoteJid,
            chatName: parsed.pushName,
            preview: previewLabel,
            reason: 'لم يتم عمل منشن أو رد على البوت في الجروب',
            reasonCode: 'not_mentioned',
          });

          const rawMentions = Array.isArray(parsed.contextInfo?.mentionedJid) ? parsed.contextInfo.mentionedJid : [];
          const textTokens = extractAtDigitTokens(parsed.text);
          const handleTokens = extractAtUsernameTokens(parsed.text);
          if (rawMentions.length > 0 || textTokens.length > 0 || handleTokens.length > 0) {
            const maskedMentions = rawMentions.map((j) => maskPhone(extractBareUserId(j) || String(j)));
            const maskedTokens = [...textTokens.map((t) => maskPhone(t)), ...handleTokens];
            const maskedOwn = this._getMaskedOwnIds();
            const debugDetail = `mentioned=[${maskedMentions.join(', ') || 'none'}] textTokens=[${maskedTokens.join(', ') || 'none'}] ownIds=[${maskedOwn.join(', ') || 'none'}]`;
            this._pushIgnored({
              chatJid: parsed.remoteJid,
              chatName: parsed.pushName,
              preview: previewLabel,
              reason: `not_mentioned_debug | ${debugDetail}`,
              reasonCode: 'not_mentioned_debug',
            });
          }
          return;
        }
      }
    }

    // Ignore obvious automated messages from other bots
    if (parsed.kind === 'text' && isLikelyAutomatedMessage(parsed.text)) {
      this.logger.debug(`Ignored likely automated message from ${maskPhone(parsed.senderJid)}`);
      this._pushIgnored({
        chatJid: parsed.remoteJid,
        chatName: parsed.pushName,
        preview: previewLabel,
        reason: 'رسالة آلية من بوت آخر',
        reasonCode: 'automated_bot',
      });
      return;
    }

    // Handle unsupported document files without text/caption
    if (parsed.kind === 'document' && !parsed.text) {
      if (this.config.media.unsupportedMediaMode === 'reply' && this.config.media.unsupportedMediaReply) {
        if (!this.rateLimiter.canReply(parsed.remoteJid)) {
          this._pushIgnored({
            chatJid: parsed.remoteJid,
            chatName: parsed.pushName,
            preview: previewLabel,
            reason: 'تجاوز الحد الأقصى للردود في الدقيقة',
            reasonCode: 'rate_limit',
          });
          return;
        }
        this.rateLimiter.recordReply(parsed.remoteJid);
        await sleep(computeTypingDelayMs(this.config.media.unsupportedMediaReply, 1200, 2600));
        await this._sendText(parsed.remoteJid, this.config.media.unsupportedMediaReply, parsed.isGroup ? parsed.raw : null);
        this.logger.chatOut(parsed.remoteJid, this.config.media.unsupportedMediaReply);
        this.eventBus?.pushFeed({
          type: 'reply',
          chatJid: parsed.remoteJid,
          preview: this.config.media.unsupportedMediaReply,
        });
      } else {
        this._pushIgnored({
          chatJid: parsed.remoteJid,
          chatName: parsed.pushName,
          preview: previewLabel,
          reason: 'ملف غير مدعوم بدون نص',
          reasonCode: 'unsupported_media',
        });
      }
      return;
    }

    // Download & prepare incoming visual media (image / sticker / video frames) or transcribe voice note
    const displaySender = parsed.pushName || maskPhone(senderKey);
    let textContent = parsed.text;
    const attachments = [];

    // Prepare quoted message context (+ quoted image/sticker/video frame if the user replied to media)
    let quotedContext = null;
    if (parsed.quoted) {
      const qAuthor = this._resolveQuotedAuthorName(parsed.remoteJid, parsed.quoted);
      const quotedVisual = await this._prepareQuotedVisual(parsed, qAuthor);
      if (quotedVisual) {
        attachments.push(quotedVisual);
      }
      quotedContext = {
        senderName: qAuthor,
        kind: parsed.quoted.kind,
        text: parsed.quoted.text,
        fileName: parsed.quoted.fileName,
        durationSec: parsed.quoted.durationSec,
        isGif: parsed.quoted.isGif,
        hasVisual: Boolean(quotedVisual),
      };
    }

    if (parsed.kind === 'image') {
      let preparedUrl = null;
      try {
        const mediaTarget = parsed.innerMessage
          ? { ...parsed.raw, message: parsed.innerMessage }
          : parsed.raw;
        const buffer = await downloadMediaMessage(
          mediaTarget,
          'buffer',
          {},
          { logger: pino({ level: 'silent' }), reuploadRequest: this.sock.updateMediaMessage }
        );
        if (buffer) {
          preparedUrl = await this.mediaProcessor.prepareImageDataUrl(buffer);
        }
      } catch (err) {
        this.logger.warn(`Failed to download image from ${maskPhone(parsed.senderJid)}: ${err.message}`);
      }
      if (!preparedUrl && parsed.mediaMeta?.jpegThumbnail) {
        preparedUrl = await this.mediaProcessor.prepareThumbnailDataUrl(parsed.mediaMeta.jpegThumbnail);
      }
      if (preparedUrl) {
        attachments.push({ url: preparedUrl, label: `Image sent by ${displaySender}` });
      }
      if (!textContent) {
        textContent = '[Sent an image]';
      }
    } else if (parsed.kind === 'sticker') {
      let stickerUrl = null;
      try {
        const mediaTarget = parsed.innerMessage
          ? { ...parsed.raw, message: parsed.innerMessage }
          : parsed.raw;
        const buffer = await downloadMediaMessage(
          mediaTarget,
          'buffer',
          {},
          { logger: pino({ level: 'silent' }), reuploadRequest: this.sock.updateMediaMessage }
        );
        if (buffer) {
          stickerUrl = await this.mediaProcessor.prepareStickerDataUrl(buffer);
        }
      } catch (err) {
        this.logger.warn(`Failed to download sticker from ${maskPhone(parsed.senderJid)}: ${err.message}`);
      }
      if (!stickerUrl && parsed.mediaMeta?.jpegThumbnail) {
        stickerUrl = await this.mediaProcessor.prepareThumbnailDataUrl(parsed.mediaMeta.jpegThumbnail);
      }
      if (!stickerUrl && !textContent) {
        return;
      }
      if (stickerUrl) {
        const stLbl = parsed.mediaMeta?.isAnimated ? 'Animated sticker (first frame)' : 'Sticker';
        attachments.push({ url: stickerUrl, label: `${stLbl} sent by ${displaySender}` });
      }
      if (!textContent) {
        textContent = parsed.mediaMeta?.isAnimated ? '[Sent an animated sticker]' : '[Sent a sticker]';
      }
    } else if (parsed.kind === 'video') {
      const maxVideoBytes = Math.max(5, Number(this.config.media?.maxVideoSizeMB) || 25) * 1024 * 1024;
      const isGif = Boolean(parsed.mediaMeta?.isGif);
      const durationSec = Number(parsed.mediaMeta?.durationSec) || 0;
      const kindLbl = isGif ? 'GIF' : 'Video';
      let frames = [];

      if (!parsed.mediaMeta?.fileLength || parsed.mediaMeta.fileLength <= maxVideoBytes) {
        try {
          const mediaTarget = parsed.innerMessage
            ? { ...parsed.raw, message: parsed.innerMessage }
            : parsed.raw;
          const buffer = await downloadMediaMessage(
            mediaTarget,
            'buffer',
            {},
            { logger: pino({ level: 'silent' }), reuploadRequest: this.sock.updateMediaMessage }
          );
          if (buffer && buffer.length > 0) {
            frames = await this.mediaProcessor.extractVideoFrames(buffer, { durationSec });
          }
        } catch (err) {
          this.logger.warn(`Failed to download/extract video from ${maskPhone(parsed.senderJid)}: ${err.message}`);
        }
      }

      if (frames.length > 0) {
        frames.forEach((url, idx) => {
          attachments.push({
            url,
            label: `${kindLbl} frame ${idx + 1}/${frames.length} sent by ${displaySender}`,
          });
        });
      } else if (parsed.mediaMeta?.jpegThumbnail) {
        const thumbUrl = await this.mediaProcessor.prepareThumbnailDataUrl(parsed.mediaMeta.jpegThumbnail);
        if (thumbUrl) {
          attachments.push({ url: thumbUrl, label: `${kindLbl} preview thumbnail sent by ${displaySender}` });
        }
      }

      if (!textContent) {
        textContent = isGif
          ? '[Sent a GIF]'
          : `[Sent a video${durationSec ? ` (${Math.round(durationSec)}s)` : ''}]`;
      } else {
        const tag = isGif ? '[GIF]' : `[Video${durationSec ? ` ${Math.round(durationSec)}s` : ''}]`;
        textContent = `${tag} ${textContent}`;
      }
    } else if (parsed.kind === 'document') {
      const fileTag = parsed.mediaMeta?.fileName ? `[Document: ${parsed.mediaMeta.fileName}]` : '[Document]';
      textContent = `${fileTag} ${textContent}`.trim();
    } else if (parsed.kind === 'audio') {
      if (!this.config.whisper.enabled) {
        this._pushIgnored({
          chatJid: parsed.remoteJid,
          chatName: parsed.pushName,
          preview: '[فويس نوت]',
          reason: 'تحويل الفويس نوت معطّل من الإعدادات',
          reasonCode: 'unsupported_media',
        });
        return;
      }
      try {
        const mediaTarget = parsed.innerMessage
          ? { ...parsed.raw, message: parsed.innerMessage }
          : parsed.raw;
        const buffer = await downloadMediaMessage(
          mediaTarget,
          'buffer',
          {},
          { logger: pino({ level: 'silent' }), reuploadRequest: this.sock.updateMediaMessage }
        );
        if (!buffer) return;
        this.logger.info(`Transcribing voice note from ${maskPhone(parsed.senderJid)}...`);
        const transcript = await this.mediaProcessor.transcribeVoice(buffer);
        if (!transcript) {
          this.logger.warn(`Voice note from ${maskPhone(parsed.senderJid)} produced empty transcript; staying silent.`);
          return;
        }
        textContent = transcript;
      } catch (err) {
        this.logger.error(`Failed to process voice note from ${maskPhone(parsed.senderJid)}: ${err.message}`);
        return;
      }
    }

    if (!textContent && attachments.length === 0) return;

    this.logger.chatIn(parsed.remoteJid, parsed.pushName, textContent);
    this.eventBus?.pushFeed({
      type: 'incoming',
      chatJid: parsed.remoteJid,
      chatName: parsed.pushName,
      preview: textContent,
    });

    this.debouncer.push(parsed.remoteJid, {
      parsed,
      senderPhone,
      senderUsername,
      senderLid,
      senderKey,
      text: textContent,
      attachments,
      quotedContext,
    });
  }

  async _processBatchedChat(chatId, batch) {
    if (this.isStopping || this.stateStore.isPaused()) return;
    if (!this.rateLimiter.canReply(chatId)) {
      this.logger.warn(`Rate limit reached for ${maskPhone(chatId)}; skipping reply.`, undefined, { skipFeed: true });
      this._pushIgnored({
        chatJid: chatId,
        preview: batch.map((b) => b.text).join(' '),
        reason: 'تجاوز الحد الأقصى للردود في الدقيقة (Rate limit)',
        reasonCode: 'rate_limit',
      });
      return;
    }

    const lastItem = batch[batch.length - 1];
    const isGroup = lastItem.parsed.isGroup;
    const senderPhone = lastItem.senderPhone;
    const senderUsername = lastItem.senderUsername || '';
    const senderLid = lastItem.senderLid || (isLidJid(lastItem.parsed.senderJid) ? normalizeLidKey(lastItem.parsed.senderJid) : '');
    const senderKey =
      lastItem.senderKey || senderPhone || senderUsername || senderLid || lastItem.parsed.senderJid;
    const contactCandidates = [senderPhone, senderUsername, senderLid].filter(Boolean);
    const chatPauseKey = isGroup ? chatId : (senderPhone || senderUsername || senderLid);

    if (contactCandidates.some((id) => this.stateStore.isContactPaused(id))) {
      this._pushIgnored({
        chatJid: chatId,
        preview: lastItem.text,
        reason: 'الشات موقوف مؤقتاً',
        reasonCode: 'paused_contact',
      });
      return;
    }
    const takeoverCandidates = isGroup ? [chatId] : contactCandidates;
    if (takeoverCandidates.some((id) => this.stateStore.isTakeoverPaused(id))) {
      this._pushIgnored({
        chatJid: chatId,
        preview: lastItem.text,
        reason: 'إيقاف تلقائي بعد ردك اليدوي (Takeover)',
        reasonCode: 'takeover_pause',
      });
      return;
    }

    // Quick cached health check (~10s TTL) BEFORE sending "composing" presence or starting retries
    const health = await this.llmClient.checkHealth({ useCache: true });
    if (!health.online) {
      this.logger.warn(
        `LM Studio offline (${health.error || 'unreachable'}); silently dropping message from ${maskPhone(chatId)}.`,
        undefined,
        { skipFeed: true }
      );
      this._pushIgnored({
        chatJid: chatId,
        chatName: lastItem.parsed.pushName || senderUsername,
        preview: lastItem.text,
        reason: `LM Studio غير متصل (${health.error || 'offline'})`,
        reasonCode: 'lm_studio_offline',
      });
      return;
    }

    const senderName = lastItem.parsed.pushName || senderUsername || maskPhone(senderKey);

    const combinedText = batch
      .map((item) => item.text)
      .filter(Boolean)
      .join('\n');

    // Collect labeled attachments (quoted visual + incoming images/stickers/video frames), capped at 4 for local VLMs
    const attachments = [];
    for (const item of batch) {
      if (Array.isArray(item.attachments)) {
        for (const att of item.attachments) {
          if (att?.url && attachments.length < 4) {
            attachments.push(att);
          }
        }
      }
    }

    // Use the most recent quoted message in the batch (if any)
    let quotedContext = null;
    for (let i = batch.length - 1; i >= 0; i--) {
      if (batch[i].quotedContext) {
        quotedContext = batch[i].quotedContext;
        break;
      }
    }

    const memoryKey = isGroup
      ? chatId
      : senderPhone
        ? `${senderPhone}@s.whatsapp.net`
        : (senderLid || senderUsername || chatId);
    const { summary, recentMessages } = this.memoryStore.getContext(memoryKey);
    const noteSet = new Set();
    const groupNote = isGroup ? this.chatRegistry?.getGroupNote(chatId) : null;
    if (groupNote) noteSet.add(groupNote);
    for (const cid of contactCandidates) {
      const n = this.stateStore.getNote(cid);
      if (n) noteSet.add(n);
    }
    const combinedNote = Array.from(noteSet).join('\n') || null;
    const styleOverride = this.stateStore.getStyleOverride();
    const activeModel = this.stateStore.getActiveModel();
    const groupContext = isGroup ? this.memoryStore.getGroupContext(chatId) : [];
    const agentConfig = this.config.agent || {};

    const messages = this.promptManager.buildMessages({
      incomingText: combinedText,
      attachments,
      quotedContext,
      history: recentMessages,
      summary,
      contactNote: combinedNote,
      styleOverride,
      persona: this.config.persona,
      agentConfig,
      isGroup,
      groupContext,
      senderName,
      targetSenderKey: senderKey,
    });

    let presenceActive = false;
    try {
      try {
        await this.sock?.sendPresenceUpdate('composing', chatId);
        presenceActive = true;
      } catch {
        // Non-fatal
      }

      const genStart = Date.now();
      const reply = await this.llmClient.complete(messages, { model: activeModel });

      if (!reply) {
        return;
      }

      const decision = parseAgentResponse(reply, {
        allowReactions: agentConfig.allowReactions !== false,
        allowSilent: agentConfig.allowSilent !== false,
        allowAiSplit: agentConfig.allowAiSplit !== false,
        maxMessages: Math.max(
          Number(agentConfig.maxAiSplitMessages) || 4,
          Number(this.config.antiBan?.maxSplitMessages) || 2
        ),
        maxCharsPerMessage: Number(this.config.antiBan?.maxReplyCharsPerMessage) || 450,
      });

      // If persona "stay on topic -> ignore" returned the off-topic sentinel, drop silently
      if (decision.offTopicIgnored) {
        this._pushIgnored({
          chatJid: chatId,
          chatName: senderName,
          preview: combinedText,
          reason: 'رسالة خارج الموضوع المحدد (تجاهل تلقائي)',
          reasonCode: 'off_topic',
        });
        return;
      }

      // Re-check pause & manual takeover state in case owner intervened while generating
      if (
        this.stateStore.isPaused() ||
        contactCandidates.some((id) => this.stateStore.isContactPaused(id)) ||
        takeoverCandidates.some((id) => this.stateStore.isTakeoverPaused(id))
      ) {
        return;
      }

      // Execute optional emoji reaction on the latest incoming message
      if (decision.reaction && lastItem.parsed?.raw?.key) {
        const reacted = await this._sendReaction(chatId, lastItem.parsed.raw.key, decision.reaction);
        if (reacted) {
          this.logger.info(`REACT -> ${maskPhone(chatId)}: ${decision.reaction}`);
          this.eventBus?.pushFeed({
            type: 'reply',
            chatJid: chatId,
            chatName: senderName,
            preview: `تفاعل بـ ${decision.reaction}`,
          });
        }
      }

      // AI decided to stay silent (e.g. conversation ended, or react-only)
      if (decision.noReply || decision.messages.length === 0) {
        this.memoryStore.appendMessage(memoryKey, {
          role: 'user',
          text: combinedText,
          senderName: isGroup ? senderName : null,
        });
        if (decision.reaction) {
          this.memoryStore.appendMessage(memoryKey, {
            role: 'assistant',
            text: `[reacted with ${decision.reaction}]`,
          });
        } else {
          this._pushIgnored({
            chatJid: chatId,
            chatName: senderName,
            preview: combinedText,
            reason: 'الذكاء الاصطناعي اختار الصمت (الكلام انتهى)',
            reasonCode: 'ai_silent',
          });
        }
        this.eventBus?.emitChatsChanged();
        return;
      }

      // Human-like delay (with optional per-chat delay override) minus time already spent generating
      const customDelayMs = this.chatRegistry?.getChatDelayOverride(chatPauseKey);
      const joinedText = decision.messages.join('\n');
      const targetDelayMs = customDelayMs
        ? customDelayMs
        : computeTypingDelayMs(joinedText, this.config.antiBan.minDelayMs, this.config.antiBan.maxDelayMs);
      const elapsedMs = Date.now() - genStart;
      const remainingDelayMs = Math.max(400, targetDelayMs - elapsedMs);
      await sleep(remainingDelayMs);

      const parts = decision.messages;
      this.rateLimiter.recordReply(chatId);

      for (let i = 0; i < parts.length; i++) {
        if (i > 0) {
          try {
            await this.sock?.sendPresenceUpdate('composing', chatId);
            presenceActive = true;
          } catch {
            // Non-fatal
          }
          await sleep(850 + Math.floor(Math.random() * 950));
        }

        const quoted = isGroup && i === 0 ? lastItem.parsed.raw : null;
        await this._sendText(chatId, parts[i], quoted);
        this.logger.chatOut(chatId, parts[i]);
        this.eventBus?.pushFeed({
          type: 'reply',
          chatJid: chatId,
          chatName: senderName,
          preview: parts[i],
        });
      }

      // Persist turn to memory and trigger summarization if threshold exceeded
      this.memoryStore.appendMessage(memoryKey, {
        role: 'user',
        text: combinedText,
        senderName: isGroup ? senderName : null,
      });
      this.memoryStore.appendMessage(memoryKey, {
        role: 'assistant',
        text: parts.join('\n'),
      });
      this.eventBus?.emitChatsChanged();

      if (isGroup) {
        const ownerNum = this._getEffectiveOwnerNumber();
        this.memoryStore.recordGroupMessage(chatId, {
          senderName: 'Me',
          senderJid: ownerNumberJid(ownerNum),
          senderKey: ownerNum || 'me',
          kind: 'text',
          isFromOwner: true,
          replyToName: senderName,
          replyToPreview: combinedText,
          text: parts.join(' '),
        });
      }

      // Run summarization asynchronously through the same LLM queue
      this.memoryStore.maybeSummarize(memoryKey, this.llmClient, activeModel).catch((err) => {
        this.logger.warn(`Memory summarization error: ${err.message}`);
      });
    } finally {
      if (presenceActive) {
        try {
          await this.sock?.sendPresenceUpdate('paused', chatId);
        } catch {
          // Non-fatal
        }
      }
    }
  }
}

function ownerNumberJid(num) {
  return num ? `${num}@s.whatsapp.net` : 'me';
}
