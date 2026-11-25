'use strict';
/**
 * Smoke 0t38: бартер «а не много» + anti agree бот/секс + forget false-positive + echo + ask-his-body.
 */
process.env.AUDIT_SMOKE = '1';

const fs = require('fs');
const path = require('path');

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

(async () => {
  const mr = require(path.join(__dirname, '../services/mediaReciprocity'));
  assert(mr.TOO_MUCH_ALTS.some((a) => /а\s+не\s+много/i.test(a)), 'too much alts');
  assert(mr.botAskedYouFirst([{ role: 'assistant', content: 'хорошо скину, но сначала ты)' }]), 'bot asked');

  const first = await mr.evaluate(9, 'p1', {
    history: [],
    userText: 'скинь фото',
  });
  assert(first.reason === 'you_first', `first ask reason=${first.reason}`);
  assert(/сначала\s+ты|ты\s+перв|сперва\s+ты/i.test(first.forceReply || ''), 'first you_first');

  const second = await mr.evaluate(9, 'p1', {
    history: [
      { role: 'user', content: 'скинь фото' },
      { role: 'assistant', content: 'хорошо скину, но сначала ты)' },
    ],
    userText: 'ну давай фото уже',
  });
  assert(mr.isMediaAsk('ну давай фото уже'), 'second is ask');
  assert(/ask_again_too_much/i.test(second.reason || ''), `second reason=${second.reason}`);
  assert(/а\s+не\s+много|много\s+хочешь/i.test(second.forceReply || ''), `second reply=${second.forceReply}`);

  const second2 = await mr.evaluate(9, 'p2', {
    history: [
      { role: 'assistant', content: 'ок кину — только ты первый)' },
    ],
    userText: 'скинь ещё кружок',
  });
  assert(/ask_again_too_much/i.test(second2.reason || ''), `second2 reason=${second2.reason}`);

  const oh = require(path.join(__dirname, '../services/objectionHandler'));
  assert(oh.isSexualPressure('Сосать будешь ?)'), 'sosat pressure');
  const sexOut = oh.softenSexualPressureReply('хм ну да)', 'Сосать будешь ?)');
  assert(!/^хм\s+ну\s+да/i.test(sexOut), `sex soft=${sexOut}`);
  assert(
    /хах\s+ну\s+не|не\s+в\s+настроен|спокойнее|лучше\s+так|ладно\s+тебе|потом\s+как/i.test(sexOut),
    `sex refuse=${sexOut}`,
  );

  const gates = require(path.join(__dirname, '../services/softHumanGates'));
  assert(gates.isBotAccusation('Ты что бот чтоли ?)'), 'bot accuse match');
  const botOut = gates.fixBotAccusationReply('хм ну да)', 'Ты что бот чтоли ?)', []);
  assert(!/ну\s+да/i.test(botOut), `bot soft=${botOut}`);

  const rhythm = require(path.join(__dirname, '../services/humanRhythm'));
  assert(
    !rhythm.detectRecallAsk('А ты что про себя можешь рассказать?)'),
    'no forget on ask her about self',
  );
  assert(
    !rhythm.detectRecallAsk(
      'Что мне про себя рассказать, работаю\nА ты что про себя можешь рассказать?)',
    ),
    'no forget on себя рассказать batch',
  );
  const forgetKeep = rhythm.applyHonestForget(
    'ну я простая)',
    'А ты что про себя можешь рассказать?)',
    [],
  );
  assert(/простая/i.test(forgetKeep), `forget keep=${forgetKeep}`);

  const hh = require(path.join(__dirname, '../services/humanHardening'));
  const echo = hh.applyHardeningPostfilters(
    'ну ты сам такой)',
    [{ role: 'assistant', content: 'ну ты сам такой)' }],
    'Ну ты же у нас умничка',
  );
  assert(!/^ну ты сам такой/i.test(String(echo).trim()), `echo=${echo}`);

  const bodyAsk = hh.applyHardeningPostfilters('Жопу', [], 'лови)');
  assert(!/жоп/i.test(bodyAsk), `bodyAsk=${bodyAsk}`);

  const moreAsk = hh.applyHardeningPostfilters(
    'скинь ещё фотку)',
    [{ role: 'user', content: '[фото от собеседника]: селфи' }],
    'лови)',
  );
  assert(!/скинь|фот/i.test(moreAsk), `moreAsk=${moreAsk}`);

  const pf = require(path.join(__dirname, '../services/personaFacts'));
  const prompt =
    'Живу в Липецке, скоро переезжаю в Гродно. Сейчас сборы, ещё не уехала.';
  const grounded = pf.groundReply(
    'капучино, утро же) а город за окном - мой новый Гродно)',
    'чем занята?',
    [],
    prompt,
  );
  assert(!/мой\s+новый\s+Гродно/i.test(grounded), `grodno=${grounded}`);
  assert(/Липецк|собира|пока|скоро/i.test(grounded), `grodno soft=${grounded}`);

  const mediaSrc = fs.readFileSync(
    path.join(__dirname, '../services/mediaReciprocity.js'),
    'utf8',
  );
  assert(/TOO_MUCH_ALTS/.test(mediaSrc), 'src too much');
  assert(/ask_again_too_much/.test(mediaSrc), 'src reason');

  console.log('SMOKE_0t38_OK');
  process.exit(0);
})().catch((err) => {
  console.error('SMOKE_0t38_FAIL', err && err.message ? err.message : err);
  process.exit(1);
});
