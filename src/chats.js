import fs from 'node:fs';
import path from 'node:path';
import { isUsername, maskPhone, normalizeContactId, normalizeUsername } from './config.js';

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

const VALID_GROUP_MODES = new Set(['off', 'mention', 'all']);

export class ChatRegistry {
  constructor({ dataDir, config, eventBus = null }) {
    this.filePath = path.join(dataDir, 'chats.json');
    this.config = config;
    this.eventBus = eventBus;
    this.data = this._loadAndMigrate();
  }

  _loadAndMigrate() {
    let parsed = null;
    if (fs.existsSync(this.filePath)) {
      try {
        parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      } catch {
        parsed = null;
      }
    }

    const base = {
      migratedGroupWhitelist: Boolean(parsed?.migratedGroupWhitelist),
      contacts: parsed?.contacts && typeof parsed.contacts === 'object' ? parsed.contacts : {},
      groups: parsed?.groups && typeof parsed.groups === 'object' ? parsed.groups : {},
    };

    let changed = !fs.existsSync(this.filePath);

    // One-time migration: legacy config.groupWhitelist entries become "mention" mode
    if (!base.migratedGroupWhitelist) {
      const legacyGroups = Array.isArray(this.config.groupWhitelist) ? this.config.groupWhitelist : [];
      for (const jid of legacyGroups) {
        const cleanJid = String(jid || '').trim();
        if (!cleanJid) continue;
        if (!base.groups[cleanJid]) {
          base.groups[cleanJid] = {
            jid: cleanJid,
            name: '',
            mode: 'mention',
            note: '',
            delayOverrideMs: null,
            lastMessageAt: null,
            participantsCount: null,
          };
        } else if (!base.groups[cleanJid].mode || base.groups[cleanJid].mode === 'off') {
          base.groups[cleanJid].mode = 'mention';
        }
      }
      base.migratedGroupWhitelist = true;
      changed = true;
    }

    // Ensure whitelisted contacts (phone or @username) from config exist in contacts registry
    const cc = this.config.defaultCountryCode || '20';
    for (const rawNum of Array.isArray(this.config.whitelist) ? this.config.whitelist : []) {
      const id = normalizeContactId(String(rawNum), cc);
      if (id && !id.endsWith('@g.us') && !base.contacts[id]) {
        base.contacts[id] = {
          phone: id,
          username: id.startsWith('@') ? id : '',
          lid: id.endsWith('@lid') ? id : '',
          name: '',
          lastMessageAt: null,
          lastMessagePreview: '',
          enabled: true,
          delayOverrideMs: null,
        };
        changed = true;
      }
    }

    if (changed) {
      atomicWriteJson(this.filePath, base);
    }

    return base;
  }

  _save() {
    atomicWriteJson(this.filePath, this.data);
    this.eventBus?.emitChatsChanged();
  }

  touchPrivateContact(
    rawId,
    { name = '', preview = '', timestamp = Date.now(), enabled = undefined, username = '', lid = '' } = {}
  ) {
    const id = normalizeContactId(rawId, this.config.defaultCountryCode || '20');
    if (!id || id.endsWith('@g.us')) return null;

    const cleanUsername = normalizeUsername(username) || (id.startsWith('@') ? id : '');
    const cleanLid = typeof lid === 'string' && lid.endsWith('@lid')
      ? `${lid.split('@')[0].split(':')[0]}@lid`
      : id.endsWith('@lid')
        ? id
        : '';

    const existing = this.data.contacts[id];
    if (!existing) {
      this.data.contacts[id] = {
        phone: id,
        username: cleanUsername,
        lid: cleanLid,
        name: name ? String(name).trim().slice(0, 80) : '',
        lastMessageAt: timestamp || Date.now(),
        lastMessagePreview: preview ? String(preview).replace(/\s+/g, ' ').trim().slice(0, 100) : '',
        enabled: enabled !== undefined ? Boolean(enabled) : null,
        delayOverrideMs: null,
      };
    } else {
      if (cleanUsername) existing.username = cleanUsername;
      if (cleanLid) existing.lid = cleanLid;
      if (name && String(name).trim()) {
        existing.name = String(name).trim().slice(0, 80);
      }
      if (timestamp) {
        existing.lastMessageAt = timestamp;
      }
      if (preview) {
        existing.lastMessagePreview = String(preview).replace(/\s+/g, ' ').trim().slice(0, 100);
      }
      if (enabled !== undefined) {
        existing.enabled = Boolean(enabled);
      }
    }
    this._save();
    return this.data.contacts[id];
  }

