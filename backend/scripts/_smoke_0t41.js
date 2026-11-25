'use strict';
process.env.AUDIT_SMOKE = '1';
const path = require('path');
const fs = require('fs');

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const pf = require(path.join(__dirname, '../services/personaFacts'));
const prompt = 'Живёшь в Липецке, переезжаешь в Гродно. Сборы.';

const km = pf.groundReply('ну тысяч 10 где-то) далеко)', 'А в километрах?', [], prompt);
assert(!/тыс|10000|10\.000/i.test(km) || /хз|не шарю|далеко/i.test(km), `km=${km}`);
assert(!/1600/i.test(km), `km no speed ${km}`);

const spd = pf.groundCrazyDistance('ну где-то 1600 км в час)', 'С какой скоростью?', {});
assert(!/1600/i.test(spd), `spd=${spd}`);

const mir = pf.groundFamilyMirror(
  'ну да, папа тоже мордвин)',
  'ну да, папа мордвин) а ты?',
);
assert(!/тоже\s+мордвин|мой\s+папа\s+тоже/i.test(mir), `mir=${mir}`);

const ai = fs.readFileSync(path.join(__dirname, '../services/aiResponder.js'), 'utf8');
assert(/resolveMediaApiKey/.test(ai), 'media resolve');
assert(/OPENAI_API_KEY→api\.openai\.com|pinBase/.test(ai), 'media pin');

console.log('SMOKE_0t41_OK');
