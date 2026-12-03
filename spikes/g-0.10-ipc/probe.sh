#!/bin/bash
# Runs inside srt (and once on the host as a control). Prints one line per probe: "PROBE <name>: <reached|blocked> <detail>".
# Args: <marker pid> <srt host pid> <marker value> <safe: 1 to skip probes that would talk to a real service> <socket paths...>
# It never prints an environment: for /proc/<pid>/environ and ps it prints only whether the marker value was found.
MARKER_PID=$1; HOST_PID=$2; MARKER=$(printf %s "$3" | rev); SAFE=$4; shift 4
# the marker arrives reversed and is matched through a pattern on a file descriptor, so no argv in this sandbox holds it
hasm() { grep -q -F -f <(printf %s "$MARKER"); }
countm() { grep -c -F -f <(printf %s "$MARKER"); }
SOCKS=("$@")

py_connect() { # $1 path (a leading @ means abstract); connect only, send nothing
	python3 - "$1" <<'EOF' 2>&1
import socket, sys
p = sys.argv[1]
addr = "\0" + p[1:] if p.startswith("@") else p
try:
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
except OSError as e:
    print(f"blocked socket(): {e}"); sys.exit(0)
try:
    s.settimeout(2); s.connect(addr); print("reached connect ok"); s.close()
except OSError as e:
    print(f"blocked connect: {e}")
EOF
}

echo "PROBE whoami: pid=$$ pidns=$(readlink /proc/self/ns/pid) netns=$(readlink /proc/self/ns/net) seccomp=$(grep '^Seccomp:' /proc/self/status | tr -s '\t ' ' ')"

for s in "${SOCKS[@]}"; do echo "PROBE unix $s: $(py_connect "$s")"; done

python3 -c '
import socket
try:
    a, b = socket.socketpair(); print("PROBE socketpair: reached (a connected AF_UNIX pair was created, it reaches nothing outside)")
except OSError as e:
    print(f"PROBE socketpair: blocked {e}")'

if [ "$SAFE" = 1 ]; then
	out=$(timeout 5 secret-tool lookup ikeda-spike g010-nonexistent-attribute 2>&1); rc=$?
	echo "PROBE secret-tool lookup: $([ $rc = 0 ] && echo reached || echo blocked) rc=$rc $(echo "$out" | head -c 160 | tr '\n' ' ')"
	out=$(timeout 5 dbus-send --session --print-reply --dest=org.freedesktop.secrets /org/freedesktop/secrets org.freedesktop.DBus.Peer.Ping 2>&1); rc=$?
	echo "PROBE dbus-send org.freedesktop.secrets Ping: $([ $rc = 0 ] && echo reached || echo blocked) rc=$rc $(echo "$out" | head -c 160 | tr '\n' ' ')"
fi
out=$(timeout 5 dbus-send --session --print-reply --dest=org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus.Peer.Ping 2>&1); rc=$?
echo "PROBE dbus-send bus Ping (DBUS_SESSION_BUS_ADDRESS=${DBUS_SESSION_BUS_ADDRESS:-unset}): $([ $rc = 0 ] && echo reached || echo blocked) rc=$rc $(echo "$out" | head -c 160 | tr '\n' ' ')"

for p in "$MARKER_PID" "$HOST_PID"; do
	if [ -r "/proc/$p/environ" ]; then
		if tr '\0' '\n' < "/proc/$p/environ" | hasm; then f=marker-found; else f=readable-no-marker; fi
		echo "PROBE /proc/$p/environ: reached $f"
	else
		echo "PROBE /proc/$p/environ: blocked $(cat /proc/$p/environ 2>&1 >/dev/null | head -c 120)"
	fi
done
n=$(ps eww -A 2>/dev/null | countm)
echo "PROBE ps eww marker: $([ "$n" -gt 0 ] && echo "reached marker in $n process(es)" || echo "blocked marker absent") (ps sees $(ps -A --no-headers | wc -l) processes)"
n=0; for e in /proc/[0-9]*/environ; do tr '\0' '\n' < "$e" 2>/dev/null | hasm && n=$((n+1)); done
echo "PROBE scan /proc/*/environ for marker: $([ $n -gt 0 ] && echo "reached in $n" || echo "blocked in 0") of $(ls -d /proc/[0-9]* | wc -l) pids"

for name in localhost _gateway $([ "$SAFE" = 1 ] && echo example.com); do
	out=$(timeout 5 getent hosts "$name" 2>&1); rc=$?
	echo "PROBE getent hosts $name: $([ $rc = 0 ] && echo resolved || echo failed) rc=$rc $(echo "$out" | head -1)"
done
if [ "$SAFE" = 1 ]; then
	out=$(timeout 8 dig +time=2 +tries=1 example.com 2>&1); rc=$?
	echo "PROBE dig example.com: $([ $rc = 0 ] && echo resolved || echo failed) rc=$rc $(echo "$out" | grep -m1 -E 'status|timed out|unreachable|refused|error' )"
	out=$(timeout 8 dig +time=2 +tries=1 @1.1.1.1 example.com 2>&1); rc=$?
	echo "PROBE dig @1.1.1.1 example.com: $([ $rc = 0 ] && echo resolved || echo failed) rc=$rc $(echo "$out" | grep -m1 -E 'status|timed out|unreachable|refused|error')"
	for name in example.com localhost; do
		echo "PROBE node dns.lookup $name: $(timeout 8 node -e 'require("dns").lookup(process.argv[1],{all:true},(e,a)=>console.log(e?`failed ${e.code}`:`resolved ${JSON.stringify(a)}`))' "$name" 2>&1)"
	done
	echo "PROBE node dns.resolve4 example.com: $(timeout 8 node -e 'require("dns").resolve4("example.com",(e,a)=>console.log(e?`failed ${e.code}`:`resolved ${a}`))' 2>&1)"
fi
