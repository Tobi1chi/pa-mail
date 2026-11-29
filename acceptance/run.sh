export PA_MAIL_DIR=${PA_MAIL_DIR:-$HOME/Workspace/AI/pa-mail}
cd "$(dirname "$0")"
for f in ${@:-recv send owner cli}; do node --test --test-force-exit --test-reporter=spec $f.test.mjs > $f.log 2>&1 & done; wait
for f in ${@:-recv send owner cli}; do echo "== $f"; grep -E "^✖|^ℹ (pass|fail|cancelled)" $f.log | sort -u; done
