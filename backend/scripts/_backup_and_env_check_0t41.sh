#!/bin/bash
set -euo pipefail
mkdir -p /root/backups/0t40-pre-0t41
cd /root/opt/tgbot/tg-miniapp-loverussian
cp -a backend/services/mediaReciprocity.js \
  backend/services/humanHardening.js \
  backend/services/softHumanGates.js \
  backend/services/personaFacts.js \
  backend/services/objectionHandler.js \
  backend/services/humanRhythm.js \
  backend/services/lifeTexture.js \
  backend/services/aiResponder.js \
  frontend/updates.js frontend/index.html CHANGELOG_TG.md \
  /root/backups/0t40-pre-0t41/
python3 - <<'PY'
import re
from pathlib import Path
t = Path('backend/.env').read_text(encoding='utf-8', errors='ignore')

def pref(k):
    m = re.search(rf'^{re.escape(k)}=(.*)$', t, re.M)
    if not m:
        return 'MISSING'
    v = m.group(1).strip()
    if not v:
        return 'EMPTY'
    return v[:10] + '… len=' + str(len(v))

for k in ['OPENAI_API_KEY','OPENAI_FALLBACK_KEY','OPENAI_BASE_URL','OPENAI_FALLBACK_BASE_URL']:
    print(k, pref(k))
print('backup_files', len(list(Path('/root/backups/0t40-pre-0t41').iterdir())))
PY
echo BACKUP_OK
