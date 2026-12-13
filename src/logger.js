import fs from 'node:fs';
import path from 'node:path';
import { maskPhone, redactPhonesInText } from './config.js';

const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function pad(n) {
  return String(n).padStart(2, '0');
}

function getDateStamp(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function getTimeStamp(date = new Date()) {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export class Logger {
  constructor({ logDir, level = 'info', maxFileSizeMB = 5, maxFiles = 14, eventBus = null } = {}) {
    this.logDir = logDir || path.resolve(process.cwd(), 'data', 'logs');
    this.level = LEVELS[level] ?? LEVELS.info;
    this.maxBytes = Math.max(1, Number(maxFileSizeMB) || 5) * 1024 * 1024;
    this.maxFiles = Math.max(1, Number(maxFiles) || 14);
    this.eventBus = eventBus;
    fs.mkdirSync(this.logDir, { recursive: true });
  }

  setLevel(levelName) {
    if (levelName in LEVELS) {
      this.level = LEVELS[levelName];
    }
  }

  _currentLogPath() {
    return path.join(this.logDir, `bot-${getDateStamp()}.log`);
  }

  _rotateIfNeeded(filePath) {
    try {
      if (!fs.existsSync(filePath)) return;
      const stats = fs.statSync(filePath);
      if (stats.size < this.maxBytes) return;

      const stamp = `${Date.now()}`;
      const rotated = filePath.replace(/\.log$/, `-${stamp}.log`);
      fs.renameSync(filePath, rotated);
      this._pruneOldLogs();
    } catch {
      // Never crash the bot due to log rotation
    }
  }

  _pruneOldLogs() {
    try {
      const files = fs
        .readdirSync(this.logDir)
        .filter((f) => f.startsWith('bot-') && f.endsWith('.log'))
        .map((name) => {
          const full = path.join(this.logDir, name);
          return { full, mtime: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);

      for (const old of files.slice(this.maxFiles)) {
        fs.unlinkSync(old.full);
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  _write(levelName, message, meta, { skipFeed = false } = {}) {
    const numeric = LEVELS[levelName] ?? LEVELS.info;
    if (numeric < this.level) return;

    const now = new Date();
    const safeMsg = redactPhonesInText(message);
    const metaStr = meta !== undefined ? ` ${redactPhonesInText(typeof meta === 'string' ? meta : JSON.stringify(meta))}` : '';
    const consoleLine = `[${getTimeStamp(now)}] [${levelName.toUpperCase()}] ${safeMsg}${metaStr}`;
    const fileLine = `[${now.toISOString()}] [${levelName.toUpperCase()}] ${safeMsg}${metaStr}\n`;

    if (levelName === 'error') {
      console.error(consoleLine);
    } else if (levelName === 'warn') {
      console.warn(consoleLine);
    } else {
      console.log(consoleLine);
    }

    if (this.eventBus && !skipFeed && (levelName === 'error' || levelName === 'warn')) {
      this.eventBus.pushFeed({
        type: levelName === 'error' ? 'error' : 'system',
        preview: `${safeMsg}${metaStr}`.trim(),
        level: levelName,
      });
    }

    try {
      const filePath = this._currentLogPath();
      this._rotateIfNeeded(filePath);
      fs.appendFileSync(filePath, fileLine, 'utf8');
    } catch {
      // Ignore disk logging failure
    }
  }

  debug(msg, meta) {
    this._write('debug', msg, meta, { skipFeed: true });
  }

  info(msg, meta) {
    this._write('info', msg, meta, { skipFeed: true });
  }

  warn(msg, meta, opts) {
    this._write('warn', msg, meta, opts);
  }

  error(msg, meta, opts) {
    this._write('error', msg, meta, opts);
  }

  chatIn(jid, senderName, preview) {
    const label = senderName ? `${senderName} (${maskPhone(jid)})` : maskPhone(jid);
    const clean = String(preview || '').replace(/\s+/g, ' ').slice(0, 140);
    this._write('info', `IN  <- ${label}: "${clean}"`, undefined, { skipFeed: true });
  }

  chatOut(jid, preview) {
    const clean = String(preview || '').replace(/\s+/g, ' ').slice(0, 140);
    this._write('info', `OUT -> ${maskPhone(jid)}: "${clean}"`, undefined, { skipFeed: true });
  }
}
