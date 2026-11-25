#!/bin/bash
set -euo pipefail
SRC=${1:-/tmp/0t41}
BASE=/root/opt/tgbot/tg-miniapp-loverussian
cd "$BASE"
cp -f "$SRC/aiResponder.js" backend/services/aiResponder.js
cp -f "$SRC/personaFacts.js" backend/services/personaFacts.js
cp -f "$SRC/updates.js" frontend/updates.js
cp -f "$SRC/index.html" frontend/index.html
[ -f "$SRC/ops_updates.js" ] && [ -d ops-console/app ] && cp -f "$SRC/ops_updates.js" ops-console/app/updates.js
cp -f "$SRC/_smoke_0t41.js" backend/scripts/_smoke_0t41.js
cp -f "$SRC/CHANGELOG_TG.md" CHANGELOG_TG.md
# pin fallback base if missing
python3 - <<'PY'
from pathlib import Path
p = Path('backend/.env')
t = p.read_text(encoding='utf-8', errors='ignore')
if 'OPENAI_FALLBACK_BASE_URL=' not in t:
    t = t.rstrip() + '\nOPENAI_FALLBACK_BASE_URL=https://api.openai.com/v1\n'
    p.write_text(t, encoding='utf-8')
    print('ADDED_FALLBACK_BASE')
else:
    print('FALLBACK_BASE_EXISTS')
PY
grep -q 'groundCrazyDistance' backend/services/personaFacts.js
grep -q 'resolveMediaApiKey' backend/services/aiResponder.js
grep -q '## 0t41\.' CHANGELOG_TG.md
grep -q 'updates.js?v=548' frontend/index.html
( export OPENAI_API_KEY=sk-test AUDIT_SMOKE=1; node backend/scripts/_smoke_0t41.js )
set -a
source <(python3 - <<'PY'
import re
from pathlib import Path
text = Path('backend/.env').read_text(encoding='utf-8', errors='ignore')
keys = ['OPENAI_API_KEY','OPENAI_BASE_URL','OPENAI_MODEL','OPENAI_MODEL_LIGHT','OPENAI_MODEL_COMPLEX','OPENAI_MODEL_FALLBACK','OPENAI_FALLBACK_KEY','OPENAI_FALLBACK_BASE_URL','PROXY_LIST','OPENAI_PROXY_LIST','CORS_ORIGIN']
for key in keys:
    m = re.search(rf'^{re.escape(key)}=(.*)$', text, re.M)
    if m:
        val = m.group(1).strip().replace("'", "'\\''")
        print(f"export {key}='{val}'")
PY
)
set +a
unset AUDIT_SMOKE || true
case "${OPENAI_API_KEY:-}" in ''|sk-deploy*|sk-audit*|sk-test*) echo REFUSE_OPENAI_FAKE; exit 1;; esac
case "${OPENAI_FALLBACK_KEY:-}" in ''|sk-deploy*|sk-audit*|sk-test*) echo REFUSE_FALLBACK_MISSING; exit 1;; esac
n=$(python3 - <<'PY'
import os
print(len([x for x in os.environ.get('PROXY_LIST','').split(';') if x.strip()]))
PY
)
echo "PROXY_LEN=$n"
[ "$n" -ge 5 ] || exit 1
pm2 restart tgbot --update-env
pm2 save
sleep 12
bash backend/scripts/_deploy_guard.sh
echo DEPLOY_0t41_OK
