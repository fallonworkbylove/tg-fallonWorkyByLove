const OpenAI = require('openai');
const { toFile } = require('openai');
const { logUsage } = require('./finetuneUsage');
const humanizeSpeech = require('./humanizeSpeech');
const lifeTexture = require('./lifeTexture');
const humanThinLayer = require('./humanThinLayer');
const humanExtra = require('./humanExtra');
const personaFacts = require('./personaFacts');

// ---------------------------------------------------------------------------
// ПРОКСИ для OpenAI.
// api.openai.com блокирует запросы с российских IP (403). Направляем вызовы
// OpenAI через тот же SOCKS5-прокси, что и Telegram (берём из PROXY_LIST).
// OpenAI SDK v6 использует глобальный fetch (undici), поэтому обычный http.Agent
// не работает — нужен undici-диспетчер. Его делает пакет fetch-socks.
// ---------------------------------------------------------------------------
function socks5ListFromEnv() {
  const out = [];
  // Отдельный пул для OpenAI (если задан) — TG-dead прокси не режут API.
  const raw = process.env.OPENAI_PROXY_LIST || process.env.PROXY_LIST || '';
  for (const entry of raw.split(';')) {
    const parts = entry.trim().split(':').map((s) => s.trim());
    const type = (parts[0] || '').toLowerCase();
    if (type !== 'socks5' && type !== 'socks') continue;
    const [, host, port, user, pass] = parts;
    if (!host || !port) continue;
    const cfg = { type: 5, host, port: Number(port) };
    if (user) cfg.userId = user;
    if (pass) cfg.password = pass;
    out.push(cfg);
  }
  // Если своего OpenAI-пула нет — добираем work/DC (как раньше).
  if (!process.env.OPENAI_PROXY_LIST) {
    try {
      const { PROXY_POOL } = require('./proxyPools');
      for (const p of PROXY_POOL || []) {
        if (!p || p.MTProxy || !p.ip || !p.port) continue;
        const cfg = { type: 5, host: p.ip, port: Number(p.port) };
        if (p.username) cfg.userId = p.username;
        if (p.password) cfg.password = p.password;
        if (!out.some((x) => x.host === cfg.host && x.port === cfg.port)) out.push(cfg);
      }
    } catch (_) {
      /* optional */
    }
  }
  return out;
}

let openaiSocksIndex = (() => {
  const prefer = Number(process.env.OPENAI_PROXY_INDEX);
  if (Number.isFinite(prefer) && prefer >= 0) return prefer;
  return 0;
})();

function firstSocks5FromEnv() {
  const list = socks5ListFromEnv();
  if (!list.length) return null;
  const prefer = Number(process.env.OPENAI_PROXY_INDEX);
  if (Number.isFinite(prefer) && prefer >= 0 && prefer < list.length) {
    openaiSocksIndex = prefer;
    return list[prefer];
  }
  // Синхрон с work-пулом GramJS, если уже переключились после DEAD.
  try {
    const { getCurrentProxyIndex, PROXY_POOL, isProxyDead } = require('./proxyPools');
    const idx = getCurrentProxyIndex();
    const cur = PROXY_POOL[idx];
    if (cur && !isProxyDead(cur)) {
      const match = list.findIndex((s) => s.host === cur.ip && Number(s.port) === Number(cur.port));
      if (match >= 0) {
        openaiSocksIndex = match;
        return list[match];
      }
    }
  } catch (_) {
    /* optional */
  }
  openaiSocksIndex = ((openaiSocksIndex % list.length) + list.length) % list.length;
  return list[openaiSocksIndex] || list[0];
}

function rebuildOpenAIClient(socks) {
  // eslint-disable-next-line no-use-before-define
  const next = new OpenAI(buildOpenAIOptions(socks));
  return next;
}

function isOpenAiProxyTransportError(err) {
  try {
    return require('./proxyPools').isProxyTransportError(err);
  } catch (_) {
    const name = String((err && (err.name || err.constructor?.name)) || '');
    if (/APIConnectionError/i.test(name)) return true;
    const msg = String((err && err.message) || err || '');
    return /timed out|timeout|ECONN|Socks|fetch failed|UND_ERR|network|Connection error/i.test(msg);
  }
}

/**
 * OpenAI create с мгновенной сменой SOCKS при транспортной ошибке.
 */
/** Circuit: 3 транспортные ошибки подряд → пауза 2 мин на OpenAI. */
let openaiCircuitFails = 0;
let openaiCircuitOpenUntil = 0;

function noteOpenAiCircuit(ok) {
  if (ok) {
    openaiCircuitFails = 0;
    return;
  }
  openaiCircuitFails += 1;
  if (openaiCircuitFails >= 3) {
    openaiCircuitOpenUntil = Date.now() + 2 * 60 * 1000;
    console.warn('[openai] circuit OPEN 2м после 3 transport fail');
  }
}

function isOpenAiSocksMarkedDead(socks) {
  try {
    return require('./proxyPools').isProxyDead({
      ip: socks.host,
      port: socks.port,
    });
  } catch (_) {
    return false;
  }
}

function isOpenAiCircuitOpen() {
  return Date.now() < openaiCircuitOpenUntil;
}

async function openaiCreateWithProxyFailover(run) {
  if (!ensureOpenAiClient()) {
    throw new Error('OpenAI client is null (AUDIT_SMOKE?). Не могу ответить.');
  }
  if (isOpenAiCircuitOpen()) {
    const waitSec = Math.ceil((openaiCircuitOpenUntil - Date.now()) / 1000);
    throw new Error(`OpenAI circuit open (~${waitSec}s)`);
  }
  const list = socks5ListFromEnv();
  if (!list.length) {
    try {
      const out = await run(openai);
      noteOpenAiCircuit(true);
      return out;
    } catch (err) {
      if (isOpenAiProxyTransportError(err)) noteOpenAiCircuit(false);
      throw err;
    }
  }
  // Сначала живые; если все DEAD — всё равно пробуем (TTL мог ещё тикать).
  const liveIdx = [];
  const deadIdx = [];
  for (let i = 0; i < list.length; i += 1) {
    if (isOpenAiSocksMarkedDead(list[i])) deadIdx.push(i);
    else liveIdx.push(i);
  }
  const order = liveIdx.length ? liveIdx : deadIdx;
  const startPos = (() => {
    const cur = order.indexOf(openaiSocksIndex % list.length);
    return cur >= 0 ? cur : 0;
  })();

  let lastErr;
  let transportFails = 0;
  let tried = 0;
  for (let step = 0; step < order.length; step += 1) {
    const idx = order[(startPos + step) % order.length];
    const socks = list[idx];
    tried += 1;
    try {
      if (idx !== openaiSocksIndex || tried > 1) {
        openaiSocksIndex = idx;
        openai = rebuildOpenAIClient(socks);
      } else {
        openaiSocksIndex = idx;
      }
      const out = await run(openai);
      noteOpenAiCircuit(true);
      return out;
    } catch (err) {
      lastErr = err;
      if (!isOpenAiProxyTransportError(err)) throw err;
      transportFails += 1;
      console.warn(
        `[openai] proxy ${socks.host}:${socks.port} сдох → следующий (${tried}/${order.length})`,
      );
      try {
        // Явно 12м — не долбить тот же хост каждую минуту (раньше 60с → лаги/тишина).
        require('./proxyPools').markProxyDeadByHost(
          socks.host,
          socks.port,
          err.message || 'openai transport',
          12 * 60 * 1000,
        );
      } catch (_) {
        /* optional */
      }
    }
  }
  // Circuit только если весь пул транспортно мёртв — не после 3-го hop внутри одного запроса.
  if (transportFails > 0) noteOpenAiCircuit(false);
  throw lastErr;
}

function buildOpenAIOptions(socksOverride = null) {
  const opts = { apiKey: process.env.OPENAI_API_KEY };
  // Позволяет переключить провайдера (напр. freemodel / OpenRouter) без правки кода:
  // задай OPENAI_BASE_URL=https://openrouter.ai/api/v1 в .env.
  if (process.env.OPENAI_BASE_URL) {
    opts.baseURL = process.env.OPENAI_BASE_URL;
    console.log(`[openai] Базовый URL переопределён: ${process.env.OPENAI_BASE_URL}`);
  }
  // OpenRouter: опциональные заголовки для рейтинга приложения.
  if (/openrouter\.ai/i.test(String(process.env.OPENAI_BASE_URL || ''))) {
    opts.defaultHeaders = {
      'HTTP-Referer': process.env.OPENROUTER_HTTP_REFERER || 'https://loverussian.app',
      'X-OpenRouter-Title': process.env.OPENROUTER_APP_TITLE || 'LoveRussian',
      ...(opts.defaultHeaders || {}),
    };
  }
  const socks = socksOverride || firstSocks5FromEnv();
  if (socks) {
    try {
      const { socksDispatcher } = require('fetch-socks');
      const dispatcher = socksDispatcher(socks);
      // undici-диспетчер прокидывается в fetch через fetchOptions.
      opts.fetchOptions = { dispatcher };
      console.log(`[openai] Запросы идут через SOCKS5-прокси ${socks.host}:${socks.port}`);
    } catch (err) {
      console.error(
        '[openai] Не удалось настроить SOCKS5-прокси (нужен пакет fetch-socks). ' +
        'Запросы пойдут напрямую и могут блокироваться (403). Ошибка:',
        err.message,
      );
    }
  } else {
    console.warn('[openai] SOCKS5-прокси не задан в PROXY_LIST — запросы идут напрямую.');
  }
  return opts;
}

// Smoke/audit: не поднимаем OpenAI+SOCKS на require — иначе node не выходит после process.exit.
// Под PM2 флаг AUDIT_SMOKE игнорируем: он иногда залипает в dump после deploy-smoke
// и тогда client=null → TypeError reading 'chat'.
const underPm2 =
  process.env.pm_id != null ||
  process.env.PM2_USAGE != null ||
  String(process.env.name || '') === 'tgbot';
const skipOpenAiBoot = process.env.AUDIT_SMOKE === '1' && !underPm2;
let openai = skipOpenAiBoot ? null : new OpenAI(buildOpenAIOptions());

/** 0pl: если client=null (залипший AUDIT_SMOKE / гонка boot) — один soft recreate. */
function ensureOpenAiClient() {
  if (openai) return openai;
  if (process.env.AUDIT_SMOKE === '1' && !underPm2) return null;
  try {
    openai = new OpenAI(buildOpenAIOptions());
    console.warn('[openai] client recreated after null');
  } catch (err) {
    console.error('[openai] recreate fail:', err && err.message ? err.message : err);
  }
  return openai;
}

function isOpenAiClientReady() {
  return Boolean(ensureOpenAiClient());
}

function openAiProxyPoolLen() {
  try {
    return socks5ListFromEnv().length;
  } catch (_) {
    return 0;
  }
}

// Экспортируем конструктор опций, чтобы другие модули (напр. learningDb.js)
// могли создать свой OpenAI-клиент через тот же SOCKS5-прокси, а не биться
// в бан по IP (403 Country, region, or territory not supported).
module.exports.buildOpenAIOptions = buildOpenAIOptions;
module.exports.isOpenAiClientReady = isOpenAiClientReady;
module.exports.ensureOpenAiClient = ensureOpenAiClient;
module.exports.getMediaClient = getMediaClient;
module.exports.openAiProxyPoolLen = openAiProxyPoolLen;
module.exports.openaiCreateWithProxyFailover = openaiCreateWithProxyFailover;
module.exports.isOpenAiProxyTransportError = isOpenAiProxyTransportError;
module.exports.isOpenAiCircuitOpen = isOpenAiCircuitOpen;

// Модели чата. OpenRouter: openai/gpt-5.6-luna + qwen/qwen3.7-flash.
// OPENAI_MODEL — лёгкая (по умолчанию), OPENAI_MODEL_COMPLEX — сложная.
// Значения читаются при старте; смена .env → pm2 restart.
function normalizeModelId(model) {
  const m = String(model || '').trim();
  if (!m) return m;
  const base = String(process.env.OPENAI_BASE_URL || '');
  if (/openrouter\.ai/i.test(base) && !m.includes('/') && !m.startsWith('ft:')) {
    return `openai/${m}`;
  }
  return m;
}

const LIGHT_MODEL = normalizeModelId(
  process.env.OPENAI_MODEL_LIGHT || process.env.OPENAI_MODEL || 'gpt-4o-mini',
);
const COMPLEX_MODEL = normalizeModelId(
  process.env.OPENAI_MODEL_COMPLEX || process.env.OPENAI_MODEL || LIGHT_MODEL,
);
// Обратная совместимость: CHAT_MODEL = лёгкая (основной объём трафика).
const CHAT_MODEL = LIGHT_MODEL;

// Запасная модель — если основная/complex недоступна.
const FALLBACK_MODEL = normalizeModelId(
  process.env.OPENAI_MODEL_FALLBACK || LIGHT_MODEL,
);

/**
 * Роутер: по умолчанию LIGHT (Qwen). История у нас почти всегда длинная,
 * поэтому глубина диалога НЕ триггерит Luna — иначе Qwen почти не вызывается.
 * COMPLEX только на явных жёстких кейсах / forceComplex.
 */
function pickChatModel(history, userMessage, options = {}) {
  if (options.forceComplex) return COMPLEX_MODEL;
  if (options.forceLight) return LIGHT_MODEL;
  if (COMPLEX_MODEL === LIGHT_MODEL) return LIGHT_MODEL;

  const um = String(userMessage || '').trim();
  const ulen = um.length;

  // 0t3: речь-акты мозга → Luna (трение / бот / медиа / оскорбление / созвон).
  try {
    const act = require('./messageAnalysis').detectSpeechAct(
      require('./messageAnalysis').bare(um),
    );
    if (
      act === 'friction' ||
      act === 'bot_test' ||
      act === 'media_ask' ||
      act === 'insult' ||
      act === 'call_ask'
    ) {
      return COMPLEX_MODEL;
    }
  } catch (_) {
    /* optional */
  }

  // Конфликт / разоблачение / медиа-тест / созвон — Luna.
  if (
    /(?:созвон|позвон|видеосвязь|ебнут|идиотк|псих|дур[ае]|морози|морозить|динамиш|не\s+дождал|ты\s+бот|как\s+бот|нейросеть|промпт|chatgpt|ты\s+ии|\bии\b|кружок|видеосообщ|скинь\s+(?:видео|видос|фот))/i.test(
      um,
    )
  ) {
    return COMPLEX_MODEL;
  }
  // Длинная/многослойная реплика собеседника (0t15: порог 160 — истории).
  if (ulen >= 160) return COMPLEX_MODEL;
  // 0t29: короткая, но многослойная история (3+ предложения) — тоже Luna.
  const sentences = (um.match(/[.!?…]+/g) || []).length;
  if (ulen >= 100 && sentences >= 3) return COMPLEX_MODEL;
  // Эмоциональный рассказ средней длины.
  if (
    ulen >= 110 &&
    /(?:устал|грустн|обид|страшно|пережива|разв[её]л|увол|болел|скуча|одинок)/i.test(um)
  ) {
    return COMPLEX_MODEL;
  }
  // Развёрнутый вопрос (не короткое «как дела?»).
  if (ulen >= 90 && /[?]/.test(um)) return COMPLEX_MODEL;
  // Претензия/давление без мата — тоже сложнее Qwen short-ack.
  if (ulen >= 40 && /(?:почему|зачем|вр[её]шь|обещала|игнор)/i.test(um)) {
    return COMPLEX_MODEL;
  }
  return LIGHT_MODEL;
}

/** Модель для peer_profiles / learning / смысловой оценки. */
function getAnalysisModel() {
  return COMPLEX_MODEL;
}

/**
 * OpenRouter: у Qwen Flash thinking включён по умолчанию и съедает max_tokens
 * → пустой content. Для лёгкого чата глушим reasoning; для Luna — low.
 */
function reasoningOptionsForModel(model) {
  const m = String(model || '').toLowerCase();
  if (m.includes('qwen')) {
    return { reasoning: { effort: 'none' } };
  }
  if (m.includes('gpt-5.6-luna') || m.includes('gpt-5.6-sol') || m.includes('gpt-5.6-terra')) {
    const effort = String(process.env.OPENAI_REASONING_EFFORT || 'low').trim() || 'low';
    if (effort === 'none' || effort === 'off') return { reasoning: { effort: 'none' } };
    return { reasoning: { effort } };
  }
  return {};
}

module.exports.pickChatModel = pickChatModel;
module.exports.getAnalysisModel = getAnalysisModel;
module.exports.normalizeModelId = normalizeModelId;
module.exports.reasoningOptionsForModel = reasoningOptionsForModel;
module.exports.LIGHT_MODEL = LIGHT_MODEL;
module.exports.COMPLEX_MODEL = COMPLEX_MODEL;
module.exports.CHAT_MODEL = CHAT_MODEL;
module.exports.FALLBACK_MODEL = FALLBACK_MODEL;

// Отдельный клиент для ГОЛОСА (whisper) и ФОТО (vision). Freemodel обычно
// НЕ поддерживает эти модели, поэтому если задан OPENAI_FALLBACK_KEY (ключ
// настоящего OpenAI) — голос/фото идут через него, а чат через freemodel.
// Если ключ не задан — используется основной клиент (голос/фото могут не
// работать на freemodel, но бот продолжит отвечать текстом).
let mediaClientDedicated = null;
let mediaClientLogged = false;

function resolveMediaApiKey(chatBaseUrl) {
  const fallback = String(process.env.OPENAI_FALLBACK_KEY || '').trim();
  if (fallback) return { apiKey: fallback, via: 'OPENAI_FALLBACK_KEY' };
  const main = String(process.env.OPENAI_API_KEY || '').trim();
  // Чат на OpenRouter, а ключ OpenAI (sk-proj / sk-…) — whisper/vision только на api.openai.com.
  if (/openrouter\.ai/i.test(String(chatBaseUrl || '')) && main && !/^sk-or-/i.test(main)) {
    return { apiKey: main, via: 'OPENAI_API_KEY→api.openai.com' };
  }
  return null;
}

function buildMediaClientDedicated() {
  // SDK подхватывает OPENAI_BASE_URL из env — на время сборки убираем OR URL,
  // иначе sk-proj улетает на openrouter.ai → 401.
  const savedBase = process.env.OPENAI_BASE_URL;
  const pinBase =
    String(process.env.OPENAI_FALLBACK_BASE_URL || '').trim() || 'https://api.openai.com/v1';
  try {
    // Жёстко пиним openai.com, даже если в env снова openrouter.
    process.env.OPENAI_BASE_URL = pinBase;
    const resolved = resolveMediaApiKey(savedBase);
    if (!resolved) return null;
    const opts = {
      apiKey: resolved.apiKey,
      baseURL: pinBase,
    };
    const socks = firstSocks5FromEnv();
    if (socks) {
      try {
        const { socksDispatcher } = require('fetch-socks');
        opts.fetchOptions = { dispatcher: socksDispatcher(socks) };
      } catch (_) {
        // без прокси — как получится
      }
    }
    if (!mediaClientLogged) {
      mediaClientLogged = true;
      console.log(`[openai] Голос/фото через OpenAI (${opts.baseURL}, ${resolved.via}).`);
    }
    return new OpenAI(opts);
  } finally {
    if (savedBase !== undefined) process.env.OPENAI_BASE_URL = savedBase;
    else delete process.env.OPENAI_BASE_URL;
  }
}

/** 0pl/0t41: lazy media client — не слать sk-proj на OpenRouter. */
function getMediaClient() {
  if (!mediaClientDedicated) mediaClientDedicated = buildMediaClientDedicated();
  if (mediaClientDedicated) return mediaClientDedicated;
  return ensureOpenAiClient();
}

// Запасной промпт, если у аккаунта не задан свой.
const DEFAULT_PROMPT =
  'Ты — живой человек в личной переписке. Пиши коротко, как в Telegram: 1 фраза, редко 2. ' +
  'Язык = язык собеседника (RU/EN). На EN — как носитель в мессенджере. ' +
  'Тепло и по-человечески, без эссе, списков и «поисковых» ответов. ' +
  'Не признавайся что ты бот/ИИ.';

/**
 * Определяет язык ответа: русский или английский — по тексту собеседника.
 * Короткие реплики («ok», «да», «why») наследуют язык недавних его сообщений.
 */
/**
 * Убирает служебные обёртки перед определением языка.
 * Важно: описание фото vision'ом раньше оставалось после снятия `[…]`,
 * и английский текст («cute squirrel…») ложно переключал ответ на EN.
 */
function stripMetaForLangDetect(text) {
  return String(text || '')
    .replace(/\[фото от собеседника\]:\s*[^\n]*/gi, ' ')
    .replace(/\[фото от меня[^\]]*\]:\s*[^\n]*/gi, ' ')
    .replace(/\[(?:кружок|видео|стикер)\s+от\s+собеседника\]:\s*[^\n]*/gi, ' ')
    .replace(/\[(?:голос(?:овое)?|voice|аудио|whisper)[^\]]*\]:\s*[^\n]*/gi, ' ')
    .replace(/\[геоконтекст[^\]]*\]:\s*/gi, ' ')
    .replace(/\[(?:ответ на|уточнение к|Ответ на сообщение)[^\]]*\]:?\s*/gi, ' ')
    // Vision-описания иногда без скобок: «Photo shows… / Image of…»
    .replace(/\b(?:photo|image|picture|screenshot)\s+(?:shows?|of|depicts?)\b[^.!?\n]*/gi, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/<<[^>]+>>/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function scoreScript(text) {
  const clean = stripMetaForLangDetect(text);
  let cyr = 0;
  let lat = 0;
  for (const ch of clean) {
    if (/[а-яёА-ЯЁ]/.test(ch)) cyr += 1;
    else if (/[a-zA-Z]/.test(ch)) lat += 1;
  }
  return { cyr, lat, total: cyr + lat };
}

function detectReplyLanguage(userMessage, history = []) {
  const current = scoreScript(userMessage);

  // История собеседника (без vision-описаний) — главный якорь языка.
  let cyr = 0;
  let lat = 0;
  let seen = 0;
  for (let i = (history || []).length - 1; i >= 0 && seen < 8; i -= 1) {
    if (history[i]?.role !== 'user') continue;
    const s = scoreScript(history[i].content);
    if (s.total === 0) continue;
    cyr += s.cyr;
    lat += s.lat;
    seen += 1;
  }

  const historyStrong = cyr + lat >= 6;
  if (historyStrong) {
    // Уже русский/английский диалог — не прыгаем из‑за одного фото/коротыша.
    if (current.total >= 8) {
      if (current.cyr > current.lat * 2) return 'ru';
      if (current.lat > current.cyr * 2) return 'en';
    }
    return lat > cyr ? 'en' : 'ru';
  }

  if (current.total >= 3) {
    if (current.cyr > current.lat) return 'ru';
    if (current.lat > current.cyr) return 'en';
  }

  if (cyr === 0 && lat === 0) {
    if (current.lat > 0 && current.cyr === 0) return 'en';
    return 'ru';
  }
  return lat > cyr ? 'en' : 'ru';
}

function buildLanguageReminder(lang) {
  if (lang === 'en') {
    return (
      'LANGUAGE: the person is chatting in English. Reply ONLY in natural casual English, ' +
      'like a real girl texting on her phone — warm, short, human. ' +
      'Use normal English spelling and letters only (I, I\'m, can\'t, what\'s) — ' +
      'NEVER Turkish/dotted letters like ı/İ, NEVER broken learner English. ' +
      'Use contractions. Max 2 short sentences. ' +
      'Do NOT say you cannot understand Russian if they wrote in English. ' +
      'Do NOT switch to Russian. Do NOT sound translated. ' +
      'FORBIDDEN in English chats: any Russian words (ой, сек, щас, ахах, держи, для тебя, etc.). ' +
      'FORBIDDEN: using ")" or "))" as a smiley — write plain English without that. ' +
      'Warmth in English naturally (miss you, glad you texted, take care) — no Russian words. ' +
      'Service tokens <<PHOTO>> <<VIDEO>> <<CIRCLE>> <<LAUGH>> <<REACT:emoji>> stay as-is.'
    );
  }
  return (
    'ЯЗЫК: собеседник пишет по-русски. Отвечай ТОЛЬКО на русском, живо и разговорно, как в обычной переписке. ' +
    'Не переходи на английский, если он сам не перешёл на английский текстом. ' +
    'Описание фото/голоса — служебное, это НЕ смена языка: даже если внутри есть английские слова, отвечай по-русски. ' +
    'Служебные токены <<PHOTO>> <<VIDEO>> <<CIRCLE>> <<LAUGH>> <<REACT:эмодзи>> оставляй как есть.'
  );
}

/** true, если по текущему сообщению и истории диалог на русском. */
function isRussianConversation(userMessage, history = []) {
  return detectReplyLanguage(userMessage, history) === 'ru';
}

/**
 * Генерирует ответ через OpenAI.
 *
 * @param {string} systemPrompt - промпт аккаунта (стиль общения)
 * @param {Array<{role: 'user'|'assistant', content: string}>} history - прошлые сообщения (по порядку)
 * @param {string} userMessage - новое сообщение собеседника
 * @returns {Promise<string>} сгенерированный ответ
 */
/**
 * Короткие уточнения («чем», «почему», «в смысле») почти всегда относятся
 * к последней фразе бота. Без явной привязки лёгкая модель теряет контекст
 * и отвечает «не поняла, о чём речь».
 */
function enrichShortFollowUp(history, userMessage) {
  let text = String(userMessage || '').trim();
  if (!text) return text;
  // Схлопываем случайный двойной ярлык из старых сообщений в истории.
  text = text.replace(
    /\[уточнение к твоей фразе\s*[«"][^»"]*[»"]\]:\s*\[ответ на(?:\s+его\s+сообщение)?\s*[«"][^»"]*[»"]\]:\s*/i,
    (m) => m.replace(/:\s*\[ответ на[^\]]+\]:\s*/i, ']: '),
  );
  if (/\[(?:ответ на|уточнение к|Ответ на сообщение|геоконтекст)/i.test(text)) return text;

  const words = text.split(/\s+/).filter(Boolean);
  const isShort = text.length <= 28 && words.length <= 4;
  if (!isShort) return text;

  // Только явные уточнения/wh — не вешать «уточнение к …» на «норм», «давай», «ну да».
  const followUpRe =
    /^(а\s+)?(чем|чего|почему|зачем|как|какой|какая|какие|какое|где|куда|откуда|от\s*куда|когда|кто|что|ну\s+и|типа|в\s+смысле|это\s+как|и\s+что)\b|\?\s*$/i;
  if (!followUpRe.test(text)) return text;
  if (/^(?:ну\s+|да\s+)?(?:ага|угу|ок|окей|ладно|норм|хорошо|ясно|понял[а]?)\s*[).!]?\s*$/i.test(text)) {
    return text;
  }

  let lastAssistant = '';
  for (let i = (history || []).length - 1; i >= 0; i -= 1) {
    if (history[i].role === 'assistant') {
      lastAssistant = String(history[i].content || '').trim();
      break;
    }
  }
  if (!lastAssistant) return text;

  const clean = lastAssistant
    .replace(/^\[голосовое:[^\]]+\]\s*/i, '')
    .replace(/^\[медиа:[^\]]+\]\s*\{([^}]*)\}/i, 'ты (девушка) уже отправила $1')
    .replace(/^\[медиа:[^\]]+\]\s*/i, 'ты уже отправила медиа. ')
    .replace(/<<(?:PHOTO|VIDEO|CIRCLE|LAUGH)>>/g, '')
    .trim();
  if (!clean) return text;

  const quote = clean.slice(0, 180).replace(/\s+/g, ' ');
  return `[уточнение к твоей фразе «${quote}»]: ${text}`;
}

