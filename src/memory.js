import fs from 'node:fs';
import path from 'node:path';
import { maskPhone, normalizeContactId } from './config.js';

function sanitizeFileKey(chatId) {
  return String(chatId || 'unknown').replace(/[^a-zA-Z0-9_.-]/g, '_');
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export class MemoryStore {
  constructor({ dataDir, config, logger }) {
    this.memoryDir = path.join(dataDir, 'memory');
    this.config = config;
    this.logger = logger;
    this.groupBuffers = new Map();
    fs.mkdirSync(this.memoryDir, { recursive: true });
  }

  _filePath(chatId) {
    return path.join(this.memoryDir, `${sanitizeFileKey(chatId)}.json`);
  }

  _loadChat(chatId) {
    const filePath = this._filePath(chatId);
    if (!fs.existsSync(filePath)) {
      return {
        chatId,
        summary: '',
        messages: [],
        updatedAt: Date.now(),
      };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return {
        chatId,
        summary: typeof parsed.summary === 'string' ? parsed.summary : '',
        messages: Array.isArray(parsed.messages) ? parsed.messages : [],
        updatedAt: parsed.updatedAt || Date.now(),
      };
    } catch {
      return {
        chatId,
        summary: '',
        messages: [],
        updatedAt: Date.now(),
      };
    }
  }

  _saveChat(chatId, record) {
    record.updatedAt = Date.now();
    atomicWriteJson(this._filePath(chatId), record);
  }

  getContext(chatId) {
    const record = this._loadChat(chatId);
    const limit = Math.max(1, Number(this.config.memory.contextMessages) || 12);
    return {
      summary: record.summary,
      recentMessages: record.messages.slice(-limit),
      totalMessages: record.messages.length,
    };
  }

  appendMessage(chatId, { role, text, senderName = null }) {
    if (!text || !text.trim()) return;
    const record = this._loadChat(chatId);
    record.messages.push({
      role,
      text: text.trim(),
      senderName: senderName || undefined,
      timestamp: Date.now(),
    });
    this._saveChat(chatId, record);
    return record.messages.length;
  }

  /**
   * If a chat's stored messages exceed summarizeThreshold, summarize older turns via LLM
   * into a compact running summary and keep only the newest keepRecentAfterSummary messages.
   */
  async maybeSummarize(chatId, llmClient, modelName) {
    const threshold = Math.max(6, Number(this.config.memory.summarizeThreshold) || 24);
    const keepRecent = Math.max(2, Number(this.config.memory.keepRecentAfterSummary) || 8);
    const maxWords = Math.max(40, Number(this.config.memory.maxSummaryWords) || 120);

    const record = this._loadChat(chatId);
    if (record.messages.length <= threshold) return false;

    const cutoff = record.messages.length - keepRecent;
    if (cutoff <= 0) return false;

    const older = record.messages.slice(0, cutoff);
    const recent = record.messages.slice(cutoff);

    const transcript = older
      .map((m) => `${m.role === 'assistant' ? 'Me' : m.senderName || 'Contact'}: ${m.text}`)
      .join('\n');

    const promptMessages = [
      {
        role: 'system',
        content: `You summarize WhatsApp conversation history into a concise running memory for future replies. Keep key facts, names, dates, commitments, preferences, and tone. Write plain text under ${maxWords} words in the same primary language used in the chat. No bullet headers or commentary.`,
      },
      {
        role: 'user',
        content: `${record.summary ? `Existing summary:\n${record.summary}\n\n` : ''}New older messages to fold into the summary:\n${transcript}`,
      },
    ];

    const updatedSummary = await llmClient.complete(promptMessages, {
      model: modelName,
      temperature: 0.3,
      maxTokens: 220,
    });

    if (!updatedSummary) {
      this.logger?.warn(`Skipping memory summary for ${maskPhone(chatId)} (LM Studio unreachable).`);
      return false;
    }

    record.summary = updatedSummary.trim();
    record.messages = recent;
    this._saveChat(chatId, record);
    this.logger?.info(`Compacted memory for ${maskPhone(chatId)} (folded ${older.length} messages into summary).`);
    return true;
  }

  clearContact(rawNumberOrJid) {
    const normalized = normalizeContactId(rawNumberOrJid, this.config.defaultCountryCode);
    const candidates = new Set([rawNumberOrJid]);
    if (normalized) {
      candidates.add(normalized);
      if (/^\d+$/.test(normalized)) {
        candidates.add(`${normalized}@s.whatsapp.net`);
      }
    }
    let cleared = false;
    for (const id of candidates) {
      const fp = this._filePath(id);
      if (fs.existsSync(fp)) {
        fs.unlinkSync(fp);
        cleared = true;
      }
    }
    return cleared;
  }

  recordGroupMessage(
    groupJid,
    {
      senderName,
      senderJid,
      senderKey = '',
      messageId = '',
      kind = 'text',
      isFromOwner = false,
      replyToName = '',
      replyToPreview = '',
      text,
    }
  ) {
    if (!text || !text.trim()) return;
    const maxLen = Math.max(5, Number(this.config.groups.contextMessages) || 20);
    const list = this.groupBuffers.get(groupJid) || [];
    list.push({
      messageId: messageId || '',
      senderName: senderName || maskPhone(senderKey || senderJid),
      senderKey: senderKey || senderJid || '',
      kind: kind || 'text',
      isFromOwner: Boolean(isFromOwner),
      replyToName: replyToName || '',
      replyToPreview: replyToPreview ? String(replyToPreview).replace(/\s+/g, ' ').trim().slice(0, 120) : '',
      text: text.trim().slice(0, 400),
      timestamp: Date.now(),
    });
    if (list.length > maxLen) {
      list.splice(0, list.length - maxLen);
    }
    this.groupBuffers.set(groupJid, list);
  }

  findGroupMessageById(groupJid, messageId) {
    if (!groupJid || !messageId) return null;
    const list = this.groupBuffers.get(groupJid) || [];
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].messageId && list[i].messageId === messageId) {
        return list[i];
      }
    }
    return null;
  }

  getGroupContext(groupJid) {
    return [...(this.groupBuffers.get(groupJid) || [])];
  }
}
