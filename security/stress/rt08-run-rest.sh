#!/usr/bin/env bash
# RT-08: run audit calls 02-06 sequentially, log each result.
RUNNER="$HOME/workspace/sentinel-wallet/security/stress/rt08-run-sol.sh"
for n in 02-spend-path 03-admin-path 04-mint-policy 05-sdk-builders 06-monitor-cli; do
  echo "=== $n start $(date -u +%H:%M:%S) ==="
  "$RUNNER" "$n"
  echo "=== $n done rc=$? $(date -u +%H:%M:%S) ==="
done
echo "=== ALL DONE $(date -u +%H:%M:%S) ==="
