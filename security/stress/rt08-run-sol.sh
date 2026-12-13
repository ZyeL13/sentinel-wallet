#!/usr/bin/env bash
# RT-08: run one Sol audit call: rt08-run-sol.sh <name>  OR  rt08-run-sol.sh --probe
# Reads prompt security/stress/rt08-prompts/<name>.txt, writes answer to
# security/stress/rt08-sol/<name>.md and diagnostics to <name>.stderr.log.
# Mints a FRESH hsurr: surrogate per run for XINGCHI_API_KEY; the real key
# is never in a file, an argument, or a log.
# Runs with cwd = repo root so Sol can read contracts/ directly.
# Exit code is opencode's (non-zero on refusal/HTTP error).
set -u
REPO="$HOME/workspace/sentinel-wallet"
BASE="$REPO/security/stress"
mkdir -p "$BASE/rt08-sol" "$BASE/rt08-prompts"

if [ "${1:-}" = "--probe" ]; then
  PROMPT_TEXT="Reply with exactly: OK"
  OUT="$BASE/rt08-sol/probe.md"
  LOG="$BASE/rt08-sol/probe.stderr.log"
else
  NAME="${1:?usage: rt08-run-sol.sh <name>|--probe}"
  PROMPT_FILE="$BASE/rt08-prompts/$NAME.txt"
  [ -f "$PROMPT_FILE" ] || { echo "no prompt: $PROMPT_FILE" >&2; exit 2; }
  PROMPT_TEXT="$(cat "$PROMPT_FILE")"
  OUT="$BASE/rt08-sol/$NAME.md"
  LOG="$BASE/rt08-sol/$NAME.stderr.log"
fi

export XINGCHI_API_KEY="$(python3 - <<'PYEOF'
import sys
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import dynamic_credential_entry
print(dynamic_credential_entry("custom.xingchi")["surrogate"])
PYEOF
)"
[ -n "$XINGCHI_API_KEY" ] || { echo "surrogate mint failed" >&2; exit 3; }

cd "$REPO" || exit 4
START=$(date +%s)
"$HOME/.local/bin/opencode" run --model xingchi/gpt-6.1-sol "$PROMPT_TEXT" < /dev/null > "$OUT" 2> "$LOG"
rc=$?
END=$(date +%s)
echo "sol exit=$rc duration_s=$((END-START)) out_bytes=$(wc -c < "$OUT" 2>/dev/null || echo 0)"
grep -iE "cost|tokens|usage" "$LOG" "$OUT" 2>/dev/null | tail -5
echo "--- stderr tail ---"
tail -20 "$LOG"
exit $rc
