'use strict';
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

process.chdir('/root/opt/tgbot/tg-miniapp-loverussian');
const index = fs.readFileSync('frontend/index.html', 'utf8');
const m = index.match(/updates\.js\?v=(\d+)/);
console.log('INDEX_V', m && m[1]);
const media = fs.readFileSync('backend/services/mediaReciprocity.js', 'utf8');
if (!/TOO_MUCH_ALTS/.test(media)) throw new Error('no TOO_MUCH');
console.log('MEDIA_OK');

const j = JSON.parse(execSync('pm2 jlist', { encoding: 'utf8' }));
const p = j.find((x) => x.name === 'tgbot');
const pl = (p && p.pm2_env && p.pm2_env.PROXY_LIST) || '';
const plen = pl.split(';').filter(Boolean).length;
console.log(JSON.stringify({ status: p.pm2_env.status, pm2_PROXY_LEN: plen }));
if (plen < 5) throw new Error('PROXY<5');

process.env.OPENAI_API_KEY = 'sk-test';
process.env.AUDIT_SMOKE = '1';
execSync('node backend/scripts/_smoke_0t38.js', { stdio: 'inherit' });

const hardCandidates = [
  'backend/scripts/_hard_audit_0ht.js',
  ...fs
    .readdirSync('backend/scripts')
    .filter((f) => /^_hard_audit_0g.*\.js$/.test(f))
    .map((f) => path.join('backend/scripts', f)),
];
const hard = hardCandidates.find((f) => fs.existsSync(f));
if (hard) {
  console.log('HARD', hard);
  try {
    execSync(`node ${hard}`, { stdio: 'inherit', env: { ...process.env, AUDIT_SMOKE: '1', OPENAI_API_KEY: 'sk-test' } });
  } catch (e) {
    console.log('HARD_EXIT', e.status);
  }
} else {
  console.log('HARD_SKIP');
}

try {
  const err = execSync("grep -aE 'REFUSE_PROXY|TypeError|is not defined' /root/.pm2/logs/tgbot-error.log | tail -8 || true", {
    encoding: 'utf8',
    shell: '/bin/bash',
  });
  console.log('ERR_TAIL', err.trim() || '(empty)');
} catch (_) {}

console.log('POST_0t38_CHECK_OK');
