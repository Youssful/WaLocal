import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { composeLmStudioBaseUrl, isUsername, normalizeContactId, parseLmStudioHostPort } from '../config.js';
import { parseAgentResponse } from '../llm.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

const MAX_BODY_BYTES = 256 * 1024;
const SESSION_TTL_MS = 24 * 60 * 60_000;
const LOGIN_WINDOW_MS = 60_000;
const MAX_LOGIN_ATTEMPTS = 10;

const STATIC_FILES = new Map([
  ['/', { file: 'index.html', mime: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', mime: 'text/html; charset=utf-8' }],
  ['/style.css', { file: 'style.css', mime: 'text/css; charset=utf-8' }],
  ['/app.js', { file: 'app.js', mime: 'application/javascript; charset=utf-8' }],
]);

function sha256(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest();
}

function timingSafeCompare(a, b) {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function isLocalHostname(hostname) {
  const clean = String(hostname || '').toLowerCase();
  return clean === 'localhost' || clean === '127.0.0.1';
}

export function openBrowserUrl(url) {
  try {
    let child;
    if (process.platform === 'win32') {
      child = spawn('cmd', ['/c', 'start', '', url], {
        stdio: 'ignore',
        windowsHide: true,
        detached: true,
      });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], {
        stdio: 'ignore',
        detached: true,
      });
    } else {
      child = spawn('xdg-open', [url], {
        stdio: 'ignore',
        detached: true,
      });
    }
    child.on('error', () => {});
    child.unref();
  } catch {
    // Non-fatal on headless environments
  }
}

export class GuiServer {
  constructor({
    settingsManager,
    stateStore,
    memoryStore,
    promptManager,
    llmClient,
    chatRegistry,
    bot,
    eventBus,
    logger,
    qrRenderer = null,
  }) {
    this.settingsManager = settingsManager;
    this.stateStore = stateStore;
    this.memoryStore = memoryStore;
    this.promptManager = promptManager;
    this.llmClient = llmClient;
    this.chatRegistry = chatRegistry;
    this.bot = bot;
    this.eventBus = eventBus;
    this.logger = logger;
    this.qrRenderer = qrRenderer || ((text) => QRCode.toDataURL(text, { width: 280, margin: 2 }));

    this.server = null;
    this.port = null;
    this.sseClients = new Set();
    this.sessions = new Map(); // token -> expiresAtMs
    this.failedLogins = [];
    this._heartbeatTimer = null;
    this._latestQrDataUrl = null;
    this._busListeners = [];
  }

  _getPassword() {
    return String(this.settingsManager.getConfig()?.gui?.password || '');
  }

  _isAllowedHost(hostHeader) {
    if (!hostHeader || typeof hostHeader !== 'string') return false;
    const raw = hostHeader.trim().toLowerCase();
    const portStr = this.port ? String(this.port) : '';
    const allowed = new Set(['localhost', '127.0.0.1']);
    if (portStr) {
      allowed.add(`localhost:${portStr}`);
      allowed.add(`127.0.0.1:${portStr}`);
    }
    return allowed.has(raw);
  }

  _isAllowedOrigin(originHeader) {
    if (!originHeader) return true;
    try {
      const parsed = new URL(originHeader);
      if (parsed.protocol !== 'http:') return false;
      if (!isLocalHostname(parsed.hostname)) return false;
      if (this.port && parsed.port && Number(parsed.port) !== this.port) return false;
      return true;
    } catch {
      return false;
    }
  }

  _pruneSessions() {
    const now = Date.now();
    for (const [token, exp] of this.sessions.entries()) {
      if (exp <= now) this.sessions.delete(token);
    }
  }

  _extractToken(req, urlObj) {
    const auth = req.headers.authorization || '';
    if (auth.startsWith('Bearer ')) {
      return auth.slice(7).trim();
    }
    if (urlObj.pathname === '/api/events') {
      return urlObj.searchParams.get('token') || '';
    }
    return '';
  }

  _isAuthenticated(req, urlObj) {
    const password = this._getPassword();
    if (!password) return true;
    this._pruneSessions();
    const token = this._extractToken(req, urlObj);
    if (!token) return false;
    const exp = this.sessions.get(token);
    return Boolean(exp && exp > Date.now());
  }

  _sendJson(res, statusCode, payload) {
    if (res.writableEnded) return;
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
    });
    res.end(body);
  }

  _readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let bytes = 0;
      const chunks = [];
      req.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_BODY_BYTES) {
          reject(Object.assign(new Error('حجم الطلب كبير جداً.'), { statusCode: 413 }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (chunks.length === 0) return resolve({});
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve(text.trim() ? JSON.parse(text) : {});
        } catch {
          reject(Object.assign(new Error('تنسيق JSON غير صالح.'), { statusCode: 400 }));
        }
      });
      req.on('error', (err) => reject(err));
    });
  }

  async _renderQrDataUrl(qrString) {
    if (!qrString) {
      this._latestQrDataUrl = null;
      return null;
    }
    try {
      const dataUrl = await this.qrRenderer(qrString);
      this._latestQrDataUrl = dataUrl;
      return dataUrl;
    } catch (err) {
      this.logger?.warn(`Failed to render QR data URL: ${err.message}`);
      return null;
    }
  }

  _broadcastSse(eventName, data) {
    if (this.sseClients.size === 0) return;
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.sseClients) {
      try {
        res.write(payload);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  _attachEventBus() {
    if (!this.eventBus) return;

    const onStatus = (status) => {
      this._broadcastSse('status', status);
    };
    const onQr = async ({ qr }) => {
      const dataUrl = await this._renderQrDataUrl(qr);
      this._broadcastSse('qr', { qrDataUrl: dataUrl, hasQr: Boolean(dataUrl) });
    };
    const onFeed = (entry) => {
      this._broadcastSse('feed', entry);
    };
    const onSettings = (safeSettings) => {
      this._broadcastSse('settings', safeSettings);
    };
    const onChats = () => {
      this._broadcastSse('chats', { updatedAt: Date.now() });
    };

    this.eventBus.on('status', onStatus);
    this.eventBus.on('qr', onQr);
    this.eventBus.on('feed', onFeed);
    this.eventBus.on('settings', onSettings);
    this.eventBus.on('chats', onChats);

    this._busListeners = [
      ['status', onStatus],
      ['qr', onQr],
      ['feed', onFeed],
      ['settings', onSettings],
      ['chats', onChats],
    ];
  }

  _detachEventBus() {
    if (!this.eventBus) return;
    for (const [evt, fn] of this._busListeners) {
      this.eventBus.off(evt, fn);
    }
    this._busListeners = [];
  }

  async start({ openBrowser = false } = {}) {
    const startPort = Math.max(1024, Number(this.settingsManager.getConfig()?.gui?.port) || 3030);

    const server = http.createServer((req, res) => {
      this._handleRequest(req, res).catch((err) => {
        this.logger?.error(`GUI server error: ${err.message}`);
        this._sendJson(res, err.statusCode || 500, {
          ok: false,
          error: err.statusCode ? err.message : 'حصل خطأ داخلي في لوحة التحكم.',
        });
      });
    });

    this.server = server;

    let boundPort = null;
    for (let attempt = 0; attempt < 20; attempt++) {
      const candidatePort = startPort + attempt;
      try {
        await new Promise((resolve, reject) => {
          const onError = (err) => {
            server.off('listening', onListen);
            reject(err);
          };
          const onListen = () => {
            server.off('error', onError);
            resolve();
          };
          server.once('error', onError);
          server.once('listening', onListen);
          server.listen(candidatePort, '127.0.0.1');
        });
        boundPort = candidatePort;
        break;
      } catch (err) {
        if (err && err.code === 'EADDRINUSE') {
          continue;
        }
        throw err;
      }
    }

    if (!boundPort) {
      throw new Error(`Could not find an open local port starting from ${startPort}`);
    }

    this.port = boundPort;
    this._attachEventBus();

    // Pre-render QR if one is already active
    const existingQr = this.bot?.getCurrentQr?.();
    if (existingQr) {
      await this._renderQrDataUrl(existingQr);
    }

    this._heartbeatTimer = setInterval(() => {
      for (const res of this.sseClients) {
        try {
          res.write(': ping\n\n');
        } catch {
          this.sseClients.delete(res);
        }
      }
    }, 20_000);
    this._heartbeatTimer.unref?.();

    const url = `http://localhost:${this.port}`;
    console.log(`Dashboard: ${url}`);
    this.logger?.info(`Dashboard: ${url}`);

    if (openBrowser) {
      openBrowserUrl(url);
    }

    return { port: this.port, url };
  }

  async stop() {
    this._detachEventBus();
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    for (const res of this.sseClients) {
      try {
        res.end();
      } catch {
        // Ignore
      }
    }
    this.sseClients.clear();

    if (this.server) {
      await new Promise((resolve) => this.server.close(() => resolve()));
      this.server = null;
    }
  }

  async _buildStatusPayload({ refreshHealth = false } = {}) {
    const botStatus = this.bot?.getStatusSnapshot
      ? this.bot.getStatusSnapshot()
      : {
          connectionState: 'disconnected',
          loggedInNumber: '',
          loggedInMasked: '',
          hasQr: false,
          paused: this.stateStore.isPaused(),
          activeModel: this.stateStore.getActiveModel(),
          queuePending: this.llmClient.getPendingCount(),
          uptimeMs: 0,
        };

    const qrRaw = this.bot?.getCurrentQr?.() || null;
    if (qrRaw && !this._latestQrDataUrl) {
      await this._renderQrDataUrl(qrRaw);
    } else if (!qrRaw) {
      this._latestQrDataUrl = null;
    }

    const health = await this.llmClient.checkHealth({ useCache: !refreshHealth });

    return {
      ...botStatus,
      qrDataUrl: this._latestQrDataUrl,
      lmStudio: {
        online: Boolean(health.online),
        models: Array.isArray(health.models) ? health.models : [],
        error: health.error || null,
        baseUrl: this.settingsManager.getConfig().lmStudio.baseUrl,
      },
      activeTakeovers: Object.keys(this.stateStore.getActiveTakeovers()).length,
    };
  }

  async _handleRequest(req, res) {
    // 1. Strict localhost Host & Origin verification (blocks DNS rebinding & CSRF)
    if (!this._isAllowedHost(req.headers.host)) {
      return this._sendJson(res, 403, { ok: false, error: 'مرفوض: الهوست غير مسموح.' });
    }
    if (!this._isAllowedOrigin(req.headers.origin)) {
      return this._sendJson(res, 403, { ok: false, error: 'مرفوض: مصدر الطلب غير مسموح.' });
    }

    const urlObj = new URL(req.url || '/', `http://127.0.0.1:${this.port || 3030}`);
    const pathname = urlObj.pathname;
    const method = (req.method || 'GET').toUpperCase();

    // 2. Serve static frontend assets (confined to PUBLIC_DIR)
    if (method === 'GET' && STATIC_FILES.has(pathname)) {
      const meta = STATIC_FILES.get(pathname);
      const resolved = path.resolve(PUBLIC_DIR, meta.file);
      if (!resolved.startsWith(PUBLIC_DIR + path.sep)) {
        return this._sendJson(res, 403, { ok: false, error: 'مسار غير مسموح.' });
      }
      if (!fs.existsSync(resolved)) {
        return this._sendJson(res, 404, { ok: false, error: 'الملف غير موجود.' });
      }
      const content = fs.readFileSync(resolved);
      res.writeHead(200, {
        'Content-Type': meta.mime,
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
      });
      res.end(content);
      return;
    }

    // 3. Auth endpoints (unauthenticated)
    if (pathname === '/api/auth/status' && method === 'GET') {
      const passwordRequired = Boolean(this._getPassword());
      return this._sendJson(res, 200, {
        ok: true,
        passwordRequired,
        authenticated: this._isAuthenticated(req, urlObj),
      });
    }

    if (pathname === '/api/auth/login' && method === 'POST') {
      const password = this._getPassword();
      if (!password) {
        return this._sendJson(res, 200, { ok: true, token: '' });
      }
      const now = Date.now();
      this.failedLogins = this.failedLogins.filter((t) => now - t < LOGIN_WINDOW_MS);
      if (this.failedLogins.length >= MAX_LOGIN_ATTEMPTS) {
        return this._sendJson(res, 429, {
          ok: false,
          error: 'محاولات تسجيل دخول كتير، استنى دقيقة وحاول تاني.',
        });
      }
      const body = await this._readJsonBody(req);
      const provided = typeof body.password === 'string' ? body.password : '';
      if (!timingSafeCompare(provided, password)) {
        this.failedLogins.push(now);
        return this._sendJson(res, 401, { ok: false, error: 'كلمة السر غير صحيحة.' });
      }
      const token = crypto.randomBytes(32).toString('hex');
      this.sessions.set(token, now + SESSION_TTL_MS);
      return this._sendJson(res, 200, { ok: true, token });
    }

    if (pathname === '/api/auth/logout' && method === 'POST') {
      const token = this._extractToken(req, urlObj);
      if (token) this.sessions.delete(token);
      return this._sendJson(res, 200, { ok: true });
    }

    // 4. Protect all remaining /api/* routes when gui.password is set
    if (pathname.startsWith('/api/')) {
      if (!this._isAuthenticated(req, urlObj)) {
        return this._sendJson(res, 401, { ok: false, error: 'مطلوب تسجيل الدخول أولاً.' });
      }
      return await this._handleApiRoute(method, pathname, urlObj, req, res);
    }

    return this._sendJson(res, 404, { ok: false, error: 'المسار غير موجود.' });
  }

  async _handleApiRoute(method, pathname, urlObj, req, res) {
    // --- SSE Live Events ---
    if (pathname === '/api/events' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Content-Type-Options': 'nosniff',
      });
      res.write(': connected\n\n');
      this.sseClients.add(res);

      req.on('close', () => {
        this.sseClients.delete(res);
      });

      const status = await this._buildStatusPayload({ refreshHealth: false });
      res.write(`event: status\ndata: ${JSON.stringify(status)}\n\n`);
      res.write(`event: qr\ndata: ${JSON.stringify({ qrDataUrl: status.qrDataUrl, hasQr: Boolean(status.qrDataUrl) })}\n\n`);
      if (this.eventBus) {
        res.write(`event: feed_init\ndata: ${JSON.stringify({ events: this.eventBus.getFeed(200) })}\n\n`);
      }
      return;
    }

    // --- Status & Bot Control ---
    if (pathname === '/api/status' && method === 'GET') {
      const refresh = urlObj.searchParams.get('refresh') === '1';
      const status = await this._buildStatusPayload({ refreshHealth: refresh });
      return this._sendJson(res, 200, { ok: true, status });
    }

    if (pathname === '/api/bot/toggle' && method === 'POST') {
      const body = await this._readJsonBody(req);
      if (typeof body.paused !== 'boolean') {
        return this._sendJson(res, 400, { ok: false, error: 'قيمة paused لازم تكون true أو false.' });
      }
      this.stateStore.setPaused(body.paused);
      this.eventBus?.pushFeed({
        type: 'system',
        preview: body.paused ? 'تم إيقاف البوت مؤقتاً من لوحة التحكم.' : 'تم تشغيل البوت من لوحة التحكم.',
        level: 'info',
      });
      const status = await this._buildStatusPayload();
      this.eventBus?.emitStatus(status);
      return this._sendJson(res, 200, { ok: true, paused: body.paused, status });
    }

    if (pathname === '/api/whatsapp/reconnect' && method === 'POST') {
      if (!this.bot?.reconnectWithoutLogout) {
        return this._sendJson(res, 503, { ok: false, error: 'خدمة واتساب غير متاحة حالياً.' });
      }
      const result = await this.bot.reconnectWithoutLogout();
      return this._sendJson(res, result.ok ? 200 : 400, result);
    }

    if (pathname === '/api/whatsapp/logout' && method === 'POST') {
      if (!this.bot?.logoutAndReconnect) {
        return this._sendJson(res, 503, { ok: false, error: 'خدمة واتساب غير متاحة حالياً.' });
      }
      const result = await this.bot.logoutAndReconnect();
      return this._sendJson(res, result.ok ? 200 : 400, result);
    }

    if (pathname === '/api/whatsapp/send-help' && method === 'POST') {
      if (!this.bot?.sendHelpToSelfChat) {
        return this._sendJson(res, 503, { ok: false, error: 'خدمة واتساب غير متاحة حالياً.' });
      }
      const result = await this.bot.sendHelpToSelfChat({ force: true });
      return this._sendJson(res, result.ok ? 200 : 400, result);
    }

    // --- Settings ---
    if (pathname === '/api/settings' && method === 'GET') {
      return this._sendJson(res, 200, {
        ok: true,
        settings: this.settingsManager.getSafePublicSettings(),
      });
    }

    if (pathname === '/api/settings' && method === 'PUT') {
      const body = await this._readJsonBody(req);
      const result = this.settingsManager.update(body);
      if (!result.ok) {
        return this._sendJson(res, 400, { ok: false, error: result.errors.join(' '), errors: result.errors });
      }
      // If GUI changed password to empty, clear active sessions; if changed to new password, invalidate old ones
      if (body?.gui && Object.prototype.hasOwnProperty.call(body.gui, 'password')) {
        this.sessions.clear();
      }
      return this._sendJson(res, 200, { ok: true, settings: result.settings });
    }

    if (pathname === '/api/settings/reset' && method === 'POST') {
      const body = await this._readJsonBody(req);
      const result = this.settingsManager.resetSection(body.section);
      if (!result.ok) {
        return this._sendJson(res, 400, { ok: false, error: result.errors.join(' ') });
      }
      return this._sendJson(res, 200, { ok: true, settings: result.settings });
    }

    // --- LM Studio Connection Test ---
    if (pathname === '/api/lmstudio/test' && method === 'POST') {
      const body = await this._readJsonBody(req);
      const cfg = this.settingsManager.getConfig();
      const currentHP = parseLmStudioHostPort(cfg.lmStudio.baseUrl);
      const host = body.host !== undefined ? String(body.host).trim() : currentHP.host;
      const port = body.port !== undefined ? Number(body.port) : currentHP.port;
      const protocol = body.protocol === 'https' ? 'https' : currentHP.protocol;

      if (!host || /\s|[/?#@\\]/.test(host)) {
        return this._sendJson(res, 400, { ok: false, error: 'عنوان السيرفر (Host/IP) غير صحيح.' });
      }
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return this._sendJson(res, 400, { ok: false, error: 'رقم البورت لازم يكون بين 1 و 65535.' });
      }

      const testBaseUrl = composeLmStudioBaseUrl(host, port, protocol);
      const providedKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      const effectiveKey =
        providedKey && !providedKey.startsWith('••••') ? providedKey : cfg.lmStudio.apiKey || 'lm-studio';

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4500);
      try {
        const resp = await fetch(`${testBaseUrl}/models`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${effectiveKey}` },
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (!resp.ok) {
          return this._sendJson(res, 200, {
            ok: false,
            online: false,
            baseUrl: testBaseUrl,
            models: [],
            error: `السيرفر رد بكود خطأ HTTP ${resp.status} — تأكد من إعدادات Local Server في LM Studio.`,
          });
        }
        const data = await resp.json();
        const models = Array.isArray(data?.data) ? data.data.map((m) => m.id).filter(Boolean) : [];
        return this._sendJson(res, 200, {
          ok: true,
          online: true,
          baseUrl: testBaseUrl,
          models,
          message:
            models.length > 0
              ? `الاتصال شغال تمام! تم العثور على ${models.length} موديل جاهز.`
              : 'الاتصال شغال، بس مفيش موديل متحمّل حالياً جوه LM Studio.',
        });
      } catch (err) {
        clearTimeout(timer);
        const code = err?.cause?.code || err?.name || '';
        const friendly =
          code === 'AbortError'
            ? 'انتهت مهلة الاتصال — تأكد إن LM Studio مفتوح وعلى نفس الشبكة.'
            : 'LM Studio مش شغال أو غير قابل للوصول — افتح Local Server في LM Studio وتأكد من العنوان والبورت.';
        return this._sendJson(res, 200, {
          ok: false,
          online: false,
          baseUrl: testBaseUrl,
          models: [],
          error: friendly,
        });
      }
    }

    // --- Persona, Multi-Personas, Style, Examples & Test Box ---
    if (pathname === '/api/persona' && method === 'GET') {
      const pState = this.settingsManager.getPersonasState();
      return this._sendJson(res, 200, {
        ok: true,
        persona: this.settingsManager.getConfig().persona,
        activePersonaId: pState.activePersonaId,
        personas: pState.personas,
        styleMd: this.promptManager.styleText,
        examplesMd: this.promptManager.examplesRaw,
        examplePairs: this.promptManager.examplePairs,
      });
    }

    if (pathname === '/api/persona' && method === 'PUT') {
      const body = await this._readJsonBody(req);
      if (body.persona !== undefined) {
        if (body.personaId) {
          const patch = {
            ...body.persona,
            ...(body.profileName !== undefined ? { name: body.profileName } : {}),
          };
          const resUpdate = this.settingsManager.updatePersona(body.personaId, patch);
          if (!resUpdate.ok) {
            return this._sendJson(res, 400, { ok: false, error: resUpdate.errors.join(' ') });
          }
        } else {
          const resUpdate = this.settingsManager.update({ persona: body.persona });
          if (!resUpdate.ok) {
            return this._sendJson(res, 400, { ok: false, error: resUpdate.errors.join(' ') });
          }
          if (body.profileName !== undefined) {
            const active = this.settingsManager.getActivePersona();
            if (active) {
              const rn = this.settingsManager.updatePersona(active.id, { name: body.profileName });
              if (!rn.ok) {
                return this._sendJson(res, 400, { ok: false, error: rn.errors.join(' ') });
              }
            }
          }
        }
      }
      if (typeof body.styleMd === 'string') {
        this.promptManager.saveStyle(body.styleMd);
      }
      if (typeof body.examplesMd === 'string') {
        this.promptManager.saveExamples(body.examplesMd);
      }
      const pState = this.settingsManager.getPersonasState();
      return this._sendJson(res, 200, {
        ok: true,
        persona: this.settingsManager.getConfig().persona,
        activePersonaId: pState.activePersonaId,
        personas: pState.personas,
        styleMd: this.promptManager.styleText,
        examplesMd: this.promptManager.examplesRaw,
        examplePairs: this.promptManager.examplePairs,
      });
    }

    if (pathname === '/api/personas' && method === 'GET') {
      return this._sendJson(res, 200, {
        ok: true,
        ...this.settingsManager.getPersonasState(),
      });
    }

    if (pathname === '/api/personas' && method === 'POST') {
      const body = await this._readJsonBody(req);
      const activate = body.activate !== undefined ? Boolean(body.activate) : true;
      const result = this.settingsManager.createPersona(body, { activate });
      if (!result.ok) {
        return this._sendJson(res, 400, { ok: false, error: result.errors.join(' ') });
      }
      return this._sendJson(res, 200, {
        ok: true,
        created: result.persona,
        persona: this.settingsManager.getConfig().persona,
        activePersonaId: result.activePersonaId,
        personas: result.personas,
      });
    }

    const personaActivateMatch = pathname.match(/^\/api\/personas\/([^/]+)\/activate$/);
    if (personaActivateMatch && method === 'POST') {
      const id = decodeURIComponent(personaActivateMatch[1]);
      const result = this.settingsManager.selectPersona(id);
      if (!result.ok) {
        return this._sendJson(res, 404, { ok: false, error: result.errors.join(' ') });
      }
      return this._sendJson(res, 200, {
        ok: true,
        persona: this.settingsManager.getConfig().persona,
        activePersonaId: result.activePersonaId,
        personas: result.personas,
      });
    }

    const personaItemMatch = pathname.match(/^\/api\/personas\/([^/]+)$/);
    if (personaItemMatch && method === 'PUT') {
      const id = decodeURIComponent(personaItemMatch[1]);
      const body = await this._readJsonBody(req);
      const result = this.settingsManager.updatePersona(id, body);
      if (!result.ok) {
        return this._sendJson(res, 400, { ok: false, error: result.errors.join(' ') });
      }
      return this._sendJson(res, 200, {
        ok: true,
        updated: result.persona,
        persona: this.settingsManager.getConfig().persona,
        activePersonaId: result.activePersonaId,
        personas: result.personas,
      });
    }

    if (personaItemMatch && method === 'DELETE') {
      const id = decodeURIComponent(personaItemMatch[1]);
      const result = this.settingsManager.deletePersona(id);
      if (!result.ok) {
        return this._sendJson(res, 400, { ok: false, error: result.errors.join(' ') });
      }
      return this._sendJson(res, 200, {
        ok: true,
        deleted: result.deleted,
        persona: this.settingsManager.getConfig().persona,
        activePersonaId: result.activePersonaId,
        personas: result.personas,
      });
    }

    if (pathname === '/api/persona/examples' && method === 'POST') {
      const body = await this._readJsonBody(req);
      if (body.action === 'add') {
        const u = String(body.user || '').trim();
        const m = String(body.assistant || '').trim();
        if (!u || !m) {
          return this._sendJson(res, 400, { ok: false, error: 'اكتب رسالة المرسل والرد المتوقع عشان تضيف المثال.' });
        }
        const saved = this.promptManager.addExamplePair(u, m);
        return this._sendJson(res, 200, { ok: true, ...saved });
      }
      if (body.action === 'remove') {
        const saved = this.promptManager.removeExamplePair(body.index);
        if (!saved) {
          return this._sendJson(res, 400, { ok: false, error: 'رقم المثال غير صحيح.' });
        }
        return this._sendJson(res, 200, { ok: true, ...saved });
      }
      return this._sendJson(res, 400, { ok: false, error: 'إجراء غير مدعوم.' });
    }

    if (pathname === '/api/persona/test' && method === 'POST') {
      const body = await this._readJsonBody(req);
      const sampleMessage = String(body.message || '').trim();
      if (!sampleMessage) {
        return this._sendJson(res, 400, { ok: false, error: 'اكتب رسالة تجريبية الأول عشان نختبر الرد.' });
      }
      if (sampleMessage.length > 2000) {
        return this._sendJson(res, 400, { ok: false, error: 'الرسالة التجريبية طويلة جداً (أقصى حد 2000 حرف).' });
      }

      const health = await this.llmClient.checkHealth({ useCache: false });
      if (!health.online) {
        return this._sendJson(res, 200, {
          ok: false,
          error: 'LM Studio مش شغال حالياً — افتح Local Server وجرب تاني.',
        });
      }

      const contactNote = typeof body.contactNote === 'string' && body.contactNote.trim() ? body.contactNote.trim().slice(0, 500) : null;
      const previewPersona =
        body.persona && typeof body.persona === 'object'
          ? { ...this.settingsManager.getConfig().persona, ...body.persona }
          : this.settingsManager.getConfig().persona;

      const cfg = this.settingsManager.getConfig();
      const agentConfig = cfg.agent || {};
      const messages = this.promptManager.buildMessages({
        incomingText: sampleMessage,
        contactNote,
        persona: previewPersona,
        agentConfig,
        styleOverride: this.stateStore.getStyleOverride(),
      });

      const activeModel = this.stateStore.getActiveModel();
      const reply = await this.llmClient.complete(messages, { model: activeModel });
      if (!reply) {
        return this._sendJson(res, 200, {
          ok: false,
          error: 'الموديل مرجعش رد — تأكد إن الموديل متحمّل في LM Studio.',
        });
      }

      const decision = parseAgentResponse(reply, {
        allowReactions: agentConfig.allowReactions !== false,
        allowSilent: agentConfig.allowSilent !== false,
        allowAiSplit: agentConfig.allowAiSplit !== false,
        maxMessages: Math.max(
          Number(agentConfig.maxAiSplitMessages) || 4,
          Number(cfg.antiBan?.maxSplitMessages) || 2
        ),
        maxCharsPerMessage: Number(cfg.antiBan?.maxReplyCharsPerMessage) || 450,
      });

      if (decision.offTopicIgnored) {
        return this._sendJson(res, 200, {
          ok: true,
          ignoredOffTopic: true,
          noReply: true,
          reaction: null,
          messages: [],
          reply: '',
          note: 'البوت هيختار يتجاهل الرسالة دي بصمت لأنها خارج الموضوع المحدد.',
        });
      }

      return this._sendJson(res, 200, {
        ok: true,
        ignoredOffTopic: false,
        noReply: decision.noReply,
        reaction: decision.reaction,
        messages: decision.messages,
        reply: decision.messages.join('\n'),
        note: decision.noReply
          ? decision.reaction
            ? `البوت هيختار يتفاعل بـ ${decision.reaction} فقط بدون إرسال رسالة نصية.`
            : 'البوت هيختار يسكت بصمت (الكلام انتهى — [[NO_REPLY]]).'
          : '',
      });
    }

    // --- Chats & Groups ---
    if (pathname === '/api/chats' && method === 'GET') {
      return this._sendJson(res, 200, {
        ok: true,
        privateMode: this.settingsManager.getConfig().chats?.privateMode || 'whitelist',
        contacts: this.chatRegistry.listContacts(this.stateStore, this.memoryStore),
        groups: this.chatRegistry.listGroups(this.stateStore, this.memoryStore),
      });
    }

    if (pathname === '/api/chats/contacts' && method === 'POST') {
      const body = await this._readJsonBody(req);
      const cc = this.settingsManager.getConfig().defaultCountryCode || '20';
      const rawInput = String(body.phone || body.username || body.id || '').trim();
      const contactId = normalizeContactId(rawInput, cc);
      const isValidPhone = /^\d{8,15}$/.test(contactId);
      const isValidHandle = isUsername(contactId);
      const isValidLid = contactId.endsWith('@lid');
      if (!contactId || contactId.endsWith('@g.us') || (!isValidPhone && !isValidHandle && !isValidLid)) {
        return this._sendJson(res, 400, {
          ok: false,
          error: 'أدخل رقم هاتف صحيح (مثل 01012345678) أو اسم مستخدم واتساب (مثل @ahmed_99).',
        });
      }
      this.stateStore.addWhitelist(contactId);
      this.chatRegistry.touchPrivateContact(contactId, {
        name: typeof body.name === 'string' ? body.name.trim() : '',
        username: isValidHandle ? contactId : '',
        lid: isValidLid ? contactId : '',
        timestamp: null,
        enabled: true,
      });
      return this._sendJson(res, 200, {
        ok: true,
        phone: contactId,
        contacts: this.chatRegistry.listContacts(this.stateStore, this.memoryStore),
      });
    }

    const contactMatch = pathname.match(/^\/api\/chats\/contacts\/([^/]+)$/);
    if (contactMatch && method === 'PUT') {
      const rawPhone = decodeURIComponent(contactMatch[1]);
      const cc = this.settingsManager.getConfig().defaultCountryCode || '20';
      const phone = normalizeContactId(rawPhone, cc);
      if (!phone || phone.endsWith('@g.us')) {
        return this._sendJson(res, 400, { ok: false, error: 'رقم الهاتف أو اسم المستخدم غير صحيح.' });
      }
      const body = await this._readJsonBody(req);

      if (typeof body.enabled === 'boolean') {
        this.chatRegistry.setContactEnabled(phone, body.enabled, this.stateStore);
      }
      if (body.paused === true) {
        const mins = body.pauseMinutes !== undefined && body.pauseMinutes !== '' ? Number(body.pauseMinutes) : null;
        if (mins !== null && (!Number.isFinite(mins) || mins < 0 || mins > 10080)) {
          return this._sendJson(res, 400, { ok: false, error: 'مدة الإيقاف لازم تكون بالدقائق (رقم صحيح موجب).' });
        }
        this.stateStore.pauseContact(phone, mins && mins > 0 ? mins : null);
      } else if (body.paused === false) {
        this.stateStore.resumeContact(phone);
      }
      if (body.note !== undefined) {
        this.stateStore.setNote(phone, String(body.note || '').slice(0, 500));
      }
      if (body.delayOverrideMs !== undefined) {
        const dRes = this.chatRegistry.setChatDelayOverride(phone, body.delayOverrideMs);
        if (!dRes.ok) {
          return this._sendJson(res, 400, { ok: false, error: dRes.error });
        }
      }
      this.eventBus?.emitChatsChanged();
      return this._sendJson(res, 200, {
        ok: true,
        contacts: this.chatRegistry.listContacts(this.stateStore, this.memoryStore),
      });
    }

    if (pathname === '/api/chats/groups/refresh' && method === 'POST') {
      if (!this.bot?.refreshGroups) {
        return this._sendJson(res, 503, { ok: false, error: 'خدمة واتساب غير متاحة.' });
      }
      const result = await this.bot.refreshGroups();
      if (!result.ok) {
        return this._sendJson(res, 400, result);
      }
      return this._sendJson(res, 200, {
        ok: true,
        count: result.count,
        groups: this.chatRegistry.listGroups(this.stateStore, this.memoryStore),
      });
    }

    const groupMatch = pathname.match(/^\/api\/chats\/groups\/([^/]+)$/);
    if (groupMatch && method === 'PUT') {
      const jid = decodeURIComponent(groupMatch[1]);
      if (!jid.endsWith('@g.us')) {
        return this._sendJson(res, 400, { ok: false, error: 'معرّف الجروب غير صحيح.' });
      }
      const body = await this._readJsonBody(req);
      if (body.mode !== undefined) {
        const updated = this.chatRegistry.setGroupMode(jid, body.mode);
        if (!updated) {
          return this._sendJson(res, 400, { ok: false, error: 'وضع الجروب لازم يكون off أو mention أو all.' });
        }
      }
      if (body.note !== undefined) {
        this.chatRegistry.setGroupNote(jid, String(body.note || ''));
      }
      if (body.delayOverrideMs !== undefined) {
        const dRes = this.chatRegistry.setChatDelayOverride(jid, body.delayOverrideMs);
        if (!dRes.ok) {
          return this._sendJson(res, 400, { ok: false, error: dRes.error });
        }
      }
      if (body.resume === true || body.paused === false) {
        this.stateStore.resumeContact(jid);
        this.eventBus?.pushFeed({
          type: 'system',
          chatJid: jid,
          preview: 'تم إلغاء الإيقاف المؤقت (الاستلام اليدوي) واستئناف الرد في الجروب.',
          level: 'info',
        });
        const status = await this._buildStatusPayload();
        this.eventBus?.emitStatus(status);
      }
      this.eventBus?.emitChatsChanged();
      return this._sendJson(res, 200, {
        ok: true,
        groups: this.chatRegistry.listGroups(this.stateStore, this.memoryStore),
      });
    }

    const memMatch = pathname.match(/^\/api\/chats\/([^/]+)\/memory$/);
    if (memMatch && method === 'GET') {
      const chatKey = decodeURIComponent(memMatch[1]);
      const cc = this.settingsManager.getConfig().defaultCountryCode || '20';
      const normId = normalizeContactId(chatKey, cc);
      const rec = this.chatRegistry?.data?.contacts?.[normId];
      const memKey = normId.endsWith('@g.us') || normId.endsWith('@lid')
        ? normId
        : normId.startsWith('@')
          ? (rec?.lid || normId)
          : `${normId}@s.whatsapp.net`;
      const ctx = this.memoryStore.getContext(memKey);
      return this._sendJson(res, 200, {
        ok: true,
        summary: ctx.summary,
        messages: ctx.recentMessages,
        totalMessages: ctx.totalMessages,
      });
    }

    if (memMatch && method === 'DELETE') {
      const chatKey = decodeURIComponent(memMatch[1]);
      const cleared = this.memoryStore.clearContact(chatKey);
      this.eventBus?.emitChatsChanged();
      return this._sendJson(res, 200, { ok: true, cleared });
    }

    // --- Live Feed ---
    if (pathname === '/api/feed' && method === 'GET') {
      return this._sendJson(res, 200, {
        ok: true,
        events: this.eventBus ? this.eventBus.getFeed(200) : [],
      });
    }

    return this._sendJson(res, 404, { ok: false, error: 'نقطة API غير موجودة.' });
  }
}
