// Local WhatsApp LM Studio Bot Dashboard (Vanilla JS, 100% offline, safe DOM bindings)

const state = {
  token: '',
  passwordRequired: false,
  activeTab: 'status',
  status: null,
  settings: null,
  persona: null,
  chats: { privateMode: 'whitelist', contacts: [], groups: [] },
  feed: [],
  feedFilter: 'all',
  sse: null,
  sseDisconnected: false,
  uptimeTimer: null,
  pendingResetSection: null,
  activeMemoryChatKey: null,
  editingPersonaId: null,
  isCreatingPersona: false,
  confirmDeletePersonaId: null,
};

const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else node.setAttribute(k, String(v));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

let toastTimer = null;
function showToast(message, isError = false) {
  const box = $('toast');
  box.textContent = message;
  box.className = isError ? 'toast toast-error' : 'toast';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.add('hidden'), 3500);
}

async function apiFetch(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (state.token) {
    headers['Authorization'] = `Bearer ${state.token}`;
  }

  const res = await fetch(url, {
    ...options,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  if (res.status === 401 && url !== '/api/auth/login') {
    state.token = '';
    showLoginOverlay();
    throw new Error('مطلوب تسجيل الدخول أولاً.');
  }

  const data = await res.json().catch(() => ({ ok: false, error: 'استجابة غير متوقعة من السيرفر.' }));
  if (!res.ok && data.ok !== false) {
    data.ok = false;
  }
  return data;
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const parts = [];
  if (d > 0) parts.push(`${d}d`);
  if (h > 0 || d > 0) parts.push(`${h}h`);
  if (m > 0 || h > 0 || d > 0) parts.push(`${m}m`);
  parts.push(`${s}s`);
  return parts.join(' ');
}

function formatTime(ts) {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return new Date(ts).toLocaleTimeString();
  }
}

function formatDateTime(ts) {
  if (!ts) return 'لم يرسل بعد';
  try {
    return new Date(ts).toLocaleString('ar-EG', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch {
    return new Date(ts).toLocaleString();
  }
}

/* ==================== AUTH ==================== */
function showLoginOverlay() {
  $('login-overlay').classList.remove('hidden');
  $('login-error').classList.add('hidden');
  $('login-password').value = '';
  setTimeout(() => $('login-password').focus(), 50);
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
}

function hideLoginOverlay() {
  $('login-overlay').classList.add('hidden');
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pw = $('login-password').value;
  $('login-error').classList.add('hidden');
  try {
    const res = await apiFetch('/api/auth/login', { method: 'POST', body: { password: pw } });
    if (!res.ok) {
      $('login-error').textContent = res.error || 'كلمة السر غير صحيحة.';
      $('login-error').classList.remove('hidden');
      return;
    }
    state.token = res.token || '';
    hideLoginOverlay();
    await bootDashboard();
  } catch (err) {
    $('login-error').textContent = err.message || 'تعذر تسجيل الدخول.';
    $('login-error').classList.remove('hidden');
  }
});

$('header-logout-gui-btn').addEventListener('click', async () => {
  try {
    await apiFetch('/api/auth/logout', { method: 'POST' });
  } catch {
    // Ignore
  }
  state.token = '';
  showLoginOverlay();
});

/* ==================== NAVIGATION ==================== */
function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('hidden', panel.id !== `tab-${tabName}`);
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });
}

document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

/* ==================== TAB 1: STATUS ==================== */
function renderStatus(st) {
  if (!st) return;
  state.status = st;

  const waLabels = {
    connected: { text: 'متصل', pill: 'واتساب: متصل', cls: 'pill-ok' },
    qr: { text: 'في انتظار مسح QR', pill: 'واتساب: امسح QR', cls: 'pill-warn' },
    connecting: { text: 'جاري الاتصال...', pill: 'واتساب: جاري الاتصال', cls: 'pill-warn' },
    disconnected: { text: 'غير متصل', pill: 'واتساب: غير متصل', cls: 'pill-bad' },
  };
  const waInfo = waLabels[st.connectionState] || waLabels.disconnected;

  $('stat-wa-state').textContent = waInfo.text;
  $('stat-wa-number').textContent = st.loggedInNumber
    ? `الرقم المربوط: ${st.loggedInNumber}`
    : 'الرقم المربوط: يتعرف تلقائياً بعد المسح';

  const headerWa = $('header-wa-badge');
  headerWa.textContent = waInfo.pill;
  headerWa.className = `status-pill ${waInfo.cls}`;

  if (st.lmStudio) {
    const lmOnline = Boolean(st.lmStudio.online);
    $('stat-lm-state').textContent = lmOnline ? 'شغّال (Online)' : 'متوقف (Offline)';
    $('stat-lm-model').textContent = `الموديل: ${st.activeModel || '—'}`;
    const headerLm = $('header-lm-badge');
    headerLm.textContent = lmOnline ? `LM Studio: شغّال` : 'LM Studio: متوقف';
    headerLm.className = `status-pill ${lmOnline ? 'pill-ok' : 'pill-bad'}`;
  }

  $('stat-queue').textContent = String(st.queuePending ?? 0);
  $('stat-takeovers').textContent = `استلام يدوي نشط: ${st.activeTakeovers ?? 0}`;
  $('stat-uptime').textContent = formatDuration(st.uptimeMs || 0);

  const toggle = $('global-bot-toggle');
  const isRunning = !st.paused;
  toggle.checked = isRunning;
  $('global-bot-toggle-label').textContent = isRunning ? 'شغّال' : 'متوقف';

  renderQr(st.qrDataUrl);
}

function renderQr(qrDataUrl) {
  const card = $('qr-card');
  const img = $('qr-image');
  if (qrDataUrl) {
    img.src = qrDataUrl;
    card.classList.remove('hidden');
  } else {
    img.removeAttribute('src');
    card.classList.add('hidden');
  }
}

$('global-bot-toggle').addEventListener('change', async (e) => {
  const paused = !e.target.checked;
  try {
    const res = await apiFetch('/api/bot/toggle', { method: 'POST', body: { paused } });
    if (!res.ok) {
      e.target.checked = !paused;
      showToast(res.error || 'تعذر تغيير حالة البوت.', true);
      return;
    }
    if (res.status) renderStatus(res.status);
    showToast(paused ? 'تم إيقاف البوت مؤقتاً.' : 'تم تشغيل البوت.');
  } catch (err) {
    e.target.checked = !paused;
    showToast(err.message, true);
  }
});

$('refresh-status-btn').addEventListener('click', async () => {
  try {
    const res = await apiFetch('/api/status?refresh=1');
    if (res.ok && res.status) {
      renderStatus(res.status);
      showToast('تم تحديث الحالة.');
    }
  } catch (err) {
    showToast(err.message, true);
  }
});

$('wa-reconnect-btn').addEventListener('click', async () => {
  const btn = $('wa-reconnect-btn');
  btn.disabled = true;
  try {
    const res = await apiFetch('/api/whatsapp/reconnect', { method: 'POST' });
    if (!res.ok) {
      showToast(res.error || 'تعذر إعادة الاتصال.', true);
      return;
    }
    showToast('جاري إعادة الاتصال بواتساب بدون مسح QR...');
  } catch (err) {
    showToast(err.message, true);
  } finally {
    setTimeout(() => {
      btn.disabled = false;
    }, 2000);
  }
});