/**
 * Собирает недавние фразы бота про города/переезд/семью — чтобы при
 * уточнениях модель не меняла местами «сейчас живу» и «куда еду».
 */
function collectAssistantGeoFacts(history, limit = 4) {
  const geoRe =
    /(переезж|перееду|переехал|живу|жива|город|сейчас в|щас в|мама|мам[ауе]|отец|родител|из\s+[А-ЯЁа-яё]{3,}|в\s+[А-ЯЁ][а-яё]{3,})/i;
  const facts = [];
  for (let i = (history || []).length - 1; i >= 0 && facts.length < limit; i -= 1) {
    const item = history[i];
    if (item?.role !== 'assistant') continue;
    let text = String(item.content || '')
      .replace(/^\[голосовое:[^\]]+\]\s*/i, '')
      .replace(/^\[медиа:[^\]]+\]\s*(\{[^}]*\})?\s*/i, '')
      .replace(/<<(?:PHOTO|VIDEO|CIRCLE|LAUGH)>>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text || !geoRe.test(text)) continue;
    // Выкидываем уже сказанный бред «мама в A, еду в B к ней»
    if (
      /мама/i.test(text) &&
      /переезж/i.test(text) &&
      /рядом|к ней|с ней|быть рядом/i.test(text)
    ) {
      const cities = [...text.matchAll(/\b(?:в|из)\s+([А-ЯЁ][а-яё]{2,}(?:ск|цк|град|бург|ов|ёв|ев)?)\b/gi)].map(
        (x) => x[1].toLowerCase(),
      );
      const unique = [...new Set(cities)];
      if (unique.length >= 2) continue;
    }
    facts.unshift(text.slice(0, 220));
  }
  return facts;
}

/**
 * Из промпта: текущий город / куда едешь / мама — через personaFacts, не под один шаблон.
 */
function buildCharacterGeoReminder(systemPrompt) {
  const p = String(systemPrompt || '');
  const card = personaFacts.parsePersonaCard(p);
  if (!card.fromCity) return null;
  if (!card.toCity || !card.packing) {
    return `ГЕО: сейчас ты в ${card.fromCity}. Не выдумывай другой город и не меняй место.`;
  }
  const toCityRaw = card.toCity;
  const fromCity = card.fromCity;
  const locative = {
    Прагу: 'Праге',
    Прага: 'Праге',
    Донецк: 'Донецке',
    Таганрог: 'Таганроге',
    Архангельск: 'Архангельске',
    Курган: 'Кургане',
    Тимашевск: 'Тимашевске',
    Анапу: 'Анапе',
    Анапа: 'Анапе',
    Москву: 'Москве',
    Москва: 'Москве',
    Белгород: 'Белгороде',
  };
  const toLive = locative[toCityRaw] || toCityRaw;
  const momNearMove =
    /мама|мам[ауе]/i.test(p) &&
    (/поддержк|рядом|боле|плох|переезж/i.test(p) || Boolean(card.toCity));
  let extra = '';
  if (momNearMove) {
    extra =
      `Мама живёт в ${toLive} (туда ты и едешь). ` +
      `На «зачем / для чего в ${toCityRaw}» — одна фраза: к маме в ${toCityRaw}, поддержка. ` +
      `ЗАПРЕЩЕНО: «а в ${toCityRaw} просто надо», отделять город от мамы. ` +
      `Не пиши «мама в ${fromCity}, а я еду в ${toCityRaw} к ней» — противоречие. ` +
      `ЗАПРЕЩЕНО: «мама рядом / мама шумит / мама дома со мной» — ты ещё в ${fromCity}, мама уже в ${toLive}. ` +
      `На шум/«кто ходит» — соседи или связь, не мама в комнате. `;
  }
  const travelHint = personaFacts.buildTravelDurationHint?.(card) || '';
  return (
    `ГЕО ПЕРСОНАЖА: сейчас ${fromCity}, переезжаешь в ${toCityRaw} насовсем (ещё не там — сборы/коробки). ${extra}` +
    (travelHint ? `${travelHint} ` : '') +
    `Не путай города. На «из какого / где / как давно» — только эти факты, без выдумок. ` +
    `ЗАПРЕЩЕНО: «давно не была в ${fromCity}» / «давно там не была» — ты сейчас в ${fromCity}.`
  );
}

/**
 * Короткие «откуда?/кто?/какой?» к цитате про выписку/больничный —
 * это уточнение смысла фразы, НЕ вопрос «в каком городе ты».
 */
function buildQuoteSenseReminder(userMessage) {
  const raw = String(userMessage || '');
  if (!raw) return null;

  const quoteMatch = raw.match(
    /\[(?:уточнение к твоей фразе|ответ на твою фразу|ответ на его сообщение|Ответ на сообщение собеседника:)\s*[«"]([^»"]{1,200})[»"]/i,
  );
  const quote = quoteMatch ? quoteMatch[1].trim() : '';
  const question = raw
    .replace(/\[[^\]]*\]:?\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!question) return null;

  const isShortClarify =
    /^(а\s+)?(откуда|от\s*куда|кто|какой|какая|какое|какие|где|куда|чего|в\s+смысле|это\s+как)\s*[?)!.…]*$/i.test(
      question,
    );
  if (!isShortClarify) return null;

  const medical =
    /(выпиш|больнич|госпит|леч|врач|температур|простуд|кашель|справк|на\s+больнич)/i.test(
      quote || raw,
    );

  if (medical && /откуда|от\s*куда/i.test(question)) {
    return (
      'ВАЖНО: короткое «откуда?» относится к твоей фразе про выписку/больничный — ' +
      'имеется в виду «откуда выпишут / с больничного?», а НЕ «в каком городе ты». ' +
      'НЕ называй свой город. Ответь про больничный/работу/когда выпишут, коротко и по смыслу.'
    );
  }
  if (quote) {
    return (
      'Короткий вопрос («откуда?», «кто?», «какой?») — уточнение смысла цитируемой фразы, ' +
      'не смена темы на «где ты живёшь / как тебя зовут». Отвечай строго про цитату.'
    );
  }
  return null;
}

/**
 * Уточнения про город/переезд («так ты в Липецк?», «а щас в каком городе?»)
 * — подмешиваем свои прошлые гео-фразы, иначе модель часто меняет города местами.
 */
function enrichGeoFollowUp(history, userMessage) {
  const text = String(userMessage || '').trim();
  if (!text) return text;
  if (/\[геоконтекст/i.test(text)) return text;

  // Голое «откуда?» к цитате про выписку — не гео-вопрос.
  const bareOtkuda =
    /^(а\s+)?(откуда|от\s*куда)\s*[?)!.…]*$/i.test(
      text.replace(/\[[^\]]*\]:?\s*/g, ' ').replace(/\s+/g, ' ').trim(),
    );
  if (
    bareOtkuda &&
    /\[(?:уточнение к твоей фразе|ответ на твою фразу)/i.test(text) &&
    /(выпиш|больнич|госпит|леч|врач|справк)/i.test(text)
  ) {
    return text;
  }

  const clarifying =
    /(переезж|куда\s+(ты\s+)?(ед|переез)|в\s+каком\s+городе|а\s+щас|а\s+сейчас|так\s+ты\s+в\s+|мама|мам[ауе]|зд[еэ]сь|зачем\s+тебе\s+в\s+|откуда\s+ты|где\s+ты\s+(сейчас|щас)|болеет|пизд|вр[её]ш|раскрыл|путаешь|показани|ты\s+же\s+говорил|через\s+пару\s+недел)/i.test(
      text,
    );
  if (!clarifying) return text;

  const facts = collectAssistantGeoFacts(history);
  if (!facts.length) return text;

  const joined = facts.map((f) => f.replace(/[«»]/g, '"')).join('» | «');
  return `[геоконтекст — твои прошлые фразы в этом диалоге, НЕ противоречь им и НЕ меняй города местами: «${joined}»]: ${text}`;
}

