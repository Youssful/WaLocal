import fs from 'node:fs';
import path from 'node:path';
import { normalizeContactId } from './config.js';

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export class StateStore {
  constructor({ dataDir, config, eventBus = null }) {
    this.filePath = path.join(dataDir, 'state.json');
    this.config = config;
    this.eventBus = eventBus;
    this.defaultCountryCode = config.defaultCountryCode || '20';
    this.configWhitelist = Array.isArray(config.whitelist) ? config.whitelist : [];
    this.state = this._load();
  }

  _getConfigModel() {
    return this.config?.lmStudio?.model || 'qwen2.5-vl-7b-instruct';
  }

  _getConfigTakeoverMinutes() {
    const raw = this.config?.takeover?.pauseMinutes;
    return Number.isFinite(Number(raw)) ? Math.max(0, Number(raw)) : 30;
  }

  _load() {
    const base = {
      paused: false,
      pausedContacts: [],
      takeoverPauses: {},
      takeoverMinutesOverride: null,
      whitelist: [...this.configWhitelist],
      removedFromConfigWhitelist: [],
      styleOverride: null,
      modelOverride: null,
      notes: {},
    };

    if (!fs.existsSync(this.filePath)) {
      atomicWriteJson(this.filePath, base);
      return base;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      const removed = new Set(Array.isArray(parsed.removedFromConfigWhitelist) ? parsed.removedFromConfigWhitelist : []);
      const mergedWhitelist = new Set(Array.isArray(parsed.whitelist) ? parsed.whitelist : []);
      for (const num of this.configWhitelist) {
        if (!removed.has(num)) mergedWhitelist.add(num);
      }

      const nowMs = Date.now();
      const rawTakeovers = parsed.takeoverPauses && typeof parsed.takeoverPauses === 'object' ? parsed.takeoverPauses : {};
      const takeoverPauses = {};
      for (const [key, expiresAt] of Object.entries(rawTakeovers)) {
        const exp = Number(expiresAt);
        if (Number.isFinite(exp) && exp > nowMs) {
          takeoverPauses[key] = exp;
        }
      }

      const rawTakeoverMinutes = parsed.takeoverMinutesOverride;
      const takeoverMinutesOverride =
        rawTakeoverMinutes !== null && rawTakeoverMinutes !== undefined && Number.isFinite(Number(rawTakeoverMinutes))
          ? Math.max(0, Number(rawTakeoverMinutes))
          : null;

      const hydrated = {
        paused: Boolean(parsed.paused),
        pausedContacts: Array.isArray(parsed.pausedContacts) ? parsed.pausedContacts : [],
        takeoverPauses,
        takeoverMinutesOverride,
        whitelist: Array.from(mergedWhitelist),
        removedFromConfigWhitelist: Array.from(removed),
        styleOverride: typeof parsed.styleOverride === 'string' && parsed.styleOverride.trim() ? parsed.styleOverride.trim() : null,
        modelOverride: typeof parsed.modelOverride === 'string' && parsed.modelOverride.trim() ? parsed.modelOverride.trim() : null,
        notes: parsed.notes && typeof parsed.notes === 'object' ? parsed.notes : {},
      };
      atomicWriteJson(this.filePath, hydrated);
      return hydrated;
    } catch {
      atomicWriteJson(this.filePath, base);
      return base;
    }
  }

  _save() {
    atomicWriteJson(this.filePath, this.state);
  }

  _normalizeChatKey(rawKey) {
    if (!rawKey || typeof rawKey !== 'string') return '';
    return normalizeContactId(rawKey, this.config?.defaultCountryCode || this.defaultCountryCode);
  }

  _pruneExpiredTakeovers(nowMs = Date.now()) {
    let changed = false;
    for (const [key, expiresAt] of Object.entries(this.state.takeoverPauses)) {
      if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) {
        delete this.state.takeoverPauses[key];
        changed = true;
      }
    }
    if (changed) {
      this._save();
    }
  }

  isPaused() {
    return this.state.paused;
  }

  setPaused(flag) {
    this.state.paused = Boolean(flag);
    this._save();
  }

  isContactPaused(rawNumber) {
    const num = this._normalizeChatKey(rawNumber);
    return Boolean(num && this.state.pausedContacts.includes(num));
  }

  pauseContact(rawNumber, durationMinutes = null) {
    const chatKey = this._normalizeChatKey(rawNumber);
    if (!chatKey) return null;

    if (durationMinutes !== null && durationMinutes !== undefined && Number(durationMinutes) > 0) {
      const mins = Math.round(Number(durationMinutes));
      this.state.pausedContacts = this.state.pausedContacts.filter((n) => n !== chatKey);
      this.setTakeoverPause(chatKey, mins);
      return chatKey;
    }

    if (!this.state.pausedContacts.includes(chatKey)) {
      this.state.pausedContacts.push(chatKey);
      this._save();
    }
    return chatKey;
  }

  resumeContact(rawNumber) {
    const chatKey = this._normalizeChatKey(rawNumber);
    if (!chatKey) return null;
    const before = this.state.pausedContacts.length;
    this.state.pausedContacts = this.state.pausedContacts.filter((n) => n !== chatKey);
    const hadTakeover = Object.prototype.hasOwnProperty.call(this.state.takeoverPauses, chatKey);
    if (hadTakeover) {
      delete this.state.takeoverPauses[chatKey];
    }
    if (this.state.pausedContacts.length !== before || hadTakeover) {
      this._save();
    }
    return chatKey;
  }

  getPausedContacts() {
    return [...this.state.pausedContacts];
  }

  getTakeoverMinutes() {
    return this.state.takeoverMinutesOverride !== null
      ? this.state.takeoverMinutesOverride
      : this._getConfigTakeoverMinutes();
  }

  setTakeoverMinutes(minutes) {
    if (minutes === null || minutes === undefined) {
      this.state.takeoverMinutesOverride = null;
      this._save();
      return this.getTakeoverMinutes();
    }
    const parsed = Number(minutes);
    if (!Number.isFinite(parsed) || parsed < 0) return null;
    this.state.takeoverMinutesOverride = Math.round(parsed);
    this._save();
    return this.state.takeoverMinutesOverride;
  }

  setTakeoverPause(rawChatKey, minutes = this.getTakeoverMinutes(), nowMs = Date.now()) {
    const chatKey = this._normalizeChatKey(rawChatKey);
    const mins = Number(minutes);
    if (!chatKey || !Number.isFinite(mins) || mins <= 0) return null;
    const expiresAt = nowMs + Math.round(mins * 60_000);
    this.state.takeoverPauses[chatKey] = expiresAt;
    this._save();
    return { chatKey, expiresAt, minutes: mins };
  }

  isTakeoverPaused(rawChatKey, nowMs = Date.now()) {
    const chatKey = this._normalizeChatKey(rawChatKey);
    if (!chatKey) return false;
    this._pruneExpiredTakeovers(nowMs);
    const expiresAt = this.state.takeoverPauses[chatKey];
    return Number.isFinite(expiresAt) && expiresAt > nowMs;
  }

  clearTakeoverPause(rawChatKey) {
    const chatKey = this._normalizeChatKey(rawChatKey);
    if (!chatKey) return false;
    if (Object.prototype.hasOwnProperty.call(this.state.takeoverPauses, chatKey)) {
      delete this.state.takeoverPauses[chatKey];
      this._save();
      return true;
    }
    return false;
  }

  clearAllTakeovers() {
    const count = Object.keys(this.state.takeoverPauses).length;
    if (count > 0) {
      this.state.takeoverPauses = {};
      this._save();
    }
    return count;
  }

  getActiveTakeovers(nowMs = Date.now()) {
    this._pruneExpiredTakeovers(nowMs);
    return { ...this.state.takeoverPauses };
  }

  isWhitelisted(rawNumber) {
    const id = this._normalizeChatKey(rawNumber);
    return Boolean(id && !id.endsWith('@g.us') && this.state.whitelist.includes(id));
  }

  getWhitelist() {
    return [...this.state.whitelist];
  }

  addWhitelist(rawNumber) {
    const id = this._normalizeChatKey(rawNumber);
    if (!id || id.endsWith('@g.us')) return null;
    if (!this.state.whitelist.includes(id)) {
      this.state.whitelist.push(id);
    }
    this.state.removedFromConfigWhitelist = this.state.removedFromConfigWhitelist.filter((n) => n !== id);
    this._save();
    return id;
  }

  removeWhitelist(rawNumber) {
    const id = this._normalizeChatKey(rawNumber);
    if (!id || id.endsWith('@g.us')) return null;
    const existed = this.state.whitelist.includes(id);
    this.state.whitelist = this.state.whitelist.filter((n) => n !== id);
    if (this.configWhitelist.includes(id) && !this.state.removedFromConfigWhitelist.includes(id)) {
      this.state.removedFromConfigWhitelist.push(id);
    }
    this._save();
    return existed ? id : null;
  }

  getStyleOverride() {
    return this.state.styleOverride;
  }

  setStyleOverride(text) {
    const clean = text && text.trim() ? text.trim() : null;
    this.state.styleOverride = clean;
    this._save();
  }

  getActiveModel() {
    return this.state.modelOverride || this._getConfigModel();
  }

  setModelOverride(modelName) {
    const clean = modelName && modelName.trim() ? modelName.trim() : null;
    this.state.modelOverride = clean;
    this._save();
  }

  getNote(rawNumber) {
    const id = this._normalizeChatKey(rawNumber);
    return id ? this.state.notes[id] || null : null;
  }

  setNote(rawNumber, text) {
    const id = this._normalizeChatKey(rawNumber);
    if (!id) return null;
    if (!text || !text.trim()) {
      delete this.state.notes[id];
    } else {
      this.state.notes[id] = text.trim();
    }
    this._save();
    return id;
  }
}
