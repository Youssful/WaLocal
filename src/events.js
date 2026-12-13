import { EventEmitter } from 'node:events';
import { maskPhone, redactPhonesInText } from './config.js';

const MAX_FEED_EVENTS = 200;

export class BotEventBus extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(50);
    this._feed = [];
    this._seq = 0;
  }

  /**
   * Append an event to the bounded live feed (last 200 entries) and broadcast it to subscribers.
   * All phone numbers in previews/messages are automatically masked.
   */
  pushFeed({
    type = 'system',
    chatJid = '',
    chatName = '',
    preview = '',
    reason = '',
    reasonCode = '',
    level = 'info',
  }) {
    const entry = {
      id: ++this._seq,
      ts: Date.now(),
      type,
      chatMasked: chatJid ? maskPhone(chatJid) : '',
      chatName: chatName ? redactPhonesInText(String(chatName)).slice(0, 60) : '',
      preview: preview ? redactPhonesInText(String(preview)).replace(/\s+/g, ' ').trim().slice(0, 180) : '',
      reason: reason ? redactPhonesInText(String(reason)) : '',
      reasonCode: reasonCode || '',
      level,
    };

    this._feed.push(entry);
    if (this._feed.length > MAX_FEED_EVENTS) {
      this._feed.splice(0, this._feed.length - MAX_FEED_EVENTS);
    }

    this.emit('feed', entry);
    return entry;
  }

  getFeed(limit = MAX_FEED_EVENTS) {
    const max = Math.max(1, Math.min(MAX_FEED_EVENTS, Number(limit) || MAX_FEED_EVENTS));
    return this._feed.slice(-max);
  }

  emitStatus(statusPayload) {
    this.emit('status', statusPayload);
  }

  emitQr(qrPayload) {
    this.emit('qr', qrPayload);
  }

  emitSettingsChanged(snapshot) {
    this.emit('settings', snapshot);
  }

  emitChatsChanged() {
    this.emit('chats');
  }
}
