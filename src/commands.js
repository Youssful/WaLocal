import { maskPhone, normalizeContactId } from './config.js';
import { parseAgentResponse } from './llm.js';

/**
 * Normalize Arabic characters so commands work cleanly regardless of hamza/taa marbuta variations.
 */
function normalizeCommandToken(token) {
  return String(token || '')
    .trim()
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي');
}

function parseBoolArg(raw) {
  const norm = normalizeCommandToken(raw);
  if (['on', 'true', '1', 'yes', 'enable', 'enabled', 'تشغيل', 'تفعيل', 'شغل', 'نعم', 'اه'].includes(norm)) {
    return true;
  }
  if (['off', 'false', '0', 'no', 'disable', 'disabled', 'ايقاف', 'تعطيل', 'وقف', 'قفل', 'لا'].includes(norm)) {
    return false;
  }
  return null;
}

export function formatUptime(startedAtMs, nowMs = Date.now()) {
  const totalSec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || days > 0) parts.push(`${hours}h`);
  if (mins > 0 || hours > 0 || days > 0) parts.push(`${mins}m`);
  parts.push(`${secs}s`);
  return parts.join(' ');
}

const COMMAND_ALIASES = new Map([
  // stop
  ['stop', 'stop'],
  ['pause', 'stop'],
  ['ايقاف', 'stop'],
  ['قف', 'stop'],
  ['توقف', 'stop'],
  // start
  ['start', 'start'],
  ['resume', 'start'],
  ['تشغيل', 'start'],
  ['ابدا', 'start'],
  ['شغل', 'start'],
  ['استئناف', 'start'],
  // status
  ['status', 'status'],
  ['الحاله', 'status'],
  ['حاله', 'status'],
  // whitelist
  ['whitelist', 'whitelist'],
  ['wl', 'whitelist'],
  ['القائمه', 'whitelist'],
  ['قائمه', 'whitelist'],
  // private mode
  ['private', 'private'],
  ['privatemode', 'private'],
  ['الخاص', 'private'],
  ['خاص', 'private'],
  // groups list
  ['groups', 'groups'],
  ['الجروبات', 'groups'],
  ['جروبات', 'groups'],
  // single group control
  ['group', 'group'],
  ['grp', 'group'],
  ['الجروب', 'group'],
  ['جروب', 'group'],
  // style
  ['style', 'style'],
  ['الاسلوب', 'style'],
  ['اسلوب', 'style'],
  // persona & multi-personas
  ['persona', 'persona'],
  ['الشخصيه', 'persona'],
  ['شخصيه', 'persona'],
  ['personas', 'personas'],
  ['الشخصيات', 'personas'],
  ['شخصيات', 'personas'],
  // note
  ['note', 'note'],
  ['ملاحظه', 'note'],
  // clear
  ['clear', 'clear'],
  ['مسح', 'clear'],
  // model
  ['model', 'model'],
  ['الموديل', 'model'],
  ['موديل', 'model'],
  // models list
  ['models', 'models'],
  ['الموديلات', 'models'],
  ['موديلات', 'models'],
  // temperature
  ['temp', 'temp'],
  ['temperature', 'temp'],
  ['حراره', 'temp'],
  ['الحراره', 'temp'],
  // max tokens
  ['tokens', 'tokens'],
  ['maxtokens', 'tokens'],
  ['التوكنز', 'tokens'],
  ['توكنز', 'tokens'],
  // lm studio url
  ['lmurl', 'lmurl'],
  ['url', 'lmurl'],
  ['السيرفر', 'lmurl'],
  // smart agent actions
  ['react', 'react'],
  ['reactions', 'react'],
  ['تفاعل', 'react'],
  ['ايموجي', 'react'],
  ['autosilent', 'autosilent'],
  ['silent', 'autosilent'],
  ['صمت', 'autosilent'],
  ['سكوت', 'autosilent'],
  ['autosplit', 'autosplit'],
  ['split', 'autosplit'],
  ['تقسيم', 'autosplit'],
  // anti-ban delay & rate
  ['delay', 'delay'],
  ['تاخير', 'delay'],
  ['rate', 'rate'],
  ['معدل', 'rate'],
  // whisper voice notes
  ['whisper', 'whisper'],
  ['voice', 'whisper'],
  ['فويس', 'whisper'],
  ['الصوت', 'whisper'],
  // takeover
  ['takeover', 'takeover'],
  ['استلام', 'takeover'],
  ['يدوي', 'takeover'],
  ['takeovers', 'takeovers'],
  ['الموقوفين', 'takeovers'],
  // welcome message toggle
  ['welcome', 'welcome'],
  ['ترحيب', 'welcome'],
  // reconnect
  ['reconnect', 'reconnect'],
  ['اعاده', 'reconnect'],
  ['اتصال', 'reconnect'],
  // test AI reply
  ['test', 'test'],
  ['تجربه', 'test'],
  ['جرب', 'test'],
  // reset settings section
  ['reset', 'reset'],
  ['ضبط', 'reset'],
  // help
  ['help', 'help'],
  ['مساعده', 'help'],
  ['اوامر', 'help'],
  ['الاوامر', 'help'],
]);

const SUBCOMMAND_ALIASES = new Map([
  ['add', 'add'],
  ['اضافه', 'add'],
  ['اضف', 'add'],
  ['remove', 'remove'],
  ['rm', 'remove'],
  ['del', 'remove'],
  ['حذف', 'remove'],
  ['ازاله', 'remove'],
  ['list', 'list'],
  ['عرض', 'list'],
  ['reset', 'reset'],
  ['اعاده', 'reset'],
  ['افتراضي', 'reset'],
  ['clear', 'clear'],
  ['مسح', 'clear'],
  ['all', 'all'],
  ['الكل', 'all'],
  ['كل', 'all'],
  ['resume', 'resume'],
  ['استئناف', 'resume'],
  ['note', 'note'],
  ['ملاحظه', 'note'],
  ['off', 'off'],
  ['ايقاف', 'off'],
  ['قفل', 'off'],
  ['mention', 'mention'],
  ['منشن', 'mention'],
  ['use', 'use'],
  ['select', 'use'],
  ['switch', 'use'],
  ['activate', 'use'],
  ['اختيار', 'use'],
  ['اختر', 'use'],
  ['تفعيل', 'use'],
  ['فعل', 'use'],
  ['delete', 'delete'],
  ['جديد', 'add'],
  ['جديده', 'add'],
  ['rename', 'rename'],
  ['تسميه', 'rename'],
]);