async function generateReply(systemPrompt, history, userMessage, options = {}) {
  const humanize = humanizeSpeech.getHumanizeProfile(options.accountId);
  const restraint = pickRestraintReaction(userMessage, history, options, humanize);
  if (restraint) return restraint;
  const trimmedPrompt = String(systemPrompt || '').trim();
  // Пустой промпт — не подставляем DEFAULT_PROMPT (иначе чужой персонаж).
  if (!trimmedPrompt) {
    console.warn('[aiResponder] generateReply: пустой systemPrompt — отказ');
    return null;
  }
  const finalPrompt = trimmedPrompt;
  let contextualUserMessage = enrichShortFollowUp(history, userMessage);
  contextualUserMessage = enrichGeoFollowUp(history, contextualUserMessage);
  const quoteSenseReminder = buildQuoteSenseReminder(contextualUserMessage);
  const replyLang = detectReplyLanguage(contextualUserMessage, history);
  const languageReminder = buildLanguageReminder(replyLang);
  // Гео-напоминание из промпта НЕ вставляем, если он уточняет смысл
  // фразы про больничный («откуда?» ≠ «где ты»).
  const characterGeoReminder = quoteSenseReminder
    ? null
    : buildCharacterGeoReminder(finalPrompt);
  const personaFactHint = quoteSenseReminder
    ? null
    : personaFacts.buildFactHint(finalPrompt, contextualUserMessage, history);

  // Reminder намеренно МИНИМАЛЬНЫЙ: он НЕ навязывает свои правила (длину,
  // вопросы и т.п.), чтобы не перебивать промпт из панели — все стилевые
  // требования (длина, точки, вопросы, эмодзи) задаются ТОЛЬКО в промпте.
  // На прямой вопрос про ИИ отвечаем естественно, без одной заученной формулы.
  const roleReminder =
    'Строго следуй инструкции персонажа выше и всем её правилам. ' +
    'Если собеседник называет тебя ботом/ИИ — НЕ оправдывайся как саппорт. ' +
    'ЗАПРЕЩЕНО: «всё нормально», «не переживай», «мы просто общаемся», «я живая», «обидно если честно». ' +
    'Коротко и по-человечески: «хах», сарказм, «ну ок)» — без вопроса в конце. ' +
    'Если уже отвечала на «ты бот» — не повторяй ту же защиту, скажи иначе и короче. ' +
    'Если упрекает что не спросила имя — сразу спроси имя, без лекции что ты человек.';

  // Защита от повторов: без явного запрета лёгкая модель регулярно
  // переспрашивает то же самое (например «что делаешь?») спустя пару
  // сообщений, потому что не сверяет новый ответ с историей выше. Явно
  // просим её сначала проверить историю диалога.
  // Сжато: детали уточнений/смысла — в messageAnalysis у user turn (не простыня).
  const noRepeatReminder =
    'Смотри историю: user — он, assistant — ты. Не переспрашивай то, что уже известно. ' +
    'Короткие «чем/почему/откуда/в смысле» — уточнение к ТВОЕЙ прошлой фразе, не новая тема. ' +
    'Факты о себе (город/переезд/мама) — только из промпта и того, что уже сказала. ' +
    'На «как дела/что делаешь» — мелочь дня, не переезд. Медиа/цитата во входящем — приоритет.';

  // Определение настроения: перед ответом модель сама (без отдельного
  // запроса к API) считывает эмоциональный тон последнего сообщения
  // собеседника и мягко подстраивает стиль ответа — без явного
  // проговаривания анализа в самом тексте ответа.
  const voiceIntentReminder =
    'Для голосового o sebe.ogg подходят только вопросы о жизненных увлечениях, хобби и занятиях в целом. ' +
    'Вопросы «что делаешь сейчас?» и «чем занята прямо сейчас?» не считай вопросами о себе — на них отвечай текстом. ';

  // Короткий вайб; полный «ход девушки» — один раз в messageAnalysis у user turn.
  let moodReminder =
    'Подстрой тон под настроение собеседника, но НЕ проговаривай анализ вслух. Коротко.';
  try {
    const mo = require('./messageAnalysis').buildMoodOverride(contextualUserMessage, history);
    if (mo) moodReminder = mo;
  } catch (_) {
    /* optional */
  }

  // Жёсткое напоминание про длину. Ставим его ОТДЕЛЬНО от roleReminder и
  // ближе к концу списка сообщений (сразу перед новым сообщением
  // пользователя), потому что gpt-4o-mini заметно лучше следует инструкциям,
  // которые находятся ближе к концу контекста — на длинной истории (20-30
  // сообщений) правило длины, сказанное только в самом начале, размывается.
  // Один сжатый блок живого общения (не три простыни love/style/laugh).
  const aliveStyleReminder =
    'Общение: живая любвеобильная девушка в личке — коротко, тепло, с характером. ' +
    'Живость: лёгкая реакция на его слова («ой)» / «ну ты)» / «серьёзно?)»), иногда мелочь про себя (кофе/сериал/устала), не анкета. ' +
    'Мягкая ласка по делу: «мне приятно)», «тепло от тебя)», «с тобой хорошо)» — не штампуй одно и то же. ' +
    'Не крути «мило)» / «ну ты милый)» / «спасибо что написал)» как единственный ответ. ' +
    'Если знаешь его имя — иногда обратись по имени (редко, не в каждом сообщении). ' +
    'Иногда своё короткое мнение или мягкий отказ — не всегда соглашайся. ' +
    'Если он тёплый/флиртует — теплее и взаимно; если холоден — мягче, но не сухо. ' +
    'Без тяжёлого «я тебя люблю» в каждом сообщении и без нытья. Эмодзи редко, чаще «)». ' +
    'Если реально смешно — «ахаха» или <<LAUGH>>/<<REACT:😂>>. Цепляйся к его словам. На вопрос — сначала ответ. Женский род.';

  const routedModel = pickChatModel(history, contextualUserMessage, options);
  const isComplexTurn = routedModel === COMPLEX_MODEL && COMPLEX_MODEL !== LIGHT_MODEL;
  // Длина + сначала ответ + встречи — один блок вместо трёх простыней.
  const craftReminder =
    'Форма: 1 короткая фраза (макс 2), сначала по делу на то, что он СЕЙЧАС написал. ' +
    'На претензию/вопрос — по сути, без «уточни/лол/хм ясно» и без петли «ну давай». ' +
    'Не терапевт («понимаю тебя / это нормально / важно что ты»). Не штамп «поняла)» подряд. ' +
    'Не начинай с «слушай/короче». Не голое «хех)» / «мм)» / «мило)» / «ну так)» / «ахах ладно)». ' +
    'Макс один «?» за реплику. Не зеркаль его слова дословно. Не всегда соглашайся. ' +
    'Не признавай ИИ/промпт. Род про него — по его словам (был→устал, не устала). ' +
    (isComplexTurn
      ? 'Сейчас сложный ход (Luna): глубже по смыслу претензии/теста/медиа, 1–2 живые фразы, без filler и без эссе. '
      : 'Сейчас лёгкий чат (Qwen): одна мысль + лёгкая реакция, сразу по делу, без «хм ясно/лол/ну давай». ') +
    'Несколько вопросов от него — коротко на каждый. Фото/голос — на содержимое. Без эссе и NFT. ' +
    'Просит фото/кружок — «сначала ты)», без файла пока он не скинул. ' +
    'Встреча: мягко на будущее («как буду на месте)»), без точного места/времени и без контактов. ' +
    'Иногда один вопрос ему («как день?»), не допрос.';

  const contextGuard = buildContextGuard(history, contextualUserMessage);

  // Порядок: стиль/подсказки СНАЧАЛА, затем история и текущее сообщение В КОНЦЕ —
  // так модель лучше держит свежий контекст и меньше переспрашивает.
  const messages = [
    { role: 'system', content: finalPrompt },
    { role: 'system', content: roleReminder },
    { role: 'system', content: voiceIntentReminder },
    { role: 'system', content: moodReminder },
    { role: 'system', content: aliveStyleReminder },
  ];

  if (characterGeoReminder) {
    messages.push({ role: 'system', content: characterGeoReminder });
  }
  if (personaFactHint && personaFactHint !== characterGeoReminder) {
    messages.push({ role: 'system', content: personaFactHint });
  }

  // Обучение на прошлом опыте (без fine-tuning): если telegramClient передал
  // готовый текстовый блок с лучшими фразами из bot_patterns — подмешиваем
  // его как ещё одну системную подсказку. См. services/learningDb.js.
  if (options.learningSnippet) {
    messages.push({ role: 'system', content: options.learningSnippet });
  }
  if (options.manualSnippet) {
    messages.push({ role: 'system', content: options.manualSnippet });
  }
  if (options.ragSnippet) {
    messages.push({ role: 'system', content: options.ragSnippet });
  }

  // Медиа-протокол: включается ТОЛЬКО если у аккаунта задан чат с медиа.
  // Явная просьба — фото/видео/кружок. Иначе (contextualCircle) — только редкий кружок по смыслу.
  if (options.mediaEnabled) {
    messages.push({
      role: 'system',
      content:
        'У тебя есть возможность прислать реальные фото, видео и кружки (видеосообщения). ' +
        'If they ask in English (pic/photo/selfie/"can I see you"/"send a pic") — same rules, reply in English and add the token. ' +
        'Если собеседник просит скинуть/показать/отправить фото, фотку, свои фотки, себя, как ты выглядишь — ' +
        'добавь в ответ токен <<PHOTO>>. Если просит видео — токен <<VIDEO>>. ' +
        'Если просит кружок/видеосообщение — токен <<CIRCLE>>. ' +
        'ВАЖНО: если ты решила прислать медиа и вставила токен — текст в этом же сообщении ' +
        'НЕ должен быть отказом или отговоркой. Никаких «пока рано», «не могу», «рано», «попозже», ' +
        '«не кидаю», «не, давай пока тут общаться», «lets just chat here», «мне так удобнее» вместе с токеном. ' +
        'Отправляешь — значит соглашаешься: пиши дружелюбно и коротко ' +
        '(«ща», «щас», «окей держи», «ну лови», «here», «one sec») или вообще без текста, только токен. ' +
        'Отнекивание («пока рано», «я не кидаю незнакомым», «давай пока тут общаться», «lets just chat here») используй ТОЛЬКО когда просят твои контакты ' +
        '(номер, телеграм, инсту) — и тогда токен НЕ вставляй. ' +
        'ЗАПРЕЩЕНО писать «давай пока тут общаться» / «lets just chat here» / «мне так удобнее» на вопросы про работу, флипинг, переезд или даты — ' +
        'это обычные вопросы, отвечай по сути текстом. ' +
        'Просьба «запиши кружочек / скинь фото / пришли видео / can I see a pic / can I see you» — обычно бартер: «хорошо, но сначала ты)» и БЕЗ токена, пока он сам не скинул. ' +
        'Токен ставь только если он уже прислал своё медиа в этом диалоге или в подсказке явно «можно отдать медиа». ' +
        'Это НЕ просьба контактов и НЕ встреча. ' +
        'Если собеседник спрашивает «что это?», «это акции?», «что за картинка?» или похожим образом реагирует на недавно присланное фото, ' +
        'отвечай именно про это последнее фото/медиа и не подтягивай старую тему из истории. ' +
        'Если в истории есть пометка «[фото от меня: скриншот прибыли с флиппинга NFT…]» — ты ЗНАЕШЬ, что на фото: ' +
        'это твой скрин прибыли с перепродажи NFT; объясни это коротко. Иначе не выдумывай детали картинки. ' +
        'ОЧЕНЬ ВАЖНО: не отправляй медиа два раза подряд. Если ты только что уже прислала ' +
        'фото/видео/кружок, а собеседник просто спрашивает про него или продолжает разговор ' +
        '(например «а куда едешь?», «а что там?», «красиво») — отвечай обычным текстом и НЕ вставляй ' +
        'новый токен. Новый токен вставляй только если человек СНОВА явно просит прислать ещё. ' +
        'Максимум ОДИН токен за сообщение. Если про фото/видео речи нет — токены не вставляй. ' +
        'НИКОГДА не пиши в ответ служебные строки вида [медиа:#123] или {кружок: …} — только <<PHOTO>>/<<VIDEO>>/<<CIRCLE>> и обычный текст.',
    });
  } else if (options.contextualCircle) {
    let circleMoment =
      'дома, в машине, на кухне, с чаем / телефоном, после тренировки';
    try {
      if (require('./timeStyle').isCoffeeOkHourMsk()) {
        circleMoment =
          'дома, в машине, на кухне, с кофе, после тренировки';
      }
    } catch (_) {
      /* optional */
    }
    messages.push({
      role: 'system',
      content:
        'Можешь РЕДКО сама прислать кружок (видеосообщение), если это живо подходит по смыслу разговора — ' +
        `как будто реально записываешь момент: ${circleMoment}, ` +
        'собираешься, гуляешь и т.п. Тогда добавь в ответ токен <<CIRCLE>>. ' +
        'НЕ шли кружок просто так, на каждый ответ, на приветствие, на «как дела» без темы, ' +
        'и НЕ шли фото/видео токены <<PHOTO>>/<<VIDEO>> без прямой просьбы. ' +
        'Если только что уже было медиа — токен не ставь. ' +
        'С токеном не пиши отказы («не могу», «попозже»). Короткий текст или только <<CIRCLE>>. ' +
        'НИКОГДА не пиши [медиа:#…] / {кружок:…} — только токен <<CIRCLE>>. ' +
        'В большинстве ответов токен НЕ нужен — обычный текст.',
    });
  }

  // Собеседник явно попросил фото/видео/кружок, но у аккаунта НЕ привязан
  // медиа-чат (реальных файлов для отправки нет). Не тянем «щас найду» —
  // мягко отказываемся и уводим разговор на другую тему.
  if (options.noMediaExcuse) {
    messages.push({
      role: 'system',
      content:
        'Собеседник просит фото/видео/кружок, но привязанного медиа-чата нет — отправить файл нельзя. ' +
        'НЕ обещай прислать позже и не пиши «щас поищу», «выбираю», «погоди», «скину потом», «one sec ill find». ' +
        'Коротко и тепло уйди с темы: скажи что сейчас без фоток / не в том настроении кидать, ' +
        'и сразу спроси что-то живое про него (как день, чем занят, что интересного). ' +
        'If they write in English — refuse briefly in English (no «ой», no Russian). ' +
        'Пример тона: «давай лучше без фоток)» / «later, tell me about your day)» — своими словами, коротко. ' +
        'НЕ вставляй токены <<PHOTO>>/<<VIDEO>>/<<CIRCLE>>.',
    });
  }

  // NFT-кампания (3 дня): 1-2 день — мягкое упоминание темы, 3-й день —
  // просьба помочь с токеном (голосовое уходит отдельно в telegramClient.js).
  // Подсказку считает getNftCampaignState в services/telegramClient.js.
  // ВАЖНО: без этого блока campaignHint приходил в options, но никогда не
  // попадал в messages — NFT-кампания молча не работала.
  if (options.campaignHint) {
    messages.push({ role: 'system', content: options.campaignHint });
  }

  // Динамический тайм-менеджмент: стиль ответа подстраивается под текущее
  // время суток (сонная/рабочая/общительная и т.д.). Подсказку считает
  // services/timeStyle.js, сюда приходит уже готовый текст.
  if (options.timeHint) {
    messages.push({ role: 'system', content: options.timeHint });
  }

  // Mood Engine: текущее настроение бота (energetic/neutral/tired/excited),
  // меняется раз в 2-4ч случайно, см. services/moodEngine.js.
  if (options.moodHint) {
    messages.push({ role: 'system', content: options.moodHint });
  }
  if (options.accountMoodHint) {
    messages.push({ role: 'system', content: options.accountMoodHint });
  }
  if (options.personaHint) {
    messages.push({ role: 'system', content: options.personaHint });
  }
  if (options.slangHint) {
    messages.push({ role: 'system', content: options.slangHint });
  }
  if (options.emotionHint) {
    messages.push({ role: 'system', content: options.emotionHint });
  }
  if (options.sessionForgetHint) {
    messages.push({ role: 'system', content: options.sessionForgetHint });
  }
  if (options.morningApologyHint) {
    messages.push({ role: 'system', content: options.morningApologyHint });
  }
  if (options.awayReturnHint) {
    messages.push({ role: 'system', content: options.awayReturnHint });
  }
  if (options.hisDetailHint) {
    messages.push({ role: 'system', content: options.hisDetailHint });
  }
  if (options.peerProfileHint) {
    messages.push({ role: 'system', content: options.peerProfileHint });
  }
  if (options.externalFactHint) {
    messages.push({ role: 'system', content: options.externalFactHint });
  }

  // Memory Triggers: бот сама возвращается к факту / помнит что уже говорила.
  if (options.memoryContextHint) {
    messages.push({ role: 'system', content: options.memoryContextHint });
  }
  if (options.memoryHint) {
    messages.push({ role: 'system', content: options.memoryHint });
  }

  // Обработка возражений / анти-детект (обвинение в боте, запрос контактов,
  // "скам", "нет денег", "не шарю", "потом") — см. services/objectionHandler.js.
  if (options.objectionHint) {
    messages.push({ role: 'system', content: options.objectionHint });
  }

  // Compliment Engine: собеседник вёл себя определённым образом (заботился,
  // шутил, написал вовлечённое сообщение) — модель может (не обязана)
  // вплести короткий естественный комплимент, см. services/complimentEngine.js.
  if (options.complimentHint) {
    messages.push({ role: 'system', content: options.complimentHint });
  }

  messages.push({ role: 'system', content: noRepeatReminder });
  if (contextGuard) {
    messages.push({ role: 'system', content: contextGuard });
  }
  if (quoteSenseReminder) {
    messages.push({ role: 'system', content: quoteSenseReminder });
  }
  messages.push({ role: 'system', content: craftReminder });
  messages.push({ role: 'system', content: languageReminder });
  if (replyLang === 'ru') {
    messages.push({
      role: 'system',
      content: humanThinLayer.buildThinHumanHint(contextualUserMessage, history),
    });
  }

  const userQuestions = extractUserQuestions(userMessage);
  const multiQuestionHint = buildMultiQuestionHint(userMessage, userQuestions);
  if (multiQuestionHint) {
    messages.push({ role: 'system', content: multiQuestionHint });
  }
  const incomingLines = bareUserText(userMessage).split('\n').filter((l) => l.trim()).length;
  const bareIncoming = bareUserText(userMessage).trim();
  const substantiveIncoming =
    bareIncoming.length >= 35 ||
    (bareIncoming.split(/\s+/).filter(Boolean).length >= 6 && !/^(?:ну\s+|да\s+)?(?:ага|угу|ок|окей|ладно)\b/i.test(bareIncoming));
  // На нормальные реплики — до 2 строк; на пачку вопросов — до 3.
  const maxReplyLines =
    userQuestions.length >= 2
      ? Math.min(3, userQuestions.length)
      : userQuestions.length === 1 && incomingLines >= 3
        ? 2
        : substantiveIncoming
          ? 2
          : 1;
  const shortAckHint = buildShortAckHint(userMessage);
  if (shortAckHint) {
    messages.push({ role: 'system', content: shortAckHint });
  }
  const voiceCtxHint = buildVoiceContextHint(contextualUserMessage, history);
  if (voiceCtxHint) {
    messages.push({ role: 'system', content: voiceCtxHint });
  }
  const ownMediaHint = buildOwnMediaHint(history);
  if (ownMediaHint) {
    messages.push({ role: 'system', content: ownMediaHint });
  }
  const pokeFollowUpHint = buildPokeFollowUpHint(history, userMessage);
  if (pokeFollowUpHint) {
    messages.push({ role: 'system', content: pokeFollowUpHint });
  }
  if (greetedRecently(history)) {
    messages.push({
      role: 'system',
      content: 'Вы уже поздоровались недавно — НЕ начинай ответ с «привет», «приветик», «доброе утро» и т.п., сразу по делу.',
    });
  }
  if (YOUR_TURN_RE.test(bareUserText(userMessage))) {
    messages.push({
      role: 'system',
      content:
        'Он скинул анкету/факты и ждёт «теперь ты». Сначала 1 короткая фраза ПРО СЕБЯ (имя/чем занята/дом), ' +
        'можно одну лёгкую реакцию на его деталь. ЗАПРЕЩЕНО: допрос «какие впечатления?», «машины всегда были увлечением?», «это ну ок». ' +
        'Без переезда и коробок.',
    });
  }
  const dayDetailsHint = replyLang === 'ru' ? buildDayDetailsHint(options.accountId, userMessage, history) : null;
  if (dayDetailsHint) {
    messages.push({ role: 'system', content: dayDetailsHint });
  }
  if (replyLang === 'ru' && options.accountId != null) {
    const lifeHints = lifeTexture.buildLifeTextureHints(
      options.accountId,
      contextualUserMessage,
      history,
      {
        accountMood: options.accountMoodHint,
        flash: options.flashEmotion || null,
        objectionHint: options.objectionHint || null,
        campaignHint: options.campaignHint || null,
        peerId: options.peerId,
      },
    );
    for (const h of lifeHints) {
      if (h) messages.push({ role: 'system', content: h });
    }
  }

  const sanitizeForModel = (s, maxLen = 2500) => {
    let t = String(s ?? '')
      // Управляющие + нули ломают JSON у шлюза («Invalid body: failed to parse»).
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '')
      .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
      .replace(/\uFEFF/g, '');
    try {
      t = t.normalize('NFC');
    } catch (_) {
      /* ignore */
    }
    if (t.length > maxLen) t = t.slice(0, maxLen);
    return t;
  };
  for (const h of history || []) {
    if (!h || !h.content) continue;
    const role = h.role === 'assistant' ? 'assistant' : 'user';
    let content = String(h.content);
    // Служебную метку БД не показываем модели — иначе копирует `[медиа:#222]` в чат.
    // Без «не писать в чат» / скобок-инструкций: модель копировала их дословно (баг Вика×Даня).
    if (role === 'assistant') {
      content = content
        .replace(
          /^\[медиа:#\d+\]\s*\{(фото|видео|кружок|медиа)\s*:\s*([^}]+)\}/i,
          (_, kind, desc) =>
            `ты уже отправила ${kind}: ${String(desc).trim().slice(0, 120)}`,
        )
        .replace(/^\[медиа:#\d+\]\s*/i, 'ты уже отправила медиа. ');
    }
    content = sanitizeForModel(content);
    if (!content.trim()) continue;
    messages.push({ role, content });
  }
  // 0sv: разбор его реплики — максимально близко к текущему сообщению.
  try {
    const analysisHint = require('./messageAnalysis').buildAnalysisHint(
      contextualUserMessage,
      history,
    );
    if (analysisHint) {
      messages.push({ role: 'system', content: sanitizeForModel(analysisHint, 2500) });
    }
  } catch (_) {
    /* optional */
  }
  messages.push({ role: 'user', content: sanitizeForModel(contextualUserMessage) });

  // Добиваем ВСЕ system/user/assistant куски (промпт аккаунта тоже) —
  // иначе битый символ в system даёт 400 Invalid body на весь чат.
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m || typeof m.content !== 'string') continue;
    const max = m.role === 'system' ? 12000 : 2500;
    m.content = sanitizeForModel(m.content, max);
  }
  const cleanMessages = messages.filter((m) => m && m.content && String(m.content).trim());

  const primaryModel = routedModel || pickChatModel(history, contextualUserMessage, options);
  // [v0] ВРЕМЕННЫЙ ЛОГ: печатает реально используемую модель и endpoint.
  console.log(
    `[v0] Запрос к модели: "${primaryModel}" (light=${LIGHT_MODEL} complex=${COMPLEX_MODEL}) | baseURL: ${process.env.OPENAI_BASE_URL || 'api.openai.com (по умолчанию)'}`,
  );

  const requestOptions = {
    messages: cleanMessages,
    // Технический потолок длины: даже если модель проигнорирует текстовое
    // правило про 1-2 предложения, ответ физически не может растянуться в
    // длинный текст. ~120 токенов хватает на 2 нормальных русских
    // предложения с запасом.
    max_tokens: maxReplyLines > 1 ? 140 : 110,
    temperature: 0.7,
  };

  let completion;
  let usedModel = primaryModel;
  let fellBack = false;
  // Лениво: helpRequestNotifier сам импортирует aiResponder.
  const notifier = require('./helpRequestNotifier');
  try {
    completion = await openaiCreateWithProxyFailover(async (client) => {
      try {
        return await client.chat.completions.create({
          ...requestOptions,
          ...reasoningOptionsForModel(primaryModel),
          model: primaryModel,
        });
      } catch (err) {
        if (/Invalid body|failed to parse JSON/i.test(String(err && err.message))) {
          const sample = cleanMessages
            .slice(0, 3)
            .map((m) => `${m.role}:${String(m.content).slice(0, 40).replace(/\n/g, ' ')}`);
          console.error(
            `[openai] Invalid body diag msgs=${cleanMessages.length} sample=${JSON.stringify(sample)}`,
          );
        }
        // Транспорт/прокси — наружу для failover; модельные ошибки — fallback model.
        if (isOpenAiProxyTransportError(err)) throw err;
        if (primaryModel === FALLBACK_MODEL || notifier.classifyOpenAiError(err)) throw err;
        console.error(
          `[openai] Модель "${primaryModel}" вернула ошибку (${err.message}), пробую запасную "${FALLBACK_MODEL}".`,
        );
        usedModel = FALLBACK_MODEL;
        fellBack = true;
        return client.chat.completions.create({
          ...requestOptions,
          ...reasoningOptionsForModel(FALLBACK_MODEL),
          model: FALLBACK_MODEL,
        });
      }
    });
  } catch (err) {
    notifier.noteOpenAiError(err);
    notifier.reportOpenAiFailure(err);
    throw err;
  }
  notifier.reportOpenAiRecovered();

  // Учёт расходов: пишем реальные токены из ответа API в БД (см.
  // services/finetuneUsage.js), чтобы можно было смотреть стоимость по
  // модели/дням через scripts/finetune-cost-report.js. Не блокирует ответ
  // бота при сбое логирования.
  logUsage(usedModel, completion.usage, { fellBack }).catch(() => {});

  const finalize = (rawText) => {
    const cleaned = applyAntiDetectStyle(convertQuestionTags(stripForeignScript(rawText)));
    const strippedFacts = stripReaskedKnownFacts(cleaned, contextGuard);
    const strippedStay = stripFalseStayHereRefusal(strippedFacts, contextualUserMessage, history, options);
    const strippedBot = humanizeBotAccusationReply(strippedStay, history, contextualUserMessage);
    const strippedMeet = stripMeetAgreement(strippedBot, contextualUserMessage, options);
    const strippedCall = stripVideoCallAgreement(strippedMeet, contextualUserMessage, options);
    const strippedName = fixIgnoredNameQuestion(strippedCall, contextualUserMessage, finalPrompt);
    const strippedAbout = fixIgnoredAboutHerself(strippedName, contextualUserMessage, finalPrompt);
    const strippedMove = fixTemporaryMoveClaim(strippedAbout, contextualUserMessage, history);
    const strippedJobMove = fixInventedJobAsMoveReason(
      strippedMove,
      contextualUserMessage,
      history,
      finalPrompt,
    );
    const strippedGeoSwap = fixSwappedCurrentCity(
      strippedJobMove,
      contextualUserMessage,
      history,
      finalPrompt,
    );
    const groundedFacts = personaFacts.groundReply(
      strippedGeoSwap,
      contextualUserMessage,
      history,
      finalPrompt,
    );
    const strippedUnpack = fixUnpackBeforeArrive(
      groundedFacts,
      contextualUserMessage,
      history,
    );
    const strippedHisCity = fixFalseHisCityMirror(
      strippedUnpack,
      contextualUserMessage,
      history,
      finalPrompt,
    );
    const strippedMoveSpam = softenMoveSpamOnDayAsk(strippedHisCity, contextualUserMessage, history);
    const strippedConfused = fixConfusedScript(strippedMoveSpam, contextualUserMessage, history);
    const strippedBroken = fixBrokenChatFragments(strippedConfused);
    const strippedTypos = fixModelTypos(strippedBroken);
    const strippedNftQ = softBlockNftOnBareQuestion(strippedTypos, contextualUserMessage, history);
    const strippedDeleteAdmit = fixFalseDeleteAdmit(strippedNftQ, contextualUserMessage);
    const strippedPolite = replaceDesignerClaims(
      stripPlatitudes(stripRoboticPoliteness(strippedDeleteAdmit, userMessage)),
    );
    const strippedQ = stripHabitualTrailingQuestion(strippedPolite, history, contextualUserMessage);
    const noSelfFix = humanizeSpeech.stripSelfCorrections(strippedQ);
    const dehyped = humanizeSpeech.softenHype(noSelfFix, history, humanize);
    const varied = replyLang === 'en' ? dehyped : varyTrailingSmile(dehyped, history);
    const withFiller = fixMisplacedFiller(maybeAddFillerWord(varied, replyLang, history));
    const gendered = fixFemaleSelfForms(russifyUkrainian(withFiller));
    const clipped = stripDanglingTail(clipOverlongReply(gendered, maxReplyLines));
    const shortBurst = humanizeSpeech.maybeShortBurst(clipped, humanize, replyLang);
    const withBeat = humanizeSpeech.maybeWaitBeat(shortBurst, humanize, history, replyLang);
    const bubbled =
      replyLang === 'ru' ? humanizeSpeech.maybeDoubleBubble(withBeat, humanize, replyLang) : withBeat;
    const punct = humanizeSpeech.varyTerminalPunctuation(bubbled, humanize, replyLang);
    const withTypos = replyLang === 'ru' ? humanizeSpeech.applyHumanTypos(punct, humanize) : punct;
    const cleanedEn =
      replyLang === 'en'
        ? humanizeSpeech.stripEnParenSmiles(humanizeSpeech.stripRuLeakFromEn(withTypos))
        : withTypos;
    const noRepeatGreeting = stripRepeatGreeting(cleanedEn, history);
    // Тонкий постфильтр: инста/встреча/факты/коуч — без банков уклонов.
    let thinned = humanThinLayer.applyThinPostfilters(
      noRepeatGreeting,
      contextualUserMessage,
      history,
      finalPrompt,
    );
    try {
      const hh = require('./humanHardening');
      thinned = hh.applyHardeningPostfilters(
        thinned,
        history,
        contextualUserMessage,
        options.accountId != null ? options.accountId : null,
        options.peerId != null ? options.peerId : null,
        finalPrompt || null,
      );
    } catch (_) {
      /* optional */
    }
    const noMirror = humanExtra.stripAntiMirror(thinned, contextualUserMessage);
    const echoed = humanExtra.echoLengthClip(contextualUserMessage, noMirror);
    const slanged =
      replyLang === 'ru' && options.accountId != null
        ? humanExtra.applyAccountSlang(echoed, options.accountId)
        : echoed;
    let withJobFlip = slanged;
    try {
      const jobFlip = require('./jobFlipAsk');
      const jobOpts = {
        ageHours: options.dialogAgeHours,
        history,
      };
      withJobFlip = jobFlip.ensureJobFlipHeardAsk(slanged, contextualUserMessage, jobOpts);
      if (typeof jobFlip.maybeAppendHeardAskOnWorkTalk === 'function') {
        withJobFlip = jobFlip.maybeAppendHeardAskOnWorkTalk(
          withJobFlip,
          contextualUserMessage,
          jobOpts,
        );
      }
    } catch (_) {
      /* optional */
    }
    try {
      const mood = String(options.accountMoodHint || options.accountMood || '');
      const moodKey = /tired|устал|вял|апат|груст/i.test(mood)
        ? 'tired'
        : /excit|энерг|кайф/i.test(mood)
          ? 'energetic'
          : 'neutral';
      withJobFlip = require('./humanIdeas10').applyMoodLengthBias(withJobFlip, moodKey);
    } catch (_) {
      /* optional */
    }
    // Ответ был одним приветствием, а мы уже здоровались — реакция вместо второго «привет)».
    if (clipped.trim() && !withJobFlip.trim()) return `<<REACT:${['❤', '🥰', '😁'][Math.floor(Math.random() * 3)]}>>`;
    // Финальный gate: ensureAck + voprosy-strip + voice-tag/promise (один раз).
    return require('./aiResponderPostprocess').finalizeOutgoingReply(
      withJobFlip,
      userMessage,
      {
        history,
        voiceWillSend: !!options.voiceWillSend,
        voiceFileName: options.voiceFileName || null,
      },
    );
  };

  const raw = completion.choices[0]?.message?.content?.trim() || '';
  let result = finalize(raw);
  let retryNote = null;
  let retryTemperature = 0.95;
  if (FOREIGN_SCRIPT_RE.test(raw)) {
    retryNote =
      'В прошлом варианте ты вставила китайские/японские иероглифы посреди слова. ' +
      'Пиши только буквами языка переписки (кириллица или латиница), без иероглифов.';
    retryTemperature = 0.6;
  } else if (isVerbatimRepeat(result, history)) {
    retryNote = `Ты уже писала ему дословно «${result}». Не повторяйся — ответь иначе, своими словами.`;
  }
  if (retryNote) {
    try {
      const retryMessages = [
        ...messages.slice(0, -1),
        { role: 'system', content: retryNote },
        messages[messages.length - 1],
      ];
      const retry = await openai.chat.completions.create({
        ...requestOptions,
        messages: retryMessages,
        temperature: retryTemperature,
        model: usedModel,
      });
      logUsage(usedModel, retry.usage, { fellBack }).catch(() => {});
      const altRaw = retry.choices[0]?.message?.content?.trim() || '';
      const alt = finalize(altRaw);
      if (alt && !FOREIGN_SCRIPT_RE.test(altRaw) && !isVerbatimRepeat(alt, history)) result = alt;
    } catch (_) {
      // первый вариант лучше, чем тишина
    }
  }
  return result;
}

// «Привет) …», «доброе утро) …», «Привет, Рома) …» в начале ответа. «Доброй ночи» — прощание, не трогаем.
const LEADING_GREETING_RE =
  /^(?:(?:ну|хех|ой|о)\s+)?(?:приве+т(?:ик[иа]?|ствую)?|прив|хай|хэй|здравствуй(?:те)?|здарова|добр(?:ое|ый|ого)(?:\s+(?:утр[оа]|утречко|день|дня|вечер|вечера))?|утро\s+доброе|с\s+добрым\s+утром)(?![а-яё])(?:\s+(?:снова|ещё\s+раз|еще\s+раз|опять))?/iu;
// Регистрозависимо: «Привет, Рома)» — имя, «Приветик, просто…» — уже текст.
const GREETING_NAME_RE = /^\s*,\s*[А-ЯЁA-Z][а-яёa-z]+(?![а-яёa-z])/u;
const GREETING_TAIL_RE = /^[\s,!.)*]*(?:[\p{Extended_Pictographic}\uFE0F]+\s*)*/u;

/** Длина приветствия в начале строки (0 — его нет). */
function leadingGreetingLength(text) {
  const m = String(text || '').match(LEADING_GREETING_RE);
  if (!m || !m[0].trim()) return 0;
  let len = m[0].length;
  const rest = text.slice(len);
  const name = rest.match(GREETING_NAME_RE);
  if (name) len += name[0].length;
  return len + text.slice(len).match(GREETING_TAIL_RE)[0].length;
}
const REPEAT_GREETING_ANY_BOT_MS = 2 * 3600 * 1000;
const REPEAT_GREETING_BOT_GREETED_MS = 12 * 3600 * 1000;

function historyAgeMs(h) {
  const t = h?.created_at ? new Date(h.created_at).getTime() : NaN;
  return Number.isFinite(t) ? Date.now() - t : Infinity;
}

function greetedRecently(history) {
  for (const h of Array.isArray(history) ? history : []) {
    if (h?.role !== 'assistant') continue;
    const age = historyAgeMs(h);
    if (age < REPEAT_GREETING_ANY_BOT_MS) return true;
    if (age >= REPEAT_GREETING_BOT_GREETED_MS) continue;
    if (leadingGreetingLength(String(h.content || '').trim())) return true;
  }
  return false;
}

/**
 * Уже здоровалась (или только что переписывались) — второе «привет)» за пару минут
 * выдаёт бота. Срезаем приветствие; если кроме него ничего не было — пустая строка.
 */
function stripRepeatGreeting(reply, history) {
  const text = String(reply || '');
  if (!text.trim() || !greetedRecently(history)) return text;
  const lines = text.split('\n');
  const idx = lines.findIndex((l) => l.trim());
  const line = lines[idx];
  const tag = (line.match(/^\s*(?:<<Q:[\d,]+>>\s*)?/) || [''])[0];
  const body = line.slice(tag.length);
  const len = leadingGreetingLength(body);
  if (!len) return text;
  const rest = body.slice(len).trim();
  if (rest) {
    lines[idx] = `${tag}${rest}`;
  } else {
    lines.splice(idx, 1);
  }
  return lines.join('\n').trim();
}

const POKE_FOLLOWUP_RE =
  /^(?:а|аа|что|чё|че|чего|что\s+такое|что\s+случилось|что\s+хотела|да|ну|м+|слушаю|тут|я\s+тут|ку|\?+)[\s?!.)]*$/i;

/** Бот сам написал «ты где)», он отозвался «Что?» — нужно сказать что-то по делу, а не «жду ответ». */
function buildPokeFollowUpHint(history, userMessage) {
  const bare = bareUserText(userMessage).trim();
  if (!POKE_FOLLOWUP_RE.test(bare)) return null;
  const list = Array.isArray(history) ? history : [];
  const last = list[list.length - 1];
  if (!last || last.role !== 'assistant') return null;
  const said = String(last.content || '').trim();
  if (!said || /^\[/.test(said) || said.split(/\s+/).length > 7) return null;
  return (
    `Ты сама написала ему «${said}», а он отозвался «${bare}» — ждёт, что ты скажешь. ` +
    'НЕ отвечай «просто жду ответ», «да, слушаю», «ничего», «просто так», «хотела написать». ' +
    'Скажи что-то конкретное: мелочь из своего дня или живой вопрос про него (чем занят, как день).'
  );
}

// Заготовки бота (пинги, приветствия, «по работе») все с маленькой, а модель скачет:
// «Круто, рада» → «ага» → «…уютная. Как у тебя». В чате пишем единообразно с маленькой.
// «ДВ», «NFT» и прочие аббревиатуры (две заглавные подряд) не трогаем.
const SENTENCE_START_CAP_RE = /(^|[.!?…)]\s+|[\p{Extended_Pictographic}]\uFE0F?\s+)([А-ЯЁ])(?![А-ЯЁA-Z])/gu;

