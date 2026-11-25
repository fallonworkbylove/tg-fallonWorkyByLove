'use strict';
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

process.chdir('/root/opt/tgbot/tg-miniapp-loverussian');

const envPath = path.join('backend', '.env');
let envText = fs.readFileSync(envPath, 'utf8');
if (!/^OPENAI_FALLBACK_BASE_URL=/m.test(envText)) {
  envText = envText.replace(/\s*$/, '\n') + 'OPENAI_FALLBACK_BASE_URL=https://api.openai.com/v1\n';
  fs.writeFileSync(envPath, envText);
  console.log('ADDED_FALLBACK_BASE');
}

const keys = [
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'OPENAI_MODEL_LIGHT',
  'OPENAI_MODEL_COMPLEX',
  'OPENAI_MODEL_FALLBACK',
  'OPENAI_FALLBACK_KEY',
  'OPENAI_FALLBACK_BASE_URL',
  'PROXY_LIST',
  'OPENAI_PROXY_LIST',
  'CORS_ORIGIN',
];
for (const key of keys) {
  const m = envText.match(new RegExp(`^${key}=(.*)$`, 'm'));
  if (m) process.env[key] = m[1].trim();
}
delete process.env.AUDIT_SMOKE;

const api = process.env.OPENAI_API_KEY || '';
const fb = process.env.OPENAI_FALLBACK_KEY || '';
if (!api || /^sk-(deploy|audit|test)/.test(api)) {
  console.error('REFUSE_OPENAI_FAKE');
  process.exit(1);
}
if (!fb) {
  console.error('REFUSE_FALLBACK_MISSING');
  process.exit(1);
}
const plen = (process.env.PROXY_LIST || '').split(';').filter(Boolean).length;
console.log('PROXY_LEN=' + plen);
console.log('FALLBACK_PREF=' + fb.slice(0, 8));
console.log('FALLBACK_BASE=' + (process.env.OPENAI_FALLBACK_BASE_URL || ''));
if (plen < 5) process.exit(1);

process.env.OPENAI_API_KEY = 'sk-test';
process.env.AUDIT_SMOKE = '1';
execSync('node backend/scripts/_smoke_0t41.js', { stdio: 'inherit' });
delete process.env.AUDIT_SMOKE;
process.env.OPENAI_API_KEY = api;

execSync('pm2 restart tgbot --update-env', { stdio: 'inherit', env: process.env });
execSync('pm2 save', { stdio: 'inherit' });
execSync('sleep 12', { stdio: 'inherit' });
execSync('bash backend/scripts/_deploy_guard.sh', { stdio: 'inherit' });
execSync('node /tmp/_check_pm2_openai.js', { stdio: 'inherit' });
console.log('DEPLOY_0t41_OK');