const PERSONA_FIELD_ALIASES = new Map([
  ['name', 'displayName'],
  ['displayname', 'displayName'],
  ['الاسم', 'displayName'],
  ['اسم', 'displayName'],
  ['desc', 'description'],
  ['description', 'description'],
  ['الوصف', 'description'],
  ['وصف', 'description'],
  ['topic', 'topic'],
  ['الموضوع', 'topic'],
  ['موضوع', 'topic'],
  ['length', 'replyLength'],
  ['replylength', 'replyLength'],
  ['الطول', 'replyLength'],
  ['طول', 'replyLength'],
  ['emoji', 'emojiUsage'],
  ['emojiusage', 'emojiUsage'],
  ['ايموجي', 'emojiUsage'],
  ['lang', 'languageMode'],
  ['language', 'languageMode'],
  ['اللغه', 'languageMode'],
  ['لغه', 'languageMode'],
  ['ontopic', 'stayOnTopic'],
  ['stayontopic', 'stayOnTopic'],
  ['التزام', 'stayOnTopic'],
  ['offtopic', 'offTopicBehavior'],
  ['خارج', 'offTopicBehavior'],
]);

export function parseOwnerCommand(rawText, prefix = '/') {
  if (!rawText || typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed.startsWith(prefix)) return null;

  const body = trimmed.slice(prefix.length).trim();
  if (!body) return null;

  const parts = body.split(/\s+/);
  const rawCmd = normalizeCommandToken(parts[0]);
  const command = COMMAND_ALIASES.get(rawCmd);
  if (!command) return null;

  const restArgs = parts.slice(1);
  const restText = body.slice(parts[0].length).trim();

  return { command, args: restArgs, restText, raw: trimmed };
}

export function buildHelpText(prefix = '/') {
  return [
    '🤖 *أوامر التحكم الكاملة في البوت (من شاتك الخاص You):*',
    '',
    '*⚡ التشغيل والحالة:*',
    `• ${prefix}status | ${prefix}الحالة — عرض حالة البوت و LM Studio والإعدادات`,
    `• ${prefix}stop | ${prefix}ايقاف — إيقاف البوت بالكامل`,
    `• ${prefix}start | ${prefix}تشغيل — تشغيل البوت`,
    `• ${prefix}start all — استئناف كل الشاتات والجروبات الموقوفة مؤقتاً`,
    `• ${prefix}stop <رقم أو @username> — إيقاف الرد لشخص معين`,
    `• ${prefix}start <رقم أو @username أو #جروب> — استئناف الرد لشخص أو جروب`,
    `• ${prefix}reconnect | ${prefix}اتصال — إعادة اتصال واتساب بدون QR`,
    '',
    '*👥 الشاتات الخاصة والقائمة البيضاء (يدعم الرقم و @username):*',
    `• ${prefix}private <whitelist|everyone|off> — وضع الرد في الخاص`,
    `• ${prefix}whitelist add <رقم أو @username> — إضافة شخص للقائمة البيضاء`,
    `• ${prefix}whitelist remove <رقم أو @username> — حذف شخص`,
    `• ${prefix}whitelist list — عرض القائمة البيضاء`,
    `• ${prefix}note <رقم أو @username> <نص|clear> — ملاحظة خاصة عن الشخص`,
    `• ${prefix}clear <رقم أو @username أو #جروب> — مسح ذاكرة المحادثة`,
    '',
    '*👨‍👩‍👧‍👦 الجروبات:*',
    `• ${prefix}groups | ${prefix}الجروبات — عرض الجروبات بأرقام مختصرة (#1, #2...)`,
    `• ${prefix}group <#رقم|jid> <off|mention|all> — تغيير وضع الجروب`,
    `• ${prefix}group <#رقم|jid> resume — إلغاء الإيقاف المؤقت للجروب`,
    `• ${prefix}group <#رقم|jid> note <نص|clear> — ملاحظة خاصة بالجروب`,
    '',
    '*🧠 الذكاء الاصطناعي والشخصية:*',
    `• ${prefix}model <اسم|reset> — تغيير الموديل`,
    `• ${prefix}models — عرض الموديلات المحملة في LM Studio`,
    `• ${prefix}temp <0-2> — درجة الإبداع (Temperature)`,
    `• ${prefix}tokens <32-4096> — أقصى طول للرد (Max Tokens)`,
    `• ${prefix}lmurl <url> — تغيير رابط LM Studio`,
    `• ${prefix}style <نص|reset> — أسلوب رد مؤقت فوري`,
    `• ${prefix}personas | ${prefix}الشخصيات — عرض كل الشخصيات المحفوظة`,
    `• ${prefix}persona use <#رقم|الاسم> — تفعيل شخصية محفوظة`,
    `• ${prefix}persona add <الاسم> [| الوصف] [| السياق] — إضافة شخصية جديدة`,
    `• ${prefix}persona delete <#رقم|الاسم> — حذف شخصية`,
    `• ${prefix}persona rename <الاسم الجديد> — تغيير اسم الشخصية النشطة`,
    `• ${prefix}persona <name|desc|topic|length|emoji|lang|ontopic|offtopic> <قيمة> — تعديل الشخصية النشطة`,
    `• ${prefix}test <رسالة> — تجربة رد البوت (والإيموجي/التقسيم/الصمت)`,
    '',
    '*✨ قدرات الوكيل الذكي (Agent):*',
    `• ${prefix}react <on|off> — السماح بالـ React بإيموجي على الرسائل`,
    `• ${prefix}autosilent <on|off> — السماح بالسكوت لو الكلام خلص`,
    `• ${prefix}autosplit <on|off|1-6> — تقسيم الرد لأكثر من رسالة طبيعية`,
    '',
    '*🛡️ الحماية والصوت:*',
    `• ${prefix}takeover <دقائق|reset|clear> — مدة التوقف عند ردك اليدوي (0 للتعطيل، clear لإلغاء الكل)`,
    `• ${prefix}takeovers — عرض الشاتات الموقوفة مؤقتاً الآن`,
    `• ${prefix}delay <minMs> <maxMs> — تأخير الرد البشري (مثلاً: ${prefix}delay 2000 6000)`,
    `• ${prefix}rate <عدد> — أقصى عدد ردود في الدقيقة لكل شات`,
    `• ${prefix}whisper <on|off> — تفريغ الفويس نوت`,
    `• ${prefix}welcome <on|off> — إرسال رسالة الأوامر دي عند كل اتصال`,
    `• ${prefix}reset <section> — إعادة ضبط قسم للافتراضي (مثلاً: persona, agent, antiBan)`,
    `• ${prefix}help | ${prefix}مساعدة — عرض هذه القائمة`,
  ].join('\n');
}