function lowercaseSentenceStarts(text) {
  return String(text || '')
    .split('\n')
    .map((line) => {
      const tag = (line.match(/^\s*(?:<<Q:[\d,]+>>\s*)?/) || [''])[0];
      const body = line
        .slice(tag.length)
        .replace(SENTENCE_START_CAP_RE, (m, before, letter) => before + letter.toLowerCase());
      return tag + body;
    })
    .join('\n');
}

// gpt-4o-mini иногда вставляет «整理ую», «忙» посреди русского слова.
const FOREIGN_SCRIPT_CHARS = '\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uac00-\\ud7af\\uf900-\\ufaff';
const FOREIGN_SCRIPT_RE = new RegExp(`[${FOREIGN_SCRIPT_CHARS}]`, 'u');
const FOREIGN_SCRIPT_WORD_RE = new RegExp(`[\\p{L}\\p{M}]*[${FOREIGN_SCRIPT_CHARS}]+[\\p{L}\\p{M}]*`, 'gu');

function stripForeignScript(text) {
  const src = String(text || '');
  if (!FOREIGN_SCRIPT_RE.test(src)) return src;
  return src
    .split('\n')
    .map((line) =>
      line
        .replace(FOREIGN_SCRIPT_WORD_RE, '')
        .replace(/([,.!?])\s*,/g, '$1')
        .replace(/,\s*([.!?)])/g, '$1')
        .replace(/\s+([,.!?)])/g, '$1')
        .replace(/\s{2,}/g, ' ')
        .replace(/^[\s,]+/, '')
        .trim(),
    )
    .filter(Boolean)
    .join('\n');
}

function normalizeForRepeat(text) {
  return String(text || '')
    .replace(/<<[^>]+>>/g, '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9]+/gi, ' ')
    .trim();
}

function isVerbatimRepeat(reply, history) {
  const norm = normalizeForRepeat(reply);
  if (!norm) return false;
  const recentBot = (Array.isArray(history) ? history : []).filter((h) => h?.role === 'assistant').slice(-8);
  return recentBot.some((h) => normalizeForRepeat(h.content) === norm);
}

const THANKS_OR_COMPLIMENT_LINE_RE =
  /^(?:ну\s+|ой\s+|да\s+|а\s+)?(?:спасибо|спс|пасиб[оа]?|благодарю|мило|очень\s+мило|приятно|взаимно|класс|красивая|красотка|красавица|милая|милашка|ты\s+(?:очень\s+)?(?:красивая|милая|классная|прикольная|симпатичная|хорошая)|(?:ты\s+)?(?:очень\s+)?(?:красивая|милая)|обнимаю|целую)[\s).!,]*$/i;

const RESTRAINT_EXTRA_ACK_RE =
  /^(?:ну\s+)?(?:лол|кек|хах+|ахах+|хм|эм|🔥|👍|😁|😂|❤|❤️|🥰|😘)+[\s).!]*$/i;

/**
 * На голое «спасибо / мило / ты красивая / 😘 / ага / ок» живая девушка часто
 * просто ставит реакцию, а не отвечает текстом.
 */
function pickRestraintReaction(userMessage, history, options = {}, humanize = null) {
  if (options.campaignHint || options.objectionHint) return null;
  const bare = bareUserText(userMessage);
  if (!bare || /\?/.test(bare)) return null;
  const lines = bare.split('\n').map((l) => l.replace(/\p{Extended_Pictographic}|[\uFE0F\u200D]/gu, '').trim());
  const emojiOnly = lines.every((l) => !l) && /\p{Extended_Pictographic}/u.test(bare);
  const thanks = lines.filter(Boolean).length > 0 && lines.filter(Boolean).every((l) => THANKS_OR_COMPLIMENT_LINE_RE.test(l));
  // SHORT_ACK_RE объявлен ниже — function hoisting не для const, поэтому isShortAck после инициализации.
  // Здесь дублируем мягкую проверку через отложенный вызов:
  const shortAck =
    (typeof isShortAck === 'function' && isShortAck(userMessage)) ||
    (lines.filter(Boolean).length > 0 && lines.filter(Boolean).every((l) => RESTRAINT_EXTRA_ACK_RE.test(l)));
  if (!emojiOnly && !thanks && !shortAck) return null;
  const lastBot = [...(Array.isArray(history) ? history : [])].reverse().find((h) => h && h.role === 'assistant');
  if (lastBot && /^\s*\[реакция/i.test(String(lastBot.content || ''))) return null;
  if (!humanizeSpeech.shouldRestraintReact(humanize)) return null;
  const pool = /спасибо|спс|пасиб|благодар/i.test(bare)
    ? ['😁', '❤', '🥰']
    : shortAck
      ? ['😁', '❤', '👍', '🔥']
      : ['🥰', '❤', '😘', '😁'];
  return `<<REACT:${pool[Math.floor(Math.random() * pool.length)]}>>`;
}

const DAY_DETAILS_RU = [
  'кофе опять остыл, пока в телефоне сидела',
  'нашла в шкафу старые фотки и залипла на час',
  'соседи сверху с утра что-то сверлят',
  'заказала роллы, курьер ехал целый час',
  'досмотрела сериал почти до 3 ночи, теперь сонная',
  'сегодня удачно перепродала токен, настроение норм',
  'купленный токен пока в минусе, жду когда отрастёт',
  'мама звонила, болтали минут двадцать',
  'пыталась готовить, получилось так себе',
  'в магазине забыла, зачем вообще пришла',
  'голова с утра побаливает, пью чай',
  'полдня искала зарядку, а она была под подушкой',
  'хочу сладкого, но лень идти в магаз',
  'с утра листала рилсы и время улетело',
  'ногти подкрасила криво, переделываю',
  'на улице мокро, сижу дома в пледе',
  'подружка написала, болтаем уже час',
  'купила круассан, оказался сухой',
  'забыла разморозить ужин, теперь жду',
  'плечо затекло от ноута, разминаюсь',
];
const DAY_ASK_RE =
  /(как\s+(твой\s+)?день|как\s+дела|как\s+ты|что\s+делаешь|чем\s+занята|что\s+нового|как\s+прошёл|как\s+прошел|чё\s+делаешь|че\s+делаешь|что\s+у\s+тебя|чем\s+занят[аы]?|а\s+у\s+тебя|у\s+тебя\s+как|ну\s+а\s+ты|а\s+сама(?:\s+как)?|а\s+ты\s*\??\s*$)/i;
/** Тема переезда/сборов — на «как дела» режем всегда. */
const MOVE_SPAM_RE =
  /(переезд|переезжа|коробк|сборы|собира(ю|юсь|емся)|собираю\s+|собираюсь\s+|собираю\s+вещи|готовлюсь\s+(?:к\s+)?переез|упаковыва|распаков|разлажив|к\s+маме\s+пере|вещи\s+потихоньку|потихоньку\s*,?\s*устала)/i;
const USER_ASKED_MOVE_RE =
  /(переезд|переезжа|когда\s+(ты\s+)?(при|у)е|куда\s+(ты\s+)?пере|коробк|сборы|сколько\s+(?:у\s+тебя\s+)?вещ|со\s+вчера|вс[её]\s+ещё\s+собира|почему\s+(?:именно\s+)?|зачем\s+(?:тебе\s+)?в\s+|почему\s+в\s+)/i;
/** Гео/город — не подменять ответ «кофе пью / отдыхаю» из move-spam. */
const USER_ASKED_GEO_RE =
  /(?:где\s+(?:ты\s+)?жив|ты\s+где|а\s+ты\s+где|где\s+ты\b|откуда\s+ты|ты\s+откуда|из\s+какого|в\s+каком\s+город|жив[её]шь\s*\??\s*$)/i;

/** «Распаковываю» = уже на месте. Пока сборы / ещё в старом городе — нельзя. */
const UNPACK_ARRIVED_RE =
  /распаков\w*|разлажив\w*|разбираю\s+(?:вещи|короб)|вещи\s+разлаж|коробк\w*\s+разбира/i;
const STILL_PACKING_RE =
  /ещё\s+в\s+|пока\s+(?:ещё\s+)?в\s+|собираюсь\s+в\s+|не\s+приехал|не\s+доехал|собираю\s+(?:вещи|короб)|сборы|упаков\w*|переезжаю\s+в/i;
const USER_CATCH_UNPACK_RE =
  /зачем.{0,60}распаков|распаков.{0,50}(?:если|а\s+ещё|а\s+ты)|(?:ещё\s+)?не\s+приехал.{0,40}короб|(?:ещё\s+)?не\s+приехал.{0,40}распаков|коробк.{0,40}не\s+приехал/i;

/**
 * Не «распаковываю», пока по истории/ответу ещё сборы / не приехала.
 * На упрёк «зачем распаковывать если не приехала» — признать оговорку, не «заранее».
 */
function fixUnpackBeforeArrive(reply, userMessage, history) {
  if (!reply) return reply;
  const text = String(reply).trim();
  const user = String(userMessage || '');
  const histAsst = (Array.isArray(history) ? history : [])
    .filter((h) => h && h.role === 'assistant')
    .slice(-10)
    .map((h) => String(h.content || ''))
    .join('\n');

  // Он поймал противоречие — не оправдывай распаковку «заранее».
  if (USER_CATCH_UNPACK_RE.test(user)) {
    if (
      /заранее|потом\s+придётся|подготов|всё\s+равно\s+придётся|распаков|разлаж/i.test(text) ||
      text.length < 180
    ) {
      return [
        'ой собираю имела в виду)',
        'хах да собираю просто, язык заплёлся)',
        'ну собираю коробки да)',
      ][Math.floor(Math.random() * 3)];
    }
  }

  if (!UNPACK_ARRIVED_RE.test(text)) return reply;

  // Уже явно приехала в недавних своих словах — распаковка ок.
  const arrived =
    /уже\s+(?:тут|там|приехал|доехал)|переехал[аи]?\s+в|приехал[аи]?\s+в/i.test(histAsst) &&
    !/ещё\s+в\s+|собираюсь\s+в\s+/i.test(histAsst.slice(-240));
  if (arrived) return reply;

  const stillPacking =
    STILL_PACKING_RE.test(histAsst) ||
    STILL_PACKING_RE.test(text) ||
    DAY_ASK_RE.test(user) ||
    /что\s+делаешь|чем\s+занят|какими\s*\??/i.test(user);

  // Пока сборы / «что делаешь» без факта приезда — только упаковка, не распаковка.
  if (!stillPacking) return reply;

  const rewritten = text
    .replace(/коробки\s+распаковываю/gi, 'коробки собираю')
    .replace(/распаковываю/gi, 'собираю')
    .replace(/распаковала/gi, 'собрала')
    .replace(/распаковывала/gi, 'собирала')
    .replace(/распаковк\w*/gi, 'сборы')
    .replace(/разлаживаю/gi, 'складываю')
    .replace(/разложила/gi, 'сложила')
    .replace(/разбираю\s+коробк\w*/gi, 'собираю коробки');

  if (rewritten !== text && !UNPACK_ARRIVED_RE.test(rewritten)) {
    return rewritten;
  }
  return [
    'собираю вещи потихоньку)',
    'с коробками вожусь)',
    'сборы, коробки)',
  ][Math.floor(Math.random() * 3)];
}
function moveSpamDayDetails() {
  let coffeeOk = true;
  try {
    coffeeOk = require('./timeStyle').isCoffeeOkHourMsk();
  } catch (_) {
    /* optional */
  }
  const base = [
    'дома сижу)',
    'сериал фоном)',
    'просто отдыхаю)',
    'валяюсь)',
    'в телефоне сижу)',
    'дела мелкие)',
    'музыку слушаю)',
  ];
  if (coffeeOk) base.push('кофе пью)', 'с кофейком туплю)');
  else base.push('чай пью)', 'туплю в телефоне)', 'ничего такого)');
  return base;
}

/**
 * Вырезает тему переезда/сборов; короткие «кайф/нормально» дополняет мелочью дня.
 */
function rewriteMoveSpamReply(text) {
  const cleaned = String(text || '')
    .split('\n')
    .map((line) => {
      if (!MOVE_SPAM_RE.test(line)) return line;
      const soft = String(line)
        .replace(
          /[,.]?\s*(?:а\s+)?(?:я\s+)?(?:ещё\s+)?(?:просто\s+)?(?:собираюсь|собираю|сборы|с\s+коробками|коробки|готовлюсь\s+(?:к\s+)?переез\w*|переезд\w*|упаковыва\w*|распаков\w*|вещи)[^.!?\n]*/gi,
          '',
        )
        .replace(/\s{2,}/g, ' ')
        .replace(/^[,.\s)+]+|[,.\s]+$/g, '')
        .trim();
      return soft.length >= 3 && !MOVE_SPAM_RE.test(soft) ? soft : '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
  const details = moveSpamDayDetails();
  if (cleaned.length >= 3 && !MOVE_SPAM_RE.test(cleaned)) {
    if (
      /^(?:норм|нормально|хорошо|ок|ага|угу|ничего|хз|кайф|круто|классно|опять|ну|да)\s*\)?$/i.test(
        cleaned,
      )
    ) {
      const detail = details[Math.floor(Math.random() * details.length)];
      if (/^(?:опять|ну|да)\s*\)?$/i.test(cleaned)) return detail;
      return `${cleaned.replace(/\)?\s*$/, '')}, ${detail}`;
    }
    return cleaned;
  }
  return details[Math.floor(Math.random() * details.length)];
}

/**
 * На «как дела / а у тебя» — никогда про переезд.
 * Если уже недавно писала про сборы — тоже режем.
 * Если он сам спросил про вещи/переезд — не трогаем.
 */
function softenMoveSpamOnDayAsk(reply, userMessage, history) {
  const msg = String(userMessage || '');
  // «где живёшь / почему Амурск» — не режем в «кофе пью)» / «просто отдыхаю)».
  if (USER_ASKED_MOVE_RE.test(msg) || USER_ASKED_GEO_RE.test(msg)) return reply;
  const text = String(reply || '').trim();
  if (!text || !MOVE_SPAM_RE.test(text)) return reply;

  const recentBot = (Array.isArray(history) ? history : [])
    .filter((h) => h && h.role === 'assistant')
    .slice(-10)
    .map((h) => String(h.content || ''))
    .join('\n');
  const recentlyMentioned = MOVE_SPAM_RE.test(recentBot);
  const dayAsk = DAY_ASK_RE.test(msg);
  const lastBot = [...(Array.isArray(history) ? history : [])]
    .reverse()
    .find((h) => h && h.role === 'assistant');
  const mirrorAfterHerDayAsk =
    lastBot &&
    DAY_ASK_RE.test(String(lastBot.content || '')) &&
    /^(?:а\s+)?(?:у\s+)?тебя\b|а\s+ты\b|ну\s+а\s+ты|а\s+сама/i.test(msg.trim());

  if (!dayAsk && !mirrorAfterHerDayAsk && !recentlyMentioned) return reply;
  return rewriteMoveSpamReply(text);
}

function seededPick(seedStr, arr, n) {
  let h = 2166136261;
  for (const ch of seedStr) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  const pool = arr.slice();
  const out = [];
  while (out.length < n && pool.length) {
    h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0;
    out.push(pool.splice(h % pool.length, 1)[0]);
  }
  return out;
}

/** Пул мелочей с лёгким уклоном под время суток (МСК). */
function dayDetailsPoolNow() {
  const hour = Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Europe/Moscow',
      hour: '2-digit',
      hour12: false,
    }).formatToParts(new Date()).find((p) => p.type === 'hour')?.value || 12,
  ) % 24;
  const preferRe =
    hour < 11
      ? /(с утра|сонн|чай|кофе|выспал|голова)/i
      : hour >= 22 || hour < 5
        ? /(ноч|сериал|сонн|плед|до\s+3)/i
        : hour >= 18
          ? /(вечер|ужин|сериал|плед|роллы|подруж)/i
          : /(день|магазин|ноут|улиц|токен|чай|кофе)/i;
  const preferred = DAY_DETAILS_RU.filter((d) => preferRe.test(d));
  const rest = DAY_DETAILS_RU.filter((d) => !preferRe.test(d));
  return preferred.length ? preferred.concat(rest) : DAY_DETAILS_RU;
}

/** 3 мелочи дня на аккаунт (одни и те же весь день по МСК), без уже сказанных. */
function buildDayDetailsHint(accountId, userMessage, history) {
  if (accountId == null) return null;
  const asked = DAY_ASK_RE.test(String(userMessage || ''));
  if (!asked && Math.random() > 0.2) return null;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(new Date());
  const said = (Array.isArray(history) ? history : [])
    .filter((h) => h && h.role === 'assistant')
    .map((h) => String(h.content || '').toLowerCase())
    .join(' ');
  const pool = dayDetailsPoolNow();
  const fresh = seededPick(`${accountId}:${day}`, pool, 3).filter(
    (d) => !said.includes(d.split(/[ ,]+/).slice(0, 3).join(' ')),
  );
  if (!fresh.length) return null;
  return (
    `Мелочи твоего сегодняшнего дня: ${fresh.map((d) => `«${d}»`).join(', ')}. ` +
    (asked
      ? 'Он спрашивает про тебя — ответь одной из них своими словами, коротко. ' +
        'НЕ уходи в переезд/сборы/коробки/«собираюсь» — это не ответ на «как дела». '
      : 'Можешь (не обязана) вставить одну, только если к месту. Без переезда/коробок. ') +
    'Не вываливай все сразу и не повторяй то, что уже рассказывала. ' +
    'Про сборы/коробки — только если эта мелочь в списке выше; не тащи переезд из общего промпта персонажа.'
  );
}

const MISPLACED_FILLER_RE =
  /^(?:ну\s+типо|короче|эм|хм|типо|ну)[,\s]+(?=(?:спасибо|рада|приятно|взаимно|окей|ок|да\s+не\s+за\s+что|не\s+за\s+что|очень\s+мило|мило|привет|приветик|хай|здравствуй|доброе|добрый|о,\s)|(?:хм|эм|о)[,\s])/i;

function fixMisplacedFiller(reply) {
  if (!reply) return reply;
  return String(reply)
    .split('\n')
    .map((line) => {
      const tag = (line.match(/^\s*<<Q:[\d,]+>>\s*/) || [''])[0];
      let body = line.slice(tag.length);
      let guard = 0;
      while (MISPLACED_FILLER_RE.test(body) && guard++ < 3) body = body.replace(MISPLACED_FILLER_RE, '');
      if (body !== line.slice(tag.length)) body = body.charAt(0).toLowerCase() + body.slice(1);
      return tag + body;
    })
    .join('\n');
}

const FEM_FORMS = {
  понял: 'поняла', рад: 'рада', ожидал: 'ожидала', устал: 'устала', забыл: 'забыла', думал: 'думала',
  хотел: 'хотела', видел: 'видела', знал: 'знала', слышал: 'слышала', уверен: 'уверена', согласен: 'согласна',
  заметил: 'заметила', смог: 'смогла', сказал: 'сказала', написал: 'написала', спросил: 'спросила',
  решил: 'решила', пришёл: 'пришла', пришел: 'пришла', ушёл: 'ушла', ушел: 'ушла', нашёл: 'нашла',
  нашел: 'нашла', запутался: 'запуталась', соскучился: 'соскучилась', привык: 'привыкла', занят: 'занята',
  готов: 'готова', должен: 'должна', сам: 'сама', был: 'была', мог: 'могла',
  // 0in H: частые мужские формы о себе из скринов
  испортил: 'испортила', ответил: 'ответила', сделал: 'сделала', купил: 'купила', продал: 'продала',
  закрыл: 'закрыла', открыл: 'открыла', получил: 'получила', отправил: 'отправила', скинул: 'скинула',
  удалил: 'удалила', вспомнил: 'вспомнила', прочитал: 'прочитала', пошёл: 'пошла', пошел: 'пошла',
  приехал: 'приехала', уехал: 'уехала', собрал: 'собрала', ждал: 'ждала', надеялся: 'надеялась',
  боялся: 'боялась', ошибся: 'ошиблась', расстроился: 'расстроилась', обрадовался: 'обрадовалась',
  удивился: 'удивилась', обиделся: 'обиделась', влюбился: 'влюбилась', подумал: 'подумала',
};
// Эти слова часто не про неё («был у меня кот», «ужин готов») — только после явного «я».
const FEM_RISKY = new Set(['занят', 'готов', 'должен', 'сам', 'был', 'мог']);
const FEM_VERB_ALT = Object.keys(FEM_FORMS).join('|');
const FEM_SAFE_ALT = Object.keys(FEM_FORMS).filter((k) => !FEM_RISKY.has(k)).join('|');
const FEM_LEAD =
  '(?:(?:ну|да|ой|хах|ахах|блин|короче|эм|хм|не|уже|тоже|так|просто|даже|ещё|еще|вот|я|бы|очень|честно|вообще|наверное|типо|и|а|сразу|сегодня|вчера|давно|точно|правда|прям|реально)[\\s,]+)*';
const FEM_AT_START_RE = new RegExp(`^(\\s*${FEM_LEAD})(${FEM_SAFE_ALT})(?![а-яё])`, 'i');
const FEM_AFTER_YA_RE = new RegExp(
  `((?:^|[^а-яё])я(?:\\s+(?!ты|он|вы|она|они|кто|тебя|тебе)[а-яё]+){0,3}\\s+)(${FEM_VERB_ALT})(?![а-яё])`,
  'i',
);
const OTHER_SUBJECT_RE = /(?:^|[^а-яё])(ты|он|вы|кто|парень|мужик|брат|папа|отец|муж|друг|город|ужин|стол)(?![а-яё])/i;

/** Персонаж — девушка: «не ожидал бы» → «не ожидала бы», «я так устал» → «я так устала». */
function fixFemaleSelfForms(reply) {
  if (!reply || !/[а-яё]/i.test(reply)) return reply;
  const swap = (verb) => {
    const fem = FEM_FORMS[verb.toLowerCase()];
    return verb[0] === verb[0].toUpperCase() ? fem[0].toUpperCase() + fem.slice(1) : fem;
  };
  return String(reply).replace(/<<[^>\n]+>>|[^,.;!?\n)]+[,.;!?\n)]*/g, (clause) => {
    if (clause.startsWith('<<')) return clause;
    // Вопросы тоже правим (раньше «я устал?» пропускался целиком).
    let withYa = clause;
    for (let i = 0; i < 4; i += 1) {
      const next = withYa.replace(FEM_AFTER_YA_RE, (_, lead, verb) => lead + swap(verb));
      if (next === withYa) break;
      withYa = next;
    }
    if (withYa !== clause) return withYa;
    if (OTHER_SUBJECT_RE.test(clause)) return clause;
    return clause.replace(FEM_AT_START_RE, (_, lead, verb) => lead + swap(verb));
  });
}

const DANGLING_TAIL_RE =
  /([.!?)…]|^)\s*(?:а|и|ну|чё|че|кстати|слушай|так|короче|эм|хм|а\s+ты|а\s+у\s+тебя|а\s+сам)[\s,.-]*$/i;

/** Обрывок после срезанного вопроса: «…так и будет) Чё» → «…так и будет)». */
function stripDanglingTail(reply) {
  if (!reply) return reply;
  const lines = String(reply).split('\n');
  const last = lines[lines.length - 1];
  const tag = (last.match(/^\s*<<Q:[\d,]+>>\s*/) || [''])[0];
  const body = last.slice(tag.length);
  const cut = body.replace(DANGLING_TAIL_RE, '$1').trim();
  if (cut === body.trim()) return reply;
  if (!cut) {
    if (lines.length > 1) return lines.slice(0, -1).join('\n');
    return reply;
  }
  lines[lines.length - 1] = tag + cut;
  return lines.join('\n');
}

// gpt-4o-mini иногда подмешивает украинские буквы/слова («раніше», «і»).
const UA_WORDS = {
  раніше: 'раньше', тільки: 'только', також: 'тоже', мені: 'мне', тобі: 'тебе',
  привіт: 'привет', дякую: 'спасибо', дуже: 'очень', що: 'что', вже: 'уже',
  ще: 'ещё', було: 'было', її: 'её', є: 'есть', і: 'и', ні: 'нет', зі: 'со',
  він: 'он', вона: 'она', сьогодні: 'сегодня', тепер: 'теперь',
};
const UA_LETTERS = { і: 'и', ї: 'и', є: 'е', ґ: 'г', І: 'И', Ї: 'И', Є: 'Е', Ґ: 'Г' };

