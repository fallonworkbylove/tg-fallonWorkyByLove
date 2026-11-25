#!/bin/bash
set -euo pipefail
cd /root/opt/tgbot/tg-miniapp-loverussian
pkill -f '_finish_0t39|_deploy_0t39' 2>/dev/null || true
grep -q ask_more_after_give backend/services/mediaReciprocity.js
grep -q 'updates.js?v=546' frontend/index.html
set -a
# shellcheck disable=SC1091
source <(python3 - <<'PY'
import re
from pathlib import Path
text = Path('backend/.env').read_text(encoding='utf-8', errors='ignore')
for key in ['OPENAI_API_KEY','OPENAI_BASE_URL','OPENAI_MODEL','OPENAI_MODEL_LIGHT','OPENAI_MODEL_COMPLEX','OPENAI_MODEL_FALLBACK','OPENAI_FALLBACK_KEY','OPENAI_FALLBACK_BASE_URL','PROXY_LIST','OPENAI_PROXY_LIST','CORS_ORIGIN']:
    m = re.search(rf'^{re.escape(key)}=(.*)$', text, re.M)
    if m:
        val = m.group(1).strip().replace("'", "'\\''")
        print(f"export {key}='{val}'")
PY
)
set +a
unset AUDIT_SMOKE || true
case "${OPENAI_API_KEY:-}" in ''|sk-deploy*|sk-audit*|sk-test*) echo REFUSE_OPENAI_FAKE; exit 1;; esac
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
echo DEPLOY_0t39_OK