$('wa-logout-btn').addEventListener('click', () => {
  $('wa-logout-confirm').classList.remove('hidden');
});
$('wa-logout-no').addEventListener('click', () => {
  $('wa-logout-confirm').classList.add('hidden');
});
$('wa-logout-yes').addEventListener('click', async () => {
  $('wa-logout-confirm').classList.add('hidden');
  try {
    const res = await apiFetch('/api/whatsapp/logout', { method: 'POST' });
    if (!res.ok) {
      showToast(res.error || 'فشل تسجيل الخروج.', true);
      return;
    }
    showToast('تم تسجيل الخروج — انتظر ثواني لظهور كود QR الجديد.');
  } catch (err) {
    showToast(err.message, true);
  }
});

/* ==================== TAB 2: LM STUDIO ==================== */
function updateUrlPreview() {
  const host = ($('lm-host').value || 'localhost').trim();
  const port = ($('lm-port').value || '1234').trim();
  const proto = state.settings?.lmStudio?.protocol || 'http';
  $('lm-url-preview').textContent = `${proto}://${host}:${port}/v1`;
}

function populateModelsDropdown(models, currentModel) {
  const select = $('lm-model-select');
  select.textContent = '';
  if (!Array.isArray(models) || models.length === 0) {
    select.appendChild(el('option', { value: '', textContent: '— مفيش موديلات متاحة حالياً —' }));
    return;
  }
  select.appendChild(el('option', { value: '', textContent: '— اختر موديل من القائمة —' }));
  for (const m of models) {
    const opt = el('option', { value: m, textContent: m });
    if (m === currentModel) opt.selected = true;
    select.appendChild(opt);
  }
}

$('lm-host').addEventListener('input', updateUrlPreview);
$('lm-port').addEventListener('input', updateUrlPreview);

$('lm-model-select').addEventListener('change', (e) => {
  if (e.target.value) {
    $('lm-model-manual').value = e.target.value;
  }
});

$('lm-test-btn').addEventListener('click', async () => {
  const btn = $('lm-test-btn');
  const box = $('lm-test-result');
  btn.disabled = true;
  box.textContent = 'جاري اختبار الاتصال بـ LM Studio...';
  box.className = 'test-result';
  try {
    const res = await apiFetch('/api/lmstudio/test', {
      method: 'POST',
      body: {
        host: $('lm-host').value.trim(),
        port: Number($('lm-port').value),
        apiKey: $('lm-apikey').value.trim(),
      },
    });
    if (res.online) {
      box.textContent = res.message || 'الاتصال شغال تمام!';
      box.className = 'test-result ok';
      populateModelsDropdown(res.models, $('lm-model-manual').value.trim());
    } else {
      box.textContent = res.error || 'LM Studio مش شغال، افتح Local Server.';
      box.className = 'test-result err';
    }
  } catch (err) {
    box.textContent = err.message || 'فشل الاتصال.';
    box.className = 'test-result err';
  } finally {
    btn.disabled = false;
  }
});

$('lmstudio-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = {
    lmStudio: {
      host: $('lm-host').value.trim(),
      port: Number($('lm-port').value),
      model: $('lm-model-manual').value.trim(),
      temperature: Number($('lm-temperature').value),
      maxTokens: Number($('lm-maxtokens').value),
      requestTimeoutMs: Number($('lm-timeout').value),
    },
  };
  const keyVal = $('lm-apikey').value.trim();
  if (keyVal && !keyVal.startsWith('••••')) {
    payload.lmStudio.apiKey = keyVal;
  }

  try {
    const res = await apiFetch('/api/settings', { method: 'PUT', body: payload });
    if (!res.ok) {
      showToast(res.error || 'تأكد من صحة القيم.', true);
      return;
    }
    applySettingsToForms(res.settings);
    showToast('تم حفظ وتطبيق إعدادات LM Studio فوراً.');
  } catch (err) {
    showToast(err.message, true);
  }
});

/* ==================== TAB 3: PERSONA & TOPIC ==================== */
const PERSONA_LANG_LABELS = { match: 'نفس لغة المرسل', egyptian: 'مصري عامي' };
const PERSONA_LEN_LABELS = { very_short: 'قصير جداً', short: 'قصير', medium: 'متوسط' };
const PERSONA_EMOJI_LABELS = { none: 'بدون إيموجي', few: 'إيموجي قليل', many: 'إيموجي كتير' };

function loadPersonaIntoForm(profile, { isNew = false } = {}) {
  const p = profile || {};
  state.isCreatingPersona = isNew;
  state.editingPersonaId = isNew ? null : p.id || null;

  const isActive = !isNew && state.persona?.activePersonaId && p.id === state.persona.activePersonaId;
  $('persona-editor-title').textContent = isNew
    ? 'إنشاء شخصية جديدة (هتتفعل تلقائياً بعد الحفظ)'
    : isActive
      ? `تعديل الشخصية النشطة: ${p.name || 'الافتراضية'}`
      : `تعديل الشخصية: ${p.name || ''}`;
  $('cancel-new-persona-btn').classList.toggle('hidden', !isNew && isActive);
  $('persona-save-btn').textContent = isNew ? 'إنشاء وتفعيل الشخصية' : 'حفظ الشخصية والأسلوب';

  $('persona-profile-name').value = isNew ? '' : p.name || 'الافتراضية';
  $('persona-name').value = p.displayName || '';
  $('persona-language').value = p.languageMode || 'match';
  $('persona-length').value = p.replyLength || 'short';
  $('persona-emoji').value = p.emojiUsage || 'few';
  $('persona-desc').value = p.description || '';
  $('persona-topic').value = p.topic || '';
  $('persona-stay-on-topic').checked = Boolean(p.stayOnTopic);
  $('persona-offtopic').value = p.offTopicBehavior || 'check_later';
  $('off-topic-behavior-wrap').classList.toggle('hidden', !p.stayOnTopic);
}

