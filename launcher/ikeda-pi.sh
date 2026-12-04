#!/bin/sh
# ikeda's launcher (docs/plan.md P1, docs/design.md "pi integration and the launcher"). Use it as the pi alias:
#   alias pi='/path/to/ikeda/launcher/ikeda-pi.sh'
#
# It refuses to start unless HOME resolves to the password-database home (srt takes its read denies from HOME,
# docs/evidence/G-0.13.md), checks that the pinned pi exists at <state>/pi/<pin>/bin/pi and reports the pin, removes
# secret variables (except the policy's piEnv names) and the HTTP proxy variables from pi's environment, gives pi a
# private TMPDIR under a short per-user root (/var/tmp/ikeda-<uid>, so srt's unix sockets in it fit the platform's path
# limit whatever HOME is), puts a random value in IKEDA_LAUNCH_NONCE, and execs pi. A watchdog kills pi's
# process group unless <state>/ready/<pid> holds that value within 10 s, which catches ikeda failing to load.
#
# Sourcing this file with IKEDA_LAUNCHER_LIB=1 defines the functions and runs nothing. Only the test wrapper does that
# (test/srt/launch.sh). Executing it with the variable set starts nothing, so the variable is not a way around the
# HOME check.
#
# The names to remove come from launcher/strip-env.ts, which reads src/startup/secret-names.ts, the same list ikeda's
# startup check uses. A child spawn (P8: ikeda's subagent tool sets IKEDA_CHILD_HANDSHAKE and IKEDA_TREE_SOCKET) keeps
# IKEDA_TREE_TOKEN, IKEDA_CHILD_DEPTH, and IKEDA_CANARY_DIGEST for the child's ikeda, which takes all of them out of its
# environment at load. Any other launch loses the tree token and every other child name. The state directory and the
# temp root must match src/paths/state.ts.

ikeda_die() {
	printf 'ikeda-pi: %s\n' "$*" >&2
	exit 1
}

# The physical path of a directory, or nothing when it does not resolve.
ikeda_realdir() {
	(cd -P -- "$1" 2>/dev/null && pwd -P)
}

ikeda_passwd_home() {
	if command -v getent >/dev/null 2>&1; then
		getent passwd "$(id -u)" | cut -d: -f6
	elif command -v dscl >/dev/null 2>&1; then
		dscl . -read "/Users/$(id -un)" NFSHomeDirectory | sed 's/^NFSHomeDirectory:[[:space:]]*//'
	fi
}

ikeda_check_home() {
	[ -n "${HOME:-}" ] || ikeda_die "HOME is not set"
	ikeda_pw_home=$(ikeda_passwd_home)
	[ -n "$ikeda_pw_home" ] || ikeda_die "cannot read the home directory from the password database"
	ikeda_real_home=$(ikeda_realdir "$HOME")
	ikeda_real_pw_home=$(ikeda_realdir "$ikeda_pw_home")
	if [ -z "$ikeda_real_home" ] || [ "$ikeda_real_home" != "$ikeda_real_pw_home" ]; then
		ikeda_die "HOME ($HOME) is not the password-database home ($ikeda_pw_home), and srt protects only HOME, so pi was not started"
	fi
}

# The kernel name from /usr/bin/uname, so a uname earlier on PATH cannot pick the platform branch. Falls back to the
# uname on PATH only where /usr/bin has none.
ikeda_os() {
	if [ -x /usr/bin/uname ]; then /usr/bin/uname -s; else "$(command -v uname)" -s; fi
}

ikeda_state_dir() {
	case "$(ikeda_os)" in
	Darwin) printf '%s/Library/Application Support/ikeda' "$HOME" ;;
	*) printf '%s/.local/state/ikeda' "$HOME" ;;
	esac
}

# The per-user root of pi's private TMPDIRs, src/paths/state.ts piTmpRoot. On macos /var is a link to /private/var.
ikeda_tmp_root() {
	case "$(ikeda_os)" in
	Darwin) printf '/private/var/tmp/ikeda-%s' "$(id -u)" ;;
	*) printf '/var/tmp/ikeda-%s' "$(id -u)" ;;
	esac
}

