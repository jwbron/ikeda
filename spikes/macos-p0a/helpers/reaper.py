"""Host-side finder and killer of the processes running under one srt command's profile (G-0.3).

Runs on the host, never inside srt. Reads JSON requests on stdin, one per line, and answers
each with one JSON line on stdout. Standard library only (ctypes), so nothing is compiled.

How a process is recognised. Each srt command the kit wraps read-denies its own marker file
<dir>/<id>.deny, and its sibling <dir>/<id>.allow stays readable (srt reads are allow-by-default).
The host asks the kernel, with sandbox_check(), how each process's sandbox would treat a read of
the two files. Only a process under that command's profile denies the first and allows the second:
an unsandboxed process allows both, a different srt command allows both, and a restrictive app or
daemon sandbox denies both. That marker is the per-command profile parameter the plan's G-0.3
lists as a candidate, carried by srt's own denyRead, so it needs no change to srt.

Requests:
  {"op": "info"}
  {"op": "scan", "deny": path, "allow": path}
  {"op": "reap", "deny": path, "allow": path}   stop every match until none is new, then kill
"""

import ctypes
import json
import os
import signal
import sys
import time

lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)

SANDBOX_FILTER_NONE = 0
SANDBOX_FILTER_PATH = 1
try:
    NO_REPORT = ctypes.c_int.in_dll(lib, "SANDBOX_CHECK_NO_REPORT").value
    NO_REPORT_SOURCE = "symbol"
except ValueError:
    NO_REPORT = 0x40000000
    NO_REPORT_SOURCE = "fallback constant"

# int sandbox_check(pid_t pid, const char *operation, enum sandbox_filter_type type, ...);
# Only the three fixed arguments are declared: ctypes then passes the path as a variadic
# argument, which matters on arm64 where variadic arguments go on the stack.
lib.sandbox_check.restype = ctypes.c_int
lib.sandbox_check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]

# int proc_listallpids(void *buffer, int buffersize);
lib.proc_listallpids.restype = ctypes.c_int
lib.proc_listallpids.argtypes = [ctypes.c_void_p, ctypes.c_int]

ME = os.getpid()


def all_pids():
    n = lib.proc_listallpids(None, 0)
    cap = max(n, 512) * 2
    buf = (ctypes.c_int * cap)()
    got = lib.proc_listallpids(buf, ctypes.sizeof(buf))
    return [buf[i] for i in range(max(got, 0)) if buf[i] > 0]


def is_sandboxed(pid):
    return lib.sandbox_check(pid, None, SANDBOX_FILTER_NONE) == 1


def read_denied(pid, path):
    return lib.sandbox_check(pid, b"file-read-data", SANDBOX_FILTER_PATH | NO_REPORT, path) == 1


def matches(pid, deny, allow):
    return pid != ME and is_sandboxed(pid) and read_denied(pid, deny) and not read_denied(pid, allow)


def scan(deny, allow):
    pids = all_pids()
    sandboxed = 0
    found = []
    for pid in pids:
        if pid == ME or not is_sandboxed(pid):
            continue
        sandboxed += 1
        if read_denied(pid, deny) and not read_denied(pid, allow):
            found.append(pid)
    return found, len(pids), sandboxed


def reap(deny, allow, max_rounds=50):
    stopped = set()
    rounds = 0
    while rounds < max_rounds:
        rounds += 1
        found, _, _ = scan(deny, allow)
        new = [p for p in found if p not in stopped]
        if not new:
            break
        for p in new:
            # SIGSTOP first, so a match cannot fork a child we have not seen yet.
            try:
                os.kill(p, signal.SIGSTOP)
            except ProcessLookupError:
                pass
            stopped.add(p)
    for p in stopped:
        try:
            os.kill(p, signal.SIGKILL)
        except ProcessLookupError:
            pass
    return sorted(stopped), rounds


def handle(req):
    op = req.get("op")
    if op == "info":
        return {
            "no_report": NO_REPORT,
            "no_report_source": NO_REPORT_SOURCE,
            "self_sandboxed": is_sandboxed(ME),
            "pid_count": len(all_pids()),
        }
    deny = os.path.realpath(req["deny"]).encode()
    allow = os.path.realpath(req["allow"]).encode()
    t0 = time.perf_counter()
    if op == "scan":
        found, total, sandboxed = scan(deny, allow)
        return {"pids": found, "total": total, "sandboxed": sandboxed, "ms": (time.perf_counter() - t0) * 1000}
    if op == "reap":
        killed, rounds = reap(deny, allow)
        return {"killed": killed, "rounds": rounds, "ms": (time.perf_counter() - t0) * 1000}
    return {"error": f"unknown op {op}"}


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            out = handle(json.loads(line))
        except Exception as e:  # noqa: BLE001 - reported to the driver
            out = {"error": f"{type(e).__name__}: {e}"}
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
