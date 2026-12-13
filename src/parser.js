import { normalizePhone, normalizeUsername } from './config.js';

/**
 * Check if a JID is a WhatsApp Linked Identity (LID) JID.
 */
export function isLidJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@lid');
}

/**
 * Normalize a LID JID by stripping any multi-device suffix (e.g. "12345:2@lid" -> "12345@lid").
 */
export function normalizeLidKey(jid) {
  if (!isLidJid(jid)) return '';
  const user = jid.split('@')[0].split(':')[0];
  return user ? `${user}@lid` : '';
}

/**
 * Check if a JID is a standard Phone Number (PN) WhatsApp JID.
 */
export function isPnJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@s.whatsapp.net');
}

/**
 * Recursively unwrap Baileys container wrappers (ephemeral, viewOnce, edited, documentWithCaption).
 */
export function unwrapBaileysMessage(message) {
  let current = message;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth++) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
    } else if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
    } else if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
    } else if (current.viewOnceMessageV2Extension?.message) {
      current = current.viewOnceMessageV2Extension.message;
    } else if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
    } else if (current.editedMessage?.message) {
      current = current.editedMessage.message;
    } else {
      break;
    }
  }
  return current || null;
}

function toSafeNumber(val) {
  if (val === null || val === undefined) return 0;
  if (typeof val === 'object' && val.low !== undefined) return Number(val.low) || 0;
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Extract structured info from a Baileys contextInfo.quotedMessage (the message being replied to).
 */
export function extractQuotedMessage(contextInfo) {
  if (!contextInfo || typeof contextInfo !== 'object' || !contextInfo.quotedMessage) {
    return null;
  }
  const inner = unwrapBaileysMessage(contextInfo.quotedMessage);
  if (!inner || typeof inner !== 'object') return null;

  let kind = 'unknown';
  let text = '';
  let fileName = '';
  let durationSec = 0;
  let isGif = false;
  let isAnimated = false;
  let jpegThumbnail = null;
  let fileLength = 0;

  if (typeof inner.conversation === 'string') {
    kind = 'text';
    text = inner.conversation;
  } else if (inner.extendedTextMessage) {
    kind = 'text';
    text = inner.extendedTextMessage.text || '';
  } else if (inner.imageMessage) {
    kind = 'image';
    text = inner.imageMessage.caption || '';
    jpegThumbnail = inner.imageMessage.jpegThumbnail || null;
    fileLength = toSafeNumber(inner.imageMessage.fileLength);
  } else if (inner.stickerMessage) {
    kind = 'sticker';
    isAnimated = Boolean(inner.stickerMessage.isAnimated);
    jpegThumbnail = inner.stickerMessage.jpegThumbnail || null;
    fileLength = toSafeNumber(inner.stickerMessage.fileLength);
  } else if (inner.videoMessage) {
    kind = 'video';
    text = inner.videoMessage.caption || '';
    durationSec = toSafeNumber(inner.videoMessage.seconds);
    isGif = Boolean(inner.videoMessage.gifPlayback);
    jpegThumbnail = inner.videoMessage.jpegThumbnail || null;
    fileLength = toSafeNumber(inner.videoMessage.fileLength);
  } else if (inner.audioMessage) {
    kind = 'audio';
    durationSec = toSafeNumber(inner.audioMessage.seconds);
    fileLength = toSafeNumber(inner.audioMessage.fileLength);
  } else if (inner.documentMessage) {
    kind = 'document';
    text = inner.documentMessage.caption || '';
    fileName = String(inner.documentMessage.fileName || inner.documentMessage.title || '').trim();
    fileLength = toSafeNumber(inner.documentMessage.fileLength);
  }

  return {
    stanzaId: typeof contextInfo.stanzaId === 'string' ? contextInfo.stanzaId : '',
    participant: typeof contextInfo.participant === 'string' ? contextInfo.participant : '',
    kind,
    text: String(text || '').trim(),
    fileName,
    durationSec,
    isGif,
    isAnimated,
    fileLength,
    jpegThumbnail,
    innerMessage: inner,
  };
}

/**
 * Defensively extract content type, text/caption, media metadata, quoted message, LID/PN alt key fields, and contextInfo from a raw Baileys WAMessage.
 * Confirmed Baileys 6.7.24 WAMessageKey fields: senderPn, participantPn, senderLid, participantLid.
 * Also extracts Baileys v7 fields (remoteJidAlt, participantAlt) when present.
 */
export function extractIncomingMessage(rawMsg) {
  if (!rawMsg || typeof rawMsg !== 'object') return null;
  const key = rawMsg.key || {};
  const remoteJid = key.remoteJid || '';
  if (!remoteJid) return null;

  // Ignore status broadcasts and channels/newsletters
  if (remoteJid === 'status@broadcast' || remoteJid.endsWith('@broadcast') || remoteJid.endsWith('@newsletter')) {
    return null;
  }

  const inner = unwrapBaileysMessage(rawMsg.message);
  if (!inner) return null;

  // Ignore protocol / reaction / poll-update / receipt messages
  if (inner.protocolMessage || inner.reactionMessage || (inner.senderKeyDistributionMessage && Object.keys(inner).length === 1)) {
    return null;
  }

  let kind = 'unknown';
  let text = '';
  let contextInfo = null;
  const mediaMeta = {
    durationSec: 0,
    isGif: false,
    isAnimated: false,
    fileName: '',
    mimetype: '',
    fileLength: 0,
    jpegThumbnail: null,
  };

  if (typeof inner.conversation === 'string') {
    kind = 'text';
    text = inner.conversation;
  } else if (inner.extendedTextMessage) {
    kind = 'text';
    text = inner.extendedTextMessage.text || '';
    contextInfo = inner.extendedTextMessage.contextInfo || null;
  } else if (inner.imageMessage) {
    kind = 'image';
    text = inner.imageMessage.caption || '';
    contextInfo = inner.imageMessage.contextInfo || null;
    mediaMeta.mimetype = String(inner.imageMessage.mimetype || '');
    mediaMeta.fileLength = toSafeNumber(inner.imageMessage.fileLength);
    mediaMeta.jpegThumbnail = inner.imageMessage.jpegThumbnail || null;
  } else if (inner.audioMessage) {
    kind = 'audio';
    text = '';
    contextInfo = inner.audioMessage.contextInfo || null;
    mediaMeta.durationSec = toSafeNumber(inner.audioMessage.seconds);
    mediaMeta.mimetype = String(inner.audioMessage.mimetype || '');
    mediaMeta.fileLength = toSafeNumber(inner.audioMessage.fileLength);
  } else if (inner.stickerMessage) {
    kind = 'sticker';
    contextInfo = inner.stickerMessage.contextInfo || null;
    mediaMeta.isAnimated = Boolean(inner.stickerMessage.isAnimated);
    mediaMeta.mimetype = String(inner.stickerMessage.mimetype || '');
    mediaMeta.fileLength = toSafeNumber(inner.stickerMessage.fileLength);
    mediaMeta.jpegThumbnail = inner.stickerMessage.jpegThumbnail || null;
  } else if (inner.videoMessage) {
    kind = 'video';
    text = inner.videoMessage.caption || '';
    contextInfo = inner.videoMessage.contextInfo || null;
    mediaMeta.durationSec = toSafeNumber(inner.videoMessage.seconds);
    mediaMeta.isGif = Boolean(inner.videoMessage.gifPlayback);
    mediaMeta.mimetype = String(inner.videoMessage.mimetype || '');
    mediaMeta.fileLength = toSafeNumber(inner.videoMessage.fileLength);
    mediaMeta.jpegThumbnail = inner.videoMessage.jpegThumbnail || null;
  } else if (inner.documentMessage) {
    kind = 'document';
    text = inner.documentMessage.caption || '';
    contextInfo = inner.documentMessage.contextInfo || null;
    mediaMeta.fileName = String(inner.documentMessage.fileName || inner.documentMessage.title || '').trim();
    mediaMeta.mimetype = String(inner.documentMessage.mimetype || '');
    mediaMeta.fileLength = toSafeNumber(inner.documentMessage.fileLength);
  } else {
    return null;
  }

  const isGroup = remoteJid.endsWith('@g.us');
  const senderJid = isGroup ? (key.participant || '') : remoteJid;
  const timestampSec = typeof rawMsg.messageTimestamp === 'object' && rawMsg.messageTimestamp !== null
    ? Number(rawMsg.messageTimestamp.low ?? rawMsg.messageTimestamp)
    : Number(rawMsg.messageTimestamp || 0);

  const rawUsername =
    (typeof key.senderUsername === 'string' && key.senderUsername) ||
    (typeof key.participantUsername === 'string' && key.participantUsername) ||
    (typeof key.username === 'string' && key.username) ||
    (typeof rawMsg.username === 'string' && rawMsg.username) ||
    '';

  return {
    id: key.id || '',
    remoteJid,
    senderJid,
    remoteJidAlt: typeof key.remoteJidAlt === 'string' ? key.remoteJidAlt : '',
    participantAlt: typeof key.participantAlt === 'string' ? key.participantAlt : '',
    senderPn: typeof key.senderPn === 'string' ? key.senderPn : '',
    participantPn: typeof key.participantPn === 'string' ? key.participantPn : '',
    senderLid: typeof key.senderLid === 'string' ? key.senderLid : '',
    participantLid: typeof key.participantLid === 'string' ? key.participantLid : '',
    senderUsername: normalizeUsername(rawUsername),
    fromMe: Boolean(key.fromMe),
    isGroup,
    pushName: rawMsg.pushName || '',
    timestampSec,
    kind,
    text: String(text || '').trim(),
    mediaMeta,
    quoted: extractQuotedMessage(contextInfo),
    contextInfo,
    innerMessage: inner,
    raw: rawMsg,
  };
}

/**
 * Extract any inline LID and Phone Number (PN) pair directly present on a parsed message key.
 */
export function extractInlineLidPhonePair(parsed, defaultCountryCode = '20') {
  if (!parsed) return { lid: '', phone: '' };

  const lidCandidates = parsed.isGroup
    ? [parsed.senderJid, parsed.participantLid, parsed.participantAlt]
    : parsed.fromMe
      ? [parsed.remoteJid, parsed.remoteJidAlt]
      : [parsed.remoteJid, parsed.senderLid, parsed.remoteJidAlt];

  const pnCandidates = parsed.isGroup
    ? [parsed.participantPn, parsed.participantAlt, parsed.senderJid]
    : parsed.fromMe
      ? [parsed.remoteJidAlt, parsed.remoteJid]
      : [parsed.senderPn, parsed.remoteJidAlt, parsed.remoteJid];

  let lid = '';
  for (const cand of lidCandidates) {
    if (isLidJid(cand)) {
      lid = normalizeLidKey(cand);
      break;
    }
  }

  let phone = '';
  for (const cand of pnCandidates) {
    if (!cand || isLidJid(cand) || cand.endsWith('@g.us')) continue;
    const norm = normalizePhone(cand, defaultCountryCode);
    if (norm) {
      phone = norm;
      break;
    }
  }

  return { lid, phone };
}

/**
 * Extract the bare user part of a JID or ID by stripping everything after "@" and ":".
 * Returns empty string for group, broadcast, or newsletter JIDs.
 */
export function extractBareUserId(input) {
  if (input === null || input === undefined) return '';
  const str = String(input).trim();
  if (!str) return '';
  if (str.endsWith('@g.us') || str.endsWith('@broadcast') || str.endsWith('@newsletter')) {
    return '';
  }
  return str.split('@')[0].split(':')[0].trim();
}

/**
 * Extract all "@<digits>" tokens from message text (ignoring Unicode bidi control marks after "@").
 * Returns deduplicated digit strings in order of appearance.
 */
export function extractAtDigitTokens(text) {
  if (typeof text !== 'string' || !text) return [];
  const regex = /@[\u200e\u200f\u202a-\u202e\u2066-\u2069]*(\d+)/g;
  const seen = new Set();
  const tokens = [];
  let match;
  while ((match = regex.exec(text)) !== null) {
    const digits = match[1];
    if (digits && !seen.has(digits)) {
      seen.add(digits);
      tokens.push(digits);
    }
  }
  return tokens;
}

/**
 * Extract all "@username" tokens from message text (ignoring Unicode bidi marks after "@").
 * Returns deduplicated lowercase "@handle" strings (3-30 chars, containing at least one letter).
 */
export function extractAtUsernameTokens(text) {
  if (typeof text !== 'string' || !text) return [];
  const regex = /@[\u200e\u200f\u202a-\u202e\u2066-\u2069]*([a-zA-Z0-9._]{3,30})/g;
  const seen = new Set();
  const tokens = [];
  let match;
  while ((match = regex.exec(text)) !== null) {
    const handle = normalizeUsername(match[1]);
    if (handle && !seen.has(handle)) {
      seen.add(handle);
      tokens.push(handle);
    }
  }
  return tokens;
}

/**
 * Determine whether the bot was mentioned (@owner / @ownLid / @ownUsername) or directly replied to in a group message.
 * Matches directly against ownIdentitySet (bare user IDs for phone, LIDs, and lowercase @usernames) without requiring LID-to-phone resolution.
 * @param {{ contextInfo: any, text: string, ownIdentitySet?: Set<string> | string[], ownerNumber?: string, botLid?: string, sentMessageTracker?: any, resolvedMentionPhones?: string[], resolvedQuotedPhone?: string, defaultCountryCode?: string }} params
 */
export function isBotMentionedOrReplied({
  contextInfo,
  text,
  ownIdentitySet = null,
  ownerNumber = '',
  botLid = '',
  sentMessageTracker,
  resolvedMentionPhones = [],
  resolvedQuotedPhone = '',
  defaultCountryCode = '20',
}) {
  const ownIds = new Set();
  const ownUsernames = new Set();
  if (ownIdentitySet) {
    for (const id of ownIdentitySet) {
      const strId = String(id || '').trim();
      if (!strId) continue;
      if (strId.startsWith('@')) {
        const handle = normalizeUsername(strId);
        if (handle) ownUsernames.add(handle);
        continue;
      }
      const bare = extractBareUserId(strId);
      if (bare) ownIds.add(bare);
    }
  }

  const ownerNorm = normalizePhone(ownerNumber, defaultCountryCode);
  if (ownerNorm) ownIds.add(ownerNorm);
  const ownerBare = extractBareUserId(ownerNumber);
  if (ownerBare) ownIds.add(ownerBare);

  const botLidUser = extractBareUserId(botLid);
  if (botLidUser) ownIds.add(botLidUser);

  // 1. Direct reply to a message previously sent by the bot (sent-message tracker)
  if (contextInfo?.stanzaId && sentMessageTracker?.has(contextInfo.stanzaId)) {
    return true;
  }

  if (ownIds.size === 0 && ownUsernames.size === 0) {
    return false;
  }

  // Optional backwards-compatible resolved phone fallbacks
  if (resolvedQuotedPhone && ownIds.has(resolvedQuotedPhone)) {
    return true;
  }
  if (Array.isArray(resolvedMentionPhones) && resolvedMentionPhones.some((p) => ownIds.has(p))) {
    return true;
  }

  if (contextInfo) {
    // 2. Direct reply to a message authored by any of our own IDs (LID or phone)
    if (contextInfo.participant) {
      const partBare = extractBareUserId(contextInfo.participant);
      if (partBare && ownIds.has(partBare)) {
        return true;
      }
      if (!isLidJid(contextInfo.participant)) {
        const partNorm = normalizePhone(contextInfo.participant, defaultCountryCode);
        if (partNorm && ownIds.has(partNorm)) {
          return true;
        }
      }
    }

    // 3. Explicit @mention in mentionedJid array (both @lid and @s.whatsapp.net)
    const mentions = Array.isArray(contextInfo.mentionedJid) ? contextInfo.mentionedJid : [];
    for (const jid of mentions) {
      const strJid = String(jid || '');
      const mBare = extractBareUserId(strJid);
      if (mBare && ownIds.has(mBare)) {
        return true;
      }
      if (!isLidJid(strJid)) {
        const mNorm = normalizePhone(strJid, defaultCountryCode);
        if (mNorm && ownIds.has(mNorm)) {
          return true;
        }
      }
    }
  }

  // 4. Any "@<digits>" token in the message text compared directly against the own identity set
  const textTokens = extractAtDigitTokens(text);
  for (const digits of textTokens) {
    if (ownIds.has(digits)) {
      return true;
    }
  }

  // 5. Any "@username" token in the message text compared directly against ownUsernames
  if (ownUsernames.size > 0) {
    const handleTokens = extractAtUsernameTokens(text);
    for (const handle of handleTokens) {
      if (ownUsernames.has(handle)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Check if a chat is the owner's "Message Yourself" self-chat.
 * Accepts optional resolvedRemotePhone when remoteJid is an @lid resolved to a PN, and optional ownIdentitySet.
 * @param {{ remoteJid: string, ownerNumber?: string, botLid?: string, ownIdentitySet?: Set<string> | string[] | null, resolvedRemotePhone?: string, defaultCountryCode?: string }} params
 */
export function isOwnerSelfChat({
  remoteJid,
  ownerNumber,
  botLid = '',
  ownIdentitySet = null,
  resolvedRemotePhone = '',
  defaultCountryCode = '20',
}) {
  if (!remoteJid || remoteJid.endsWith('@g.us')) return false;
  const ownerNorm = normalizePhone(ownerNumber, defaultCountryCode);

  if (ownerNorm && resolvedRemotePhone && resolvedRemotePhone === ownerNorm) {
    return true;
  }

  if (!isLidJid(remoteJid)) {
    const remoteNorm = normalizePhone(remoteJid, defaultCountryCode);
    if (ownerNorm && remoteNorm === ownerNorm) return true;
  }

  const remoteBare = extractBareUserId(remoteJid);
  if (remoteBare && ownIdentitySet) {
    for (const id of ownIdentitySet) {
      if (extractBareUserId(id) === remoteBare) return true;
    }
  }

  const botLidUser = extractBareUserId(botLid);
  return Boolean(botLidUser && remoteBare === botLidUser);
}