# Makes the temp root ($1) when absent, then checks it is a real directory (not a symlink) owned by this user with mode
# 0700. /var/tmp is shared, so another user could have made the name first: such a root is refused, never used.
ikeda_prepare_tmp_root() {
	mkdir -m 700 -- "$1" 2>/dev/null
	if [ -L "$1" ] || [ ! -d "$1" ]; then ikeda_die "the temp root $1 is not a directory of its own, so pi was not started"; fi
	# ls -ldn: mode, links, owner uid, ... The mode may carry a trailing ACL or security-context mark.
	ikeda_root_ls=$(ls -ldn -- "$1") || ikeda_die "cannot inspect the temp root $1"
	set -- "$1" $ikeda_root_ls
	[ "$4" = "$(id -u)" ] || ikeda_die "the temp root $1 belongs to uid $4, not to you, so pi was not started"
	case "$2" in
	drwx------*) ;;
	*) ikeda_die "the temp root $1 is not mode 0700 ($2), so pi was not started" ;;
	esac
}

# The pi pin from pins.json ($1).
ikeda_pinned_version() {
	sed -n 's/.*"@earendil-works\/pi-coding-agent"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1" | head -n 1
}

# ikeda_watchdog <ready file> <nonce> <pid> <process group, or empty> <timeout seconds>
# Waits for the ready file to hold the nonce. Otherwise stops pi: its whole process group when it has one of its own,
# else the pid. The group is named before setsid makes it, so when it does not exist (setsid has not run yet, or
# failed) the pid is signalled instead, and the KILL checks both. The watchdog may itself be in that group, so it
# ignores TERM and sends KILL last, to the pid before the group.
ikeda_watchdog() {
	trap '' TERM
	ikeda_ticks=$(($5 * 5))
	ikeda_tick=0
	while [ "$ikeda_tick" -lt "$ikeda_ticks" ]; do
		if [ -f "$1" ] && [ "$(cat -- "$1" 2>/dev/null)" = "$2" ]; then
			rm -f -- "$1"
			return 0
		fi
		kill -0 "$3" 2>/dev/null || {
			rm -f -- "$1"
			return 0
		}
		sleep 0.2
		ikeda_tick=$((ikeda_tick + 1))
	done
	rm -f -- "$1"
	printf 'ikeda-pi: ikeda did not confirm it loaded within %s s, so pi (pid %s) was stopped\n' "$5" "$3" >&2
	if [ -n "$4" ] && kill -0 -- "-$4" 2>/dev/null; then
		kill -TERM -- "-$4" 2>/dev/null
	else
		kill -TERM -- "$3" 2>/dev/null
	fi
	sleep 1
	if kill -0 -- "$3" 2>/dev/null; then kill -KILL -- "$3" 2>/dev/null; fi
	if [ -n "$4" ] && kill -0 -- "-$4" 2>/dev/null; then kill -KILL -- "-$4" 2>/dev/null; fi
	return 0
}