  setContactEnabled(rawId, enabled, stateStore = null) {
    const id = normalizeContactId(rawId, this.config.defaultCountryCode || '20');
    if (!id || id.endsWith('@g.us')) return null;
    if (!this.data.contacts[id]) {
      this.data.contacts[id] = {
        phone: id,
        username: id.startsWith('@') ? id : '',
        lid: id.endsWith('@lid') ? id : '',
        name: '',
        lastMessageAt: null,
        lastMessagePreview: '',
        enabled: Boolean(enabled),
        delayOverrideMs: null,
      };
    } else {
      this.data.contacts[id].enabled = Boolean(enabled);
    }
    if (stateStore) {
      if (enabled) stateStore.addWhitelist(id);
      else stateStore.removeWhitelist(id);
    }
    this._save();
    return this.data.contacts[id];
  }

  isContactExplicitlyDisabled(rawId) {
    const id = normalizeContactId(rawId, this.config.defaultCountryCode || '20');
    if (!id || id.endsWith('@g.us')) return false;
    return this.data.contacts[id]?.enabled === false;
  }

  touchGroup(groupJid, { name = '', timestamp = Date.now(), participantsCount = null } = {}) {
    if (!groupJid || !String(groupJid).endsWith('@g.us')) return null;
    const existing = this.data.groups[groupJid];
    if (!existing) {
      this.data.groups[groupJid] = {
        jid: groupJid,
        name: name ? String(name).trim().slice(0, 100) : '',
        mode: 'off',
        note: '',
        delayOverrideMs: null,
        lastMessageAt: timestamp || null,
        participantsCount: Number.isFinite(Number(participantsCount)) ? Number(participantsCount) : null,
      };
      this._save();
      return this.data.groups[groupJid];
    }

    let dirty = false;
    if (name && String(name).trim() && existing.name !== String(name).trim().slice(0, 100)) {
      existing.name = String(name).trim().slice(0, 100);
      dirty = true;
    }
    if (timestamp && (!existing.lastMessageAt || timestamp > existing.lastMessageAt)) {
      existing.lastMessageAt = timestamp;
      dirty = true;
    }
    if (Number.isFinite(Number(participantsCount)) && existing.participantsCount !== Number(participantsCount)) {
      existing.participantsCount = Number(participantsCount);
      dirty = true;
    }
    if (dirty) this._save();
    return existing;
  }

  syncParticipatingGroups(groupsObj) {
    if (!groupsObj || typeof groupsObj !== 'object') return 0;
    let count = 0;
    for (const [jid, meta] of Object.entries(groupsObj)) {
      if (!jid || !jid.endsWith('@g.us')) continue;
      count += 1;
      const name = meta?.subject || '';
      const participantsCount = Array.isArray(meta?.participants) ? meta.participants.length : null;
      const existing = this.data.groups[jid];
      if (!existing) {
        this.data.groups[jid] = {
          jid,
          name: String(name).trim().slice(0, 100),
          mode: 'off',
          note: '',
          delayOverrideMs: null,
          lastMessageAt: null,
          participantsCount,
        };
      } else {
        if (name) existing.name = String(name).trim().slice(0, 100);
        if (participantsCount !== null) existing.participantsCount = participantsCount;
      }
    }
    this._save();
    return count;
  }

  getGroupMode(groupJid) {
    const mode = this.data.groups[groupJid]?.mode;
    return VALID_GROUP_MODES.has(mode) ? mode : 'off';
  }

  setGroupMode(groupJid, mode) {
    if (!groupJid || !String(groupJid).endsWith('@g.us')) return null;
    if (!VALID_GROUP_MODES.has(mode)) return null;
    if (!this.data.groups[groupJid]) {
      this.data.groups[groupJid] = {
        jid: groupJid,
        name: '',
        mode,
        note: '',
        delayOverrideMs: null,
        lastMessageAt: null,
        participantsCount: null,
      };
    } else {
      this.data.groups[groupJid].mode = mode;
    }
    this._save();
    return this.data.groups[groupJid];
  }

  getGroupNote(groupJid) {
    return this.data.groups[groupJid]?.note || null;
  }

  setGroupNote(groupJid, note) {
    if (!groupJid || !String(groupJid).endsWith('@g.us')) return null;
    if (!this.data.groups[groupJid]) {
      this.touchGroup(groupJid, { timestamp: null });
    }
    this.data.groups[groupJid].note = note && String(note).trim() ? String(note).trim().slice(0, 500) : '';
    this._save();
    return this.data.groups[groupJid];
  }

  getChatDelayOverride(chatKey) {
    if (!chatKey) return null;
    if (String(chatKey).endsWith('@g.us')) {
      const val = this.data.groups[chatKey]?.delayOverrideMs;
      return Number.isFinite(val) && val >= 500 ? val : null;
    }
    const id = normalizeContactId(String(chatKey), this.config.defaultCountryCode || '20');
    const val = this.data.contacts[id]?.delayOverrideMs;
    return Number.isFinite(val) && val >= 500 ? val : null;
  }