/**
 * @param {string} [prefix='/']
 * @param {{ activeModel?: string, lmOnline?: boolean | null, privateMode?: string, paused?: boolean }} [summary]
 */
export function buildWelcomeConnectMessage(prefix = '/', { activeModel = '', lmOnline = null, privateMode = 'whitelist', paused = false } = {}) {
  const header = [
    '✅ *تم اتصال البوت بواتساب بنجاح!*',
    `• الحالة: ${paused ? '⏸️ متوقف مؤقتاً' : '🟢 شغال'}`,
    `• وضع الخاص: ${privateMode}`,
    ...(activeModel ? [`• الموديل: ${activeModel}`] : []),
    ...(lmOnline !== null ? [`• LM Studio: ${lmOnline ? '🟢 متصل' : '🔴 غير متصل حالياً'}`] : []),
    '',
    'تقدر تتحكم في كل حاجة من هنا مباشرة (شات You):',
    '',
  ].join('\n');
  return `${header}${buildHelpText(prefix)}`;
}

function applySettingPatch(settingsManager, config, patch) {
  if (settingsManager && typeof settingsManager.update === 'function') {
    return settingsManager.update(patch);
  }
  for (const [section, values] of Object.entries(patch)) {
    if (values && typeof values === 'object' && !Array.isArray(values)) {
      config[section] = { ...(config[section] || {}), ...values };
    } else {
      config[section] = values;
    }
  }
  return { ok: true };
}