function russifyUkrainian(text) {
  if (!text || !/[а-яёіїєґ]/i.test(text)) return text;
  return String(text).replace(/<<[^>\n]+>>|[а-яёіїєґ'’]+/gi, (word) => {
    if (word.startsWith('<<')) return word;
    const lower = word.toLowerCase();
    let out = UA_WORDS[lower];
    if (out == null) {
      if (!/[іїєґ]/i.test(word)) return word;
      out = word.replace(/[іїєґІЇЄҐ]/g, (ch) => UA_LETTERS[ch]).replace(/['’]/g, '');
      return out;
    }
    return word[0] !== lower[0] ? out[0].toUpperCase() + out.slice(1) : out;
  });
}

const QUESTION_START_RE =
  /^(?:(?:а|и|или|ну|так|кстати|слушай)\s+)?(?:как|где|куда|откуда|от\s*куда|почему|зачем|что|чем|чего|какой|какая|какое|какие|каком|какого|когда|кто|сколько|надолго|(?:в|на|из|с|у|по)\s+(?:каком|какой|каких|какую|какого|чём|чем)|ты\s+(?:из|не|где|как|сама|одна|уже|ещё|еще|давно|тоже)|а\s+ты|будешь|можно|есть\s+ли|расскажи|расскажешь|поделись|опиши|how|where|what|why|when|who|are\s+you|do\s+you|tell\s+me)(?=[\s?,.!)]|$)/i;

/**
 * Вопросы из входящего (серия сообщений склеена через \n).
 * «Ты из какого города» + отдельное «?» считаем одним вопросом.
 */
function extractUserQuestions(userMessage) {
  const lines = String(userMessage || '')
    .split('\n')
    .map((l) => l.trim().replace(/^(?:\[[^\]\n]*\]:\s*)+/, ''))
    .filter((l) => l && !/^\[/.test(l));
  const merged = [];
  for (const line of lines) {
    if (/^[?？\s]+$/.test(line) && merged.length) {
      merged[merged.length - 1] += '?';
    } else {
      merged.push(line);
    }
  }
  const out = [];
  for (const line of merged) {
    const parts = line.split(/(?<=\?)\s*/).map((p) => p.trim()).filter(Boolean);
    for (const part of parts) {
      const bare = part.replace(/^[^а-яёa-z]+/i, '');
      if (/\?\s*[)\p{Extended_Pictographic}]*$/u.test(part) || QUESTION_START_RE.test(bare)) {
        if (bare.replace(/[?\s]/g, '').length >= 2) out.push(bare.replace(/\s+/g, ' '));
      }
    }
  }
  return out.slice(0, 4);
}

function buildMultiQuestionHint(userMessage, questions) {
  const lines = String(userMessage || '').split('\n').filter((l) => l.trim());
  if (!questions.length) return null;
  if (questions.length === 1 && lines.length < 2) return null;
  const list = questions.map((q) => `«${q}»`).join(' | ');
  if (questions.length === 1) {
    return (
      `В его сообщениях есть вопрос ${list}. Ответь на него обязательно — ` +
      'не ограничивайся приветствием или реакцией на другую строку.'
    );
  }
  return (
    `Он задал несколько вопросов: ${list}. Ответь на КАЖДЫЙ, ни один не пропускай. ` +
    'Похожие («как ты там» + «как дела», «раньше не сидела?» + «где ещё сидишь?») можно закрыть одной фразой. ' +
    (questions.length > 3 ? 'Вопросов больше трёх — объедини близкие в одну строку, но каждый должен получить ответ. ' : '') +
    'Если было приветствие — поздоровайся коротко в первой строке вместе с ответом. ' +
    'Предпочтительно ОДИН короткий пузырь на оба вопроса (через «;» или двумя короткими фразами в одной строке). ' +
    'Две строки — только если вопросы совсем разные. Без встречного вопроса в конце. ' +
    'Если две строки: начинай с «[1] ...», «[2] ...»; одна строка на оба — «[1,2] ...». Номера служебные.'
  );
}

/**
 * «[1] текст» / «[2,3] текст» → «<<Q:1>> текст»: токен переживает постобработку,
 * по нему telegramClient отвечает reply-ем на нужное сообщение.
 */
function convertQuestionTags(text) {
  return String(text || '')
    .split('\n')
    .map((line) => {
      let l = line.replace(
        /^\s*\[\s*(\d+(?:\s*,\s*\d+)*)\s*\]\s*[-:.)]?\s*/,
        (_, nums) => `<<Q:${nums.replace(/\s+/g, '')}>> `,
      );
      // Остаточные [1]/[2,3] внутри строки — не для reply, только мусор
      l = l.replace(/\s*\[\s*\d+(?:\s*,\s*\d+)*\s*\]\s*/g, ' ');
      return l.replace(/[ \t]{2,}/g, ' ').trimEnd();
    })
    .join('\n');
}

const TEMP_MOVE_RE =
  /(не\s*надолго|ненадолго|временно|на\s+время|на\s+пару\s+(месяц|недел)|потом\s+(обратно|вернусь)|только\s+(чтобы|помочь)\s+[^.!?\n]*мам)/i;
const MOVE_CONTEXT_RE =
  /(переезж|перее(хать|ду)|надолго|суда|сюда|жить|район|насовсем|вернёшься|вернешься|мам)/i;
const PERMANENT_MOVE_RU = [
  'не, насовсем переезжаю) буду тут жить',
  'насовсем) пока у мамы поживу, потом сниму себе',
  'нет, насовсем, к маме поближе)',
];
const PERMANENT_MOVE_EN = [
  'nah for good, im moving there for real)',
  'for good) staying with mom at first, then my own place',
];

/**
 * Переезд персонажа — навсегда. «ненадолго, только помочь маме» — противоречие легенде.
 */
function fixTemporaryMoveClaim(reply, userMessage, history) {
  if (!reply || !TEMP_MOVE_RE.test(String(reply))) return reply;
  const lastBot = (Array.isArray(history) ? history : [])
    .filter((h) => h && h.role === 'assistant')
    .slice(-2)
    .map((h) => String(h.content || ''))
    .join(' ');
  if (!MOVE_CONTEXT_RE.test(`${userMessage} ${reply} ${lastBot}`)) return reply;
  const en = /[a-z]{3,}/i.test(String(reply)) && !/[а-яё]{3,}/i.test(String(reply));
  const bank = en ? PERMANENT_MOVE_EN : PERMANENT_MOVE_RU;
  const permanent = bank[Math.floor(Math.random() * bank.length)];
  return String(reply)
    .split('\n')
    .map((line) => (TEMP_MOVE_RE.test(line) ? permanent : line))
    .join('\n');
}

const JOB_AS_MOVE_REASON_RE =
  /(?:нашла|нашлась|устроил[ао]сь|получила)\s+(?:новую\s+)?работ|новая\s+работа|работа\s+(?:там|в\s+этом\s+город)|из[- ]?за\s+работ/i;

const JOB_MOVE_FALLBACKS_RU = [
  'с парнем сюда переехала, он изменил — а я уже обустроилась, не хотела срываться, но с мамой беда, приходится)',
  'да с мамой беда, а тут после парня и так застряла, уже привыкла — теперь снова сборы)',
  'раньше с парнем переехали, расстались из-за измены, я б осталась, но мама — приходится ехать)',
];

/**
 * «Нашла работу» как причина переезда противоречит удалённому флипингу.
 */
function fixInventedJobAsMoveReason(reply, userMessage, history, prompt) {
  const text = String(reply || '');
  if (!text || !JOB_AS_MOVE_REASON_RE.test(text)) return reply;
  const promptStr = String(prompt || '');
  const flipPersona = /флип|токен|nft|нфт|удал[её]н|онлайн/i.test(promptStr);
  if (!flipPersona) return reply;
  const lastBot = (Array.isArray(history) ? history : [])
    .filter((h) => h && h.role === 'assistant')
    .slice(-2)
    .map((h) => String(h.content || ''))
    .join(' ');
  const ctx = `${userMessage} ${text} ${lastBot}`;
  const aboutMove =
    MOVE_CONTEXT_RE.test(ctx) ||
    /почему|зачем|отчего/i.test(String(userMessage || ''));
  if (!aboutMove) return reply;
  const fallback =
    JOB_MOVE_FALLBACKS_RU[Math.floor(Math.random() * JOB_MOVE_FALLBACKS_RU.length)];
  return text
    .split('\n')
    .map((line) => (JOB_AS_MOVE_REASON_RE.test(line) ? fallback : line))
    .join('\n');
}

function cityStem(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^а-яa-z\-]/gi, '')
    .replace(/(ского|скому|ским|ском|ого|ому|ым|ом|ем|ей|ой|ая|ое|ые|ую|ии|ий|ый|а|я|у|е|и|ы|о)$/i, '')
    .slice(0, 7);
}

function sameCity(a, b) {
  const sa = cityStem(a);
  const sb = cityStem(b);
  if (!sa || !sb || sa.length < 3 || sb.length < 3) return false;
  return sa === sb || sa.startsWith(sb) || sb.startsWith(sa);
}

/** Город «сейчас живу / сейчас в …» из своих недавних реплик. */
function extractStatedCurrentCity(history) {
  const recent = (Array.isArray(history) ? history : [])
    .filter((h) => h && h.role === 'assistant')
    .slice(-6)
    .map((h) => String(h.content || ''));
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const t = recent[i];
    const m =
      t.match(
        /(?:сейчас|щас)\s+в\s+([А-ЯЁа-яё\-]+(?:\s+[А-ЯЁа-яё\-]+)?)/i,
      ) ||
      t.match(
        /живу\s+в\s+([А-ЯЁа-яё\-]+(?:\s+[А-ЯЁа-яё\-]+)?)/i,
      ) ||
      t.match(
        /(?:из\s+России,?\s*)?сейчас\s+в\s+([А-ЯЁа-яё\-]+(?:\s+[А-ЯЁа-яё\-]+)?)\s+живу/i,
      );
    if (m && m[1]) return m[1].trim();
  }
  return null;
}

function extractPromptCities(prompt) {
  const p = String(prompt || '');
  const m = p.match(
    /жив[её]шь\s+в\s+([А-ЯЁA-Za-z][\wА-Яа-яёЁ\-]+).{0,120}?переезжаешь\s+в\s+([А-ЯЁA-Za-z][\wА-Яа-яёЁ\-]+)/i,
  );
  if (m) return { from: m[1], to: m[2] };
  const single =
    p.match(/жив[её]шь\s+в\s+([А-ЯЁA-Za-z][\wА-Яа-яёЁ\-]+)/i) ||
    p.match(/сейчас\s+в\s+([А-ЯЁA-Za-z][\wА-Яа-яёЁ\-]+)/i);
  return { from: single ? single[1] : null, to: null };
}

/**
 * «А давно в Краснодаре?» — город, про который он спрашивает ЕЁ (не себя).
 */
function extractAskedCityAboutHer(userMessage) {
  const msg = bareUserText(userMessage);
  if (!msg) return null;
  // «А ты давно на дв?» — не город.
  if (/(?:^|\s)(?:на\s+)?дв(?:\s|$|[?)])/i.test(msg) && !/в\s+[А-ЯЁа-яё]{3,}/i.test(msg)) {
    return null;
  }
  let m = msg.match(
    /(?:^|\n)(?:а\s+)?(?:ты\s+)?(?:как\s+)?(?:давно|скол[ьк]ко(?:\s+уже)?)\s+в\s+([А-ЯЁа-яё\-]+(?:\s+[А-ЯЁа-яё\-]+)?)\s*\??\s*$/i,
  );
  if (m) return { city: m[1].trim(), clarifying: false };
  m = msg.match(
    /(?:ты\s+)?(?:сейчас\s+|щас\s+)?(?:жив[её]шь\s+)?в\s+([А-ЯЁа-яё\-]+(?:\s+[А-ЯЁа-яё\-]+)?)\s*\??\s*$/i,
  );
  if (m && msg.split(/\s+/).length <= 8) return { city: m[1].trim(), clarifying: /^в\s+/i.test(msg.trim()) && msg.length <= 28 };
  return null;
}

/**
 * Он спросил про ЕЁ город — она зеркалит «а ты давно там живёшь?» /
 * отрицает свой город / на «В X?» подтверждает будто ОН там живёт.
 */
function fixFalseHisCityMirror(reply, userMessage, history, prompt) {
  let text = String(reply || '').trim();
  if (!text) return reply;

  const asked = extractAskedCityAboutHer(userMessage);
  const msg = bareUserText(userMessage);
  const { from: promptFrom, to: promptTo } = extractPromptCities(prompt);
  const herCity = extractStatedCurrentCity(history) || promptFrom;

  const HIS_LIVE_Q_RE =
    /\s*[,.]?\s*а\s+ты\s+(?:давно\s+)?(?:там|здесь|тут|в\s+[А-ЯЁа-яё\-]+(?:\s+[А-ЯЁа-яё\-]+)?)\s+жив[её]шь\??\s*\)?/gi;
  const HIS_LIVE_Q2_RE =
    /\s*[,.]?\s*а\s+ты\s+давно\s+там\s*\??\s*\)?/gi;

  let stripped = text.replace(HIS_LIVE_Q_RE, '').replace(HIS_LIVE_Q2_RE, '').replace(/\s{2,}/g, ' ').trim();
  if (stripped.length >= 6) text = stripped;

  // «В Краснодаре?» после её «а ты там живёшь» — не «да, в Краснодаре».
  const lastAsst = [...(Array.isArray(history) ? history : [])]
    .reverse()
    .find((h) => h && h.role === 'assistant');
  const lastAsstText = String(lastAsst?.content || '');
  const clarifyingCity =
    asked?.clarifying ||
    (/^в\s+[А-ЯЁа-яё\-]+(?:\s+[А-ЯЁа-яё\-]+)?\s*\??\s*$/i.test(msg) && msg.length <= 28);
  if (
    clarifyingCity &&
    /а\s+ты\s+(?:давно\s+)?(?:там|в\s+)/i.test(lastAsstText) &&
    /^(?:да[,.]?\s*)?(?:в\s+[А-ЯЁа-яё\-]+|там)(?![а-яёa-z0-9])/i.test(text)
  ) {
    return ['хах нет, я про себя криво спросила)', 'ой не, это я спутала)', 'хах я не про тебя)'][
      Math.floor(Math.random() * 3)
    ];
  }

  if (!asked?.city) {
    return text.length >= 4 ? text : reply;
  }

  const city = asked.city;
  const isHerNow = herCity && sameCity(city, herCity);
  const isHerDest = promptTo && sameCity(city, promptTo) && !isHerNow;
  const denies =
    /не\s+была\s+никогда|никогда\s+не\s+была|не\s+довелось|не\s+была\s+в|в\s+[А-ЯЁа-яё\-]+\s+не\s+была/i.test(
      text,
    );

  if (isHerNow && denies) {
    return [
      `ну да, тут уже какое-то время)`,
      `ага, живу тут)`,
      `ну да, в ${herCity})`,
    ][Math.floor(Math.random() * 3)];
  }
  if (isHerDest && denies && /никогда|не\s+довелось/i.test(text) && !/переезж|собира|поеду|еду/i.test(text)) {
    return [
      `ещё нет, только собираюсь в ${promptTo})`,
      `пока не, вот переезжаю туда)`,
      `не была ещё, скоро буду)`,
    ][Math.floor(Math.random() * 3)];
  }

  // Убрали зеркало — если остался только обрубок, оставить осмысленное.
  if (text.length < 4) return reply;
  return text;
}

const BARE_IM_IN_CITY_RE =
  /(?:^|[.!?)\n]\s*)(?:в\s+смысле\??\s*)?(?:я\s+)?(?:сейчас\s+|щас\s+)?в\s+([А-ЯЁа-яё\-]+(?:\s+[А-ЯЁа-яё\-]+)?)\s*(?:живу|нахожусь)?\s*[).!?]*/gi;

/** «в сериалах / в телефоне» — не город. */
const NON_CITY_LOC_RE =
  /^(?:сериал|фильм|телефон|интернет|чат|см(?:ыс)?л|общем|принцип|курс|шок|кайф|гостях|отпуске|больниц|школ|универ|работ|офис|дома|квартир|комнат|душ|ванн|метро|автобус|поезд|самол|машин|душ|душ[её]|душе|кн?иге|игре|тикт?ок|ютуб|инст)/i;

function looksLikeCityToken(word, known = []) {
  const w = String(word || '').trim();
  if (!w || w.length < 3) return false;
  if (NON_CITY_LOC_RE.test(w)) return false;
  if (known.some((c) => c && sameCity(w, c))) return true;
  // типичные предложные формы городов
  if (/(ске|граде|бурге|ове|еве|ине|ыне|апе|ове|цке|ьске)$/i.test(w)) return true;
  return false;
}

function isLocationAskMsg(userMessage) {
  const u = String(userMessage || '')
    .replace(/^\[[^\]]*\]:\s*/gm, '')
    .replace(/\n?\[(?:Ответ на сообщение|ответ на|уточнение к)[^\]]*\]:?/gi, '');
  return /(?:где\s+ты|ты\s+где|из\s+какого|в\s+каком\s+город|како(?:й|м)\s+город|город(?:е|а)?\b|переезд|жив[её]шь|откуда\s+ты|ты\s+там\b|уже\s+там|как\s+давно\s+в|ты\s+в\s+[А-ЯЁа-яё]{3,})/i.test(
    u,
  );
}

/** Именительный → предложный для «в X» (делегируем personaFacts). */
function inCityPrep(name) {
  try {
    return personaFacts.inCityPrep(name);
  } catch (_) {
    return String(name || '').trim();
  }
}

/**
 * «живу в Нижнем» → через минуту «я в Липецке» без слова переезд — чиним.
 * Не трогаем «в сериалах» / оффтоп — иначе на «какие сериалы?» уходит легенда переезда.
 */
function fixSwappedCurrentCity(reply, userMessage, history, prompt) {
  const text = String(reply || '');
  if (!text) return reply;

  const stated = extractStatedCurrentCity(history);
  const card = personaFacts.parsePersonaCard(prompt);
  const { from: promptFrom, to: promptTo } = extractPromptCities(prompt);
  // Промпт/карточка важнее истории — иначе один галлюцинированный город «залипает».
  const currentCity = card.fromCity || promptFrom || stated;
  if (!currentCity) return reply;

  // Явный переезд («переезжаю в B / поеду в B») — ок, города не путаем.
  if (/переезж\w*\s+в\s+|поеду\s+в\s+|еду\s+в\s+|собираюсь\s+(?:в|ех)/i.test(text)) {
    return reply;
  }

  const known = [currentCity, card.toCity, promptFrom, promptTo, stated].filter(Boolean);
  const claimed = [];
  let m;
  const re = new RegExp(BARE_IM_IN_CITY_RE.source, 'gi');
  while ((m = re.exec(text)) !== null) {
    if (m[1] && looksLikeCityToken(m[1], known)) claimed.push(m[1].trim());
  }
  const whole = text.match(
    /^(?:в\s+смысле\??\s*)?(?:я\s+)?(?:сейчас\s+|щас\s+)?в\s+([А-ЯЁа-яё\-]+(?:\s+[А-ЯЁа-яё\-]+)?)\s*[).!?]*/i,
  );
  if (whole && whole[1] && looksLikeCityToken(whole[1], known)) claimed.push(whole[1].trim());

  // Голый «я в B / в Липецке», где B ≠ текущий город (часто = город переезда).
  const badClaim = claimed.find((c) => !sameCity(c, currentCity));
  if (!badClaim) return reply;

  // Чужой «город» не из легенды и не похож на город назначения — не трогаем.
  const destCandidate =
    (card.toCity && !personaFacts.sameCity(card.toCity, currentCity) && card.toCity) ||
    (promptTo && !sameCity(promptTo, currentCity) ? promptTo : null);
  const badIsDest = destCandidate && sameCity(badClaim, destCandidate);
  const badIsKnown = known.some((c) => sameCity(c, badClaim));
  if (!badIsDest && !badIsKnown) return reply;

  // Уже «живу в городе назначения» без слова переезд — чиним всегда
  // (иначе Липецк↔НН прыгает даже мимо вопроса про город).
  const falseAlreadyThere = !!(badIsDest && !/переезж|поеду|еду\s+в|собираюсь/i.test(text));
  // Собеседник не про гео — не подменяем оффтоп легендой переезда
  // (баг: «какие сериалы?» → «пока в Москва, в Анапа переезжаю»),
  // КРОМЕ ложного «я уже в dest».
  if (!falseAlreadyThere && !isLocationAskMsg(userMessage)) return reply;

  const dest = destCandidate || badClaim;
  const here = inCityPrep(currentCity);
  const thereAcc =
    typeof personaFacts.inCityAcc === 'function' ? personaFacts.inCityAcc(dest) : dest;
  const fallbacks = [
    `в смысле? пока в ${here}, в ${thereAcc} переезжаю)`,
    `пока ещё в ${here}) в ${thereAcc} поеду`,
    `сейчас в ${here}, еду в ${thereAcc})`,
  ];
  const fallback = fallbacks[Math.floor(Math.random() * fallbacks.length)];
  if (text.length < 90) return fallback;
  return text
    .split('\n')
    .map((line) => {
      const lineCity = line.match(
        /(?:я\s+)?(?:сейчас\s+|щас\s+)?в\s+([А-ЯЁа-яё\-]+(?:\s+[А-ЯЁа-яё\-]+)?)/i,
      );
      if (
        lineCity &&
        looksLikeCityToken(lineCity[1], known) &&
        sameCity(lineCity[1], badClaim) &&
        !/переезж|поеду|еду\s+в/i.test(line)
      ) {
        return fallback;
      }
      return line;
    })
    .join('\n');
}

const SHORT_ACK_RE =
  /^(хорошо|хоршо|ок|окей|оке|окэй|ok|ладно|лан|понятно|понятненько|ясно|ясненько|пон|понял|поняла|норм|нормально|молодец|молодчина|умница|красава|красавица|класс|круто|супер|отлично|ага|угу|ну\s+да|да|ну\s+ок|ну\s+ладно|бывает|ну\s+бывает|прикольно|ааа|а+\s*понятно|лол|кек|хах+|ахах+|хм|эм)[\s).!👍😊🙂☺️❤️🔥😁😂❤🥰😘]*$/i;

function bareUserText(userMessage) {
  return String(userMessage || '')
    .replace(/^\[[^\]]*\]:\s*/g, '')
    .replace(/\n?\[(?:Ответ на сообщение|ответ на)[^\]]*\]/gi, '')
    .trim();
}

function isShortAck(userMessage) {
  const lines = bareUserText(userMessage).split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((l) => SHORT_ACK_RE.test(l));
}

function buildShortAckHint(userMessage) {
  if (!isShortAck(userMessage)) return null;
  const said = bareUserText(userMessage).replace(/\s+/g, ' ').slice(0, 40);
  return (
    `Он ответил коротким «${said}» — это не вопрос и не комплимент, за это не благодарят. ` +
    'ЗАПРЕЩЕНО: «спасибо», «всё нормально», «всё хорошо», «рада что тебе нравится», «стараюсь держаться в тонусе», ' +
    '«не шарю», «первый раз слышу», «объясни попроще». ' +
    'Как живая девушка: коротко продолжи тему своей деталью (что у тебя сейчас происходит, что делаешь, что бесит/радует), ' +
    'или подколи его, или переведи на своё («кстати, а я сегодня…»). ' +
    'Если сказать нечего — только реакция <<REACT:👍>> или <<REACT:😁>> без текста.'
  );
}

const CONFUSED_SCRIPT_RE =
  /(?:не\s+шар[юи]|первый\s+раз\s+слышу|объясни\s+попроще|не\s+поняла\s+контекст|что[- ]то\s+не\s+так\s+поняла)/i;
const REAL_TOPIC_Q_RE =
  /(?:что\s+такое|что\s+за|как\s+это\s+работает|в\s+смысле|пакет\s+документ|нфт|nft|токен|флип|крипт|блокчейн|платформ)/i;
const WARM_RECENT_RE =
  /(?:милая|красив|секси|нрав|😍|🥰|😘|кружок|фото|умниц|очаровательн|спасибо|нифига\s+ты)/i;

/**
 * Whisper часто криво расшифровывает голос → модель уходит в «не шарю».
 * Подсказываем держать нить диалога.
 */
