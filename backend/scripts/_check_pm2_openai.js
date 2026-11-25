'use strict';
const { execSync } = require('child_process');
const j = JSON.parse(execSync('pm2 jlist', { encoding: 'utf8' }));
const p = j.find((x) => x.name === 'tgbot');
const e = (p && p.pm2_env) || {};
function pref(k) {
  const v = String(e[k] || '');
  if (!v) return 'MISSING';
  return v.slice(0, 12) + '…';
}
console.log({
  OPENAI_API_KEY: pref('OPENAI_API_KEY'),
  OPENAI_FALLBACK_KEY: pref('OPENAI_FALLBACK_KEY'),
  OPENAI_BASE_URL: e.OPENAI_BASE_URL || 'MISSING',
  OPENAI_FALLBACK_BASE_URL: e.OPENAI_FALLBACK_BASE_URL || 'MISSING',
});