function resolveGroupTarget(rawToken, chatRegistry, stateStore, memoryStore) {
  const token = String(rawToken || '').trim();
  if (!token) return null;
  if (token.endsWith('@g.us')) {
    const groups = chatRegistry ? chatRegistry.listGroups(stateStore, memoryStore) : [];
    const found = groups.find((g) => g.jid === token);
    return { jid: token, name: found?.name || maskPhone(token) };
  }
  const idxMatch = token.match(/^#?(\d+)$/);
  if (idxMatch && chatRegistry) {
    const idx = Number(idxMatch[1]) - 1;
    const groups = chatRegistry.listGroups(stateStore, memoryStore);
    if (idx >= 0 && idx < groups.length) {
      return { jid: groups[idx].jid, name: groups[idx].name || maskPhone(groups[idx].jid) };
    }
  }
  return null;
}

function formatContactLabel(id) {
  if (!id) return '****';
  if (id.startsWith('@')) return id;
  if (id.endsWith('@g.us')) return maskPhone(id);
  return maskPhone(id);
}

function formatPersonasList(personasState, prefix = '/') {
  const personas = Array.isArray(personasState?.personas) ? personasState.personas : [];
  const activeId = personasState?.activePersonaId || '';
  if (personas.length === 0) {
    return `لا توجد شخصيات محفوظة حالياً.\nلإضافة شخصية: ${prefix}persona add الشغل | شخص رسمي | مبيعات وخدمات`;
  }
  const langLabel = (m) => (m === 'egyptian' ? 'مصري' : 'نفس اللغة');
  const lenLabel = (l) => (l === 'very_short' ? 'قصير جداً' : l === 'medium' ? 'متوسط' : 'قصير');
  const emojiLabel = (e) => (e === 'none' ? 'بدون إيموجي' : e === 'many' ? 'إيموجي كتير' : 'إيموجي قليل');

  const lines = [`🎭 *الشخصيات المحفوظة (${personas.length}):*`];
  personas.forEach((p, idx) => {
    const isActive = p.id === activeId;
    const summary = `${langLabel(p.languageMode)} / ${lenLabel(p.replyLength)} / ${emojiLabel(p.emojiUsage)}`;
    lines.push(`${idx + 1}. *${p.name}*${isActive ? ' ✅ (نشطة)' : ''} — ${summary}`);
    const hint = (p.topic || p.description || '').replace(/\s+/g, ' ').trim();
    if (hint) {
      lines.push(`   _${hint.length > 70 ? `${hint.slice(0, 67)}...` : hint}_`);
    }
  });
  lines.push('');
  lines.push(`• تفعيل: ${prefix}persona use #1 (أو بالاسم)`);
  lines.push(`• إضافة: ${prefix}persona add <الاسم> | <الوصف> | <السياق>`);
  lines.push(`• حذف: ${prefix}persona delete #2`);
  return lines.join('\n');
}

/**
 * @param {{
 *   text: string,
 *   stateStore: any,
 *   memoryStore: any,
 *   llmClient: any,
 *   config: any,
 *   startedAtMs: number,
 *   settingsManager?: any,
 *   chatRegistry?: any,
 *   promptManager?: any,
 *   bot?: any,
 *   eventBus?: any,
 * }} params
 */
export async function executeOwnerCommand({
  text,
  stateStore,
  memoryStore,
  llmClient,
  config,
  startedAtMs,
  settingsManager = null,
  chatRegistry = null,
  promptManager = null,
  bot = null,
  eventBus = null,
}) {
  const prefix = config.commands?.prefix || '/';
  const parsed = parseOwnerCommand(text, prefix);
  if (!parsed) return null;

  const cc = config.defaultCountryCode || '20';

  switch (parsed.command) {
    case 'stop': {
      if (parsed.args.length === 0) {
        stateStore.setPaused(true);
        eventBus?.emitStatus?.(bot?.getStatusSnapshot?.());
        return 'تم إيقاف البوت مؤقتاً (Global pause ON).';
      }
      const groupTarget = parsed.args[0].startsWith('#') || parsed.args[0].endsWith('@g.us')
        ? resolveGroupTarget(parsed.args[0], chatRegistry, stateStore, memoryStore)
        : null;
      if (groupTarget) {
        const mins = Math.max(1, stateStore.getTakeoverMinutes() || 30);
        stateStore.setTakeoverPause(groupTarget.jid, mins);
        eventBus?.emitChatsChanged?.();
        return `تم إيقاف الرد مؤقتاً للجروب "${groupTarget.name}" لمدة ${mins} دقيقة.`;
      }
      const id = stateStore.pauseContact(parsed.restText);
      if (!id) return 'المعرّف غير صحيح. مثال: /stop 201012345678 أو /stop @username';
      eventBus?.emitChatsChanged?.();
      return `تم إيقاف الرد مؤقتاً لـ ${formatContactLabel(id)}.`;
    }

    case 'start': {
      if (parsed.args.length === 0) {
        stateStore.setPaused(false);
        eventBus?.emitStatus?.(bot?.getStatusSnapshot?.());
        return 'تم تشغيل البوت (Global pause OFF).';
      }
      const firstSub = SUBCOMMAND_ALIASES.get(normalizeCommandToken(parsed.args[0]));
      if (firstSub === 'all') {
        stateStore.setPaused(false);
        const clearedTakeovers = stateStore.clearAllTakeovers();
        eventBus?.emitStatus?.(bot?.getStatusSnapshot?.());
        eventBus?.emitChatsChanged?.();
        return `تم تشغيل البوت وإلغاء الإيقاف المؤقت عن ${clearedTakeovers} محادثة/جروب.`;
      }
      const groupTarget = parsed.args[0].startsWith('#') || parsed.args[0].endsWith('@g.us')
        ? resolveGroupTarget(parsed.args[0], chatRegistry, stateStore, memoryStore)
        : null;
      if (groupTarget) {
        stateStore.resumeContact(groupTarget.jid);
        eventBus?.emitChatsChanged?.();
        return `تم استئناف الرد في الجروب "${groupTarget.name}".`;
      }
      const id = stateStore.resumeContact(parsed.restText);
      if (!id) return 'المعرّف غير صحيح. مثال: /start 201012345678 أو /start @username أو /start #1';
      eventBus?.emitChatsChanged?.();
      return `تم تفعيل الرد مرة أخرى لـ ${formatContactLabel(id)}.`;
    }

    case 'status': {
      const health = await llmClient.checkHealth();
      const activeModel = stateStore.getActiveModel();
      const loadedModels = health.models.length > 0 ? health.models.join(', ') : 'none reported';
      const styleOverride = stateStore.getStyleOverride();
      const pausedContacts = stateStore.getPausedContacts().length;
      const activeTakeovers = Object.keys(stateStore.getActiveTakeovers()).length;
      const takeoverMins = stateStore.getTakeoverMinutes();
      const wlCount = stateStore.getWhitelist().length;
      const privateMode = config.chats?.privateMode || 'whitelist';
      const agent = config.agent || {};
      const groupsCount = chatRegistry ? chatRegistry.listGroups(stateStore, memoryStore).filter((g) => g.mode !== 'off').length : 0;

      return [
        `Bot State: ${stateStore.isPaused() ? 'PAUSED' : 'ACTIVE'}`,
        `LM Studio: ${health.online ? 'ONLINE' : `OFFLINE (${health.error || 'unreachable'})`}`,
        `Active Model: ${activeModel}`,
        `LM Studio Loaded: ${loadedModels}`,
        `Private Mode: ${privateMode} | Whitelisted Contacts: ${wlCount}`,
        `Active Groups: ${groupsCount}`,
        `Paused Contacts: ${pausedContacts}`,
        `Manual Takeover: ${takeoverMins > 0 ? `${takeoverMins}m` : 'disabled'} (${activeTakeovers} active)`,
        `Agent Actions: react=${agent.allowReactions !== false ? 'ON' : 'OFF'}, silent=${agent.allowSilent !== false ? 'ON' : 'OFF'}, split=${agent.allowAiSplit !== false ? `ON(max ${agent.maxAiSplitMessages || 4})` : 'OFF'}`,
        `LLM Params: temp=${config.lmStudio?.temperature ?? 0.7}, maxTokens=${config.lmStudio?.maxTokens ?? 350}`,
        `Whisper: ${config.whisper?.enabled !== false ? 'ON' : 'OFF'}`,
        `Style Override: ${styleOverride || 'none (style.md)'}`,
        `Queue Pending: ${llmClient.getPendingCount()}`,
        `Uptime: ${formatUptime(startedAtMs)}`,
      ].join('\n');
    }

    case 'private': {
      const modeArg = normalizeCommandToken(parsed.args[0]);
      if (!modeArg) {
        return `وضع الشاتات الخاصة الحالي: ${config.chats?.privateMode || 'whitelist'}\nالاختيارات: whitelist | everyone | off`;
      }
      const modeMap = new Map([
        ['whitelist', 'whitelist'],
        ['wl', 'whitelist'],
        ['القائمه', 'whitelist'],
        ['everyone', 'everyone'],
        ['all', 'everyone'],
        ['الكل', 'everyone'],
        ['off', 'off'],
        ['ايقاف', 'off'],
        ['قفل', 'off'],
      ]);
      const nextMode = modeMap.get(modeArg);
      if (!nextMode) {
        return 'الاستخدام: /private <whitelist|everyone|off>';
      }
      const res = applySettingPatch(settingsManager, config, { chats: { privateMode: nextMode } });
      if (!res.ok) return res.errors.join('\n');
      eventBus?.emitChatsChanged?.();
      return `تم تغيير وضع الشاتات الخاصة إلى: ${nextMode}`;
    }

    case 'whitelist': {
      const rawSub = normalizeCommandToken(parsed.args[0]);
      const sub = SUBCOMMAND_ALIASES.get(rawSub);
      const idArg = parsed.args.slice(1).join('');
      if (sub === 'list' || !rawSub) {
        const list = stateStore.getWhitelist();
        if (list.length === 0) return 'القائمة البيضاء فارغة (0 contacts).';
        return `Whitelisted (${list.length}):\n${list.map((n, i) => `${i + 1}. ${n}`).join('\n')}`;
      }
      if (sub === 'add') {
        const id = stateStore.addWhitelist(idArg);
        if (!id) return 'اكتب الرقم أو @username بعد add. مثال: /whitelist add 201012345678 أو /whitelist add @ahmed';
        if (chatRegistry) {
          chatRegistry.setContactEnabled(id, true, null);
        } else {
          eventBus?.emitChatsChanged?.();
        }
        return `تمت إضافة ${id} للقائمة البيضاء.`;
      }
      if (sub === 'remove') {
        const normalized = normalizeContactId(idArg, cc);
        if (!normalized || normalized.endsWith('@g.us')) {
          return 'اكتب الرقم أو @username بعد remove. مثال: /whitelist remove @ahmed';
        }
        const removed = stateStore.removeWhitelist(normalized);
        if (removed && chatRegistry) {
          chatRegistry.setContactEnabled(removed, false, null);
        }
        return removed
          ? `تم حذف ${removed} من القائمة البيضاء.`
          : `المعرّف ${normalized} غير موجود في القائمة البيضاء.`;
      }
      return 'الاستخدام: /whitelist add|remove|list <رقم أو @username>';
    }

    case 'groups': {
      if (!chatRegistry) return 'سجل الجروبات غير متاح حالياً.';
      const groups = chatRegistry.listGroups(stateStore, memoryStore);
      if (groups.length === 0) return 'لا توجد جروبات مسجّلة حتى الآن.';
      const lines = groups.slice(0, 30).map((g, i) => {
        const pausedTag = g.pauseExpiresAt ? ' [موقوف مؤقتاً]' : '';
        return `${i + 1}. ${g.name} — وضع: *${g.mode}*${pausedTag}`;
      });
      if (groups.length > 30) {
        lines.push(`... و ${groups.length - 30} جروب آخر (متاح في لوحة التحكم).`);
      }
      lines.push(`\nللتعديل: ${prefix}group #1 mention | all | off | resume`);
      return lines.join('\n');
    }

    case 'group': {
      if (!chatRegistry) return 'سجل الجروبات غير متاح حالياً.';
      if (parsed.args.length < 2) {
        return `الاستخدام: ${prefix}group <#رقم|jid> <off|mention|all|resume|note <نص|clear>>`;
      }
      const target = resolveGroupTarget(parsed.args[0], chatRegistry, stateStore, memoryStore);
      if (!target) {
        return `الجروب غير موجود. اكتب ${prefix}groups لمعرفة الأرقام المتاحة.`;
      }
      const action = SUBCOMMAND_ALIASES.get(normalizeCommandToken(parsed.args[1]));
      if (action === 'off' || action === 'mention' || action === 'all') {
        chatRegistry.setGroupMode(target.jid, action);
        return `تم تغيير وضع الجروب "${target.name}" إلى: ${action}`;
      }
      if (action === 'resume') {
        stateStore.resumeContact(target.jid);
        eventBus?.emitChatsChanged?.();
        return `تم إلغاء الإيقاف المؤقت واستئناف الرد في "${target.name}".`;
      }
      if (action === 'note') {
        const noteText = parsed.args.slice(2).join(' ').trim();
        const noteSub = SUBCOMMAND_ALIASES.get(normalizeCommandToken(noteText));
        if (!noteText || noteSub === 'clear' || noteSub === 'reset') {
          chatRegistry.setGroupNote(target.jid, '');
          return `تم مسح ملاحظة الجروب "${target.name}".`;
        }
        chatRegistry.setGroupNote(target.jid, noteText);
        return `تم حفظ ملاحظة الجروب "${target.name}": "${noteText}"`;
      }
      return `الاستخدام: ${prefix}group <#رقم|jid> <off|mention|all|resume|note <نص|clear>>`;
    }

    case 'style': {
      if (!parsed.restText) {
        const current = stateStore.getStyleOverride();
        return current
          ? `الأسلوب المؤقت الحالي: "${current}" (اكتب /style reset لإلغائه)`
          : 'لا يوجد أسلوب مؤقت — البوت يستخدم style.md.';
      }
      const sub = SUBCOMMAND_ALIASES.get(normalizeCommandToken(parsed.args[0]));
      if (parsed.args.length === 1 && (sub === 'reset' || sub === 'clear')) {
        stateStore.setStyleOverride(null);
        return 'تمت إعادة الأسلوب للافتراضي (style.md).';
      }
      stateStore.setStyleOverride(parsed.restText);
      return `تم تفعيل أسلوب مؤقت: "${parsed.restText}"`;
    }

    case 'personas': {
      if (!settingsManager?.getPersonasState) {
        return 'إدارة الشخصيات المتعددة غير متاحة بدون مدير الإعدادات.';
      }
      return formatPersonasList(settingsManager.getPersonasState(), prefix);
    }

    case 'persona': {
      const p = config.persona || {};
      const activeProfile = settingsManager?.getActivePersona ? settingsManager.getActivePersona() : null;
      if (parsed.args.length === 0) {
        const totalCount = settingsManager?.listPersonas ? settingsManager.listPersonas().length : 1;
        return [
          `🎭 *الشخصية النشطة حالياً:* ${activeProfile?.name || 'الافتراضية'} (إجمالي الشخصيات: ${totalCount})`,
          `• الاسم الظاهر (name): ${p.displayName || '(غير محدد)'}`,
          `• اللهجة (lang): ${p.languageMode === 'egyptian' ? 'مصري عامي (egyptian)' : 'نفس لغة المرسل (match)'}`,
          `• طول الرد (length): ${p.replyLength || 'short'}`,
          `• الإيموجي (emoji): ${p.emojiUsage || 'few'}`,
          `• الوصف (desc): ${p.description || '(غير محدد)'}`,
          `• الموضوع/السياق (topic): ${p.topic || '(عام)'}`,
          `• الالتزام بالموضوع (ontopic): ${p.stayOnTopic ? 'ON' : 'OFF'}`,
          `• خارج الموضوع (offtopic): ${p.offTopicBehavior || 'check_later'}`,
          '',
          `للتبديل: ${prefix}personas ثم ${prefix}persona use #1`,
          `لإضافة شخصية: ${prefix}persona add الشغل | شخص رسمي | مبيعات وخدمات`,
        ].join('\n');
      }

      const rawFirst = normalizeCommandToken(parsed.args[0]);
      const firstSub = SUBCOMMAND_ALIASES.get(rawFirst);
      const afterFirst = parsed.restText.slice(parsed.args[0].length).trim();

      if (firstSub === 'list') {
        if (!settingsManager?.getPersonasState) {
          return 'إدارة الشخصيات المتعددة غير متاحة حالياً.';
        }
        return formatPersonasList(settingsManager.getPersonasState(), prefix);
      }

      if (firstSub === 'use') {
        if (!settingsManager?.selectPersona) {
          return 'إدارة الشخصيات المتعددة غير متاحة حالياً.';
        }
        if (!afterFirst) {
          return `اكتب رقم أو اسم الشخصية. مثال: ${prefix}persona use #1\nاكتب ${prefix}personas لعرض القائمة.`;
        }
        const res = settingsManager.selectPersona(afterFirst);
        if (!res.ok) return res.errors.join('\n');
        return `✅ تم تفعيل الشخصية: *${res.persona.name}* (شغالة فوراً ومزامنة مع لوحة التحكم).`;
      }

      if (firstSub === 'add') {
        if (!settingsManager?.createPersona) {
          return 'إدارة الشخصيات المتعددة غير متاحة حالياً.';
        }
        if (!afterFirst) {
          return `الاستخدام:\n${prefix}persona add <الاسم> [| الوصف] [| السياق/الموضوع]\nمثال: ${prefix}persona add شخصية الشغل | ودود ورسمي | الرد على استفسارات العملاء`;
        }
        const segments = afterFirst.split('|').map((s) => s.trim());
        const name = segments[0] || '';
        const description = segments[1] || '';
        const topic = segments[2] || '';
        const res = settingsManager.createPersona({ name, description, topic }, { activate: true });
        if (!res.ok) return res.errors.join('\n');
        return [
          `✅ تمت إضافة وتفعيل الشخصية الجديدة: *${res.persona.name}*`,
          ...(description ? [`• الوصف: ${description}`] : []),
          ...(topic ? [`• السياق: ${topic}`] : []),
          `تقدر تعدل باقي خصائصها الآن بـ: ${prefix}persona lang egyptian | ${prefix}persona emoji many | ${prefix}persona length short`,
        ].join('\n');
      }

      if (firstSub === 'delete' || firstSub === 'remove') {
        if (!settingsManager?.deletePersona) {
          return 'إدارة الشخصيات المتعددة غير متاحة حالياً.';
        }
        if (!afterFirst) {
          return `اكتب رقم أو اسم الشخصية للحذف. مثال: ${prefix}persona delete #2`;
        }
        const res = settingsManager.deletePersona(afterFirst);
        if (!res.ok) return res.errors.join('\n');
        return `🗑️ تم حذف الشخصية: *${res.deleted.name}*.\nالشخصية النشطة الآن: *${res.activePersona?.name || 'الافتراضية'}*.`;
      }

      if (firstSub === 'rename') {
        if (!settingsManager?.updatePersona || !activeProfile) {
          return 'إدارة الشخصيات المتعددة غير متاحة حالياً.';
        }
        if (!afterFirst) {
          return `اكتب الاسم الجديد. مثال: ${prefix}persona rename شخصية الصحاب`;
        }
        const res = settingsManager.updatePersona(activeProfile.id, { name: afterFirst });
        if (!res.ok) return res.errors.join('\n');
        return `✅ تم تغيير اسم الشخصية النشطة إلى: *${res.persona.name}*.`;
      }

      const fieldKey = PERSONA_FIELD_ALIASES.get(rawFirst);
      if (!fieldKey) {
        return `أوامر الشخصيات: list, use <#رقم|اسم>, add <اسم> [| وصف | سياق], delete <#رقم|اسم>, rename <اسم>\nأو لتعديل الشخصية النشطة: name, desc, topic, length (very_short|short|medium), emoji (none|few|many), lang (match|egyptian), ontopic (on|off), offtopic (check_later|brief|ignore)`;
      }
      const valRaw = afterFirst;
      if (!valRaw) {
        return `اكتب القيمة الجديدة بعد ${parsed.args[0]} (أو clear لمسح النص).`;
      }
      let nextVal = valRaw;
      const valSub = SUBCOMMAND_ALIASES.get(normalizeCommandToken(valRaw));
      if (fieldKey === 'stayOnTopic') {
        const b = parseBoolArg(valRaw);
        if (b === null) return 'اكتب on أو off. مثال: /persona ontopic on';
        nextVal = b;
      } else if ((fieldKey === 'displayName' || fieldKey === 'description' || fieldKey === 'topic') && (valSub === 'clear' || valSub === 'reset')) {
        nextVal = '';
      } else {
        nextVal = valRaw.trim();
      }
      const res = applySettingPatch(settingsManager, config, { persona: { [fieldKey]: nextVal } });
      if (!res.ok) return res.errors.join('\n');
      const activeLabel = activeProfile?.name ? ` (${activeProfile.name})` : '';
      return `تم تحديث الشخصية${activeLabel} (${fieldKey}) إلى: ${nextVal === '' ? '(فارغ)' : String(nextVal)}`;
    }

    case 'note': {
      if (parsed.args.length < 2) {
        return 'الاستخدام: /note <رقم أو @username> <text> (أو clear لحذف الملاحظة)';
      }
      const targetId = normalizeContactId(parsed.args[0], cc);
      if (!targetId) return 'الرقم أو اسم المستخدم غير صحيح.';
      const noteBody = parsed.restText.slice(parsed.args[0].length).trim();
      const sub = SUBCOMMAND_ALIASES.get(normalizeCommandToken(noteBody));
      if (sub === 'clear' || sub === 'reset') {
        stateStore.setNote(targetId, null);
        eventBus?.emitChatsChanged?.();
        return `تم حذف الملاحظة الخاصة بـ ${formatContactLabel(targetId)}.`;
      }
      stateStore.setNote(targetId, noteBody);
      eventBus?.emitChatsChanged?.();
      return `تم حفظ الملاحظة لـ ${formatContactLabel(targetId)}: "${noteBody}"`;
    }

    case 'clear': {
      if (!parsed.restText) return 'الاستخدام: /clear <رقم أو @username أو #جروب>';
      const groupTarget = parsed.args[0].startsWith('#') || parsed.args[0].endsWith('@g.us')
        ? resolveGroupTarget(parsed.args[0], chatRegistry, stateStore, memoryStore)
        : null;
      if (groupTarget) {
        const cleared = memoryStore.clearContact(groupTarget.jid);
        memoryStore.groupBuffers?.delete?.(groupTarget.jid);
        eventBus?.emitChatsChanged?.();
        return cleared
          ? `تم مسح ذاكرة الجروب "${groupTarget.name}".`
          : `تم تفريغ سياق الجروب "${groupTarget.name}".`;
      }
      const id = normalizeContactId(parsed.restText, cc);
      if (!id) return 'الرقم أو اسم المستخدم غير صحيح.';
      const cleared = memoryStore.clearContact(id);
      eventBus?.emitChatsChanged?.();
      return cleared
        ? `تم مسح ذاكرة المحادثة لـ ${formatContactLabel(id)}.`
        : `لا توجد ذاكرة محفوظة لـ ${formatContactLabel(id)}.`;
    }

    case 'model': {
      if (!parsed.restText) {
        return `الموديل الحالي: ${stateStore.getActiveModel()}`;
      }
      const sub = SUBCOMMAND_ALIASES.get(normalizeCommandToken(parsed.args[0]));
      if (parsed.args.length === 1 && sub === 'reset') {
        stateStore.setModelOverride(null);
        return `تمت إعادة الموديل إلى الإعداد الافتراضي: ${stateStore.getActiveModel()}`;
      }
      stateStore.setModelOverride(parsed.restText);
      if (settingsManager) {
        settingsManager.update({ lmStudio: { model: parsed.restText } });
      }
      return `تم تغيير الموديل إلى: ${stateStore.getActiveModel()}`;
    }

    case 'models': {
      const health = await llmClient.checkHealth({ useCache: false });
      if (!health.online) {
        return `LM Studio غير متصل حالياً (${health.error || 'offline'}).`;
      }
      if (!health.models || health.models.length === 0) {
        return 'LM Studio متصل لكن لا توجد موديلات محملة حالياً.';
      }
      const active = stateStore.getActiveModel();
      return [
        `الموديلات المتاحة في LM Studio (${health.models.length}):`,
        ...health.models.map((m, i) => `${i + 1}. ${m}${m === active ? ' ✅ (نشط)' : ''}`),
      ].join('\n');
    }

    case 'temp': {
      if (!parsed.restText) {
        return `درجة الحرارة الحالية (Temperature): ${config.lmStudio?.temperature ?? 0.7}`;
      }
      const val = Number(parsed.args[0]);
      if (!Number.isFinite(val) || val < 0 || val > 2) {
        return 'اكتب رقم بين 0 و 2. مثال: /temp 0.7';
      }
      const res = applySettingPatch(settingsManager, config, { lmStudio: { temperature: val } });
      if (!res.ok) return res.errors.join('\n');
      return `تم ضبط Temperature على: ${Math.round(val * 100) / 100}`;
    }

    case 'tokens': {
      if (!parsed.restText) {
        return `الحد الأقصى للرموز الحالي (Max Tokens): ${config.lmStudio?.maxTokens ?? 350}`;
      }
      const val = Math.round(Number(parsed.args[0]));
      if (!Number.isFinite(val) || val < 32 || val > 4096) {
        return 'اكتب رقم صحيح بين 32 و 4096. مثال: /tokens 400';
      }
      const res = applySettingPatch(settingsManager, config, { lmStudio: { maxTokens: val } });
      if (!res.ok) return res.errors.join('\n');
      return `تم ضبط Max Tokens على: ${val}`;
    }

    case 'lmurl': {
      if (!parsed.restText) {
        return `رابط LM Studio الحالي: ${config.lmStudio?.baseUrl || 'http://localhost:1234/v1'}`;
      }
      const res = applySettingPatch(settingsManager, config, { lmStudio: { baseUrl: parsed.restText.trim() } });
      if (!res.ok) return res.errors.join('\n');
      return `تم تغيير رابط LM Studio إلى: ${config.lmStudio.baseUrl}`;
    }

    case 'react': {
      if (!parsed.args[0]) {
        return `الـ React بالإيموجي: ${config.agent?.allowReactions !== false ? 'ON (مفعّل)' : 'OFF (معطّل)'}`;
      }
      const b = parseBoolArg(parsed.args[0]);
      if (b === null) return 'الاستخدام: /react on | off';
      const res = applySettingPatch(settingsManager, config, { agent: { allowReactions: b } });
      if (!res.ok) return res.errors.join('\n');
      return b ? 'تم تفعيل الـ React بالإيموجي للذكاء الاصطناعي.' : 'تم تعطيل الـ React بالإيموجي.';
    }

    case 'autosilent': {
      if (!parsed.args[0]) {
        return `السكوت التلقائي عند انتهاء الكلام: ${config.agent?.allowSilent !== false ? 'ON (مفعّل)' : 'OFF (معطّل)'}`;
      }
      const b = parseBoolArg(parsed.args[0]);
      if (b === null) return 'الاستخدام: /autosilent on | off';
      const res = applySettingPatch(settingsManager, config, { agent: { allowSilent: b } });
      if (!res.ok) return res.errors.join('\n');
      return b ? 'تم تفعيل السكوت التلقائي ([[NO_REPLY]]).' : 'تم تعطيل السكوت التلقائي — سيرد البوت دائماً.';
    }

    case 'autosplit': {
      if (!parsed.args[0]) {
        const on = config.agent?.allowAiSplit !== false;
        return `تقسيم الرد لأكثر من رسالة: ${on ? `ON (حد أقصى ${config.agent?.maxAiSplitMessages || 4})` : 'OFF'}`;
      }
      const b = parseBoolArg(parsed.args[0]);
      if (b !== null) {
        const res = applySettingPatch(settingsManager, config, { agent: { allowAiSplit: b } });
        if (!res.ok) return res.errors.join('\n');
        return b ? 'تم تفعيل تقسيم الردود التلقائي بواسطة الذكاء الاصطناعي.' : 'تم تعطيل تقسيم الردود التلقائي.';
      }
      const maxNum = Math.round(Number(parsed.args[0]));
      if (Number.isInteger(maxNum) && maxNum >= 1 && maxNum <= 6) {
        const res = applySettingPatch(settingsManager, config, {
          agent: { allowAiSplit: maxNum > 1, maxAiSplitMessages: maxNum },
        });
        if (!res.ok) return res.errors.join('\n');
        return `تم ضبط الحد الأقصى لتقسيم الرد على ${maxNum} رسائل.`;
      }
      return 'الاستخدام: /autosplit on | off | <1-6>';
    }

    case 'delay': {
      if (parsed.args.length === 0) {
        return `تأخير الرد الحالي: ${config.antiBan?.minDelayMs}ms - ${config.antiBan?.maxDelayMs}ms`;
      }
      if (parsed.args.length < 2) {
        return 'الاستخدام: /delay <minMs> <maxMs> (مثلاً: /delay 2000 6000)';
      }
      const minDelayMs = Math.round(Number(parsed.args[0]));
      const maxDelayMs = Math.round(Number(parsed.args[1]));
      const res = applySettingPatch(settingsManager, config, { antiBan: { minDelayMs, maxDelayMs } });
      if (!res.ok) return res.errors.join('\n');
      return `تم ضبط تأخير الرد البشري على ${minDelayMs}ms - ${maxDelayMs}ms.`;
    }

    case 'rate': {
      if (!parsed.args[0]) {
        return `الحد الأقصى للردود في الدقيقة لكل شات: ${config.antiBan?.maxRepliesPerMinute}`;
      }
      const maxRepliesPerMinute = Math.round(Number(parsed.args[0]));
      const res = applySettingPatch(settingsManager, config, { antiBan: { maxRepliesPerMinute } });
      if (!res.ok) return res.errors.join('\n');
      return `تم ضبط الحد الأقصى للردود على ${maxRepliesPerMinute} في الدقيقة لكل شات.`;
    }

    case 'whisper': {
      if (!parsed.args[0]) {
        return `تفريغ الفويس نوت (Whisper): ${config.whisper?.enabled !== false ? 'ON' : 'OFF'}`;
      }
      const b = parseBoolArg(parsed.args[0]);
      if (b === null) return 'الاستخدام: /whisper on | off';
      const res = applySettingPatch(settingsManager, config, { whisper: { enabled: b } });
      if (!res.ok) return res.errors.join('\n');
      return b ? 'تم تفعيل تفريغ الفويس نوت.' : 'تم تعطيل تفريغ الفويس نوت.';
    }

    case 'welcome': {
      if (!parsed.args[0]) {
        return `إرسال قائمة الأوامر تلقائياً عند الاتصال: ${config.commands?.sendHelpOnConnect !== false ? 'ON' : 'OFF'}`;
      }
      const b = parseBoolArg(parsed.args[0]);
      if (b === null) return 'الاستخدام: /welcome on | off';
      const res = applySettingPatch(settingsManager, config, { commands: { sendHelpOnConnect: b } });
      if (!res.ok) return res.errors.join('\n');
      return b ? 'تم تفعيل رسالة الأوامر التلقائية عند الاتصال.' : 'تم تعطيل رسالة الأوامر التلقائية عند الاتصال.';
    }

    case 'takeover': {
      if (!parsed.restText) {
        const mins = stateStore.getTakeoverMinutes();
        const activeCount = Object.keys(stateStore.getActiveTakeovers()).length;
        return mins > 0
          ? `مدة الإيقاف اليدوي الحالية: ${mins} دقيقة (نشط حالياً في ${activeCount} محادثة).`
          : 'الإيقاف اليدوي معطّل حالياً (0 دقيقة).';
      }
      const sub = SUBCOMMAND_ALIASES.get(normalizeCommandToken(parsed.args[0]));
      if (parsed.args.length === 1 && sub === 'reset') {
        const mins = stateStore.setTakeoverMinutes(null);
        return `تمت إعادة مدة الإيقاف اليدوي للافتراضي: ${mins} دقيقة.`;
      }
      if (parsed.args.length === 1 && sub === 'clear') {
        const count = stateStore.clearAllTakeovers();
        eventBus?.emitChatsChanged?.();
        return `تم إلغاء الإيقاف المؤقت عن ${count} محادثة/جروب.`;
      }
      const mins = Number(parsed.args[0]);
      if (!Number.isFinite(mins) || mins < 0) {
        return 'اكتب عدد دقائق صحيح (0 أو أكثر)، أو clear لإلغاء الكل. مثال: /takeover 30';
      }
      const updated = stateStore.setTakeoverMinutes(mins);
      if (settingsManager) {
        settingsManager.update({ takeover: { pauseMinutes: updated } });
      }
      return updated > 0
        ? `تم ضبط الإيقاف التلقائي عند الرد اليدوي على ${updated} دقيقة.`
        : 'تم تعطيل الإيقاف التلقائي عند الرد اليدوي (0 دقيقة).';
    }

    case 'takeovers': {
      const active = stateStore.getActiveTakeovers();
      const entries = Object.entries(active);
      if (entries.length === 0) return 'لا توجد محادثات موقوفة مؤقتاً حالياً.';
      const now = Date.now();
      const lines = entries.map(([key, exp], i) => {
        const minsLeft = Math.max(1, Math.ceil((exp - now) / 60_000));
        return `${i + 1}. ${formatContactLabel(key)} — متبقي ~${minsLeft} دقيقة`;
      });
      lines.push(`\nلإلغاء الكل: ${prefix}takeover clear`);
      return lines.join('\n');
    }

    case 'reconnect': {
      if (!bot || typeof bot.reconnectWithoutLogout !== 'function') {
        return 'إعادة الاتصال غير متاحة في الوضع الحالي.';
      }
      setTimeout(() => {
        bot.reconnectWithoutLogout({ silent: false }).catch(() => {});
      }, 600);
      return '🔄 جاري إعادة اتصال واتساب بدون الحاجة لـ QR...';
    }

    case 'test': {
      if (!parsed.restText) {
        return `اكتب رسالة للتجربة. مثال: ${prefix}test ازيك عامل ايه؟`;
      }
      const health = await llmClient.checkHealth({ useCache: true });
      if (!health.online) {
        return `LM Studio غير متصل حالياً (${health.error || 'offline'}).`;
      }
      const msgs = promptManager
        ? promptManager.buildMessages({
            incomingText: parsed.restText,
            styleOverride: stateStore.getStyleOverride(),
            persona: config.persona,
            agentConfig: config.agent,
          })
        : [{ role: 'user', content: parsed.restText }];
      const rawReply = await llmClient.complete(msgs, { model: stateStore.getActiveModel() });
      if (!rawReply) return 'لم يرجع LM Studio رداً.';
      const agent = config.agent || {};
      const decision = parseAgentResponse(rawReply, {
        allowReactions: agent.allowReactions !== false,
        allowSilent: agent.allowSilent !== false,
        allowAiSplit: agent.allowAiSplit !== false,
        maxMessages: agent.maxAiSplitMessages || 4,
        maxCharsPerMessage: config.antiBan?.maxReplyCharsPerMessage || 450,
      });
      const out = ['🧪 *نتيجة التجربة:*'];
      if (decision.reaction) out.push(`• Reaction: ${decision.reaction}`);
      if (decision.offTopicIgnored) {
        out.push('• القرار: تجاهل صامت (خارج الموضوع)');
      } else if (decision.noReply) {
        out.push('• القرار: صمت بدون رسالة نصية ([[NO_REPLY]])');
      } else if (decision.messages.length > 1) {
        out.push(`• القرار: تقسيم إلى ${decision.messages.length} رسائل:`);
        decision.messages.forEach((m, i) => out.push(`  ${i + 1}) ${m}`));
      } else {
        out.push(`• الرد: ${decision.messages[0]}`);
      }
      return out.join('\n');
    }

    case 'reset': {
      if (!settingsManager) return 'إعادة الضبط غير متاحة بدون مدير الإعدادات.';
      const section = parsed.args[0];
      if (!section) {
        return 'اكتب اسم القسم: lmStudio, persona, chats, antiBan, memory, groups, whisper, media, takeover, commands, agent';
      }
      const res = settingsManager.resetSection(section);
      if (!res.ok) return res.errors.join('\n');
      return `تمت إعادة ضبط قسم "${section}" إلى الإعدادات الافتراضية.`;
    }

    case 'help':
      return buildHelpText(prefix);

    default:
      return null;
  }
}
