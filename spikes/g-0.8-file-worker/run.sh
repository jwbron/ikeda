#!/usr/bin/env bash
# G-0.8 spike: runs every part and records the output next to this script.
# Usage, from anywhere: spikes/g-0.8-file-worker/run.sh
# G08_TMP picks the parent of the temp dirs (default: the system temp dir).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here/.."
node --no-warnings g-0.8-file-worker/correctness.ts 2>&1 | tee g-0.8-file-worker/correctness-output.txt
node --no-warnings g-0.8-file-worker/race.ts race 100 10000 2>&1 | tee g-0.8-file-worker/race-output.txt
node --no-warnings g-0.8-file-worker/race.ts narrow 100 10000 2>&1 | tee g-0.8-file-worker/race-narrow-output.txt
POOL=4 node --no-warnings g-0.8-file-worker/latency.ts 2>&1 | tee g-0.8-file-worker/latency-output.txt
G08_LITERAL=1 node --no-warnings g-0.8-file-worker/race.ts race 100 10000 2>&1 | tee g-0.8-file-worker/race-literal-output.txt || true
