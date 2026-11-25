/**
 * 0t5 / 0t38 / 0t39: взаимный обмен медиа.
 * Первая просьба фото/кружок → «хорошо скину, но сначала ты».
 * Повтор / «есть ещё фото» без его медиа → «а не много)» (не «могу держи»).
 * Пока он не скинул — мы не шлём. Давит/агрессит → отказ «не собачка».
 */

const db = require('../db');

const PEER_MEDIA_MARK_RE =
  /\[(?:фото|кружок|видео)\s+от\s+собеседника\]/i;

const ASK_MEDIA_RE =
  /(?:скинь|запиши|пришли|кинь|хочу|можешь|дай|давай|ждёте?|жду).{0,48}(?:круж|видеосообщ|видео|видос|фот|селфи)|(?:кружок|видеосообщение|селфи|фотк\w*|фото).{0,24}(?:скинь|запиши|пришли|кинь|можешь|хочу|давай)|(?:ну\s+)?давай\s+(?:уже\s+)?(?:фот|фото|круж|селфи)|(?:есть|имеется)\s+(?:ещ[её]\s+)?(?:фотк\w*|фото|круж|селфи)|ещ[её]\s+(?:одн\w*\s+)?(?:фотк\w*|фото|круж|селфи)|(?:можно|можешь)\s+(?:ещ[её]\s+)?(?:фотк\w*|фото|круж|селфи)|(?:фотк\w*|фото)\s+(?:ещ[её]|можно|есть)|ещ[её]\s+(?:есть\s+)?(?:фотк\w*|фото)/i;

const AGGRESSIVE_RE =
  /(?:^|\s)(?:сука|блять|бля|нахуй|пошёл|пошел|иди\s+нахуй|ебан|тупая|дур[ае]|собак|приказ|быстро\s+(?:скинь|кинь)|(?:скинь|кинь|запиши)\s+уже|щас\s+же|немедленно|давай\s+уже|давай\s+быстрее|ну\s+же\s+(?:скинь|кинь)|хватит\s+(?: circ| circ)|не\s+выёб|не\s+выеб|выёбыв|выебыв|долго\s+(?:ждать|скидыва)|сколько\s+можно)/i;

const YOU_FIRST_ALTS = [
  'хорошо скину, но сначала ты)',
  'ок кину — только ты первый)',
  'давай, но сперва ты скинь)',
  'могу, но сначала ты)',
  'ладно, кину после тебя — сначала ты)',
  // 0t34
  'хех ну сначала ты, потом я)',
  'давай обмен — ты первый)',
];

const REFUSE_ALTS = [
  'ну тогда и я не скину, я же не собачка чтобы приказы выполнять)',
  'ну тогда и я не буду — я не на посылках)',
  'раз так — сама тоже не кину, я не собачка)',
  'окей, тогда и я ничего не кину. я не по команде)',
  'не, так не работает — я не по приказу)',
];

/** 0t38: уже сказали «сначала ты», он снова просит без своего файла. */
const TOO_MUCH_ALTS = [
  'а не много)',
  'хех а не много ты хочешь)',
  'ну капец, а не много?)',
  'ты много хочешь — сначала своё кинь)',
  'уже сказала: сначала ты, а не много)',
  'неа, сначала ты — а не много)',
];

const HOLD_HINT =
  'МЕДИА-ОБМЕН: он просит фото/кружок. Пока он сам не скинул — НЕ шли медиа и НЕ пиши «щас кину» без условия. ' +
  'Скажи коротко в духе «хорошо скину, но сначала ты)». Без лекции.';

const TOO_MUCH_HINT =
  'МЕДИА-ОБМЕН: ты УЖЕ просила «сначала ты», он снова просит и сам ещё не скинул. ' +
  'Ответь коротко «а не много)» / «ты много хочешь)». НЕ повторяй «сначала ты». Медиа НЕ шли.';

const REFUSE_HINT =
  'МЕДИА-ОБМЕН: он давит/агрессит. Откажись: «ну тогда и я не скину, я же не собачка…». Медиа НЕ шли.';

