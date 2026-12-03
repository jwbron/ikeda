#!/usr/bin/env bash
# ikeda P0a macos spike kit: one entry point. Read README.md first.
#
# What this script does, in order:
#   1. checks it is on macos with node 22.19 or later
#   2. makes a private work dir under $TMPDIR (everything the kit writes goes there), and runs
#      `npm ci --ignore-scripts` in spikes/ if srt is not installed there yet, with an empty
#      environment, empty user and global npmrc, the public registry, and a cache inside the
#      work dir (your environment, ~/.npmrc, global npmrc, and ~/.npm are not used)
#   3. creates ONE throwaway keychain item (service ikeda-spike-test, account ikeda-spike,
#      a random value, readable by any app so no dialog appears), refusing to run if an
#      item with that service and account already exists
#   4. runs kit.mjs, which writes results-workmac-<date>.md next to this file
#   5. on exit, always: deletes that one keychain item, kills any process whose arguments
#      carry this run's random tag, and deletes the work dir
# It never uses sudo, never reads or changes any other keychain item, and changes no setting.
set -euo pipefail

KIT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SPIKES_DIR=$(dirname "$KIT_DIR")
KC_SERVICE=ikeda-spike-test
KC_ACCOUNT=ikeda-spike

if [[ $(uname -s) != Darwin ]]; then
	echo "run.sh is for macos. On linux, use: node $KIT_DIR/selftest.mjs" >&2
	exit 2
fi
if ! command -v node >/dev/null 2>&1; then
	echo "node not found on PATH (brew install node)" >&2
	exit 2
fi
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=19)?0:1)'; then
	echo "node 22.19 or later is required, found $(node --version)" >&2
	exit 2
fi
if security find-generic-password -s "$KC_SERVICE" -a "$KC_ACCOUNT" >/dev/null 2>&1; then
	echo "A keychain item with service $KC_SERVICE and account $KC_ACCOUNT already exists, probably left by an earlier run." >&2
	echo "The kit will not touch an item it did not create. Delete it with:" >&2
	echo "security delete-generic-password -s $KC_SERVICE -a $KC_ACCOUNT" >&2
	exit 3
fi

umask 077
WORK=$(mktemp -d "${TMPDIR:-/tmp}/ikeda-p0a.XXXXXX")
NONCE=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
KC_CREATED=0
mkdir -p "$WORK/host-tmp"

cleanup() {
	set +e
	if [[ $KC_CREATED == 1 ]]; then
		# Delete only the item this run created (service and account both match).
		for _ in 1 2 3; do
			security delete-generic-password -s "$KC_SERVICE" -a "$KC_ACCOUNT" >/dev/null 2>&1 || break
		done
		if security find-generic-password -s "$KC_SERVICE" -a "$KC_ACCOUNT" >/dev/null 2>&1; then
			echo "WARNING: could not delete the throwaway keychain item, run: security delete-generic-password -s $KC_SERVICE -a $KC_ACCOUNT" >&2
		fi
	fi
	# Last resort: every probe process carries this run's tag in its arguments.
	pkill -9 -f "ikeda-p0[a]-$NONCE" 2>/dev/null
	rm -rf "$WORK"
}
trap cleanup EXIT
# HUP too, so closing the terminal still deletes the keychain item.
trap 'exit 130' INT TERM HUP

if [[ ! -f "$SPIKES_DIR/node_modules/@anthropic-ai/sandbox-runtime/package.json" ]]; then
	echo "installing spikes/ dependencies (npm ci --ignore-scripts, empty npmrc, cache in the work dir)" >&2
	: >"$WORK/empty-npmrc-user"
	: >"$WORK/empty-npmrc-global"
	# Empty environment, empty user and global npmrc, the public registry named explicitly, so
	# no corporate registry or token from your environment or npm config is used.
	(cd "$SPIKES_DIR" && env -i PATH="$PATH" HOME="$WORK" npm ci --ignore-scripts --no-audit --no-fund \
		--cache "$WORK/npm-cache" --userconfig "$WORK/empty-npmrc-user" --globalconfig "$WORK/empty-npmrc-global" \
		--registry=https://registry.npmjs.org/)
fi
SRT_VERSION=$(node -p "require('$SPIKES_DIR/node_modules/@anthropic-ai/sandbox-runtime/package.json').version")
if [[ $SRT_VERSION != 0.0.83 ]]; then
	echo "expected srt 0.0.83 in spikes/node_modules, found $SRT_VERSION" >&2
	exit 2
fi

KC_OK=0
KC_VALUE=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
printf '%s\n' "$KC_VALUE" >"$WORK/kc-value"
# Set before the add, so a signal right after it still deletes the item. The check above proved
# no item with this service and account existed, so the delete can only remove ours.
KC_CREATED=1
if security add-generic-password -s "$KC_SERVICE" -a "$KC_ACCOUNT" -w "$KC_VALUE" -A \
	-j "ikeda P0a spike throwaway item, safe to delete" >/dev/null 2>&1; then
	KC_OK=1
else
	echo "warning: could not create the throwaway keychain item (is the login keychain locked?), G-0.1 will report ERROR" >&2
fi
unset KC_VALUE

DATE=$(date +%Y-%m-%d)
# A fixed label, not the machine name, so the file can be pasted back as is.
RESULTS="$KIT_DIR/results-workmac-$DATE.md"
if [[ -e $RESULTS ]]; then RESULTS="$KIT_DIR/results-workmac-$DATE-$(date +%H%M%S).md"; fi

echo "ikeda P0a macos kit: work dir $WORK, takes about 5 minutes" >&2
set +e
# TMPDIR points node (and srt's ephemeral CA) into the work dir, so cleanup removes it.
IKEDA_P0A_WORK="$WORK" \
	IKEDA_P0A_NONCE="$NONCE" \
	IKEDA_P0A_KC_FILE="$WORK/kc-value" \
	IKEDA_P0A_KC_OK="$KC_OK" \
	IKEDA_P0A_RESULTS="$RESULTS" \
	IKEDA_SPIKE_CANARY="ikeda-p0a-canary-$NONCE" \
	TMPDIR="$WORK/host-tmp" \
	node "$KIT_DIR/kit.mjs" "$@"
STATUS=$?
set -e
if [[ -f $RESULTS ]]; then
	echo "Results: $RESULTS" >&2
else
	echo "kit.mjs exited $STATUS without writing results" >&2
fi
exit "$STATUS"