# ikeda_launch <pi> <pinned version> <state dir> <temp root> <timeout seconds> [pi arguments...]
# Needs IKEDA_LAUNCHER_DIR, the directory holding strip-env.ts.
ikeda_launch() {
	ikeda_pi=$1
	ikeda_version=$2
	ikeda_state=$3
	ikeda_tmp_root=$4
	ikeda_timeout=$5
	shift 5

	[ -x "$ikeda_pi" ] ||
		ikeda_die "the pinned pi $ikeda_version is missing at $ikeda_pi. Install it with: npm install --global --prefix '$ikeda_state/pi/$ikeda_version' @earendil-works/pi-coding-agent@$ikeda_version"
	ikeda_actual=$("$ikeda_pi" --version 2>/dev/null)
	[ "$ikeda_actual" = "$ikeda_version" ] ||
		ikeda_die "pi at $ikeda_pi reports version '$ikeda_actual', not the pinned $ikeda_version"

	ikeda_strip=$(node --no-warnings "$IKEDA_LAUNCHER_DIR/strip-env.ts") ||
		ikeda_die "could not work out which variables to remove from pi's environment, so pi was not started"

	ikeda_nonce=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
	[ "${#ikeda_nonce}" -eq 32 ] || ikeda_die "could not generate a launch nonce"

	ikeda_ready_dir="$ikeda_state/ready"
	mkdir -p -- "$ikeda_ready_dir" || ikeda_die "cannot create $ikeda_ready_dir"
	chmod 700 -- "$ikeda_ready_dir" || ikeda_die "cannot restrict $ikeda_ready_dir"
	ikeda_prepare_tmp_root "$ikeda_tmp_root"
	ikeda_tmp=$(mktemp -d "$ikeda_tmp_root/pi.XXXXXXXX") || ikeda_die "cannot create a TMPDIR under $ikeda_tmp_root"
	chmod 700 -- "$ikeda_tmp" || ikeda_die "cannot restrict $ikeda_tmp"
	ikeda_ready_file="$ikeda_ready_dir/$$"
	rm -f -- "$ikeda_ready_file"

	# pi's process group. An interactive shell starts this script as its own group leader, so pi (which keeps this
	# pid through exec) leads its group. Otherwise, without a terminal, setsid makes a new group, keeping the pid
	# because this process is not a group leader. macos ships no setsid binary, so there the stock /usr/bin/perl, run
	# through /usr/bin/env without the variables that load perl code, calls setsid(2) and execs pi in the same process.
	# With a terminal and no group of its own, only the pid is killed, since setsid would take the terminal away.
	ikeda_pgid=$(ps -o pgid= -p "$$" 2>/dev/null | tr -d ' ')
	ikeda_setsid=""
	if [ "$ikeda_pgid" = "$$" ]; then
		ikeda_group=$$
	elif [ ! -t 0 ] && command -v setsid >/dev/null 2>&1; then
		ikeda_group=$$
		ikeda_setsid=setsid
	elif [ ! -t 0 ] && [ "$(ikeda_os)" = Darwin ] && [ -x /usr/bin/perl ]; then
		ikeda_group=$$
		ikeda_setsid=perl
	else
		ikeda_group=""
	fi

	# Arguments for /usr/bin/env: -u for each removed name, the nonce and TMPDIR, then pi and its arguments. exec keeps
	# this shell's pid, so pi runs as $$ and writes <state>/ready/$$.
	set -- "$ikeda_pi" "$@"
	set -- "IKEDA_LAUNCH_NONCE=$ikeda_nonce" "TMPDIR=$ikeda_tmp" "$@"
	while IFS= read -r ikeda_name; do
		[ -z "$ikeda_name" ] || set -- -u "$ikeda_name" "$@"
	done <<EOF
$ikeda_strip
EOF
	[ -z "$ikeda_setsid" ] || set -- /usr/bin/env "$@"

	# The watchdog runs in a subshell that exits at once, so it is not left as a zombie child of pi.
	(ikeda_watchdog "$ikeda_ready_file" "$ikeda_nonce" "$$" "$ikeda_group" "$ikeda_timeout" </dev/null >/dev/null &)
	if [ "$ikeda_setsid" = perl ]; then
		exec /usr/bin/env -u PERL5OPT -u PERL5LIB -u PERLLIB -u PERL5DB /usr/bin/perl -MPOSIX \
			-e 'POSIX::setsid() > 0 or die "ikeda-pi: setsid failed: $!\n"; exec { $ARGV[0] } @ARGV or die "ikeda-pi: cannot run $ARGV[0]: $!\n"' -- "$@"
	fi
	if [ -n "$ikeda_setsid" ]; then exec setsid "$@"; fi
	exec /usr/bin/env "$@"
}

ikeda_main() {
	ikeda_check_home
	IKEDA_LAUNCHER_DIR=$(ikeda_realdir "$(dirname -- "$0")")
	[ -n "$IKEDA_LAUNCHER_DIR" ] || ikeda_die "cannot find the launcher directory"
	ikeda_pin=$(ikeda_pinned_version "$IKEDA_LAUNCHER_DIR/../pins.json")
	[ -n "$ikeda_pin" ] || ikeda_die "no pi pin in $IKEDA_LAUNCHER_DIR/../pins.json"
	ikeda_state=$(ikeda_state_dir)
	printf 'ikeda-pi: pi %s (pinned)\n' "$ikeda_pin" >&2
	ikeda_launch "$ikeda_state/pi/$ikeda_pin/bin/pi" "$ikeda_pin" "$ikeda_state" "$(ikeda_tmp_root)" 10 "$@"
}

[ "${IKEDA_LAUNCHER_LIB:-}" = 1 ] || ikeda_main "$@"
