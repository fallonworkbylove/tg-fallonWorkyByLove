'use strict';
process.env.AUDIT_SMOKE = '1';
const path = require('path');

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

(async () => {
  const mr = require(path.join(__dirname, '../services/mediaReciprocity'));
  assert(mr.isMediaAsk('Есть ещё фото ?)'), 'есть ещё фото');
  assert(mr.isMediaAsk('Есть ещё фото ?)\nЕсли можно ?)'), 'есть ещё + можно');
  assert(mr.isMoreMediaAsk('Есть ещё фото ?)'), 'more ask');
  assert(mr.botSentMediaInHistory([{ role: 'assistant', content: 'могу) держи. ну как тебе)' }]), 'bot gave');

  const more = await mr.evaluate(9, 'p39', {
    history: [
      { role: 'assistant', content: '[фото]: селфи' },
      { role: 'assistant', content: 'могу) держи. ну как тебе)' },
    ],
    userText: 'Есть ещё фото ?)\nЕсли можно ?)',
  });
  assert(more.blockSend === true, 'block more');
  assert(/ask_more_after_give|ask_again_too_much/i.test(more.reason || ''), `reason=${more.reason}`);
  assert(/а\s+не\s+много|много\s+хочешь/i.test(more.forceReply || ''), `reply=${more.forceReply}`);

  const held = mr.enforceReply('могу) держи. ну как тебе)', {
    blockSend: true,
    forceReply: null,
    reason: 'ask_more_after_give',
  });
  assert(/а\s+не\s+много|много\s+хочешь/i.test(held), `enforce=${held}`);

  console.log('SMOKE_0t39_OK');
})().catch((e) => {
  console.error('SMOKE_0t39_FAIL', e.message || e);
  process.exit(1);
});