function renderPersonasList(personas, activeId) {
  const list = $('personas-list');
  const countEl = $('personas-count');
  if (!list) return;
  const items = Array.isArray(personas) ? personas : [];
  if (countEl) countEl.textContent = String(items.length);
  list.textContent = '';

  if (items.length === 0) {
    list.appendChild(el('div', { className: 'empty-state', textContent: 'مفيش شخصيات محفوظة حالياً.' }));
    return;
  }

  for (const p of items) {
    const isActive = p.id === activeId;
    const isEditing = !state.isCreatingPersona && state.editingPersonaId === p.id;
    const isConfirmDelete = state.confirmDeletePersonaId === p.id;
    const metaParts = [
      PERSONA_LANG_LABELS[p.languageMode] || 'نفس لغة المرسل',
      PERSONA_LEN_LABELS[p.replyLength] || 'قصير',
      PERSONA_EMOJI_LABELS[p.emojiUsage] || 'إيموجي قليل',
    ];
    if (p.displayName) metaParts.unshift(`الاسم: ${p.displayName}`);
    const previewText = (p.topic || p.description || '').replace(/\s+/g, ' ').trim();

    const actions = [];
    if (!isActive) {
      actions.push(
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-sm',
          textContent: 'تفعيل',
          onClick: async () => {
            try {
              const res = await apiFetch(`/api/personas/${encodeURIComponent(p.id)}/activate`, { method: 'POST' });
              if (!res.ok) {
                showToast(res.error || 'تعذر تفعيل الشخصية.', true);
                return;
              }
              state.isCreatingPersona = false;
              state.editingPersonaId = p.id;
              state.confirmDeletePersonaId = null;
              renderPersona({ ...state.persona, ...res });
              showToast(`تم تفعيل الشخصية: ${p.name}`);
            } catch (err) {
              showToast(err.message, true);
            }
          },
        })
      );
    }

    actions.push(
      el('button', {
        type: 'button',
        className: isEditing ? 'btn btn-secondary btn-sm' : 'btn btn-ghost btn-sm',
        textContent: isEditing ? 'قيد التعديل' : 'تعديل',
        onClick: () => {
          state.confirmDeletePersonaId = null;
          loadPersonaIntoForm(p, { isNew: false });
          renderPersonasList(state.persona?.personas || [], state.persona?.activePersonaId);
          $('persona-form').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        },
      })
    );

    if (items.length > 1) {
      actions.push(
        el('button', {
          type: 'button',
          className: isConfirmDelete ? 'btn btn-danger btn-sm' : 'btn btn-danger-outline btn-sm',
          textContent: isConfirmDelete ? 'تأكيد الحذف؟' : 'حذف',
          onClick: async () => {
            if (!isConfirmDelete) {
              state.confirmDeletePersonaId = p.id;
              renderPersonasList(state.persona?.personas || [], state.persona?.activePersonaId);
              return;
            }
            try {
              const res = await apiFetch(`/api/personas/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
              if (!res.ok) {
                showToast(res.error || 'تعذر حذف الشخصية.', true);
                return;
              }
              state.confirmDeletePersonaId = null;
              if (state.editingPersonaId === p.id) {
                state.editingPersonaId = res.activePersonaId;
              }
              renderPersona({ ...state.persona, ...res });
              showToast(`تم حذف الشخصية: ${p.name}`);
            } catch (err) {
              showToast(err.message, true);
            }
          },
        })
      );
    }

    const identityChildren = [
      el('div', { className: 'btn-row' }, [
        el('span', { className: 'entity-name', textContent: p.name }),
        isActive ? el('span', { className: 'feed-badge reply', textContent: 'نشطة الآن' }) : null,
      ]),
      el('span', { className: 'entity-meta', textContent: metaParts.join(' • ') }),
    ];
    if (previewText) {
      identityChildren.push(
        el('span', {
          className: 'muted',
          textContent: previewText.length > 120 ? `${previewText.slice(0, 117)}...` : previewText,
        })
      );
    }

    list.appendChild(
      el('div', { className: 'entity-card' }, [
        el('div', { className: 'entity-top' }, [
          el('div', { className: 'entity-identity' }, identityChildren),
          el('div', { className: 'btn-row' }, actions),
        ]),
      ])
    );
  }
}

function renderPersona(data) {
  if (!data) return;
  state.persona = { ...(state.persona || {}), ...data };
  const personas = Array.isArray(state.persona.personas) ? state.persona.personas : [];
  const activeId = state.persona.activePersonaId || personas[0]?.id || null;

  if (!state.isCreatingPersona) {
    const target =
      personas.find((x) => x.id === state.editingPersonaId) ||
      personas.find((x) => x.id === activeId) || {
        id: activeId,
        name: 'الافتراضية',
        ...(state.persona.persona || {}),
      };
    loadPersonaIntoForm(target, { isNew: false });
  }

  renderPersonasList(personas, activeId);

  if (typeof data.styleMd === 'string') {
    $('persona-style-md').value = data.styleMd;
  }
  if (typeof data.examplesMd === 'string') {
    $('persona-examples-raw').value = data.examplesMd;
  }
  if (Array.isArray(data.examplePairs)) {
    renderExamplePairs(data.examplePairs);
  }
}

function renderExamplePairs(pairs) {
  const list = $('examples-list');
  list.textContent = '';
  if (!Array.isArray(pairs) || pairs.length === 0) {
    list.appendChild(el('div', { className: 'empty-state', textContent: 'مفيش أمثلة حالياً — ضيف مثال تحت عشان البوت يتعلم أسلوبك.' }));
    return;
  }
  pairs.forEach((pair, idx) => {
    const item = el('div', { className: 'example-item' }, [
      el('div', { className: 'example-text' }, [
        el('div', {}, [el('strong', { textContent: 'المرسل: ' }), pair.user]),
        el('div', {}, [el('strong', { textContent: 'ردك: ' }), pair.assistant]),
      ]),
      el('button', {
        type: 'button',
        className: 'btn btn-danger-outline btn-sm',
        textContent: 'حذف',
        onClick: async () => {
          const res = await apiFetch('/api/persona/examples', {
            method: 'POST',
            body: { action: 'remove', index: idx },
          });
          if (res.ok) {
            $('persona-examples-raw').value = res.examplesRaw || '';
            renderExamplePairs(res.examplePairs || []);
            showToast('تم حذف المثال.');
          } else {
            showToast(res.error || 'تعذر الحذف.', true);
          }
        },
      }),
    ]);
    list.appendChild(item);
  });
}

$('persona-stay-on-topic').addEventListener('change', (e) => {
  $('off-topic-behavior-wrap').classList.toggle('hidden', !e.target.checked);
});

$('new-persona-btn').addEventListener('click', () => {
  state.confirmDeletePersonaId = null;
  loadPersonaIntoForm(
    {
      displayName: '',
      languageMode: 'match',
      replyLength: 'short',
      emojiUsage: 'few',
      description: '',
      topic: '',
      stayOnTopic: false,
      offTopicBehavior: 'check_later',
    },
    { isNew: true }
  );
  renderPersonasList(state.persona?.personas || [], state.persona?.activePersonaId);
  $('persona-profile-name').focus();
});

$('cancel-new-persona-btn').addEventListener('click', () => {
  state.isCreatingPersona = false;
  state.editingPersonaId = state.persona?.activePersonaId || null;
  state.confirmDeletePersonaId = null;
  renderPersona(state.persona);
});

$('persona-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const profileName = $('persona-profile-name').value.trim();
  if (!profileName) {
    showToast('اكتب اسم لملف الشخصية الأول.', true);
    $('persona-profile-name').focus();
    return;
  }
  const personaPayload = {
    displayName: $('persona-name').value.trim(),
    languageMode: $('persona-language').value,
    replyLength: $('persona-length').value,
    emojiUsage: $('persona-emoji').value,
    description: $('persona-desc').value.trim(),
    topic: $('persona-topic').value.trim(),
    stayOnTopic: $('persona-stay-on-topic').checked,
    offTopicBehavior: $('persona-offtopic').value,
  };
  const styleMd = $('persona-style-md').value;

  try {
    if (state.isCreatingPersona) {
      const created = await apiFetch('/api/personas', {
        method: 'POST',
        body: { name: profileName, ...personaPayload, activate: true },
      });
      if (!created.ok) {
        showToast(created.error || 'تعذر إنشاء الشخصية.', true);
        return;
      }
      if (state.persona && styleMd !== state.persona.styleMd) {
        await apiFetch('/api/persona', { method: 'PUT', body: { styleMd } });
      }
      state.isCreatingPersona = false;
      state.editingPersonaId = created.activePersonaId;
      state.confirmDeletePersonaId = null;
      renderPersona({ ...state.persona, ...created, styleMd });
      showToast(`تم إنشاء وتفعيل الشخصية "${profileName}" بنجاح.`);
      return;
    }

    const res = await apiFetch('/api/persona', {
      method: 'PUT',
      body: {
        personaId: state.editingPersonaId || state.persona?.activePersonaId || undefined,
        profileName,
        persona: personaPayload,
        styleMd,
      },
    });
    if (!res.ok) {
      showToast(res.error || 'تعذر حفظ الشخصية.', true);
      return;
    }
    state.confirmDeletePersonaId = null;
    renderPersona(res);
    showToast('تم حفظ الشخصية والأسلوب وتطبيقهم فوراً.');
  } catch (err) {
    showToast(err.message, true);
  }
});

$('add-example-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const user = $('ex-user-input').value.trim();
  const assistant = $('ex-me-input').value.trim();
  if (!user || !assistant) return;
  try {
    const res = await apiFetch('/api/persona/examples', {
      method: 'POST',
      body: { action: 'add', user, assistant },
    });
    if (!res.ok) {
      showToast(res.error || 'تعذر إضافة المثال.', true);
      return;
    }
    $('ex-user-input').value = '';
    $('ex-me-input').value = '';
    $('persona-examples-raw').value = res.examplesRaw || '';
    renderExamplePairs(res.examplePairs || []);
    showToast('تمت إضافة المثال وحفظ examples.md.');
  } catch (err) {
    showToast(err.message, true);
  }
});

$('toggle-raw-examples-btn').addEventListener('click', () => {
  const isRaw = !$('examples-raw-wrap').classList.contains('hidden');
  $('examples-raw-wrap').classList.toggle('hidden', isRaw);
  $('examples-visual-wrap').classList.toggle('hidden', !isRaw);
  $('toggle-raw-examples-btn').textContent = isRaw ? 'تعديل النص الخام' : 'العرض السهل';
});

$('save-raw-examples-btn').addEventListener('click', async () => {
  try {
    const res = await apiFetch('/api/persona', {
      method: 'PUT',
      body: { examplesMd: $('persona-examples-raw').value },
    });
    if (!res.ok) {
      showToast(res.error || 'تعذر حفظ examples.md.', true);
      return;
    }
    renderPersona(res);
    showToast('تم حفظ examples.md وتحديث الأمثلة.');
  } catch (err) {
    showToast(err.message, true);
  }
});

$('persona-test-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('persona-test-btn');
  const out = $('persona-test-output');
  btn.disabled = true;
  out.textContent = 'جاري توليد الرد التجريبي من LM Studio...';
  out.classList.remove('hidden');

  try {
    const res = await apiFetch('/api/persona/test', {
      method: 'POST',
      body: {
        message: $('test-sample-msg').value.trim(),
        contactNote: $('test-contact-note').value.trim(),
        persona: {
          displayName: $('persona-name').value.trim(),
          languageMode: $('persona-language').value,
          replyLength: $('persona-length').value,
          emojiUsage: $('persona-emoji').value,
          description: $('persona-desc').value.trim(),
          topic: $('persona-topic').value.trim(),
          stayOnTopic: $('persona-stay-on-topic').checked,
          offTopicBehavior: $('persona-offtopic').value,
        },
      },
    });
    if (!res.ok) {
      out.textContent = res.error || 'تعذر توليد الرد.';
    } else if (res.ignoredOffTopic) {
      out.textContent = res.note || 'تم تجاهل الرسالة لأنها خارج الموضوع.';
    } else {
      const lines = [];
      if (res.reaction) lines.push(`تفاعل (Reaction): ${res.reaction}`);
      if (res.noReply) {
        lines.push(res.note || 'القرار: صمت بدون رسالة نصية.');
      } else if (Array.isArray(res.messages) && res.messages.length > 1) {
        lines.push(`رد البوت المتوقع (مقسّم إلى ${res.messages.length} رسائل):`);
        res.messages.forEach((m, i) => lines.push(`${i + 1}) ${m}`));
      } else {
        lines.push(`رد البوت المتوقع:\n${res.reply}`);
      }
      out.textContent = lines.join('\n');
    }
  } catch (err) {
    out.textContent = err.message || 'حصل خطأ أثناء الاختبار.';
  } finally {
    btn.disabled = false;
  }
});

/* ==================== TAB 4: CHATS & GROUPS ==================== */
function renderChats(data) {
  if (!data) return;
  state.chats = data;
  $('private-mode-select').value = data.privateMode || 'whitelist';
  $('contacts-count').textContent = String(data.contacts?.length || 0);
  $('groups-count').textContent = String(data.groups?.length || 0);

  // Contacts
  const cList = $('contacts-list');
  cList.textContent = '';
  if (!data.contacts || data.contacts.length === 0) {
    cList.appendChild(el('div', { className: 'empty-state', textContent: 'مفيش جهات اتصال حالياً. ضيف رقم فوق أو استنى رسالة.' }));
  } else {
    for (const c of data.contacts) {
      const pauseStatus = c.permanentPaused
        ? 'موقوف يدوياً'
        : c.pauseExpiresAt
          ? `موقوف مؤقتاً حتى ${formatTime(c.pauseExpiresAt)}`
          : 'نشط';

      const noteInput = el('input', {
        type: 'text',
        value: c.note || '',
        placeholder: 'ملاحظة خاصة (مثلاً: مديري، خليك رسمي)',
        'aria-label': `ملاحظة لـ ${c.name || c.maskedPhone}`,
      });
      const delayInput = el('input', {
        type: 'number',
        dir: 'ltr',
        min: '500',
        max: '60000',
        value: c.delayOverrideMs ?? '',
        placeholder: 'تأخير مخصص (ms)',
        'aria-label': `تأخير الرد لـ ${c.name || c.maskedPhone}`,
      });
      const pauseMinsInput = el('input', {
        type: 'number',
        dir: 'ltr',
        min: '0',
        max: '10080',
        placeholder: 'دقائق (فارغ=دائم)',
        'aria-label': `مدة إيقاف ${c.name || c.maskedPhone}`,
      });

      const enabledCheck = el('input', {
        type: 'checkbox',
        'aria-label': `تفعيل الرد لـ ${c.name || c.maskedPhone}`,
        onChange: async (e) => {
          const res = await apiFetch(`/api/chats/contacts/${encodeURIComponent(c.phone)}`, {
            method: 'PUT',
            body: { enabled: e.target.checked },
          });
          if (res.ok) {
            renderChats({ ...state.chats, contacts: res.contacts });
            showToast(e.target.checked ? 'تم تفعيل الرد للرقم.' : 'تم تعطيل الرد للرقم.');
          } else {
            e.target.checked = !e.target.checked;
            showToast(res.error || 'تعذر التحديث.', true);
          }
        },
      });
      enabledCheck.checked = Boolean(c.enabled);

      const card = el('div', { className: 'entity-card' }, [
        el('div', { className: 'entity-top' }, [
          el('div', { className: 'entity-identity' }, [
            el('span', { className: 'entity-name', textContent: c.name ? `${c.name} (${c.maskedPhone})` : c.maskedPhone }),
            el('span', {
              className: 'entity-meta',
              textContent: `آخر رسالة: ${formatDateTime(c.lastMessageAt)} • الحالة: ${pauseStatus} • الذاكرة: ${c.memoryMessages || 0} رسالة`,
            }),
          ]),
          el('label', { className: 'toggle-row' }, [enabledCheck, el('span', { textContent: c.enabled ? 'مفعّل' : 'معطّل' })]),
        ]),
        el('div', { className: 'entity-controls' }, [
          el('div', { className: 'field' }, [el('label', { textContent: 'ملاحظة عن الشخص' }), noteInput]),
          el('div', { className: 'field' }, [el('label', { textContent: 'تأخير الرد (ms)' }), delayInput]),
          el('div', { className: 'field' }, [el('label', { textContent: 'مدة الإيقاف المؤقت' }), pauseMinsInput]),
        ]),
        el('div', { className: 'entity-actions' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-primary btn-sm',
            textContent: 'حفظ الملاحظة والتأخير',
            onClick: async () => {
              const res = await apiFetch(`/api/chats/contacts/${encodeURIComponent(c.phone)}`, {
                method: 'PUT',
                body: {
                  note: noteInput.value.trim(),
                  delayOverrideMs: delayInput.value.trim() === '' ? null : Number(delayInput.value),
                },
              });
              if (res.ok) {
                renderChats({ ...state.chats, contacts: res.contacts });
                showToast('تم حفظ بيانات جهة الاتصال.');
              } else {
                showToast(res.error || 'تعذر الحفظ.', true);
              }
            },
          }),
          c.paused
            ? el('button', {
                type: 'button',
                className: 'btn btn-secondary btn-sm',
                textContent: 'إلغاء الإيقاف واستئناف الرد',
                onClick: async () => {
                  const res = await apiFetch(`/api/chats/contacts/${encodeURIComponent(c.phone)}`, {
                    method: 'PUT',
                    body: { paused: false },
                  });
                  if (res.ok) {
                    renderChats({ ...state.chats, contacts: res.contacts });
                    showToast('تم استئناف الرد للرقم.');
                  }
                },
              })
            : el('button', {
                type: 'button',
                className: 'btn btn-ghost btn-sm',
                textContent: 'إيقاف مؤقت',
                onClick: async () => {
                  const res = await apiFetch(`/api/chats/contacts/${encodeURIComponent(c.phone)}`, {
                    method: 'PUT',
                    body: {
                      paused: true,
                      pauseMinutes: pauseMinsInput.value.trim() ? Number(pauseMinsInput.value) : null,
                    },
                  });
                  if (res.ok) {
                    renderChats({ ...state.chats, contacts: res.contacts });
                    showToast('تم إيقاف الرد لهذا الرقم.');
                  } else {
                    showToast(res.error || 'تعذر الإيقاف.', true);
                  }
                },
              }),
          el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-sm',
            textContent: 'عرض الذاكرة',
            onClick: () => openMemoryModal(c.phone, c.name ? `${c.name} (${c.maskedPhone})` : c.maskedPhone),
          }),
        ]),
      ]);
      cList.appendChild(card);
    }
  }

  // Groups
  const gList = $('groups-list');
  gList.textContent = '';
  if (!data.groups || data.groups.length === 0) {
    gList.appendChild(el('div', { className: 'empty-state', textContent: 'مفيش جروبات محمّلة حالياً. اربط واتساب واضغط "تحديث الجروبات من واتساب".' }));
  } else {
    for (const g of data.groups) {
      const modeSelect = el('select', { 'aria-label': `وضع الجروب ${g.name}` }, [
        el('option', { value: 'off', textContent: 'معطّل (لا يرد)' }),
        el('option', { value: 'mention', textContent: 'عند المنشن أو الرد فقط (آمن)' }),
        el('option', { value: 'all', textContent: 'الرد على كل الرسائل (خطر على الحساب)' }),
      ]);
      modeSelect.value = g.mode || 'off';

      const riskWarn = el('div', {
        className: `warn-banner ${g.mode === 'all' ? '' : 'hidden'}`,
        textContent: 'تحذير مهم: اختيار "الرد على كل الرسائل" في الجروب بيزود خطر حظر حساب واتساب بشكل كبير. الأفضل استخدام "عند المنشن أو الرد فقط".',
      });

      modeSelect.addEventListener('change', async () => {
        riskWarn.classList.toggle('hidden', modeSelect.value !== 'all');
        const res = await apiFetch(`/api/chats/groups/${encodeURIComponent(g.jid)}`, {
          method: 'PUT',
          body: { mode: modeSelect.value },
        });
        if (res.ok) {
          renderChats({ ...state.chats, groups: res.groups });
          showToast('تم تحديث وضع الجروب فوراً.');
        } else {
          showToast(res.error || 'تعذر تحديث الجروب.', true);
        }
      });

      const gNote = el('input', {
        type: 'text',
        value: g.note || '',
        placeholder: 'ملاحظة خاصة بالجروب (مثلاً: جروب الشغل — خليك رسمي)',
        'aria-label': `ملاحظة جروب ${g.name}`,
      });
      const gDelay = el('input', {
        type: 'number',
        dir: 'ltr',
        min: '500',
        max: '60000',
        value: g.delayOverrideMs ?? '',
        placeholder: 'تأخير مخصص (ms)',
        'aria-label': `تأخير جروب ${g.name}`,
      });

      const gCard = el('div', { className: 'entity-card' }, [
        el('div', { className: 'entity-top' }, [
          el('div', { className: 'entity-identity' }, [
            el('span', { className: 'entity-name', textContent: g.name || g.maskedJid }),
            el('span', {
              className: 'entity-meta',
              textContent: `${g.participantsCount ? `${g.participantsCount} عضو • ` : ''}الذاكرة: ${g.memoryMessages || 0} رسالة${g.pauseExpiresAt ? ` • استلام يدوي حتى ${formatTime(g.pauseExpiresAt)}` : ''}`,
            }),
          ]),
        ]),
        riskWarn,
        el('div', { className: 'entity-controls' }, [
          el('div', { className: 'field' }, [el('label', { textContent: 'وضع الرد في الجروب' }), modeSelect]),
          el('div', { className: 'field' }, [el('label', { textContent: 'ملاحظة الجروب' }), gNote]),
          el('div', { className: 'field' }, [el('label', { textContent: 'تأخير الرد (ms)' }), gDelay]),
        ]),
        el('div', { className: 'entity-actions' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-primary btn-sm',
            textContent: 'حفظ إعدادات الجروب',
            onClick: async () => {
              const res = await apiFetch(`/api/chats/groups/${encodeURIComponent(g.jid)}`, {
                method: 'PUT',
                body: {
                  note: gNote.value.trim(),
                  delayOverrideMs: gDelay.value.trim() === '' ? null : Number(gDelay.value),
                },
              });
              if (res.ok) {
                renderChats({ ...state.chats, groups: res.groups });
                showToast('تم حفظ إعدادات الجروب.');
              } else {
                showToast(res.error || 'تعذر الحفظ.', true);
              }
            },
          }),
          g.pauseExpiresAt
            ? el('button', {
                type: 'button',
                className: 'btn btn-secondary btn-sm',
                textContent: 'إلغاء الإيقاف واستئناف الرد',
                onClick: async () => {
                  const res = await apiFetch(`/api/chats/groups/${encodeURIComponent(g.jid)}`, {
                    method: 'PUT',
                    body: { resume: true },
                  });
                  if (res.ok) {
                    renderChats({ ...state.chats, groups: res.groups });
                    showToast('تم إلغاء الاستلام اليدوي واستئناف الرد في الجروب.');
                  } else {
                    showToast(res.error || 'تعذر إلغاء الإيقاف.', true);
                  }
                },
              })
            : null,
          el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-sm',
            textContent: 'عرض الذاكرة',
            onClick: () => openMemoryModal(g.jid, g.name || g.maskedJid),
          }),
        ]),
      ]);
      gList.appendChild(gCard);
    }
  }
}

$('private-mode-select').addEventListener('change', async (e) => {
  const mode = e.target.value;
  try {
    const res = await apiFetch('/api/settings', { method: 'PUT', body: { chats: { privateMode: mode } } });
    if (!res.ok) {
      showToast(res.error || 'تعذر تغيير الوضع.', true);
      return;
    }
    await loadChats();
    showToast('تم تحديث وضع الشاتات الخاصة فوراً.');
  } catch (err) {
    showToast(err.message, true);
  }
});

$('add-contact-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const phone = $('new-contact-phone').value.trim();
  const name = $('new-contact-name').value.trim();
  try {
    const res = await apiFetch('/api/chats/contacts', { method: 'POST', body: { phone, name } });
    if (!res.ok) {
      showToast(res.error || 'رقم أو اسم مستخدم غير صحيح.', true);
      return;
    }
    $('new-contact-phone').value = '';
    $('new-contact-name').value = '';
    renderChats({ ...state.chats, contacts: res.contacts });
    showToast(`تمت إضافة ${res.phone || phone} للقائمة المسموحة.`);
  } catch (err) {
    showToast(err.message, true);
  }
});

$('refresh-chats-btn').addEventListener('click', async () => {
  await loadChats();
  showToast('تم تحديث القائمة.');
});

$('refresh-groups-btn').addEventListener('click', async () => {
  const btn = $('refresh-groups-btn');
  btn.disabled = true;
  try {
    const res = await apiFetch('/api/chats/groups/refresh', { method: 'POST' });
    if (!res.ok) {
      showToast(res.error || 'تعذر تحديث الجروبات.', true);
      return;
    }
    renderChats({ ...state.chats, groups: res.groups });
    showToast(`تم تحديث ${res.count || 0} جروب من واتساب.`);
  } catch (err) {
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

/* ==================== MEMORY MODAL ==================== */
async function openMemoryModal(chatKey, label) {
  state.activeMemoryChatKey = chatKey;
  $('memory-modal-title').textContent = `ذاكرة: ${label}`;
  $('memory-modal-subtitle').textContent = 'الملخص التراكمي وآخر الرسائل اللي البوت فاكرها للمحادثة دي.';
  $('memory-clear-confirm').classList.add('hidden');
  $('memory-modal').classList.remove('hidden');
  $('memory-summary-box').textContent = 'جاري التحميل...';
  $('memory-messages-list').textContent = '';

  try {
    const res = await apiFetch(`/api/chats/${encodeURIComponent(chatKey)}/memory`);
    if (!res.ok) {
      $('memory-summary-box').textContent = res.error || 'تعذر تحميل الذاكرة.';
      return;
    }
    $('memory-summary-box').textContent = res.summary || 'لا يوجد ملخص تراكمي بعد.';
    $('memory-count').textContent = String(res.totalMessages || 0);
    const list = $('memory-messages-list');
    list.textContent = '';
    if (!res.messages || res.messages.length === 0) {
      list.appendChild(el('div', { className: 'empty-state', textContent: 'لا توجد رسائل محفوظة في الذاكرة.' }));
    } else {
      for (const m of res.messages) {
        const who = m.role === 'assistant' ? 'البوت' : (m.senderName || 'المرسل');
        list.appendChild(
          el('div', { className: `memory-msg ${m.role === 'assistant' ? 'assistant' : 'user'}` }, [
            el('strong', { textContent: `${who}: ` }),
            m.text || '',
          ])
        );
      }
    }
  } catch (err) {
    $('memory-summary-box').textContent = err.message;
  }
}

$('memory-close-btn').addEventListener('click', () => $('memory-modal').classList.add('hidden'));
$('memory-clear-btn').addEventListener('click', () => $('memory-clear-confirm').classList.remove('hidden'));
$('memory-clear-no').addEventListener('click', () => $('memory-clear-confirm').classList.add('hidden'));
$('memory-clear-yes').addEventListener('click', async () => {
  if (!state.activeMemoryChatKey) return;
  try {
    const res = await apiFetch(`/api/chats/${encodeURIComponent(state.activeMemoryChatKey)}/memory`, {
      method: 'DELETE',
    });
    if (res.ok) {
      $('memory-clear-confirm').classList.add('hidden');
      $('memory-modal').classList.add('hidden');
      await loadChats();
      showToast('تم مسح ذاكرة المحادثة بنجاح.');
    }
  } catch (err) {
    showToast(err.message, true);
  }
});

/* ==================== TAB 5: LIVE FEED ==================== */
const FEED_TYPE_LABELS = {
  incoming: 'رسالة واردة',
  reply: 'رد البوت',
  ignored: 'تم التجاهل',
  command: 'أمر المالك',
  system: 'النظام',
  error: 'خطأ',
};

function renderFeed() {
  $('feed-badge-count').textContent = String(state.feed.length);
  const list = $('feed-list');
  list.textContent = '';

  const filtered = state.feed.filter((item) => {
    if (state.feedFilter === 'all') return true;
    if (state.feedFilter === 'error') return item.type === 'error' || item.level === 'warn';
    return item.type === state.feedFilter;
  });

  if (filtered.length === 0) {
    list.appendChild(el('div', { className: 'empty-state', textContent: 'لا توجد أحداث مطابقة حتى الآن.' }));
    return;
  }

  for (let i = filtered.length - 1; i >= 0; i--) {
    const item = filtered[i];
    const whoParts = [item.chatName, item.chatMasked].filter(Boolean).join(' • ');
    const children = [
      el('div', { className: 'feed-item-head' }, [
        el('div', { className: 'btn-row' }, [
          el('span', { className: `feed-badge ${item.type || 'system'}`, textContent: FEED_TYPE_LABELS[item.type] || 'حدث' }),
          whoParts ? el('span', { className: 'muted', textContent: whoParts }) : null,
        ]),
        el('span', { className: 'muted', textContent: formatTime(item.ts) }),
      ]),
    ];
    if (item.preview) {
      children.push(el('div', { className: 'feed-preview', textContent: item.preview }));
    }
    if (item.reason) {
      children.push(el('div', { className: 'feed-reason', textContent: `السبب: ${item.reason}` }));
    }
    list.appendChild(el('div', { className: 'feed-item' }, children));
  }
}

document.querySelectorAll('.filter-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.feedFilter = btn.dataset.filter;
    document.querySelectorAll('.filter-btn').forEach((b) => b.classList.toggle('active', b === btn));
    renderFeed();
  });
});

/* ==================== TAB 6: ADVANCED & SETTINGS SYNC ==================== */
function applySettingsToForms(s) {
  if (!s) return;
  state.settings = s;

  // LM Studio
  $('lm-host').value = s.lmStudio?.host || 'localhost';
  $('lm-port').value = s.lmStudio?.port ?? 1234;
  $('lm-model-manual').value = s.lmStudio?.model || '';
  $('lm-apikey').value = s.lmStudio?.hasApiKey ? s.lmStudio.apiKeyMasked : '';
  $('lm-apikey-hint').textContent = s.lmStudio?.hasApiKey
    ? `يوجد مفتاح محفوظ (${s.lmStudio.apiKeyMasked}) — اكتب مفتاح جديد فقط لو عايز تغيّره.`
    : 'اختياري — لو مش مفعّل API Key في LM Studio سيبه فاضي.';
  $('lm-temperature').value = s.lmStudio?.temperature ?? 0.7;
  $('lm-maxtokens').value = s.lmStudio?.maxTokens ?? 350;
  $('lm-timeout').value = s.lmStudio?.requestTimeoutMs ?? 90000;
  updateUrlPreview();

  // Smart Agent & Self-Chat welcome
  if ($('adv-allowReactions')) $('adv-allowReactions').checked = s.agent?.allowReactions !== false;
  if ($('adv-allowSilent')) $('adv-allowSilent').checked = s.agent?.allowSilent !== false;
  if ($('adv-allowAiSplit')) $('adv-allowAiSplit').checked = s.agent?.allowAiSplit !== false;
  if ($('adv-maxAiSplitMessages')) $('adv-maxAiSplitMessages').value = s.agent?.maxAiSplitMessages ?? 4;
  if ($('adv-sendHelpOnConnect')) $('adv-sendHelpOnConnect').checked = s.commands?.sendHelpOnConnect !== false;

  // Anti-Ban
  $('adv-minDelayMs').value = s.antiBan?.minDelayMs ?? 2000;
  $('adv-maxDelayMs').value = s.antiBan?.maxDelayMs ?? 6000;
  $('adv-maxRepliesPerMinute').value = s.antiBan?.maxRepliesPerMinute ?? 6;
  $('adv-debounceMs').value = s.antiBan?.debounceMs ?? 2800;
  $('adv-maxMessageAgeSeconds').value = s.antiBan?.maxMessageAgeSeconds ?? 45;

  // Takeover
  $('adv-takeoverMinutes').value = s.takeover?.pauseMinutes ?? 30;

  // Memory
  $('adv-contextMessages').value = s.memory?.contextMessages ?? 12;
  $('adv-summarizeThreshold').value = s.memory?.summarizeThreshold ?? 24;
  $('adv-keepRecentAfterSummary').value = s.memory?.keepRecentAfterSummary ?? 8;

  // Whisper
  $('adv-whisperEnabled').checked = Boolean(s.whisper?.enabled);
  $('adv-whisperLanguage').value = s.whisper?.language || '';
  $('adv-whisperModel').value = s.whisper?.model || 'onnx-community/whisper-small';

  // Media
  $('adv-maxImageDimension').value = s.media?.maxImageDimension ?? 1024;
  $('adv-unsupportedMediaMode').value = s.media?.unsupportedMediaMode || 'ignore';

  // GUI
  $('adv-guiPort').value = s.gui?.port ?? 3030;
  $('adv-openBrowser').checked = Boolean(s.gui?.openBrowserOnStart);
  $('adv-guiPassword').value = s.gui?.hasPassword ? '••••••••' : '';
  $('adv-guiPassword-hint').textContent = s.gui?.hasPassword
    ? 'كلمة السر مفعّلة حالياً — امسح الحقل واحفظ لإلغائها، أو اكتب كلمة سر جديدة.'
    : 'لو حطيت كلمة سر، المتصفح هيطلبها قبل فتح اللوحة.';
  $('header-logout-gui-btn').classList.toggle('hidden', !s.gui?.hasPassword);

  // Sync saved personas list live when changed from WhatsApp self-chat commands
  if (Array.isArray(s.personas)) {
    const prevActive = state.persona?.activePersonaId;
    state.persona = {
      ...(state.persona || {}),
      persona: s.persona || state.persona?.persona,
      activePersonaId: s.activePersonaId || state.persona?.activePersonaId,
      personas: s.personas,
    };
    if (!state.isCreatingPersona) {
      renderPersonasList(s.personas, state.persona.activePersonaId);
      if (prevActive !== state.persona.activePersonaId && state.editingPersonaId === prevActive) {
        const nextActive = s.personas.find((x) => x.id === state.persona.activePersonaId);
        if (nextActive) loadPersonaIntoForm(nextActive, { isNew: false });
      }
    }
  }
}

$('send-help-selfchat-btn')?.addEventListener('click', async () => {
  const btn = $('send-help-selfchat-btn');
  btn.disabled = true;
  try {
    const res = await apiFetch('/api/whatsapp/send-help', { method: 'POST' });
    if (res.ok) {
      showToast(res.message || 'تم إرسال قائمة الأوامر لشاتك الخاص (You).');
    } else {
      showToast(res.error || 'تعذر الإرسال — تأكد إن واتساب متصل.', true);
    }
  } catch (err) {
    showToast(err.message || 'تعذر الإرسال.', true);
  } finally {
    btn.disabled = false;
  }
});

document.querySelectorAll('.adv-section').forEach((form) => {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const section = form.dataset.section;
    let payload = {};

    if (section === 'agent') {
      payload = {
        agent: {
          allowReactions: $('adv-allowReactions').checked,
          allowSilent: $('adv-allowSilent').checked,
          allowAiSplit: $('adv-allowAiSplit').checked,
          maxAiSplitMessages: Number($('adv-maxAiSplitMessages').value),
        },
        commands: {
          sendHelpOnConnect: $('adv-sendHelpOnConnect').checked,
        },
      };
    } else if (section === 'antiBan') {
      payload = {
        antiBan: {
          minDelayMs: Number($('adv-minDelayMs').value),
          maxDelayMs: Number($('adv-maxDelayMs').value),
          maxRepliesPerMinute: Number($('adv-maxRepliesPerMinute').value),
          debounceMs: Number($('adv-debounceMs').value),
          maxMessageAgeSeconds: Number($('adv-maxMessageAgeSeconds').value),
        },
      };
    } else if (section === 'takeover') {
      payload = { takeover: { pauseMinutes: Number($('adv-takeoverMinutes').value) } };
    } else if (section === 'memory') {
      payload = {
        memory: {
          contextMessages: Number($('adv-contextMessages').value),
          summarizeThreshold: Number($('adv-summarizeThreshold').value),
          keepRecentAfterSummary: Number($('adv-keepRecentAfterSummary').value),
        },
      };
    } else if (section === 'whisper') {
      payload = {
        whisper: {
          enabled: $('adv-whisperEnabled').checked,
          language: $('adv-whisperLanguage').value || null,
          model: $('adv-whisperModel').value.trim(),
        },
      };
    } else if (section === 'media') {
      payload = {
        media: {
          maxImageDimension: Number($('adv-maxImageDimension').value),
          unsupportedMediaMode: $('adv-unsupportedMediaMode').value,
        },
      };
    } else if (section === 'gui') {
      payload = {
        gui: {
          port: Number($('adv-guiPort').value),
          openBrowserOnStart: $('adv-openBrowser').checked,
          password: $('adv-guiPassword').value,
        },
      };
    }

    try {
      const res = await apiFetch('/api/settings', { method: 'PUT', body: payload });
      if (!res.ok) {
        showToast(res.error || 'تأكد من صحة القيم.', true);
        return;
      }
      applySettingsToForms(res.settings);
      showToast('تم حفظ وتطبيق الإعدادات فوراً.');
    } catch (err) {
      showToast(err.message, true);
    }
  });
});

document.querySelectorAll('.reset-section-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.pendingResetSection = btn.dataset.reset;
    $('reset-confirm-text').textContent = 'متأكد إنك عايز ترجّع إعدادات القسم ده للقيم الافتراضية؟';
    $('reset-confirm-bar').classList.remove('hidden');
  });
});

$('reset-confirm-no').addEventListener('click', () => {
  state.pendingResetSection = null;
  $('reset-confirm-bar').classList.add('hidden');
});

$('reset-confirm-yes').addEventListener('click', async () => {
  if (!state.pendingResetSection) return;
  const section = state.pendingResetSection;
  state.pendingResetSection = null;
  $('reset-confirm-bar').classList.add('hidden');
  try {
    const res = await apiFetch('/api/settings/reset', { method: 'POST', body: { section } });
    if (!res.ok) {
      showToast(res.error || 'تعذر إعادة الضبط.', true);
      return;
    }
    applySettingsToForms(res.settings);
    showToast('تمت إعادة القسم للقيم الافتراضية.');
  } catch (err) {
    showToast(err.message, true);
  }
});

/* ==================== DATA LOADERS & SSE ==================== */
async function loadChats() {
  const res = await apiFetch('/api/chats');
  if (res.ok) renderChats(res);
}

function connectSse() {
  if (state.sse) state.sse.close();
  const url = state.token ? `/api/events?token=${encodeURIComponent(state.token)}` : '/api/events';
  const es = new EventSource(url);
  state.sse = es;

  es.addEventListener('status', (e) => {
    try {
      const parsed = JSON.parse(e.data);
      renderStatus({ ...(state.status || {}), ...parsed });
    } catch {
      // Ignore parse error
    }
  });

  es.addEventListener('qr', (e) => {
    try {
      const parsed = JSON.parse(e.data);
      renderQr(parsed.qrDataUrl || null);
    } catch {
      // Ignore
    }
  });

  es.addEventListener('feed_init', (e) => {
    try {
      const parsed = JSON.parse(e.data);
      state.feed = Array.isArray(parsed.events) ? parsed.events : [];
      renderFeed();
    } catch {
      // Ignore
    }
  });

  es.addEventListener('feed', (e) => {
    try {
      const entry = JSON.parse(e.data);
      state.feed.push(entry);
      if (state.feed.length > 200) state.feed.splice(0, state.feed.length - 200);
      renderFeed();
    } catch {
      // Ignore
    }
  });

  es.addEventListener('settings', (e) => {
    try {
      applySettingsToForms(JSON.parse(e.data));
    } catch {
      // Ignore
    }
  });

  es.addEventListener('chats', () => {
    loadChats().catch(() => {});
  });

  es.onerror = () => {
    if (!state.sseDisconnected) {
      state.sseDisconnected = true;
      const headerWa = $('header-wa-badge');
      headerWa.textContent = 'اللوحة: انقطع الاتصال بالسيرفر';
      headerWa.className = 'status-pill pill-bad';
      $('stat-wa-state').textContent = 'انقطع الاتصال بسيرفر البوت — تأكد إن الأداة شغالة أو اعمل Refresh';
    }
  };

  es.onopen = async () => {
    if (state.sseDisconnected) {
      state.sseDisconnected = false;
      try {
        const [statusRes, chatsRes, feedRes] = await Promise.all([
          apiFetch('/api/status'),
          apiFetch('/api/chats'),
          apiFetch('/api/feed'),
        ]);
        if (statusRes.ok) renderStatus(statusRes.status);
        if (chatsRes.ok) renderChats(chatsRes);
        if (feedRes.ok && Array.isArray(feedRes.events)) {
          state.feed = feedRes.events;
          renderFeed();
        }
        showToast('رجع الاتصال بسيرفر البوت وتم تحديث الحالة.');
      } catch {
        // Ignore transient reconnect error
      }
    }
  };
}

async function bootDashboard() {
  const [statusRes, settingsRes, personaRes, chatsRes, feedRes] = await Promise.all([
    apiFetch('/api/status'),
    apiFetch('/api/settings'),
    apiFetch('/api/persona'),
    apiFetch('/api/chats'),
    apiFetch('/api/feed'),
  ]);

  if (statusRes.ok) renderStatus(statusRes.status);
  if (settingsRes.ok) applySettingsToForms(settingsRes.settings);
  if (personaRes.ok) renderPersona(personaRes);
  if (chatsRes.ok) renderChats(chatsRes);
  if (feedRes.ok && Array.isArray(feedRes.events)) {
    state.feed = feedRes.events;
    renderFeed();
  }

  if (statusRes.ok && statusRes.status?.lmStudio?.models?.length > 0) {
    populateModelsDropdown(statusRes.status.lmStudio.models, settingsRes.settings?.lmStudio?.model || '');
  }

  connectSse();

  clearInterval(state.uptimeTimer);
  state.uptimeTimer = setInterval(() => {
    if (state.status?.startedAtMs) {
      $('stat-uptime').textContent = formatDuration(Date.now() - state.status.startedAtMs);
    }
  }, 1000);
}

async function init() {
  try {
    const auth = await apiFetch('/api/auth/status');
    state.passwordRequired = Boolean(auth.passwordRequired);
    if (auth.passwordRequired && !auth.authenticated) {
      showLoginOverlay();
      return;
    }
    hideLoginOverlay();
    await bootDashboard();
  } catch (err) {
    showToast(err.message || 'تعذر الاتصال بلوحة التحكم.', true);
  }
}

init();