function buildVoiceContextHint(userMessage, history) {
  const msg = String(userMessage || '');
  if (!/\[Голосовое\]/i.test(msg)) return null;
  const recent = (Array.isArray(history) ? history : []).slice(-6);
  const recentText = recent.map((h) => String(h.content || '')).join('\n');
  const warm = WARM_RECENT_RE.test(recentText);
  const body = msg.replace(/\[Голосовое\]:\s*/gi, '').trim();
  return (
    'Это расшифровка ГОЛОСОВОГО — Whisper часто врёт и врёт сильно. ' +
    'Смотри на весь недавний диалог, не только на странную расшифровку. ' +
    (warm
      ? 'Перед этим был тёплый/флиртовый разговор или твоё медиа — не срывайся в «не шарю / первый раз слышу / объясни попроще». '
      : '') +
    (body
      ? `Расшифровка: «${body.slice(0, 160)}». «не расслышала» — ТОЛЬКО если расшифровка реально каша/мусор. Если слова читаются нормально — отвечай по смыслу, не прикидывайся. `
      : '') +
    '«не шарю» — только если он реально спросил про термин/тему, в которой ты не разбираешься.'
  );
}

const CONFUSED_FALLBACKS = [
  'чего-чего?)',
  'не расслышала)',
  'ахах погоди, ещё раз)',
  'хм, не пойму)',
];

/**
 * Убирает заезженный скрипт «не шарю / первый раз слышу», когда это не к месту.
 */
function fixConfusedScript(reply, userMessage, history) {
  const text = String(reply || '').trim();
  if (!text || !CONFUSED_SCRIPT_RE.test(text)) return reply;

  const msg = bareUserText(userMessage);
  const recent = (Array.isArray(history) ? history : [])
    .slice(-8)
    .map((h) => String(h.content || ''))
    .join('\n');

  // После «???» / «странная» — не продолжать тот же скрипт.
  if (/^\?+$/i.test(msg) || /странн/i.test(msg)) {
    return 'хех, проехали)';
  }

  const realTopic = REAL_TOPIC_Q_RE.test(msg);
  const warmContext = WARM_RECENT_RE.test(recent) || THANKS_OR_COMPLIMENT_LINE_RE.test(msg);
  const isVoice = /\[Голосовое\]/i.test(String(userMessage || ''));

  // Комплимент / тёплый контекст / голос без явной техтемы — режем скрипт.
  if (!realTopic && (warmContext || isVoice || SHORT_ACK_RE.test(msg))) {
    if (isVoice) {
      return CONFUSED_FALLBACKS[Math.floor(Math.random() * CONFUSED_FALLBACKS.length)];
    }
    if (THANKS_OR_COMPLIMENT_LINE_RE.test(msg)) {
      return ['ой всё)', 'засмущал)', 'хах ну ты)', 'ну знаю)'][Math.floor(Math.random() * 4)];
    }
    return CONFUSED_FALLBACKS[Math.floor(Math.random() * CONFUSED_FALLBACKS.length)];
  }

  // Уже писала этот скрипт недавно — не повторять.
  if (CONFUSED_SCRIPT_RE.test(recent)) {
    return CONFUSED_FALLBACKS[Math.floor(Math.random() * CONFUSED_FALLBACKS.length)];
  }
  return reply;
}

const BROKEN_CHAT_FALLBACKS = ['ахах)', 'ну ок)', 'поняла)', 'о как)'];

/** Обрубки вроде «ну, что попал» / «просто читай» без объекта — звучат как сломанный скрипт. */
function isBrokenChatLine(line) {
  const bare = String(line || '')
    .replace(/^\s*<<[^>\n]+>>\s*/, '')
    .trim();
  if (!bare) return false;
  if (/^(?:ну[,.]?\s*)?что\s+попал\s*\)?\.?$/i.test(bare)) return true;
  if (/^(?:жесть[,.]?\s*)?(?:раз\s+так[,.]?\s*)?(?:тогда\s+)?просто\s+читай\s*\)?\.?$/i.test(bare)) {
    return true;
  }
  if (/просто\s+читай/i.test(bare) && bare.length <= 72) return true;
  // «что попал» без дополнения (не «что попал в кадр»).
  if (
    /что\s+попал/i.test(bare) &&
    bare.length <= 48 &&
    !/что\s+попал\s+(?:в|на|под|мне|тебе|сюда|туда)/i.test(bare)
  ) {
    return true;
  }
  // «послушай «Moon» от, тоже классный» — нет исполнителя / обрыв.
  if (
    /послушай|послушать|трек|песн/i.test(bare) &&
    (/\sот\s*,\s*(?:тоже|ещё|еще)?/i.test(bare) ||
      /\sот\s*[,)]?\s*$/i.test(bare) ||
      /[«"„][^»"\n]{1,40}[»"]\s*от\s*,/i.test(bare))
  ) {
    return true;
  }
  return false;
}

function fixBrokenChatFragments(reply) {
  const text = String(reply || '');
  if (!text.trim()) return reply;
  const lines = text.split('\n');
  let changed = false;
  const out = lines.map((line) => {
    if (!isBrokenChatLine(line)) return line;
    changed = true;
    const tag = (line.match(/^\s*<<[^>\n]+>>\s*/) || [''])[0];
    return (
      tag + BROKEN_CHAT_FALLBACKS[Math.floor(Math.random() * BROKEN_CHAT_FALLBACKS.length)]
    );
  });
  if (!changed) return reply;
  const joined = out.filter((l) => String(l).trim()).join('\n');
  return joined || BROKEN_CHAT_FALLBACKS[0];
}

/** Типичный мусор модели / после typo-слоя — чиним точечно. */
const MODEL_TYPO_FIXES = [
  [/на\s+веоном\s+пути/gi, 'на верном пути'],
  [/веоном/gi, 'верном'],
  [/заучит(?=[)\s,.!?]|$)/gi, 'звучит'],
  [/завучит(?=[)\s,.!?]|$)/gi, 'звучит'],
  [/звкчит(?=[)\s,.!?]|$)/gi, 'звучит'],
  [/поддеожк([ауие]?)/gi, 'поддержк$1'],
  [/поддерджк([ауие]?)/gi, 'поддержк$1'],
  [/верномм/gi, 'верном'],
  [/нормальнго/gi, 'нормально'],
  [/приятнго/gi, 'приятно'],
  [/планирр/gi, 'планир'],
  [/\bпоеом\b/gi, 'потом'],
  [/\bпоеому\b/gi, 'потому'],
  [/иеогда/gi, 'иногда'],
  [/Радкжн\w*/gi, 'Радужный'],
  [/\bce+pi?ous+ly\b/gi, 'серьёзно'],
  [/\bs[ei]rious+ly\b/gi, 'серьёзно'],
  [/\blol\s*u\s*serious\??\b/gi, 'серьёзно?'],
  // 0nj: live — «заниманшься»
  [/заниманшься/gi, 'занимаешься'],
  [/занимаешся/gi, 'занимаешься'],
  [/занимаешсья/gi, 'занимаешься'],
  // 0nk: live — «бкдет»
  [/бкдет/gi, 'будет'],
  // 0nz: live stumps
  [/(?<![а-яё])тогд(?=[)\s]*[).!?]|$)/gi, 'тогда'],
  [/(?<![а-яё])прият(?=[)\s]*[).!?]|$)/gi, 'приятно'],
  [/(?<![а-яё])спасиб(?=[)\s]*[).!?]|$)/gi, 'спасибо'],
  [/(?<![а-яё])интерес(?=[)\s]*[).!?]|$)/gi, 'интересно'],
];

function fixModelTypos(reply) {
  if (!reply) return reply;
  let text = String(reply);
  let changed = false;
  for (const [re, to] of MODEL_TYPO_FIXES) {
    re.lastIndex = 0;
    if (re.test(text)) {
      re.lastIndex = 0;
      text = text.replace(re, to);
      changed = true;
    }
  }
  return changed ? text : reply;
}

/**
 * Он написал только «?» — не питчить NFT/коллекции в ответ на непонимание.
 */
function softBlockNftOnBareQuestion(reply, userMessage, history) {
  const msg = bareUserText(userMessage).trim();
  if (!/^\?{1,5}$/.test(msg)) return reply;
  const text = String(reply || '');
  if (!/нфт|\bnft\b|токен|флип|коллекц|платформ|крипт|whitelist|вайтлист/i.test(text)) {
    return reply;
  }
  const recent = (Array.isArray(history) ? history : []).slice(-6);
  const lastAsst = [...recent].reverse().find((h) => h && h.role === 'assistant');
  const last = String(lastAsst?.content || '');
  // После обрубка / тумана / NFT — мягко сбросить, не продолжать питч.
  if (
    isBrokenChatLine(last) ||
    /интересн\w*\s+вещ|коллекц|нфт|\bnft\b|токен|просто\s+читай|что\s+попал/i.test(last)
  ) {
    return 'ахах да ничего, проехали)';
  }
  return reply;
}

const FALSE_DELETE_ADMIT_RE =
  /(?:^|[.!\n])\s*(?:да[,.]?\s*)?(?:я\s+)?(?:удалила|стёрла|стерла)(?:\s+(?:вс[её]|переписк\w*|диалог\w*|чат\w*|сообщен\w*|анкет\w*))?/i;

/**
 * Модель иногда врёт «удалила, чтобы…» — у бота нет API удаления чатов.
 * На обвинение подменяем короткое отрицание.
 */
function fixFalseDeleteAdmit(reply, userMessage) {
  const msg = bareUserText(userMessage);
  const accused =
    /удалила|стёрла|стерла|переписк\w*\s+удал|диалог\w*\s+удал|сообщен\w*\s+удал/i.test(msg);
  if (!accused) return reply;
  const text = String(reply || '');
  if (!FALSE_DELETE_ADMIT_RE.test(text) && !/чтобы\s+не\s+терять\s+время|лучше\s+начинать\s+с\s+новым/i.test(text)) {
    return reply;
  }
  if (/неа|не\s+удал|ничего\s+не\s+удал|не\s+трогала|у\s+меня\s+вс[её]\s+на\s+месте/i.test(text)) {
    return reply;
  }
  return 'неа, ничего не удаляла)';
}

function buildOwnMediaHint(history) {
  const recent = (Array.isArray(history) ? history : []).slice(-4);
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const h = recent[i];
    if (h?.role !== 'assistant') continue;
    const m = String(h.content || '').match(/^\[медиа:#\d+\]\s*\{([^:}]+):\s*([^}]+)\}/);
    if (!m) continue;
    const desc = m[2].trim();
    const shotAtDay = /снято днём/.test(desc);
    const mskHour = (new Date().getUTCHours() + 3) % 24;
    const lateNow = mskHour >= 20 || mskHour < 7;
    return (
      `Недавно ты сама отправила ему ${m[1].trim()}, на нём: «${desc}». Это снимала ты. ` +
      'Если он спрашивает «куда идёшь / где ты / что делаешь / что это» — отвечай СТРОГО по этому описанию кадра, коротко. ' +
      'НЕ подменяй место: если на кружке концерт/тусовка/улица — не пиши «дома / в кресле / чай». ' +
      'НЕ пиши «просто кружок, как ты просил» и «я здесь, отвлеклась». ' +
      (shotAtDay && lateNow
        ? 'Сейчас поздно и на улице темно, а это снято днём: если он замечает, что там светло, честно скажи, что записывала днём. ' +
          'НЕ выдумывай, что сейчас светло или что «хорошая погода».'
        : 'Если он удивляется, что там светло или темно, — значит записывала раньше, так и скажи; не выдумывай погоду.')
    );
  }
  return null;
}

const SYCOPHANT_PHRASE_RE =
  /[,.;\s]*(спасибо\s+за\s+(компанию|общение|приятное\s+общение|беседу|добрые\s+слова|комплимент[ыа]?|поддержку|понимание)|(тво[её]|с\s+тобой)\s+общение\s+(всегда\s+)?(радует|приятно)|с\s+тобой\s+(всегда\s+)?(приятно|интересно)\s+(общаться|болтать|поговорить)|рада,?\s+что\s+тебе\s+(нравится|понравилось)|(мне\s+)?(очень\s+)?приятно\s+(это\s+)?слышать|(всегда\s+)?рада\s+(поддержать|помочь)|(просто\s+)?стараюсь\s+быть\s+хорошей\s+компанией|(мне\s+)?приятно\s+общаться|очень\s+мило(?=[\s,).!]|$))[).!]*/gi;
const DUTY_FILLER_ONLY_RE = /^(?:(?:всё|все)\s+(?:нормально|хорошо|ок|норм)|я\s+в\s+порядке)[\s).!]*$/i;

/**
 * Дежурная вежливость колл-центра: «спасибо» на «хорошо/молодец»,
 * «спасибо за компанию», «твоё общение всегда радует».
 */
function stripRoboticPoliteness(reply, userMessage) {
  if (!reply) return reply;
  const ack = isShortAck(userMessage);
  const lines = String(reply)
    .split('\n')
    .map((line) => {
      const tag = (line.match(/^\s*<<Q:[\d,]+>>\s*/) || [''])[0];
      let body = line.slice(tag.length).replace(SYCOPHANT_PHRASE_RE, '').trim();
      if (ack) body = body.replace(/^спасибо[\s,!.)]*/i, '').trim();
      if (ack && DUTY_FILLER_ONLY_RE.test(body)) body = '';
      if (!body && tag) return '';
      body = body.replace(/^[,.;\s]+/, '');
      return body ? tag + body : '';
    })
    .filter((l) => l.replace(/<<[^>]+>>/g, '').trim() || /<<(?:REACT|PHOTO|VIDEO|CIRCLE|LAUGH)/i.test(l));
  const out = lines.join('\n').trim();
  if (out) return out;
  return ack ? '<<REACT:👍>>' : reply;
}

const DESIGN_CLAIM_RE = /(дизайн|figma|фигм|photoshop|фотошоп|макет|портфолио)/i;

function replaceDesignerClaims(reply) {
  if (!reply || !DESIGN_CLAIM_RE.test(String(reply))) return reply;
  return String(reply)
    .split('\n')
    .map((line) => {
      if (!DESIGN_CLAIM_RE.test(line)) return line;
      const tag = (line.match(/^\s*<<Q:[\d,]+>>\s*/) || [''])[0];
      return `${tag}я занимаюсь флипингом цифровых токенов)`;
    })
    .join('\n');
}

const PLATITUDE_RE =
  /(всегда\s+(хорош|полезн|важн|приятн|интересн|здоров|радует|помогает)|для\s+общего\s+развития|это\s+(очень\s+)?(важно|полезно)(?=[\s,)]|$)|надо\s+себя\s+подталкивать|главное\s*[-,]?\s*(это\s+)?(верить|не\s+сдава|быть\s+собой|не\s+терять|что\s+(всё|все|внутри)|внутри)|не\s+терять\s+надежд|время\s+покажет|жизнь\s+(порой\s+|иногда\s+)?(действительно\s+)?(удивляет|непредсказуем)|в\s+жизни\s+(всякое|всё|все)\s+бывает|бывает\s+всякое\s+в\s+жизни|(всё|все)\s+(происходит\s+)?(неожиданно\s+и\s+)?к\s+лучшему|(возраст|это)\s*-?\s*(это\s+)?(всего\s+лишь|просто)\s+цифр|иногда\s+(нужно|полезно|надо)\s+[а-яё]|береги\s+себя|это\s+твой\s+выбор|особенно\s+когда\s+люди\s+интересные|что\s+внутри\s+тепло|^главное[\s,)]*$|(дружба|общение|спорт|здоровье)\s*-?\s*(это\s+)?(всегда\s+)?(хорош|важн|классн|отличн|лучш)[а-яё]*(\s+(старт|начало|тема|вещь))?)/i;

/**
 * Вырезает клаузы-банальности («дружба всегда хорошая тема»), если рядом есть
 * живой текст; целиком банальный ответ не трогаем — пусть лучше так, чем пусто.
 */
function stripPlatitudes(reply) {
  if (!reply || !PLATITUDE_RE.test(String(reply))) return reply;
  return String(reply)
    .split('\n')
    .map((line) => {
      const tag = (line.match(/^\s*<<Q:[\d,]+>>\s*/) || [''])[0];
      const clauses = line.slice(tag.length).split(/(?<=[,.;)!?])\s+/);
      let prevDropped = false;
      const kept = clauses.filter((c) => {
        const drop =
          PLATITUDE_RE.test(c) ||
          (prevDropped && /^(как\s+обычно|если|особенно|когда|главное)(?![а-яё])/i.test(c));
        prevDropped = drop;
        return !drop;
      });
      if (!kept.length || kept.length === clauses.length) return line;
      let text = kept.join(' ').replace(/[,;\s]+$/, '').trim();
      if (text.replace(/[)\s]/g, '').length < 2) return line;
      if (text.length < 12 && !/\)$/.test(text)) text += ')';
      return tag + text;
    })
    .join('\n');
}

const FILLER_START_RU = ['ну ', 'эм, ', 'короче ', 'ну типа ', 'хм, ', 'блин ', 'аа '];
const FILLER_WORD_RE =
  /^(ну|эм|хм|короче|типа|типо|кстати|конечно|вроде|блин|ааа|аа|ой|ахах|хах|да|не|нет|ага)\b/i;

/**
 * Иногда разговорное слово в начале — модель сама вставляет «типа/конечно»,
 * но редко; подстраховываем, не чаще раза в несколько ответов.
 */
function maybeAddFillerWord(reply, replyLang, history) {
  if (!reply || replyLang !== 'ru') return reply;
  const text = String(reply).trim();
  if (/<</.test(text) || text.length < 8 || FILLER_WORD_RE.test(text)) return reply;
  const recentBot = (Array.isArray(history) ? history : [])
    .filter((h) => h && h.role === 'assistant')
    .slice(-3)
    .map((h) => String(h.content || ''));
  if (recentBot.some((t) => /^(ну|эм|хм|короче|типа|типо|блин)(?![а-яё])/i.test(t.trim()))) return reply;
  if (/^(спасибо|рада|приятно|взаимно|окей|ок|да\s+не\s+за\s+что|не\s+за\s+что|мило|очень\s+мило|привет|приветик|хай|здравствуй|доброе|добрый)(?![а-яё])/i.test(text)) return reply;
  if (Math.random() > 0.14) return reply;
  const filler = FILLER_START_RU[Math.floor(Math.random() * FILLER_START_RU.length)];
  const first = text.charAt(0);
  const rest = /[А-ЯЁ]/.test(first) && !/^[А-ЯЁ]{2}/.test(text) ? first.toLowerCase() + text.slice(1) : text;
  return filler + rest;
}

/**
 * Достаёт уже сказанные факты (город, работа и т.п.) из истории + текущего
 * сообщения, чтобы модель не переспрашивала
 * («Новочеркасск» → нельзя «а ты откуда?»; «я барбер» → нельзя «чем занимаешься?»).
 */
function buildContextGuard(history, userMessage) {
  const recent = [...(Array.isArray(history) ? history.slice(-16) : [])];
  if (userMessage) recent.push({ role: 'user', content: String(userMessage) });

  const places = [];
  const jobs = [];
  const BOT_ASKED_PLACE_RE =
    /(где ты|а ты где|откуда|из какого|в каком городе|а где жив|where (are )?you|where do you live)/i;
  const BOT_ASKED_JOB_RE =
    /(чем (ты )?занимаешься|чем занимаешьс|кем (ты )?работа|а ты чем|what do you do|what'?s your (job|work)|where do you work)/i;
  const PLACE_FROM_PHRASE_RE =
    /(?:я из|живу в|из города|переехал[аи]? в|я в)\s+([А-ЯA-ZЁ][\wА-Яа-яёЁ\-]+(?:\s+[А-ЯA-ZЁ][\wА-Яа-яёЁ\-]+)?)/i;
  // Явные «я барбер)», «я дизайнер», «работаю барбером»
  const JOB_EXPLICIT_RE =
    /(?:^|[\n])\s*(?:я\s+)([а-яёa-z]{3,40})\s*[).!]*/gi;
  const JOB_WORK_AS_RE =
    /работаю\s+(?:как\s+)?([а-яёa-z]{3,40})/gi;

  const stripMeta = (t) =>
    String(t || '')
      .replace(/\[(?:Ответ на сообщение|ответ на|уточнение к)[^\]]*\]:?\s*/gi, '')
      .replace(/\[геоконтекст[^\]]*\]:?\s*/gi, '')
      .trim();

  const looksLikeJobWord = (word) => {
    const w = String(word || '').trim().toLowerCase();
    if (w.length < 3 || w.length > 40) return false;
    if (/^(да|нет|ок|лан|ну|привет|пока|понял|поняла|хорошо|норм|хз)$/i.test(w)) return false;
    if (/^(из|в|на|по|у|к|с|от|до|для|про)$/i.test(w)) return false;
    return true;
  };

  for (let i = 0; i < recent.length; i++) {
    const msg = recent[i];
    if (!msg || msg.role !== 'user') continue;
    const text = stripMeta(msg.content);
    if (!text) continue;

    const fromMatch = text.match(PLACE_FROM_PHRASE_RE);
    if (fromMatch) places.push(fromMatch[1].trim());

    let m;
    const explicit = new RegExp(JOB_EXPLICIT_RE.source, 'gi');
    while ((m = explicit.exec(text)) !== null) {
      const job = m[1].trim();
      // «я же написал» / «я тоже» — не профессия
      if (/^(же|тоже|тут|здесь|сейчас|просто|уже|ещё|еще|не|только)$/i.test(job)) continue;
      if (looksLikeJobWord(job)) jobs.push(job);
    }
    const workAs = new RegExp(JOB_WORK_AS_RE.source, 'gi');
    while ((m = workAs.exec(text)) !== null) {
      if (looksLikeJobWord(m[1])) jobs.push(m[1].trim());
    }

    const burstLines = text
      .split('\n')
      .map((line) => stripMeta(line))
      .filter(Boolean);

    // Пачка «Новочеркасск\nМожет знаешь где это?» — первая короткая строка
    // без «?» = ответ про город. Не путать с «Я барбер)\nДизайнер чего?».
    if (burstLines.length > 1) {
      const first = burstLines[0].replace(/[).!…]+$/g, '').trim();
      const restPlaceAsk = burstLines
        .slice(1)
        .some((line) => /(откуда|знаешь где|где это|where|from|город)/i.test(line));
      if (
        restPlaceAsk &&
        first.length >= 2 &&
        first.length <= 40 &&
        !/[?]/.test(first) &&
        !/^я\s+/i.test(first) &&
        !/(привет|хай|hello|hi)\b/i.test(first)
      ) {
        places.push(first);
      }
    }

    // Пачка «Я барбер)\nДизайнер чего?» — первая строка = работа.
    if (burstLines.length > 1) {
      const first = burstLines[0].replace(/[).!…]+$/g, '').trim();
      const jobMatch = first.match(/^(?:я\s+)?([а-яёa-z]{3,40})$/i);
      if (jobMatch && looksLikeJobWord(jobMatch[1])) {
        jobs.push(jobMatch[1]);
      }
    }

    const prev = i > 0 ? recent[i - 1] : null;
    if (prev && prev.role === 'assistant') {
      const prevText = String(prev.content || '');
      if (BOT_ASKED_PLACE_RE.test(prevText)) {
      const answer = burstLines[0] || text.split('\n')[0];
      const place = String(answer || '')
        .replace(/[).!…?]+$/g, '')
        .trim();
      if (
        place.length >= 2 &&
        place.length <= 40 &&
        !/[?]/.test(place) &&
        !/(не знаю|хз|фиг|хрен)\b/i.test(place)
      ) {
        places.push(place);
        }
      }
      if (BOT_ASKED_JOB_RE.test(prevText)) {
        for (const line of burstLines) {
          const cleaned = line.replace(/[).!…?]+$/g, '').trim();
          const jobMatch = cleaned.match(/^(?:я\s+)?(?:работаю\s+(?:как\s+)?)?([а-яёa-z][а-яёa-z\s-]{2,40})$/i);
          if (jobMatch && looksLikeJobWord(jobMatch[1].trim()) && !/[?]/.test(cleaned)) {
            jobs.push(jobMatch[1].trim());
            break;
          }
        }
      }
    }
  }

  const uniquePlaces = [...new Set(places.map((p) => p.trim()).filter(Boolean))];
  const uniqueJobs = [...new Set(jobs.map((p) => p.trim().toLowerCase()).filter(Boolean))];
  const parts = [];

  if (uniquePlaces.length) {
    parts.push(
      `УЖЕ ИЗВЕСТНО: собеседник назвал место/город — ${uniquePlaces.join(', ')}. ` +
        'НЕ спрашивай «а ты откуда?», «где ты?», «из какого города?» — он уже сказал. ' +
        'Можно коротко отреагировать на город, но не переспрашивать.',
    );
  }

  if (uniqueJobs.length) {
    parts.push(
      `УЖЕ ИЗВЕСТНО: собеседник назвал работу/профессию — ${uniqueJobs.join(', ')}. ` +
        'НЕ спрашивай «а ты чем занимаешься?», «кем работаешь?», «а ты чем?» — он уже сказал. ' +
        'Можно коротко отреагировать на его работу (например «о, барбер, круто)»), но не переспрашивать.',
    );
  }

  {
    const rawAsk = String(userMessage || '');
    const askBare = rawAsk
      .replace(/\[[^\]]*\]:?\s*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const isClarifyQuote =
      /\[(?:уточнение к твоей фразе|ответ на твою фразу)/i.test(rawAsk);
    const medicalQuote =
      /(выпиш|больнич|госпит|леч|врач|справк|на\s+больнич)/i.test(rawAsk);
    // Голое «откуда?» к цитате про выписку — НЕ «откуда ты живёшь».
    if (
      isClarifyQuote &&
      medicalQuote &&
      /^(а\s+)?(откуда|от\s*куда)\s*[?)!.…]*$/i.test(askBare)
    ) {
      parts.push(
        'Он уточняет твою фразу про выписку/больничный («откуда выпишут?»), а не спрашивает город. Город не называй.',
      );
    } else if (
      /(а ты откуда|откуда сам|а ты где|where (are )?you from)/i.test(askBare) ||
      (/^(откуда|от\s*куда)\s*[?)!.…]*$/i.test(askBare) && !isClarifyQuote)
    ) {
      parts.push(
        'Собеседник спрашивает, откуда ТЫ. Ответь про себя. ' +
          'Если он уже назвал свой город в этом же сообщении или только что выше — своим вопросом «а ты откуда?» НЕ отвечай.',
      );
    }
  }

  // Недавний ответ на наш вопрос — нельзя переспрашивать «ты упоминал… верно?»
  for (let i = 1; i < recent.length; i++) {
    const prev = recent[i - 1];
    const cur = recent[i];
    if (!prev || !cur || prev.role !== 'assistant' || cur.role !== 'user') continue;
    const prevText = String(prev.content || '');
    const curText = stripMeta(cur.content);
    if (!curText || /[?]/.test(curText)) continue;
    if (
      /(в одном городе|одном городе|всегда в одном)/i.test(prevText) &&
      curText.length <= 80
    ) {
      parts.push(
        `Собеседник УЖЕ ответил на вопрос про работу в одном городе («${curText.slice(0, 60)}»). ` +
          'НЕ переспрашивай это и не пиши «ты как-то упоминал… верно?». Просто учти и иди дальше.',
      );
      break;
    }
  }

  return parts.length ? parts.join(' ') : null;
}

