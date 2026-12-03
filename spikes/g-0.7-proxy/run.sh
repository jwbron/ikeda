#!/usr/bin/env bash
# G-0.7 linux half. Generates a throwaway test CA and leaf under .work/ (gen-certs.mjs, node-forge from srt's deps), then runs run.mjs
# with that CA trusted by the host process (so srt's upstream leg can verify the local TLS upstream).
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p .work
if [ ! -f .work/leaf.pem ]; then node gen-certs.mjs .work; fi
head -c 65536 /dev/zero | tr '\0' 'b' > .work/body64k
head -c 3145728 /dev/zero | tr '\0' 'B' > .work/body3m
NODE_EXTRA_CA_CERTS="$PWD/.work/ca.pem" exec node run.mjs "$@"
