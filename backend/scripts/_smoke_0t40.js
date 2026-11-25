'use strict';
process.env.AUDIT_SMOKE = '1';
const path = require('path');

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const hh = require(path.join(__dirname, '../services/humanHardening'));
const gates = require(path.join(__dirname, '../services/softHumanGates'));

const ask = 'Чем еще увлекаешься? Занимаешься?';
const out = hh.expandBareStubOnQuestion('короче ок)', ask);
assert(!/короче\s+ок/i.test(out), `expand=${out}`);
assert(/кино|сериал|гулять|книг/i.test(out), `hobby=${out}`);

const again = hh.expandBareStubOnQuestion('короче ок)', 'А по длиннее? А то я люблю потупить');
assert(!/короче\s+ок/i.test(again), `longer=${again}`);
assert(/кино|сериал|гулять|книг/i.test(again), `longer hobby=${again}`);

const dead = gates.fixDeadFillerReply('короче ок)', ask);
assert(!/короче\s+ок/i.test(dead), `dead=${dead}`);
assert(/кино|сериал|гулять|книг/i.test(dead), `dead hobby=${dead}`);

const hardened = hh.applyHardeningPostfilters('короче ок)', [], ask);
assert(!/короче\s+ок/i.test(hardened), `hard=${hardened}`);

assert(!hh.PHRASE_ALTS || !hh.PHRASE_ALTS.includes('короче ок)'), 'phrase alts');
const src = require('fs').readFileSync(
  path.join(__dirname, '../services/humanHardening.js'),
  'utf8',
);
assert(!/['"]короче ок\)['"]/.test(src), 'no короче ок in phrase alts src');

console.log('SMOKE_0t40_OK');