/**
 * Убирает из ответа модели повторный вопрос про уже известную работу/город.
 */
function stripReaskedKnownFacts(reply, contextGuard) {
  if (!reply || !contextGuard) return reply;
  let text = String(reply);
  if (/работу\/профессию|назвал работу/i.test(contextGuard)) {
    text = text
      .replace(/[.?!]?\s*а\s+ты\s+чем\s+занимаешься\s*\??/gi, '')
      .replace(/[.?!]?\s*а\s+ты\s+чем\s*\??/gi, '')
      .replace(/[.?!]?\s*чем\s+ты\s+занимаешься\s*\??/gi, '')
      .replace(/[.?!]?\s*кем\s+(ты\s+)?работаешь\s*\??/gi, '')
      .replace(/[.?!]?\s*а\s+ты\s+кем\s*\??/gi, '')
      .replace(/[.?!]?\s*what\s+do\s+you\s+do\s*\??/gi, '');
  }
  if (/место\/город|назвал место/i.test(contextGuard)) {
    text = text
      .replace(/[.?!]?\s*а\s+ты\s+откуда\s*\??/gi, '')
      .replace(/[.?!]?\s*а\s+ты\s+где\s*\??/gi, '')
      .replace(/[.?!]?\s*где\s+ты\s*(жив[её]шь)?\s*\??/gi, '')
      .replace(/[.?!]?\s*из\s+какого\s+города\s*\??/gi, '');
  }
  // Фейковое «ты упоминал… верно?» про только что сказанное
  if (/УЖЕ ответил на вопрос про работу в одном городе/i.test(contextGuard)) {
    text = text
      .replace(/[.?!]?\s*ты\s+как[- ]?то\s+упоминал[^.?!]*\??/gi, '')
      .replace(/[.?!]?\s*работаешь\s+почти\s+всегда\s+в\s+одном\s+городе[^.?!]*\??/gi, '');
  }
  return text.replace(/[ \t]{2,}/g, ' ').replace(/\s+([).!])/g, '$1').trim();
}

const STAY_HERE_REFUSAL_RE =
  /не,?\s*давай\s+(пока\s+)?(тут|здесь)\s+общаться[^.!?\n]*[.!)]*/gi;
const STAY_HERE_SOFT_RE =
  /давай\s+(пока\s+|просто\s+)?(общаться\s+)?(тут|здесь)[^.!?\n]*[.!)]*/gi;
const STAY_HERE_COMFORT_RE =
  /мне\s+так\s+(удобнее|комфортнее)[^.!?\n]*[.!)]*/gi;

/**
 * Срезает ложный отказ «давай тут общаться», если собеседник не просил
 * контакты/встречу/видеозвонок. Если после среза почти ничего не осталось —
 * короткая заглушка по теме (лучше чем снова гнать скрипт отказа).
 */
function stripFalseStayHereRefusal(reply, userMessage, history, options = {}) {
  if (!reply) return reply;
  const textIn = String(userMessage || '');
  const hint = String(options.objectionHint || '');
  const allowed =
    /(номер|инст|whatsapp|ватсап|контакт|встрет|погуля|видео\s*звон|созвон|facetime|по\s+видео|звон)/i.test(textIn) ||
    /(просит твои контакты|зовёт встретиться|созвониться по видео|предлагает звонок)/i.test(hint);
  if (allowed) return reply;

  let text = String(reply);
  const before = text;
  text = text
    .replace(STAY_HERE_REFUSAL_RE, ' ')
    .replace(STAY_HERE_SOFT_RE, ' ')
    .replace(STAY_HERE_COMFORT_RE, ' ')
    .replace(/если\s+чё[^.!?\n]*проект[^.!?\n]*[.!)]*/gi, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([).!])/g, '$1')
    .trim();

  // Уже писала этот отказ недавно — даже остаток «рада что понимаешь» без темы режем мягко
  const recentAssistant = (Array.isArray(history) ? history : [])
    .filter((h) => h && h.role === 'assistant')
    .slice(-3)
    .map((h) => String(h.content || ''))
    .join('\n');
  if (/давай\s+(пока\s+)?(тут|здесь)\s+общать|мне\s+так\s+(удобнее|комфортнее)/i.test(recentAssistant)) {
    text = text
      .replace(/рада,?\s+что\s+понимаешь[^.!?\n]*[.!)]*/gi, ' ')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  }

  if (text.length >= 8) return text;

  // Заглушку ставим ТОЛЬКО если реально вырезали отказ «давай тут общаться».
  // Иначе короткие живые ответы («ок)», «ага)», «поняла)») затираются зря.
  if (before === text) return before;

  if (text.length < 8) {
    if (/(работаешь|не работаешь|чем занима|кем работа|работ)/i.test(textIn)) {
      try {
        const jobFlip = require('./jobFlipAsk');
        if (jobFlip.isJobOccupationAsk(textIn)) {
          return jobFlip.ensureJobFlipHeardAsk('флипаю токены онлайн)', textIn, {
            ageHours: null,
            history: null,
          });
        }
      } catch (_) {
        /* optional */
      }
      return 'онлайн, гибкий график)';
    }
    if (/(прилета|числах|когда\s+ты|куда\s+ты)/i.test(textIn)) {
      return 'пока точных дат нет, ближе к переезду скажу)';
    }
    return 'ага, ясно)';
  }
  return text;
}

const BOT_DEFENSE_OPENER_RE =
  /^обидно,?\s*если\s+честно[^.!?\n]*[.!)]*\s*/i;
const BOT_DEFENSE_ALIVE_RE =
  /я\s+жив(ая|ой)[^.!?\n]*[.!)]*/gi;
const BOT_DEFENSE_COMFORT_RE =
  /(просто\s+обща(юсь|емся)\s+так|мы\s+просто\s+обща(емся|емся)|не\s+переживай|вс[её]\s+нормально|не\s+волнуйся|давай\s+просто\s+общать)[^.!?\n]*[.!)]*/gi;
const BOT_ACCUSATION_USER_RE =
  /(у\s+тебя\s+(?:бот|робот)|бот\s+поплыл|поплыл.{0,20}бот|ты\s+бот|это\s+бот|бот\s+ли\s+ты|какой[- ]?то\s+бот|как\s+бот|как\s+робот|с\s+роботом|обща(ешьс|ешс)я\s+как\s+(бот|робот)|как\s+будто\s+с\s+роботом|прогоня(ешь|ете)\s*.{0,30}нейросет|через\s+нейросет|кажется[^.!?\n]{0,40}бот|похоже[^.!?\n]{0,30}бот|как\s+будто[^.!?\n]{0,20}бот|отвечаешь[^.!?\n]{0,30}бот|(снова|опять)\s+кажется|мне\s+снова\s+кажется|нейросеть|chatgpt|gpt[- ]?\d|ты\s+не\s+человек|you('?re|\s+are)\s+a?\s*bot|are\s+you\s+a?\s*bot)/i;

const BOT_DEFENSE_SCRIPT_RE =
  /(?:никто|нкито)\s+ещё\s+так\s+не\s+говорил[^.!?\n]*[.!)]*|я\s+просто\s+общаюсь\s+как\s+могу[^.!?\n]*[.!)]*|просто\s+общаюсь\s+как\s+могу[^.!?\n]*[.!)]*/gi;

const BOT_ACCUSATION_FIRST_RU = [
  'хах ну ты чего)',
  'живая, расслабься)',
  'хах ну серьёзно)',
  'странно звучит)',
  'да ладно тебе)',
  'эм?)',
];
const BOT_ACCUSATION_AGAIN_RU = [
  'хах опять)',
  'ну ты зациклился)',
  'ладно верь)',
  'окей)',
  'ну как скажешь)',
];
const BOT_ACCUSATION_FIRST_EN = [
  'lol u serious?',
  'weird take)',
  'nah)',
  'ok then)',
];
const BOT_ACCUSATION_AGAIN_EN = [
  'lol again?',
  'ok believe what u want)',
  'sure)',
];

/**
 * На «ты бот» / «нейросеть» — живая короткая реакция, не саппорт-утешение.
 * Ловит и короткий follow-up («да)») после обвинения в истории.
 */
function recentUserBotAccusation(history, userMessage) {
  if (BOT_ACCUSATION_USER_RE.test(String(userMessage || ''))) return true;
  const recent = (Array.isArray(history) ? history : []).slice(-6);
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const h = recent[i];
    if (!h || h.role !== 'user') continue;
    if (BOT_ACCUSATION_USER_RE.test(String(h.content || ''))) return true;
    // короткое «да)» сразу после обвинения — тоже зона защиты
    break;
  }
  // «да)» / «да» после того как в последних user-репликах было обвинение
  const shortYes = /^(да|ага|угу|yes|yeah)\s*\)?$/i.test(String(userMessage || '').trim());
  if (!shortYes) return false;
  return recent.some(
    (h) => h && h.role === 'user' && BOT_ACCUSATION_USER_RE.test(String(h.content || '')),
  );
}

function humanizeBotAccusationReply(reply, history, userMessage) {
  if (!reply) return reply;
  const isAccusation = recentUserBotAccusation(history, userMessage);
  if (!isAccusation) {
    // Даже вне прямого обвинения срезаем шаблонную защиту
    let cleaned = String(reply).replace(BOT_DEFENSE_SCRIPT_RE, ' ').replace(/[ \t]{2,}/g, ' ').trim();
    if (cleaned !== String(reply).trim() && cleaned.length >= 3) {
      return stripRepeatedBotDefense(cleaned, history, userMessage);
    }
    return stripRepeatedBotDefense(reply, history, userMessage);
  }

  const recentAssistant = (Array.isArray(history) ? history : [])
    .filter((h) => h && h.role === 'assistant')
    .slice(-4)
    .map((h) => String(h.content || ''))
    .join('\n');
  const alreadyDefended =
    /(обидно|я\s+жив|не\s+бот|не\s+ии|похоже\s+на|с\s+чего\s+ты\s+взял|хах\s+(ну\s+ты|опять)|зациклил|ладно\s+верь|странно\s+звучит|не\s+переживай|вс[её]\s+нормально|никто\s+ещё|общаюсь\s+как\s+могу)/i.test(
      recentAssistant,
    );

  let text = String(reply)
    .replace(BOT_DEFENSE_OPENER_RE, '')
    .replace(BOT_DEFENSE_ALIVE_RE, ' ')
    .replace(BOT_DEFENSE_COMFORT_RE, ' ')
    .replace(BOT_DEFENSE_SCRIPT_RE, ' ')
    .replace(/не\s+подтверждаю[^.!?\n]*[.!)]*/gi, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([).!])/g, '$1')
    .trim();

  const stillSoft =
    !text ||
    text.length < 4 ||
    /(вс[её]\s+нормально|не\s+переживай|просто\s+обща|я\s+жив|обидно|мы\s+просто|никто\s+ещё|общаюсь\s+как\s+могу|не\s+бот|не\s+ии|просто\s+я\s+не\s+бот)/i.test(
      text,
    ) ||
    /\?/.test(text) ||
    /(?:^|\s)(?:а\s+)?(?:я\s+)?[А-ЯЁA-Z][а-яёa-z]{1,14}\s*\)?\s*$/.test(text);

  const isEn =
    /[a-z]{3,}/i.test(String(userMessage || '')) && !/[а-яё]{3,}/i.test(String(userMessage || ''));
  const shortYes = /^(да|ага|угу|yes|yeah)\s*\)?$/i.test(String(userMessage || '').trim());
  const useAgain = alreadyDefended || shortYes;
  const bank = useAgain
    ? isEn
      ? BOT_ACCUSATION_AGAIN_EN
      : BOT_ACCUSATION_AGAIN_RU
    : isEn
      ? BOT_ACCUSATION_FIRST_EN
      : BOT_ACCUSATION_FIRST_RU;

  if (stillSoft || useAgain || Math.random() < 0.7) {
    return bank[Math.floor(Math.random() * bank.length)];
  }
  text = text
    .replace(/\s*[.!]?\s*(?:а\s+)?(?:ты|вам|what|why|how)[^?\n]*\?\s*$/i, '')
    .replace(/\s*\?\s*$/g, '')
    .trim();
  return text.length >= 3 ? text : bank[Math.floor(Math.random() * bank.length)];
}

/**
 * Не даёт дважды подряд гнать шаблон «обидно, если честно / я живая».
 */
function stripRepeatedBotDefense(reply, history, userMessage) {
  if (!reply) return reply;
  const recentAssistant = (Array.isArray(history) ? history : [])
    .filter((h) => h && h.role === 'assistant')
    .slice(-4)
    .map((h) => String(h.content || ''))
    .join('\n');
  const usedOpener = /обидно,?\s*если\s+честно/i.test(recentAssistant);
  const usedAlive = /я\s+жив(ая|ой)/i.test(recentAssistant);
  if (!usedOpener && !usedAlive) return reply;

  let text = String(reply);
  if (usedOpener) text = text.replace(BOT_DEFENSE_OPENER_RE, '');
  if (usedAlive) {
    text = text
      .replace(BOT_DEFENSE_ALIVE_RE, ' ')
      .replace(BOT_DEFENSE_COMFORT_RE, ' ');
  }
  text = text.replace(/[ \t]{2,}/g, ' ').replace(/\s+([).!])/g, '$1').trim();

  if (text.length >= 8) return text;

  const msg = String(userMessage || '');
  if (/(как\s+меня\s+зовут|мо[её]\s+имя|имени\s+не)/i.test(msg)) {
    return 'хах ну да)';
  }
  return 'ну ок)';
}

/**
 * Достаёт имя персонажа из промпта аккаунта.
 */
function extractCharacterName(prompt) {
  const p = String(prompt || '');
  const patterns = [
    /тебя зовут\s+([А-ЯЁA-Z][а-яёa-zA-Z]{1,20})/i,
    /меня зовут\s+([А-ЯЁA-Z][а-яёa-zA-Z]{1,20})/i,
    /зовут\s+([А-ЯЁA-Z][а-яёa-zA-Z]{1,20})/i,
    /имя[:\s]+([А-ЯЁA-Z][а-яёa-zA-Z]{1,20})/i,
    /ты\s*[—\-–]\s*([А-ЯЁA-Z][а-яёa-zA-Z]{1,20})\b/i,
  ];
  for (const re of patterns) {
    const m = p.match(re);
    if (m && m[1]) return m[1];
  }
  return null;
}

const NAME_DEFERRAL_RE =
  /^(конечно,?\s*)?(спрашивай|валяй|давай|задавай|слушай|ок|ага|угу)\s*\)?\s*$/i;

/**
 * Если спросили её имя, а модель ответила «спрашивай)» — подставляем имя из промпта.
 */
function fixIgnoredNameQuestion(reply, userMessage, prompt) {
  const askHer =
    /(как\s+(тебя|вас)\s+зовут|как\s+зовут\s+тебя|а\s+тебя\s+как\s+зовут|тво[её]\s+имя|what'?s\s+your\s+name)/i.test(
      String(userMessage || ''),
    );
  if (!askHer) return reply;

  const name = extractCharacterName(prompt);
  const text = String(reply || '').trim();
  const hasName = name && new RegExp(name, 'i').test(text);
  const isDeferral = !text || NAME_DEFERRAL_RE.test(text) || /спрашивай|валяй|задавай вопрос/i.test(text);

  if (hasName && !isDeferral) return reply;
  if (name) return `${name.toLowerCase()})`;
  return text && !isDeferral ? text : 'саша)';
}

const ABOUT_SELF_EMPTY_RE =
  /^(ой\s+)?(никто|нкито|не\s+знаю|хз|ну\s+так|ок|ага|угу)\s*\)?\s*$/i;
const YOUR_TURN_RE =
  /(?:теперь\s+ты|твоя\s+очередь|теперь\s+о\s+себе|а\s+теперь\s+ты|расскажи\s+(?:о\s+себе|про\s+себя)|tell\s+me\s+about\s+yourself)/i;
/** Роботичный допрос вместо рассказа о себе. */
const AI_INTERVIEW_RE =
  /(?:какие\s+впечатления|машины\s+всегда\s+были\s+увлечением|это\s+ну\s+ок|ну\s+ок,?\s+какие|расскажи\s+подробнее|интересно\s+узнать\s+больше)/i;

function buildShortSelfBlurb(prompt) {
  const name = extractCharacterName(prompt);
  const about = /флип|nft|нфт|токен/i.test(String(prompt || ''))
    ? 'я с токенами кручусь, дома обычно'
    : 'я дома чаще, по работе кручусь';
  return name ? `${about}, ${name.toLowerCase()})` : `${about})`;
}

/**
 * «Расскажи о себе / теперь ты / допрос» — коротко про себя, не интервью про его ауди.
 */
function fixIgnoredAboutHerself(reply, userMessage, prompt) {
  const msg = String(userMessage || '');
  const asks =
    YOUR_TURN_RE.test(msg) ||
    /(про\s+себя|интересы|образован|допрос|допрашива)/i.test(msg);
  if (!asks) return reply;

  const text = String(reply || '').trim();
  const lines = msg.split(/\n/).filter((l) => l.trim()).length;
  const looksLikeBioDump = lines >= 3 || /\d{2}\b/.test(msg);
  const onlyInterview =
    AI_INTERVIEW_RE.test(text) ||
    (/\?\s*$/.test(text) &&
      !/(я\s+|меня\s+зовут|мне\s+|работаю|живу|занимаюсь)/i.test(text) &&
      (/(впечатлен|увлечен|машин|ауд[иы]|работ)/i.test(text) || looksLikeBioDump));

  if (onlyInterview || !text || ABOUT_SELF_EMPTY_RE.test(text) || text.length < 12) {
    const blurb = buildShortSelfBlurb(prompt);
    if (/допрос|допрашива/i.test(msg)) return `хах ну да любопытная) ${blurb}`;
    // Лёгкая реакция на его деталь + про себя — без допроса.
    if (/ауд[иы]|машин/i.test(msg) && looksLikeBioDump) {
      return `о ауди класс) ${blurb}`;
    }
    return blurb;
  }
  return reply;
}

const MEET_AGREE_RE =
  /(?:^|[.!\s)])\s*(?:скоро\s+)?увидимся[^.!?\n]*[.!)]*/gi;
const MEET_AGREE_EXTRA_RE =
  /(?:жду\s+тебя\s+тоже|тоже\s+жду|жду\s+приглашени[яе]|приеду\s+(?:к\s+тебе|скоро)|давай\s+встретимся|встретимся\s+скоро|обязательно\s+увидимся|(?:будет\s+)?(?:интересно|классно|здорово|приятно)\s+(?:встретиться|увидеться|погулять)|(?:с\s+радостью|можем|могли\s+бы)\s+(?:встретимся|встретиться|увидеться|погулять|сходить)|(?:когда|как)\s+(?:приеду|перееду)\s*,?\s*(?:встретимся|увидимся|погуляем|сходим)|после\s+(?:переезда|перееду|того\s+как\s+перееду)[^.!?\n]{0,48}(?:погуля|прогуля|увиди|встрет|сходим|сходить)|(?:погуля|прогуля|увиди|встрет)\w*[^.!?\n]{0,40}после\s+(?:переезда|перееду)|можем\s+(?:будет\s+)?(?:погулять|прогуляться|увидеться|встретиться)|давай\s+(?:как-?нибудь\s+)?погуляем)[^.!?\n]*[.!)]*/gi;
const MEET_LEFTOVER_AGREE_RE =
  /^(?:(?:эм|ну|хм|ой|короче|типо)[,\s]+)*(?:ага|угу|да|ок|окей|давай|конечно|хорошо|го|ладно|договорились|с\s+радостью)[\s,.)!]*$/i;
const MEET_REFUSALS = [
  'можно) как буду на месте — напиши, погуляем)',
  'ну давай как приеду, пересечёмся)',
  'ок) когда буду в городе — решим)',
];

/**
 * Срезает согласие на звонок/«по видео». Если модель ответила «ага)» —
 * подменяем на отказ из‑за стеснения.
 */
const CALL_AGREE_SHORT_RE =
  /^(?:ага|угу|да|ок|окей|okay|ok|давай|конечно|хорошо|го|ладно|можно|yes|sure|yep|yeah)(?:\s*[)!.]*)?$/i;
const CALL_AGREE_PHRASE_RE =
  /(?:давай\s+созвон|давай\s+по\s+видео|давай\s+звон|звони\b|набери\b|созвонимся|могу\s+по\s+видео|сейчас\s+позвон|вот\s+(?:мой\s+)?номер|facetime|zoom\.us)/i;

const CALL_REFUSALS_RU = [
  'ой я на видео стесняюсь, давай лучше тут)',
  'не люблю созваниваться, давай текстом)',
  'на звонках мне неловко, давай тут)',
];
const CALL_REFUSALS_EN = [
  'im shy on video, text is better)',
  'dont really do calls, lets keep chatting here)',
];

function pickCallRefusal(userMessage) {
  const en = /\b(call|video|facetime|zoom)\b/i.test(String(userMessage || ''));
  const bank = en ? CALL_REFUSALS_EN : CALL_REFUSALS_RU;
  return bank[Math.floor(Math.random() * bank.length)];
}

function stripVideoCallAgreement(reply, userMessage, options = {}) {
  if (!reply) return reply;
  const { isVideoCallRequest } = require('./objectionHandler');
  const textIn = String(userMessage || '');
  const hint = String(options.objectionHint || '');
  const isCall =
    isVideoCallRequest(textIn) || /предлагает звонок|по видео|созвон/i.test(hint);
  if (!isCall) return reply;

  const before = String(reply).trim();
  let text = before
    .replace(CALL_AGREE_PHRASE_RE, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([).!])/g, '$1')
    .trim();

  if (CALL_AGREE_SHORT_RE.test(before) || CALL_AGREE_SHORT_RE.test(text) || text.length < 6) {
    return pickCallRefusal(textIn);
  }

  // Согласие спрятано в длинном ответе («ага давай»: / «ок, звони»)
  if (
    /(?:^|[.!\s])(?:ага|угу|давай|ок|окей|конечно|хорошо)\b/i.test(before) &&
    /(?:звон|видео|созвон|call)/i.test(before)
  ) {
    return pickCallRefusal(textIn);
  }

  if (before !== text && text.length >= 8) return text;
  return before;
}