let schemaReady = null;

async function ensureSchema() {
  if (schemaReady) return schemaReady;
  schemaReady = (async () => {
    await db.execute(`
      CREATE TABLE IF NOT EXISTS peer_media_barter (
        account_id INT NOT NULL,
        peer_id VARCHAR(64) NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'idle',
        kind VARCHAR(16) NULL,
        updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (account_id, peer_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
  })().catch((err) => {
    schemaReady = null;
    throw err;
  });
  return schemaReady;
}

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function isPeerMediaText(text) {
  return PEER_MEDIA_MARK_RE.test(String(text || ''));
}

function isMediaAsk(text) {
  return ASK_MEDIA_RE.test(String(text || '').replace(/\[[^\]]*\]/g, ' '));
}

function isAggressive(text) {
  const t = String(text || '').replace(/\[[^\]]*\]/g, ' ');
  return AGGRESSIVE_RE.test(t);
}

function detectKind(text) {
  const t = String(text || '');
  if (/(?:круж|видеосообщ|video\s*note)/i.test(t)) return 'circle';
  if (/(?:видео|видос)/i.test(t)) return 'video';
  if (/(?:фот|селфи)/i.test(t)) return 'photo';
  return 'any';
}

async function getStatus(accountId, peerId) {
  try {
    await ensureSchema();
    const [[row]] = await db.execute(
      `SELECT status, kind FROM peer_media_barter
       WHERE account_id = ? AND peer_id = ? LIMIT 1`,
      [accountId, String(peerId)],
    );
    return {
      status: row?.status || 'idle',
      kind: row?.kind || null,
    };
  } catch {
    return { status: 'idle', kind: null };
  }
}

async function setStatus(accountId, peerId, status, kind = null) {
  try {
    await ensureSchema();
    await db.execute(
      `INSERT INTO peer_media_barter (account_id, peer_id, status, kind, updated_at)
       VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON DUPLICATE KEY UPDATE status = VALUES(status),
         kind = COALESCE(VALUES(kind), kind),
         updated_at = CURRENT_TIMESTAMP`,
      [accountId, String(peerId), status, kind],
    );
  } catch (err) {
    console.error('[mediaReciprocity] setStatus:', err.message);
  }
}

/** Он уже кидал медиа в хвосте истории (свежий бартер выполнен). */
function peerMediaInHistory(history, limit = 16) {
  const h = Array.isArray(history) ? history.slice(-limit) : [];
  return h.some((m) => m && m.role === 'user' && isPeerMediaText(m.content));
}

/** Мы уже сказали «сначала ты» в хвосте (fallback если статус в БД idle). */
function botAskedYouFirst(history, limit = 14) {
  const h = Array.isArray(history) ? history.slice(-limit) : [];
  return h.some(
    (m) =>
      m &&
      m.role === 'assistant' &&
      /сначала\s+ты|сперва\s+ты|ты\s+перв|кину\s+после\s+тебя|обмен\s*[—\-–]\s*ты/i.test(
        String(m.content || ''),
      ),
  );
}

function alreadySaidTooMuch(history, limit = 8) {
  const h = Array.isArray(history) ? history.slice(-limit) : [];
  return h.some(
    (m) =>
      m &&
      m.role === 'assistant' &&
      /а\s+не\s+много|много\s+хочешь|не\s+дофига/i.test(String(m.content || '')),
  );
}

/** Мы уже слали ему медиа в хвосте (он просит «ещё» без своего). */
function botSentMediaInHistory(history, limit = 24) {
  const h = Array.isArray(history) ? history.slice(-limit) : [];
  return h.some((m) => {
    if (!m || m.role !== 'assistant') return false;
    const c = String(m.content || '');
    return (
      /\[(?:фото|кружок|видео)(?:\s+[^\]]*)?\]/i.test(c) ||
      /<<(PHOTO|CIRCLE|VIDEO)[^>]*>/i.test(c) ||
      /(?:^|\s)держи\s*[).!]?\s*$/i.test(c.trim()) ||
      /могу\)\s*держи/i.test(c)
    );
  });
}

/** «Есть ещё / ещё фото» — явный запрос ещё одного файла. */
function isMoreMediaAsk(text) {
  const t = String(text || '').replace(/\[[^\]]*\]/g, ' ');
  return /ещ[её].{0,24}(?:фот|фото|круж|селфи)|(?:фот|фото|круж).{0,16}ещ[её]|есть\s+(?:ещ[её]\s+)?(?:фот|фото)/i.test(
    t,
  );
}

/**
 * Решить: слать ли медиа и что сказать.
 * @returns {Promise<{
 *   blockSend: boolean,
 *   forceReply: string|null,
 *   hint: string|null,
 *   status: string,
 *   reason: string|null
 * }>}
 */
async function evaluate(accountId, peerId, { history, userText }) {
  const text = String(userText || '');
  const ask = isMediaAsk(text);
  const aggressive = isAggressive(text);
  const heSentNow = isPeerMediaText(text);
  const heSentRecent = heSentNow || peerMediaInHistory(history, 16);
  const cur = await getStatus(accountId, peerId);
  let status = cur.status;

  // Он скинул медиа → снимаем ожидание, можно отдавать долг.
  if (heSentNow || (heSentRecent && (status === 'waiting_him' || status === 'refused'))) {
    const kind = cur.kind || 'photo';
    await setStatus(accountId, peerId, 'owed_to_him', kind);
    const shouldFulfillNow =
      heSentNow && (status === 'waiting_him' || status === 'refused' || status === 'owed_to_him');
    return {
      blockSend: false,
      forceReply: null,
      hint: shouldFulfillNow
        ? 'МЕДИА-ОБМЕН: он скинул своё — можно коротко «лол ок» / «держи)» и отдать токен медиа (<<PHOTO>>/<<CIRCLE>>).'
        : null,
      status: 'owed_to_him',
      reason: 'peer_sent_media',
      fulfillNow: shouldFulfillNow,
      fulfillKind: shouldFulfillNow ? kind : null,
    };
  }

  // Агрессия пока ждём / при просьбе медиа → отказ.
  if (aggressive && (ask || status === 'waiting_him' || status === 'refused')) {
    await setStatus(accountId, peerId, 'refused', cur.kind || (ask ? detectKind(text) : null));
    return {
      blockSend: true,
      forceReply: pick(REFUSE_ALTS),
      hint: REFUSE_HINT,
      status: 'refused',
      reason: 'aggressive',
      fulfillNow: false,
      fulfillKind: null,
    };
  }

  // Уже отказали — пока сам не скинет, медиа нет.
  if (status === 'refused') {
    if (ask) {
      return {
        blockSend: true,
        forceReply: pick(REFUSE_ALTS),
        hint: REFUSE_HINT,
        status: 'refused',
        reason: 'still_refused',
        fulfillNow: false,
        fulfillKind: null,
      };
    }
    return {
      blockSend: true,
      forceReply: null,
      hint: null,
      status: 'refused',
      reason: 'refused_quiet',
      fulfillNow: false,
      fulfillKind: null,
    };
  }

  const alreadyWaiting =
    status === 'waiting_him' || (!heSentRecent && botAskedYouFirst(history));
  const sheAlreadyGave = !heSentRecent && botSentMediaInHistory(history);
  const wantsMore = ask && (isMoreMediaAsk(text) || sheAlreadyGave || alreadyWaiting);

  // Уже ждали / уже отдали / «ещё фото» без его файла → «а не много».
  if ((alreadyWaiting || sheAlreadyGave) && !heSentRecent) {
    if (status !== 'waiting_him' && ask) {
      await setStatus(accountId, peerId, 'waiting_him', cur.kind || detectKind(text));
    }
    if (ask || wantsMore) {
      return {
        blockSend: true,
        forceReply: pick(TOO_MUCH_ALTS),
        hint: TOO_MUCH_HINT,
        status: 'waiting_him',
        reason: sheAlreadyGave
          ? 'ask_more_after_give'
          : alreadySaidTooMuch(history)
            ? 'ask_again_too_much_repeat'
            : 'ask_again_too_much',
        fulfillNow: false,
        fulfillKind: null,
      };
    }
    if (alreadyWaiting) {
      return {
        blockSend: true,
        forceReply: null,
        hint: HOLD_HINT,
        status: 'waiting_him',
        reason: 'still_waiting',
        fulfillNow: false,
        fulfillKind: null,
      };
    }
  }

  // Первая просьба, своего ещё не было → «сначала ты» (один раз).
  if (ask && !heSentRecent) {
    await setStatus(accountId, peerId, 'waiting_him', detectKind(text));
    return {
      blockSend: true,
      forceReply: pick(YOU_FIRST_ALTS),
      hint: HOLD_HINT,
      status: 'waiting_him',
      reason: 'you_first',
      fulfillNow: false,
      fulfillKind: null,
    };
  }

  // Долг ему — можно слать.
  if (status === 'owed_to_him') {
    return {
      blockSend: false,
      forceReply: null,
      hint: null,
      status: 'owed_to_him',
      reason: 'owed',
      fulfillNow: ask,
      fulfillKind: ask ? detectKind(text) || cur.kind || 'photo' : null,
    };
  }

  return {
    blockSend: false,
    forceReply: null,
    hint: null,
    status: status || 'idle',
    reason: null,
    fulfillNow: false,
    fulfillKind: null,
  };
}

/** После успешной отправки нашего медиа — сброс в idle. */
async function markFulfilled(accountId, peerId) {
  await setStatus(accountId, peerId, 'idle', null);
}

/**
 * Если модель всё же пообещала «щас кину» без условия — заменить на бартер-фразу.
 */
function enforceReply(reply, decision) {
  if (!decision) return reply;
  if (decision.forceReply) return decision.forceReply;
  if (!decision.blockSend) return reply;
  const body = String(reply || '')
    .replace(/^\s*<<[^>\n]+>>\s*/g, '')
    .replace(/<<(?:PHOTO|VIDEO|CIRCLE|VOICE)[^>]*>>/gi, '')
    .trim();
  const wantTooMuch = /ask_again_too_much|ask_more_after_give/i.test(String(decision.reason || ''));
  if (!body) return wantTooMuch ? pick(TOO_MUCH_ALTS) : pick(YOU_FIRST_ALTS);
  if (wantTooMuch) {
    if (/а\s+не\s+много|много\s+хочешь/i.test(body)) return body;
    return pick(TOO_MUCH_ALTS);
  }
  // Уже есть «сначала ты» / «а не много» — ок.
  if (/сначала\s+ты|сперва\s+ты|ты\s+перв|а\s+не\s+много|много\s+хочешь/i.test(body)) return body;
  // Обещает кинуть / «могу держи» без условия — переписать.
  if (
    /(?:скин|кину|пришлю|запишу|щас|сейчас|держи|могу\))\w*/i.test(body) &&
    !/сначала|сперва|после\s+тебя|а\s+не\s+много/i.test(body)
  ) {
    return wantTooMuch ? pick(TOO_MUCH_ALTS) : pick(YOU_FIRST_ALTS);
  }
  return body;
}

module.exports = {
  ensureSchema,
  evaluate,
  markFulfilled,
  enforceReply,
  isPeerMediaText,
  isMediaAsk,
  isAggressive,
  peerMediaInHistory,
  botAskedYouFirst,
  botSentMediaInHistory,
  isMoreMediaAsk,
  YOU_FIRST_ALTS,
  REFUSE_ALTS,
  TOO_MUCH_ALTS,
  ASK_MEDIA_RE,
  AGGRESSIVE_RE,
  PEER_MEDIA_MARK_RE,
};
