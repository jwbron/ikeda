#!/bin/sh
# A fake pi for launcher tests. `--version` prints FAKE_PI_VERSION. Otherwise it writes its environment to
# FAKE_PI_ENV_OUT and its pid to FAKE_PI_PID_OUT when set, then acts by FAKE_PI_MODE:
#   ready (default): writes IKEDA_LAUNCH_NONCE to $IKEDA_TEST_STATE/ready/<pid>, as ikeda would, prints its
#                    arguments, and exits 0 after FAKE_PI_LINGER seconds (default 1)
#   never:           never writes the ready file, as when ikeda fails to load, and sleeps. With FAKE_PI_CHILD_OUT
#                    set it first starts a background child and writes the child's pid there, standing in for
#                    a process pi started
#   wrong:           writes a different value to the ready file and sleeps
# exec keeps the pid, so sleeping in place is what the launcher's watchdog kills.
case "${1:-}" in
--version)
	printf '%s\n' "${FAKE_PI_VERSION:?}"
	exit 0
	;;
esac
[ -z "${FAKE_PI_ENV_OUT:-}" ] || env >"$FAKE_PI_ENV_OUT"
[ -z "${FAKE_PI_PID_OUT:-}" ] || printf '%s' "$$" >"$FAKE_PI_PID_OUT"
ready="${IKEDA_TEST_STATE:?}/ready"
case "${FAKE_PI_MODE:-ready}" in
never)
	if [ -n "${FAKE_PI_CHILD_OUT:-}" ]; then
		sleep 30 >/dev/null 2>&1 &
		printf '%s' "$!" >"$FAKE_PI_CHILD_OUT"
	fi
	exec sleep 30
	;;
wrong)
	printf 'not-the-nonce' >"$ready/$$"
	exec sleep 30
	;;
*)
	printf '%s' "${IKEDA_LAUNCH_NONCE:?}" >"$ready/$$"
	printf 'fake-pi args: %s\n' "$*"
	sleep "${FAKE_PI_LINGER:-1}"
	exit 0
	;;
esac