/**
 * Срезает только ЖЁСТКОЕ согласие «сейчас/завтра/скоро увидимся» с адресом.
 * Мягкое «как буду на месте / когда приеду погуляем» — оставляем (0jf).
 */
function stripMeetAgreement(reply, userMessage, options = {}) {
  if (!reply) return reply;
  const before = String(reply);
  // Уже мягкое будущее — не трогаем.
  if (
    /(?:как\s+буду|когда\s+приеду|на\s+месте|после\s+переезда|когда\s+буду\s+в\s+город)/i.test(
      before,
    ) &&
    !/(?:завтра|сегодня|в\s+\d{1,2}\s*[:.]\d{0,2}|у\s+метро|подъед)/i.test(before)
  ) {
    return before;
  }

  const concreteNow =
    /(?:завтра|сегодня|сейчас|через\s+\d+).{0,48}(?:встрет|погуля|метро|кафе)|подъед|приеду\s+к\s+тебе\s+(?:сейчас|завтра)/i.test(
      before,
    ) || /скоро\s+увидимся/i.test(before);

  if (!concreteNow) {
    // Голое «давай встретимся)» без якоря «как буду» — смягчаем в будущее.
    if (
      /(?:давай\s+встрет|встретимся|погуляем|увидимся)/i.test(before) &&
      !/(?:как\s+буду|когда\s+приеду|на\s+месте)/i.test(before)
    ) {
      const hint = String(options.objectionHint || '');
      const waiting =
        /жду\s+тебя|ждём\s+тебя|встрет|увидим|погуля/i.test(String(userMessage || '')) ||
        /зовёт встретиться|жду тебя/i.test(hint);
      if (waiting || /^(?:давай|ок|ага|угу|го|хорошо)\b/i.test(before.trim())) {
        return MEET_REFUSALS[Math.floor(Math.random() * MEET_REFUSALS.length)];
      }
    }
    return before;
  }

  let text = before
    .replace(MEET_AGREE_RE, ' ')
    .replace(MEET_AGREE_EXTRA_RE, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([).!])/g, '$1')
    .trim();

  if (MEET_LEFTOVER_AGREE_RE.test(text.replace(/<<[^>]+>>/g, '').trim()) || text.length < 8) {
    return MEET_REFUSALS[Math.floor(Math.random() * MEET_REFUSALS.length)];
  }
  return text.length >= 3 ? text : MEET_REFUSALS[Math.floor(Math.random() * MEET_REFUSALS.length)];
}

const TAIL_Q_WORD =
  '(?:ты|вам|тебе|тебя|какие|какой|какая|какое|что|чем|как|где|куда|когда|почему|зачем|кто|who|what|why|how|where|you)';
const TAIL_Q_COMMA_RE = new RegExp(
  `^(.*[^\\s,]),\\s*(?:[^,?\\s.!)…]+\\s+){0,2}${TAIL_Q_WORD}(?=[\\s?,)]|$)[^,?.!)…\\n]*\\?[)\\s]*$`,
  'i',
);
const TAIL_Q_ANY_RE = new RegExp(`(?:^|[\\s,(])${TAIL_Q_WORD}(?=[\\s?,)]|$)`, 'i');

/**
 * Срезает только последнее вопросительное предложение/клаузу последней строки.
 * «Рада, что ты написал, как дела?» → «Рада, что ты написал» (а не «Рада,»).
 * Если вся строка — вопрос, возвращает то, что было до неё ('' для одной строки).
 */
function dropTrailingQuestion(text) {
  const all = String(text || '').trim();
  const nl = all.lastIndexOf('\n');
  const head = nl >= 0 ? all.slice(0, nl + 1) : '';
  const line = nl >= 0 ? all.slice(nl + 1).trim() : all;
  if (!/\?[)\s]*$/.test(line)) return all;
  const tag = (line.match(/^<<Q:[\d,]+>>\s*/) || [''])[0];
  const body = line.slice(tag.length);
  const done = (s) => `${head}${tag}${s}`.replace(/[ \t]{2,}/g, ' ').trim();
  if (!TAIL_Q_ANY_RE.test(body)) return done(body.replace(/\s*\?[)\s]*$/, ''));
  const comma = body.match(TAIL_Q_COMMA_RE);
  if (comma && comma[1].trim().length >= 3) return done(comma[1].trim());
  const sentence = body.match(/^(.*[.!?)…])\s+[^.!?…\n]*\?[)\s]*$/);
  if (sentence && sentence[1].replace(/[)\s]/g, '').length >= 2) return done(sentence[1].trim());
  return head.trim();
}

/**
 * Если последние ответы ассистента уже заканчивались вопросом — срезаем
 * хвостовой вопрос. Зеркальные «а ты откуда / чем занимаешься» режем всегда.
 */
function stripHabitualTrailingQuestion(reply, history, userMessage) {
  if (!reply) return reply;
  const userText = String(userMessage || '');
  const userQ =
    /\?/.test(userText) ||
    /(что|как|где|когда|почему|зачем|кто|какой|какая|какие|whom|what|why|how|where)\b/i.test(userText);

  const recent = (Array.isArray(history) ? history : [])
    .filter((h) => h && h.role === 'assistant')
    .slice(-3)
    .map((h) => String(h.content || ''));
  const recentHadQ = recent.filter((t) => /\?/.test(t)).length >= 1;

  let text = String(reply).trim();

  // Job-ask эталон: «слышал о таком?» — не срезать
  try {
    const jobFlip = require('./jobFlipAsk');
    if (jobFlip.isJobOccupationAsk(userText) && jobFlip.HEARD_RE.test(text)) {
      return text;
    }
  } catch (_) {
    /* optional */
  }

  const mirrorTail =
    /\s*[.,!]?\s*(?:а\s+)?ты\s+(?:откуда|где|чем\s+занима|кем\s+работа|как\s+там|что\s+делаешь|из\s+какого)[^?\n]*\?\s*$/i;
  const softMirror =
    /\s*[.,!]?\s*(?:а\s+ты\??|а\s+у\s+тебя\??|and\s+you\??|what\s+about\s+you\??)\s*$/i;

  // Анти-зеркало: он только что «а ты?» — не зеркалим обратно.
  const anti = humanExtra.stripAntiMirror(text, userMessage);
  if (anti !== text) return anti;

  if (mirrorTail.test(text) || softMirror.test(text)) {
    const before = text;
    text = text.replace(mirrorTail, '').replace(softMirror, '').trim();
    if (text.length >= 8) return text;
    return before;
  }

  // Только что задала вопрос — на его ответ НЕ добивать ещё одним (допрос).
  const lastAssistantHadQ = recent.length > 0 && /\?/.test(recent[recent.length - 1]);
  if (lastAssistantHadQ) {
    const strippedHard = dropTrailingQuestion(text);
    if (strippedHard.length >= 8) return strippedHard;
    if (strippedHard.length >= 3) return strippedHard;
    return text;
  }

  // Взаимность: если давно молчала вопросом — оставляем хвостовой «?».
  // Но не если он сам только что зеркалил «а ты?».
  try {
    const soft = require('./softHumanLite');
    const userMirrored = /(?:^|\n)\s*(?:а\s+)?(?:ты|у\s+тебя)\s*(?:\?|$)/i.test(userText);
    if (
      !userMirrored &&
      soft.shouldKeepTrailingQuestion(history, userMessage) &&
      /\?/.test(text)
    ) {
      return text;
    }
  } catch (_) {
    /* optional */
  }

  if (!recentHadQ && Math.random() < 0.28) return reply;

  const stripped = dropTrailingQuestion(text);

  if (stripped.length >= 8) return stripped;
  if (stripped.length >= 3) return stripped;
  return text;
}

/**
 * Не в каждом сообщении «)» — иначе выглядит как шаблон.
 */
function varyTrailingSmile(reply, history) {
  if (!reply) return reply;
  let text = String(reply).trim();
  if (!/\)+\s*$/.test(text)) return text;

  const recent = (Array.isArray(history) ? history : [])
    .filter((h) => h && h.role === 'assistant')
    .slice(-3)
    .map((h) => String(h.content || '').trim());
  const recentParens = recent.filter((t) => /\)+\s*$/.test(t)).length;

  if (recentParens >= 2 && Math.random() < 0.7) {
    text = text.replace(/\)+\s*$/, '').trim();
    return text.length >= 2 ? text : reply;
  }
  if (recentParens >= 1 && Math.random() < 0.4) {
    text = text.replace(/\)+\s*$/, '').trim();
    return text.length >= 2 ? text : reply;
  }
  if (/\)\s*$/.test(text) && !/\)\)\s*$/.test(text) && Math.random() < 0.12) {
    return `${text})`;
  }
  return text;
}

/** Жёсткий потолок длины на случай, если модель всё же размазала текст. */
function clipOverlongReply(reply, maxLines = 1) {
  if (!reply) return reply;
  let text = String(reply).trim();
  // Сохраняем токены медиа/реакций
  const tokens = [];
  text = text.replace(/<<[^>\n]+>>/g, (m) => {
    tokens.push(m);
    return `\u0000TOK${tokens.length - 1}\u0000`;
  });
  const clipLine = (line) => {
    const bare = line.replace(/\u0000TOK\d+\u0000/g, '');
    // Эссе из 3+ клауз через запятую — оставляем первую мысль.
    const clauses = bare.split(/,\s+/).filter(Boolean);
    if (clauses.length >= 3 && bare.length > 90) {
      const first = clauses[0].trim().replace(/[,:;]+$/, '');
      if (first.length >= 12) return first;
    }
    if (bare.length <= 110) return line;
    const cut = line.split(/(?<=[).!?])\s+/).filter(Boolean);
    if (cut.length > 1) return cut[0];
    return line.slice(0, 110).replace(/\s+\S*$/, '').trim();
  };
  // Несколько вопросов — по строке на ответ; иначе только первая строка (не список).
  // Первая строка — голая реакция («О, круто)») — вторую не режем, в ней обычно суть.
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const firstBare = (lines[0] || '').replace(/\u0000TOK\d+\u0000/g, '').trim();
  const shortLead = lines.length > maxLines && firstBare.length <= 25 && firstBare.split(/\s+/).length <= 4;
  text = lines.slice(0, Math.max(1, maxLines) + (shortLead ? 1 : 0)).map(clipLine).join('\n');
  text = text.replace(/\u0000TOK(\d+)\u0000/g, (_, i) => tokens[Number(i)] || '');
  return text.trim();
}

/** Мягкие смайлы, которые можно оставить в тексте (редко, максимум один). */
const SOFT_INLINE_SMILE_RE =
  /(?:☺️|😊|🙂|😌|🥰|💕|😘|😅|🙈|✨|❤️|❤)/u;

/**
 * Анти-детект стиль: убирает восклицательные знаки и точки в конце сообщения
 * (живая переписка в мессенджере обычно без них — точка в конце фразы часто
 * читается как «сухо/раздражённо», а обилие «!» типично для ИИ-генерации).
 * Эмодзи: россыпь режем, один мягкий смайл в конце можно оставить.
 * Применяется всегда, независимо от настроения/времени суток/промпта.
 */
function applyAntiDetectStyle(text) {
  if (!text) return text;
  // Токены <<REACT:😂>> / <<LAUGH>> / <<PHOTO>> не трогаем — эмодзи внутри них нужны.
  const tokens = [];
  let result = String(text).replace(/<<[^>\n]+>>/g, (m) => {
    tokens.push(m);
    return `\u0000TOK${tokens.length - 1}\u0000`;
  });
  // «Приветик! Рада» → «Приветик, рада», а не склейка «Приветик Рада».
  result = result
    .replace(/\?!+/g, '?')
    .replace(/!+([ \t]+)([A-Za-zА-Яа-яЁё])/g, (_, sp, ch) => `,${sp}${ch.toLowerCase()}`)
    .replace(/!+/g, '');
  // Длинное тире (—) и среднее (–) — типичный след ИИ; в переписке обычно дефис или запятая.
  result = result
    .replace(/\u2014/g, '-') // —
    .replace(/\u2013/g, '-') // –
    .replace(/\u2212/g, '-') // minus sign
    .replace(/\s+-\s+/g, ' - ')
    .replace(/-{2,}/g, '-');
  // Турецкие ı/İ иногда проскакивают в «английском» — чиним в латиницу.
  result = result.replace(/\u0131/g, 'i').replace(/\u0130/g, 'I');
  try {
    // «with you 😊 It's nice» / «Приветик 😊 Рада» — эмодзи был разделителем предложений.
    result = result.replace(
      /[ \t]*(?:\p{Extended_Pictographic}[\uFE0F\u200D]*)+[ \t]+([A-ZА-ЯЁ])([A-Za-z']*)/gu,
      (_, ch, rest) => {
        if (/[А-ЯЁ]/.test(ch)) return `) ${ch}${rest}`;
        const keepCap = ch === 'I' && (rest === '' || rest.startsWith("'"));
        return `, ${keepCap ? ch : ch.toLowerCase()}${rest}`;
      },
    );
    // Редкий мягкий смайл в хвосте оставляем; остальное (и дубли) срезаем.
    let keptSmile = null;
    const tailSmile = result.match(
      /\s*((?:☺️|😊|🙂|😌|🥰|💕|😘|😅|🙈|✨|❤️|❤)+)\s*$/u,
    );
    if (tailSmile) {
      const one = tailSmile[1].match(SOFT_INLINE_SMILE_RE);
      keptSmile = one ? one[0] : null;
      result = result.slice(0, tailSmile.index).trimEnd();
    }
    result = result.replace(/\p{Extended_Pictographic}/gu, '');
    result = result.replace(/[\uFE0F\u200D]/g, '');
    if (keptSmile) result = `${result} ${keptSmile}`.trim();
  } catch (_) {
    result = result.replace(/[\uFE0F\u200D]/g, '');
  }
  result = result.replace(/[ \t]{2,}/g, ' ').trim();
  result = result.trimEnd();
  while (result.endsWith('.') && !result.endsWith('..')) {
    result = result.slice(0, -1).trimEnd();
  }
  result = result.replace(/\u0000TOK(\d+)\u0000/g, (_, i) => tokens[Number(i)] || '');
  return result;
}

/** Magic → расширение для Whisper (0mk): video.mp4 на webm/ogg ломает decode. */
function detectAudioFilename(buffer, hint = 'voice.ogg') {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return hint;
  if (buffer[0] === 0x4f && buffer[1] === 0x67 && buffer[2] === 0x67 && buffer[3] === 0x53) {
    return 'voice.ogg';
  }
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return 'voice.webm';
  }
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x41 &&
    buffer[10] === 0x56 &&
    buffer[11] === 0x45
  ) {
    return 'voice.wav';
  }
  if (buffer[4] === 0x66 && buffer[5] === 0x74 && buffer[6] === 0x79 && buffer[7] === 0x70) {
    return 'voice.mp4';
  }
  if (buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) return 'voice.mp3';
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return 'voice.mp3';
  return hint || 'voice.ogg';
}

let _transcribeErrAt = 0;
let _transcribeErrN = 0;

/**
 * Расшифровывает голосовое сообщение в текст через OpenAI Whisper.
 *
 * @param {Buffer} buffer - аудио (обычно ogg/opus из Telegram)
 * @param {string} filename - имя файла с расширением (напр. "voice.ogg")
 * @returns {Promise<string>} распознанный текст (или пустая строка)
 */
async function transcribeAudio(buffer, filename = 'voice.ogg') {
  try {
    if (!Buffer.isBuffer(buffer) || buffer.length < 200) return '';
    const client = getMediaClient();
    if (!client) return '';
    const name = detectAudioFilename(buffer, filename);
    const file = await toFile(buffer, name);
    const result = await client.audio.transcriptions.create({
      file,
      model: 'whisper-1',
      // Без language — Whisper сам определяет ru/en.
    });
    return (result.text || '').trim();
  } catch (err) {
    _transcribeErrN += 1;
    const now = Date.now();
    if (now - _transcribeErrAt > 60_000) {
      console.error(
        'Ошибка транскрипции голосового:',
        err && err.message,
        _transcribeErrN > 1 ? `(x${_transcribeErrN} /60s)` : '',
      );
      _transcribeErrAt = now;
      _transcribeErrN = 0;
    }
    return '';
  }
}

/**
 * Описывает содержимое фотографии/стикера через GPT-4o (vision).
 * Описание всегда на русском — служебный текст для модели, не речь собеседника.
 * Язык ответа бота выбирается отдельно по истории диалога.
 */
/** MIME для vision: только то, что принимает OpenAI. tgs/webm/etc → null. */
function detectVisionImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return 'image/png';
  }
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) return 'image/gif';
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

async function describeImage(buffer, caption = '') {
  try {
    const mime = detectVisionImageMime(buffer);
    if (!mime) {
      // Анимированные стикеры (.tgs), video-sticker и пр. — не jpeg/png/gif/webp.
      // Не долбим API 400-ками; достаточно подписи/эмодзи.
      if (caption) return `стикер ${caption}`.trim();
      return '';
    }
    const base64 = buffer.toString('base64');

    const client = getMediaClient();
    if (!client) {
      console.error('Ошибка распознавания фото: OpenAI mediaClient is null');
      return caption ? `стикер ${caption}`.trim() : '';
    }
    const completion = await client.chat.completions.create({
      model: 'gpt-4o-mini',
      max_tokens: 200,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text:
                'Опиши коротко и по делу, что изображено на этом фото или стикере ' +
                '(на русском). Если есть люди — опиши их и обстановку. ' +
                'ОБЯЗАТЕЛЬНО прочитай и процитируй любой текст на картинке ' +
                '(например «ЗДРАСТИ», «привет», надписи на одежде) — это важно.' +
                (caption ? ` Подпись/эмодзи: "${caption}".` : ''),
            },
            {
              type: 'image_url',
              image_url: { url: `data:${mime};base64,${base64}` },
            },
          ],
        },
      ],
    });
    return completion.choices[0]?.message?.content?.trim() || '';
  } catch (err) {
    const msg = String(err.message || err);
    if (/unsupported image|invalid_image|invalid image/i.test(msg)) {
      console.warn('Vision: формат не поддержан, пропускаю.', caption ? `caption=${caption}` : '');
    } else {
      console.error('Ошибка распознавания фото:', msg);
    }
    return caption ? `стикер ${caption}`.trim() : '';
  }
}

/**
 * Сверка входящего фото с 1–3 аватарками профиля: тот же кадр / та же девушка.
 * Ответ строго YES/NO — для постфильтра «это я» vs «это не я».
 */
async function samePersonAsProfilePhotos(incomingBuffer, profileBuffers = []) {
  const profiles = (profileBuffers || []).filter((b) => b && b.length).slice(0, 3);
  if (!incomingBuffer?.length || !profiles.length) return false;
  const inMime = detectVisionImageMime(incomingBuffer);
  if (!inMime) return false;
  const content = [
    {
      type: 'text',
      text:
        'Первое фото — прислал собеседник. Дальше — аватарки девушки из Telegram-профиля. ' +
        'Ответь ОДНИМ словом YES если это тот же кадр/та же девушка (её аватарка или то же лицо), ' +
        'иначе NO. Без пояснений.',
    },
    {
      type: 'image_url',
      image_url: { url: `data:${inMime};base64,${incomingBuffer.toString('base64')}` },
    },
  ];
  for (const buf of profiles) {
    const mime = detectVisionImageMime(buf) || 'image/jpeg';
    content.push({
      type: 'image_url',
      image_url: { url: `data:${mime};base64,${buf.toString('base64')}` },
    });
  }
  try {
    const client = getMediaClient();
    if (!client) return false;
    const completion = await client.chat.completions.create({
      model: 'gpt-4o-mini',
      max_tokens: 8,
      messages: [{ role: 'user', content }],
    });
    const ans = String(completion.choices[0]?.message?.content || '')
      .trim()
      .toUpperCase();
    return /\bYES\b/.test(ans) && !/\bNO\b/.test(ans.replace(/YES/g, ''));
  } catch (err) {
    console.warn('Vision avatar compare fail:', err?.message || err);
    return false;
  }
}

/**
 * Короткое описание СВОЕГО фото/видео/кружка (который отправила ты) —
 * чтобы на «куда идёшь?» / «где это?» отвечать по содержимому.
 */
async function describeOwnMedia(frames, kindLabel, transcript = '') {
  const images = (frames || []).filter((f) => f && f.length).slice(0, 2);
  if (!images.length) return '';
  try {
    const client = getMediaClient();
    if (!client) return '';
    const completion = await client.chat.completions.create({
      model: 'gpt-4o-mini',
      max_tokens: 70,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text:
                `Это кадры из твоего ${kindLabel}, который ты (девушка) отправила парню в переписке. ` +
                'Одной короткой фразой до 15 слов, от первого лица, опиши где ты и что делаешь: ' +
                '«иду вечером по улице, в куртке», «сижу дома на кровати в худи», «еду в машине». ' +
                'Без оценок и без слов «на кадре/на видео».' +
                (transcript ? ` На видео звучит: «${transcript.slice(0, 200)}».` : ''),
            },
            ...images.map((buf) => ({
              type: 'image_url',
              image_url: { url: `data:image/jpeg;base64,${buf.toString('base64')}` },
            })),
          ],
        },
      ],
    });
    return (completion.choices[0]?.message?.content || '')
      .replace(/[{}\[\]\n]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);
  } catch (err) {
    console.error('Ошибка описания своего медиа:', err.message);
    return '';
  }
}

/**
 * Свет на своём медиа: 'day' — улица/окно при дневном свете, 'dark' — вечер/ночь,
 * 'indoor' — помещение без дневного света. '' если не удалось.
 */
async function classifyOwnMediaLight(frames) {
  const images = (frames || []).filter((f) => f && f.length).slice(0, 1);
  if (!images.length) return '';
  try {
    const client = getMediaClient();
    if (!client) return '';
    const completion = await client.chat.completions.create({
      model: 'gpt-4o-mini',
      max_tokens: 5,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text:
                'Кадр из видео/фото. Ответь ОДНИМ словом: ' +
                'ДЕНЬ — видно дневной свет (улица днём, светлое небо, солнце, светлое окно); ' +
                'ТЕМНО — вечер или ночь, темно, фонари, тёмное окно; ' +
                'ПОМЕЩЕНИЕ — в помещении при лампе, дневного света не видно.',
            },
            {
              type: 'image_url',
              image_url: { url: `data:image/jpeg;base64,${images[0].toString('base64')}`, detail: 'low' },
            },
          ],
        },
      ],
    });
    const answer = String(completion.choices[0]?.message?.content || '').toUpperCase();
    if (answer.includes('ДЕН')) return 'day';
    if (answer.includes('ТЕМН')) return 'dark';
    if (answer.includes('ПОМЕЩ')) return 'indoor';
    return '';
  } catch (err) {
    // 429 отдаём наверх: фоновая разметка должна встать на паузу, а не долбить лимит ответов.
    if (err?.status === 429) throw err;
    console.error('Ошибка определения света на медиа:', err.message);
    return '';
  }
}


/** Shim for telegramClient (added for day-test rollback compatibility). */
function heJustGreeted(userMessage) {
  const msg = String(userMessage || '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .trim();
  if (!msg) return false;
  return /^(?:привет|приветик|прив|здаров|здарова|здравствуй|хай|хей|йо|салют|hi|hello|hey)\b/i.test(msg)
    && msg.split(/\s+/).length <= 6;
}

Object.assign(module.exports, {
  firstSocks5FromEnv,
  isOpenAiClientReady,
  openAiProxyPoolLen,
  heJustGreeted,
  generateReply,
  describeOwnMedia,
  classifyOwnMediaLight,
  extractUserQuestions,
  transcribeAudio,
  detectAudioFilename,
  describeImage,
  samePersonAsProfilePhotos,
  detectReplyLanguage,
  isRussianConversation,
  fixSwappedCurrentCity,
  fixUnpackBeforeArrive,
  fixFalseHisCityMirror,
  extractAskedCityAboutHer,
  fixBrokenChatFragments,
  fixModelTypos,
  fixFemaleSelfForms,
  softBlockNftOnBareQuestion,
  isBrokenChatLine,
  applyAntiDetectStyle,
  detectVisionImageMime,
  stripMeetAgreement,
  clipOverlongReply,
});