  setChatDelayOverride(chatKey, delayMs) {
    const cleanDelay =
      delayMs === null || delayMs === '' || delayMs === undefined
        ? null
        : Math.round(Number(delayMs));
    if (cleanDelay !== null && (!Number.isFinite(cleanDelay) || cleanDelay < 500 || cleanDelay > 60000)) {
      return { ok: false, error: 'تأخير الرد المخصص لازم يكون بين 500 و 60000 مللي ثانية (أو اتركه فاضي للافتراضي).' };
    }

    if (String(chatKey).endsWith('@g.us')) {
      if (!this.data.groups[chatKey]) this.touchGroup(chatKey, { timestamp: null });
      this.data.groups[chatKey].delayOverrideMs = cleanDelay;
      this._save();
      return { ok: true, delayOverrideMs: cleanDelay };
    }

    const id = normalizeContactId(String(chatKey), this.config.defaultCountryCode || '20');
    if (!id) return { ok: false, error: 'رقم الهاتف أو اسم المستخدم غير صحيح.' };
    if (!this.data.contacts[id]) {
      this.data.contacts[id] = {
        phone: id,
        username: id.startsWith('@') ? id : '',
        lid: id.endsWith('@lid') ? id : '',
        name: '',
        lastMessageAt: null,
        lastMessagePreview: '',
        enabled: null,
        delayOverrideMs: cleanDelay,
      };
    } else {
      this.data.contacts[id].delayOverrideMs = cleanDelay;
    }
    this._save();
    return { ok: true, delayOverrideMs: cleanDelay };
  }

  listContacts(stateStore, memoryStore = null) {
    const privateMode = this.config.chats?.privateMode || 'whitelist';
    const allPhones = new Set([
      ...Object.keys(this.data.contacts),
      ...(stateStore ? stateStore.getWhitelist() : []),
    ]);

    const takeovers = stateStore ? stateStore.getActiveTakeovers() : {};
    const list = [];

    for (const phone of allPhones) {
      const rec = this.data.contacts[phone] || {
        phone,
        name: '',
        lastMessageAt: null,
        lastMessagePreview: '',
        enabled: null,
        delayOverrideMs: null,
      };
      const whitelisted = stateStore ? stateStore.isWhitelisted(phone) : false;
      const enabled =
        privateMode === 'whitelist'
          ? whitelisted
          : privateMode === 'everyone'
            ? rec.enabled !== false
            : false;

      const permanentPaused = stateStore ? stateStore.isContactPaused(phone) : false;
      const takeoverExpiresAt = takeovers[phone] || null;
      const note = stateStore ? stateStore.getNote(phone) || '' : '';
      const memChatId = phone.endsWith('@lid')
        ? phone
        : phone.startsWith('@')
          ? (rec.lid || phone)
          : `${phone}@s.whatsapp.net`;
      const memCount = memoryStore ? memoryStore.getContext(memChatId).totalMessages : 0;
      const contactIsUsername = isUsername(phone);
      const contactIsLid = phone.endsWith('@lid');
      const displayUsername = rec.username || (contactIsUsername ? phone : '');

      list.push({
        phone,
        maskedPhone: displayUsername || (contactIsLid ? `lid:${maskPhone(phone)}` : maskPhone(phone)),
        username: displayUsername,
        lid: rec.lid || (contactIsLid ? phone : ''),
        isUsername: contactIsUsername,
        isLid: contactIsLid,
        name: rec.name || '',
        lastMessageAt: rec.lastMessageAt || null,
        lastMessagePreview: rec.lastMessagePreview || '',
        enabled,
        whitelisted,
        paused: permanentPaused || Boolean(takeoverExpiresAt),
        permanentPaused,
        pauseExpiresAt: takeoverExpiresAt,
        note,
        delayOverrideMs: rec.delayOverrideMs ?? null,
        memoryMessages: memCount,
      });
    }

    list.sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0) || a.phone.localeCompare(b.phone));
    return list;
  }

  listGroups(stateStore, memoryStore = null) {
    const takeovers = stateStore ? stateStore.getActiveTakeovers() : {};
    const list = Object.values(this.data.groups).map((g) => {
      const memCount = memoryStore ? memoryStore.getContext(g.jid).totalMessages : 0;
      return {
        jid: g.jid,
        maskedJid: maskPhone(g.jid),
        name: g.name || maskPhone(g.jid),
        mode: VALID_GROUP_MODES.has(g.mode) ? g.mode : 'off',
        note: g.note || '',
        delayOverrideMs: g.delayOverrideMs ?? null,
        lastMessageAt: g.lastMessageAt || null,
        participantsCount: g.participantsCount ?? null,
        pauseExpiresAt: takeovers[g.jid] || null,
        memoryMessages: memCount,
      };
    });

    list.sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0) || a.name.localeCompare(b.name));
    return list;
  }
}
