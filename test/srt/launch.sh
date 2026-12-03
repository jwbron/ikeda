#!/bin/sh
# Test-only wrapper around launcher/ikeda-pi.sh. It sources the real launcher's functions and runs its launch step
# (version check, environment stripping, nonce, watchdog, exec) with an injected pi, state directory, and timeout,
# skipping only the HOME check, so tests can use a temp HOME. Nothing outside test/ calls this file.
#   IKEDA_TEST_PI       the pi to launch (default: the pinned path under the state directory)
#   IKEDA_TEST_STATE    the state directory (default: the one derived from HOME, as ikeda derives it)
#   IKEDA_TEST_TMP_ROOT the root of pi's private TMPDIR (default: the per-user one, as ikeda derives it)
#   IKEDA_TEST_TIMEOUT  seconds to wait for the ready file (default 10)
#   IKEDA_TEST_PIN      the pinned version (default: pins.json)
here=$(cd -P -- "$(dirname -- "$0")" && pwd -P)
IKEDA_LAUNCHER_LIB=1
. "$here/../../launcher/ikeda-pi.sh"
unset IKEDA_LAUNCHER_LIB
IKEDA_LAUNCHER_DIR="$here/../../launcher"
version=${IKEDA_TEST_PIN:-$(ikeda_pinned_version "$IKEDA_LAUNCHER_DIR/../pins.json")}
state=${IKEDA_TEST_STATE:-$(ikeda_state_dir)}
ikeda_launch "${IKEDA_TEST_PI:-$state/pi/$version/bin/pi}" "$version" "$state" "${IKEDA_TEST_TMP_ROOT:-$(ikeda_tmp_root)}" \
	"${IKEDA_TEST_TIMEOUT:-10}" "$@"
