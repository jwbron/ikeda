// modeled on spikes/macos-p0a/helpers/reaper.py and spikes/macos-p0a/helpers/procargs.py (ikeda's own P0a kit)
//
// macos process cleanup (docs/plan.md P3b `sandbox/cleanup`, G-0.3) and process liveness for `residue.ts`. macos has
// no pid namespace, so the host finds a command's processes by asking the kernel how each process's sandbox treats a
// read of two marker files, with `sandbox_check()`. Each wrap read-denies its own `<marker>.deny`, and its sibling
// `<marker>.allow` stays readable, so only a process under that command's Seatbelt profile denies the first and allows
// the second: an unsandboxed process allows both, another command's profile allows both, and an app or daemon
// sandbox that denies the directory denies both. That holds for `setsid`, double-forked, `nohup`, and `env -i`
// children, which inherit the profile whatever they do to their session or environment. A process that exited and
// waits to be reaped no longer matches (checked on this Mac: a zombie's checks all answer denied).
//
// The marker files live in `~/.ikeda-sandbox/markers/<session>`, which every macos profile write-denies (`denies.ts`
// `DenyContext.markers`), so no sandboxed process can remove or replace them, whatever writable root covers it. Each
// wrap re-allows its own `.allow` for reads by exact path, so a policy read deny over the directory cannot hide it.
// `sandbox_check()` answers denied for a path that does not exist, so a missing `.allow` would hide every process:
// both files are checked to be the regular files made for the command before and after each reap.
//
// The reaper is one persistent python3 process (Homebrew's or the command line tools', ctypes and the standard library
// only, nothing compiled, the human's choice of 2026-12-03), started at session start by its canonical path with `-I
// -S` and its source passed with `-c`, so no file on disk is run, no PYTHON* variable applies, and nothing outside its
// runtime tree loads (`pythonRuntime`). The session refuses a python3 whose runtime tree overlaps a writable root and
// write-denies the tree in every profile (`denies.ts` `DenyContext.pythonTree`). One reap stops every match with
// SIGSTOP, round after round, until two full scans in a row find no new one and every one found is stopped (a fork in
// flight when a scan ran shows up in the next), then SIGKILLs each one that still matches, waits for them to exit, and
// scans again until none is left. A SIGSTOP that lands while its process is in execve is dropped (on the work Mac,
// macos 27.2.1, 36 and 45 of 221 stops sent to a bash that execs in a loop, unsandboxed): the process runs on in its
// new image, forks, and runs again when a child it waits for is killed. So a match already sent SIGSTOP that the
// kernel does not show stopped (`pbi_status` SSTOP) is sent it again, and its round does not count as quiet. A killed
// process has left any fork it was in once it has exited, so the scan after the kill starts only once each killed
// process is confirmed gone (its pid is free, names a process with another start time, or is a zombie), or a bounded
// wait ran out. A process `proc_pidinfo` cannot read is not confirmed gone, so a scan that finds nothing ends the reap
// only once every killed process is confirmed gone, and one still unconfirmed after the last wait is a survivor, as is
// a process still under the profile (each is killed again). A process is tracked as its pid and start time (`proc_pidinfo` `PROC_PIDTBSDINFO`), and its sandbox,
// then its pid and start time, are checked again immediately before each signal. `os.kill` still takes a numeric pid,
// so this narrows the window in which a pid the kernel reused for another process could be signalled to the
// instructions between that check and the kill, and does not close it (macos has no pidfd). The spike's single quiet
// round missed a process in 1 run of 100 (G-0.3). A reap that leaves a survivor is tried again, three attempts in all,
// and a survivor after the third closes the session (`cleanup.ts`). Each attempt carries into the next every process it
// killed without confirming its exit, so a later attempt whose scans find nothing is still clean only once each carried
// process is confirmed gone and a scan after that finds nothing. A full scan costs about 12 ms over 960 processes on the
// work Mac, so a reap of a finished command is two scans, within the 150 ms budget.
import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process";
import { accessSync, constants, lstatSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { posix } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import { withinDeny } from "../paths/lists.ts";
import { type CommandKiller, KILL_ATTEMPTS, type KillRecord, type MarkerReads } from "./cleanup.ts";

/** The reaper's python source, run with `python3 -I -S -c`. Written without backslashes, since it lives in a TS string. */
export const REAPER_SOURCE = `
import ctypes, json, os, signal, sys, time

lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
try:
    NO_REPORT = ctypes.c_int.in_dll(lib, "SANDBOX_CHECK_NO_REPORT").value
except ValueError:
    NO_REPORT = 0x40000000
FILTER_NONE = 0
FILTER_PATH = 1
# Only the fixed arguments are declared: ctypes passes the path as a variadic argument, as arm64 needs.
lib.sandbox_check.restype = ctypes.c_int
lib.sandbox_check.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int]
lib.proc_listallpids.restype = ctypes.c_int
lib.proc_listallpids.argtypes = [ctypes.c_void_p, ctypes.c_int]
lib.proc_pidinfo.restype = ctypes.c_int
lib.proc_pidinfo.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
PROC_PIDTBSDINFO = 3
# pbi_status values from <sys/proc.h>.
SSTOP = 4
SZOMB = 5


class BSDInfo(ctypes.Structure):
    # struct proc_bsdinfo from <sys/proc_info.h>, 136 bytes.
    _fields_ = [
        ("pbi_flags", ctypes.c_uint32), ("pbi_status", ctypes.c_uint32), ("pbi_xstatus", ctypes.c_uint32),
        ("pbi_pid", ctypes.c_uint32), ("pbi_ppid", ctypes.c_uint32), ("pbi_uid", ctypes.c_uint32),
        ("pbi_gid", ctypes.c_uint32), ("pbi_ruid", ctypes.c_uint32), ("pbi_rgid", ctypes.c_uint32),
        ("pbi_svuid", ctypes.c_uint32), ("pbi_svgid", ctypes.c_uint32), ("rfu_1", ctypes.c_uint32),
        ("pbi_comm", ctypes.c_char * 16), ("pbi_name", ctypes.c_char * 32), ("pbi_nfiles", ctypes.c_uint32),
        ("pbi_pgid", ctypes.c_uint32), ("pbi_pjobc", ctypes.c_uint32), ("e_tdev", ctypes.c_uint32),
        ("e_tpgid", ctypes.c_uint32), ("pbi_nice", ctypes.c_int32), ("pbi_start_tvsec", ctypes.c_uint64),
        ("pbi_start_tvusec", ctypes.c_uint64),
    ]


if ctypes.sizeof(BSDInfo) != 136:
    raise SystemExit("struct proc_bsdinfo is not 136 bytes")
lib.sysctl.restype = ctypes.c_int
lib.sysctl.argtypes = [ctypes.POINTER(ctypes.c_int), ctypes.c_uint, ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t), ctypes.c_void_p, ctypes.c_size_t]

ME = os.getpid()
MAX_ROUNDS = 64
# The longest wait, after each kill, for the killed processes to exit before the next scan.
SETTLE = (0.01, 0.02, 0.04, 0.08)


def all_pids():
    cap = max(lib.proc_listallpids(None, 0), 512) * 2
    while True:
        buf = (ctypes.c_int * cap)()
        got = lib.proc_listallpids(buf, ctypes.sizeof(buf))
        if got < 0:
            raise OSError(ctypes.get_errno(), "proc_listallpids failed")
        if got < cap:
            return [buf[i] for i in range(got) if buf[i] > 0]
        cap *= 2


def sandboxed(pid):
    return lib.sandbox_check(pid, None, FILTER_NONE) == 1


def read_denied(pid, path):
    return lib.sandbox_check(pid, b"file-read-data", FILTER_PATH | NO_REPORT, path) == 1


def matches(pid, deny, allow):
    return pid != ME and sandboxed(pid) and read_denied(pid, deny) and not read_denied(pid, allow)


def bsd_info(pid):
    # The argument 1 reads a zombie too, with its start time and pbi_status SZOMB (checked on this Mac: with 0 the
    # call fails with ESRCH for a zombie), so a killed process that waits to be reaped is confirmed gone.
    info = BSDInfo()
    size = ctypes.sizeof(info)
    if lib.proc_pidinfo(pid, PROC_PIDTBSDINFO, 1, ctypes.byref(info), size) != size or info.pbi_pid != pid:
        return None
    return info


def identity(pid):
    # A process is its pid and its start time, so a pid the kernel reuses for another process no longer matches. The
    # kill still takes a bare pid, so a reuse in the few instructions between this check and it is not ruled out (see
    # signal_current).
    info = bsd_info(pid)
    if info is None:
        return (pid, None, None)
    return (pid, info.pbi_start_tvsec, info.pbi_start_tvusec)


def status(ident):
    # The process's pbi_status, or None once its pid is free or names another process, or when it cannot be read.
    info = bsd_info(ident[0])
    if info is None or (info.pbi_start_tvsec, info.pbi_start_tvusec) != ident[1:]:
        return None
    return info.pbi_status


def exit_confirmed(ident):
    # The process has exited: its pid is free, names a process with another start time, or is a zombie. One whose
    # pid is taken but whose proc_pidinfo cannot be read (a process that is exiting and not yet a zombie, or one the
    # call is refused for) is not confirmed.
    info = bsd_info(ident[0])
    if info is not None:
        return (info.pbi_start_tvsec, info.pbi_start_tvusec) != ident[1:] or info.pbi_status == SZOMB
    try:
        os.kill(ident[0], 0)
    except ProcessLookupError:
        return True
    except OSError:
        return False
    return False


def running(ident):
    # A process found under the profile that a SIGSTOP has not stopped, or has not stopped yet.
    return ident[1] is not None and status(ident) != SSTOP


def wait_gone(idents, limit):
    # Waits up to limit seconds for each process of idents to exit, and returns those whose exit it did not confirm.
    # An identity without a start time was never signalled, and a scan that still finds it counts it as a survivor.
    end = time.perf_counter() + limit
    unresolved = [ident for ident in idents if ident[1] is not None]
    while True:
        unresolved = [ident for ident in unresolved if not exit_confirmed(ident)]
        if not unresolved or time.perf_counter() >= end:
            return unresolved
        time.sleep(0.0005)


def scan(deny, allow):
    # A matching process whose start time cannot be read stays in the result with None, so it counts as a survivor and
    # is never signalled.
    return [identity(pid) for pid in all_pids() if matches(pid, deny, allow)]


def signal_current(ident, sig, deny, allow):
    # Checked again just before the signal: still under the command's profile, then still the same process (pid and
    # start time), last, so the sandbox check was of the process the start time names. os.kill still takes a bare pid,
    # so a pid that exits and is reused between the identity check and the kill would be signalled: this narrows the
    # race to those few instructions, it does not close it (macos has no pidfd).
    pid = ident[0]
    if ident[1] is None or not matches(pid, deny, allow) or identity(pid) != ident:
        return
    try:
        os.kill(pid, sig)
    except ProcessLookupError:
        pass


def reap(deny, allow, carry=()):
    # carry holds the identities an earlier attempt killed without confirming their exit. Each starts out stopped, so
    # this attempt kills it again and is clean only once its exit is confirmed and a later scan finds nothing.
    t0 = time.perf_counter()
    stopped = set(carry)
    rounds = 0
    quiet = 0
    while rounds < MAX_ROUNDS and quiet < 2:
        rounds += 1
        # New matches, and matches a SIGSTOP did not stop (one dropped during execve), are sent SIGSTOP.
        loose = [ident for ident in scan(deny, allow) if ident not in stopped or running(ident)]
        for ident in loose:
            signal_current(ident, signal.SIGSTOP, deny, allow)
            stopped.add(ident)
        quiet = 0 if loose else quiet + 1
    survivors = []
    unresolved = []
    if stopped or quiet < 2:
        for limit in SETTLE:
            for ident in stopped:
                signal_current(ident, signal.SIGKILL, deny, allow)
            unresolved = wait_gone(stopped, limit)
            survivors = scan(deny, allow)
            if not unresolved and not survivors:
                break
            for ident in survivors:
                signal_current(ident, signal.SIGSTOP, deny, allow)
                stopped.add(ident)
            for ident in survivors:
                signal_current(ident, signal.SIGKILL, deny, allow)
    # A killed process whose exit was not confirmed may still be in a fork, so the reap fails closed on it, and the
    # next attempt carries it, with each survivor the last scan found (killed after that scan, its exit unconfirmed).
    carried = set(unresolved) | set(ident for ident in survivors if ident[1] is not None)
    survivors = survivors + unresolved
    return {
        "killed": sorted(set(ident[0] for ident in stopped)),
        "survivors": sorted(set(ident[0] for ident in survivors)),
        "unresolved": sorted(list(ident) for ident in carried),
        "rounds": rounds,
        "ms": (time.perf_counter() - t0) * 1000,
    }


def cwd_of(pid):
    # struct proc_vnodepathinfo: pvi_cdir is a vnode_info (152 bytes) and its path (1024), then pvi_rdir the same.
    size = 2 * (152 + 1024)
    buf = ctypes.create_string_buffer(size)
    if lib.proc_pidinfo(pid, 9, 0, buf, size) != size:
        return None
    path = buf.raw[152:152 + 1024].split(bytes(1))[0]
    return path.decode("utf-8", "surrogateescape") if path else None


def argmax():
    value = ctypes.c_int(0)
    size = ctypes.c_size_t(ctypes.sizeof(value))
    mib = (ctypes.c_int * 2)(1, 8)
    if lib.sysctl(mib, 2, ctypes.byref(value), ctypes.byref(size), None, 0) != 0 or value.value <= 0:
        return 1024 * 1024
    return value.value


def env_of(pid, limit):
    buf = ctypes.create_string_buffer(limit)
    size = ctypes.c_size_t(limit)
    mib = (ctypes.c_int * 3)(1, 49, pid)
    if lib.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0 or size.value < 4:
        return None
    data = buf.raw[: size.value]
    argc = int.from_bytes(data[:4], "little")
    parts = data[4:].split(bytes(1))
    i = 1
    while i < len(parts) and parts[i] == b"":
        i += 1
    i += argc
    env = []
    while i < len(parts) and parts[i] != b"":
        env.append(parts[i].decode("utf-8", "surrogateescape"))
        i += 1
    return env


def live(own):
    limit = argmax()
    cwds = set()
    tmpdirs = set()
    seen = {"cwd": None, "env": False}
    for pid in all_pids():
        cwd = cwd_of(pid)
        if cwd:
            cwds.add(cwd)
        env = env_of(pid, limit)
        if env is not None:
            for entry in env:
                if entry.startswith("TMPDIR="):
                    tmpdirs.add(entry[7:])
        if pid == own:
            seen = {"cwd": cwd, "env": env is not None}
    return {"cwds": sorted(cwds), "tmpdirs": sorted(tmpdirs), "own": seen}


def handle(request):
    op = request.get("op")
    if op == "info":
        return {"sandboxed": sandboxed(ME), "pids": len(all_pids())}
    if op == "reap":
        carry = [(int(pid), int(sec), int(usec)) for pid, sec, usec in request.get("carry", [])]
        return reap(os.fsencode(request["deny"]), os.fsencode(request["allow"]), carry)
    return {"error": "unknown op " + str(op)}


def serve():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            out = handle(json.loads(line))
        except Exception as error:
            out = {"error": type(error).__name__ + ": " + str(error)}
        sys.stdout.write(json.dumps(out) + chr(10))
        sys.stdout.flush()


if sys.argv[1] == "serve":
    serve()
elif sys.argv[1] == "live":
    sys.stdout.write(json.dumps(live(int(sys.argv[2]))) + chr(10))
`;

/** Where a python3 with ctypes can be, without the `/usr/bin/python3` stub that offers to install the tools. */
export const PYTHON_CANDIDATES = [
	"/opt/homebrew/bin/python3",
	"/usr/local/bin/python3",
	"/Library/Developer/CommandLineTools/usr/bin/python3",
	"/Applications/Xcode.app/Contents/Developer/usr/bin/python3",
] as const;

const isExecutableFile = (path: string): boolean => {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
};

/** The first python3 of `PYTHON_CANDIDATES` present, or undefined. */
export function findPython3(isExecutable: (path: string) => boolean = isExecutableFile): string | undefined {
	return PYTHON_CANDIDATES.find((path) => isExecutable(path));
}

/**
 * The flags every host python3 run gets: `-I` (no PYTHON* variable, no user site, no script directory on the path)
 * and `-S` (no `site`, so no site-packages and no `.pth` file outside the runtime tree runs).
 */
export const PYTHON_FLAGS = ["-I", "-S"] as const;

/** A host python3 as the reaper, the liveness listing, and the canary run it. */
export interface PythonRuntime {
	/** The executable's canonical path, which is what runs, so no symlink a later write could move is followed. */
	executable: string;
	/**
	 * The tree it loads its library and standard library from under `PYTHON_FLAGS`: its framework version directory
	 * (Homebrew's Cellar framework, the command line tools' or Xcode's `Python3.framework`), or else the prefix above its
	 * `bin`. Canonical, as the executable is.
	 */
	tree: string;
}

const FRAMEWORK_PYTHON = /^(\/.+\/Python3?\.framework\/Versions\/[^/]+)\/bin\/[^/]+$/;
const PREFIX_PYTHON = /^(\/.+)\/bin\/[^/]+$/;

/** A python3's canonical executable and runtime tree. Throws when it cannot be resolved or has no `bin` directory. */
export function pythonRuntime(
	python: string,
	realpath: (path: string) => string = (path) => realpathSync.native(path),
): PythonRuntime {
	const executable = realpath(python);
	const tree = FRAMEWORK_PYTHON.exec(executable)?.[1] ?? PREFIX_PYTHON.exec(executable)?.[1];
	if (tree === undefined)
		throw new Error(`the host python3 ${python} resolves to ${executable}, outside a bin directory`);
	return { executable, tree };
}

/**
 * Why a python3 may not run on the host for this session, or undefined: its runtime tree (the executable included)
 * is, holds, or lies in a writable root, so a sandboxed command could change the code the unsandboxed reaper runs.
 * `writableRoots` are passed as written and canonical, since the tree is canonical.
 */
export function pythonRuntimeProblem(
	runtime: PythonRuntime,
	writableRoots: readonly string[],
	caseInsensitive: boolean,
): string | undefined {
	const root = writableRoots.find(
		(root) => withinDeny(root, runtime.tree, caseInsensitive) || withinDeny(runtime.tree, root, caseInsensitive),
	);
	return root === undefined
		? undefined
		: `the host python3 ${runtime.executable} (runtime ${runtime.tree}) overlaps the writable root ${root}, so a sandboxed command could change what the macos reaper runs`;
}

/** A process as the reaper tracks it: its pid and its start time in seconds and microseconds. */
const ReapIdentity = Type.Tuple([Type.Integer(), Type.Integer(), Type.Integer()]);
type ReapIdentity = Static<typeof ReapIdentity>;

const ReapReply = Type.Object({
	killed: Type.Array(Type.Integer()),
	survivors: Type.Array(Type.Integer()),
	/** Each process the reap killed without confirming its exit, carried into the next attempt. */
	unresolved: Type.Array(ReapIdentity),
	rounds: Type.Integer(),
	ms: Type.Number(),
});
type ReapReply = Static<typeof ReapReply>;

const InfoReply = Type.Object({ sandboxed: Type.Boolean(), pids: Type.Integer() });

const LiveReply = Type.Object({
	cwds: Type.Array(Type.String()),
	tmpdirs: Type.Array(Type.String()),
	own: Type.Object({ cwd: Type.Union([Type.String(), Type.Null()]), env: Type.Boolean() }),
});

/** A reply checked against its schema. */
function checked<T extends TSchema>(schema: T, value: unknown, what: string): Static<T> {
	if (!Value.Check(schema, value)) throw new Error(`the macos reaper's ${what} reply is malformed`);
	return value as Static<T>;
}

/** A marker as `bash.ts` makes it: a file name and nothing else. */
const MARKER = /^[A-Za-z0-9_-]{8,128}$/;

export interface MacosReaperDeps {
	/** The host python3 (`findPython3`). Without one the reaper does not start. */
	python: string | undefined;
	/** The session's marker directory, canonical, made by the session and writable by no profile. */
	markerDir: string;
	/** Waits between kill attempts. */
	pause?: (ms: number) => Promise<void>;
	/** How long one request may take before the reaper counts as broken. */
	timeoutMs?: number;
	/** How long `stop` waits for the reaper to exit after SIGTERM before it sends SIGKILL. Default: 1 s. */
	stopMs?: number;
	/** Called with each reap's reply, for the audit log and tests. */
	onReap?: (marker: string, reply: ReapReply) => void;
}

interface Waiting {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
}

/** The macos `CommandKiller`: the persistent `sandbox_check()` reaper. */
export class MacosReaper implements CommandKiller {
	private readonly deps: MacosReaperDeps;
	private child: ChildProcessWithoutNullStreams | undefined;
	private readonly waiting: Waiting[] = [];
	private buffer = "";
	private exited: Promise<void> | undefined;
	private failure: string | undefined;
	private stopping: Promise<void> | undefined;
	/** Each live marker's files as made: device and inode, so a removed or replaced file is noticed. */
	private readonly made = new Map<string, { deny: string; allow: string }>();

	constructor(deps: MacosReaperDeps) {
		this.deps = deps;
	}

	/** The marker files of a command: read-denied in its wrap, and readable. */
	markerFiles(marker: string): { deny: string; allow: string } {
		if (!MARKER.test(marker)) throw new Error(`not a command marker: ${JSON.stringify(marker)}`);
		const base = posix.join(this.deps.markerDir, marker);
		return { deny: `${base}.deny`, allow: `${base}.allow` };
	}

	/**
	 * Makes a command's marker files and returns its wrap's reads: its `.deny` denied, and its `.allow` re-allowed by
	 * exact path, so a policy read deny over the marker directory cannot hide the command's processes.
	 */
	markerReads(marker: string): MarkerReads {
		const { deny, allow } = this.markerFiles(marker);
		writeFileSync(deny, "", { flag: "wx", mode: 0o600 });
		writeFileSync(allow, "", { flag: "wx", mode: 0o600 });
		this.made.set(marker, { deny: fileIdentity(deny), allow: fileIdentity(allow) });
		return { deny: [deny], allow: [allow] };
	}

	/** Throws unless a marker's files are the regular files `markerReads` made, neither removed nor replaced. */
	private checkMarkerFiles(marker: string): void {
		const { deny, allow } = this.markerFiles(marker);
		const made = this.made.get(marker);
		if (!made || fileIdentity(deny) !== made.deny || fileIdentity(allow) !== made.allow)
			throw new Error(
				`the marker files of command marker ${marker} are missing or replaced, so its processes cannot be found`,
			);
	}

	async start(): Promise<void> {
		if (this.stopping) throw new Error("the macos reaper was stopped");
		if (this.child) return;
		const { python, markerDir } = this.deps;
		if (!python)
			throw new Error(
				`macos process cleanup needs a python3 from Homebrew or the command line tools, at one of ${PYTHON_CANDIDATES.join(", ")}`,
			);
		mkdirSync(markerDir, { recursive: true, mode: 0o700 });
		const child = spawn(python, [...PYTHON_FLAGS, "-c", REAPER_SOURCE, "serve"], {
			env: {},
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.child = child;
		let stderr = "";
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (data: string) => {
			stderr = (stderr + data).slice(-2000);
		});
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (data: string) => this.onData(data));
		const fail = (why: string) => {
			this.failure ??= why;
			for (const waiting of this.waiting.splice(0)) {
				clearTimeout(waiting.timer);
				waiting.reject(new Error(this.failure));
			}
		};
		// A broken pipe (the reaper closed its input or died mid-request) fails every pending request at once, and the
		// reaper, which can take no further request, is killed. Unhandled, the error would throw in pi's process.
		child.stdin.on("error", (error) => {
			fail(`the macos reaper's input failed: ${error.message}`);
			child.kill("SIGKILL");
		});
		this.exited = new Promise((resolve) => {
			const gone = (why: string) => {
				fail(why);
				resolve();
			};
			child.once("error", (error) => gone(`the macos reaper did not run: ${error.message}`));
			child.once("exit", (code, signal) =>
				gone(`the macos reaper exited (${signal ?? code}): ${stderr.trim().slice(0, 500)}`),
			);
		});
		const info = checked(InfoReply, await this.request({ op: "info" }), "info");
		if (info.sandboxed) throw new Error("the macos reaper runs inside a sandbox, where sandbox_check cannot see");
		if (info.pids < 1) throw new Error("the macos reaper lists no processes");
	}

	async killCommandTree(record: KillRecord): Promise<boolean> {
		const { deny, allow } = this.markerFiles(record.marker);
		if (!this.child || this.failure !== undefined) throw new Error(this.failure ?? "the macos reaper is not started");
		const pause = this.deps.pause ?? ((ms: number) => sleep(ms).then(() => undefined));
		// A process an attempt killed without confirming its exit may still be in a fork that no scan sees, so the next
		// attempt is clean only once it confirms that exit.
		let carry: ReapIdentity[] = [];
		for (let attempt = 0; attempt < KILL_ATTEMPTS; attempt++) {
			// A reap over a missing or replaced marker file could miss every process, so the files are checked around it.
			this.checkMarkerFiles(record.marker);
			const reply = checked(ReapReply, await this.request({ op: "reap", deny, allow, carry }), "reap");
			this.checkMarkerFiles(record.marker);
			this.deps.onReap?.(record.marker, reply);
			carry = reply.unresolved;
			if (reply.survivors.length === 0) {
				rmSync(deny, { force: true });
				rmSync(allow, { force: true });
				this.made.delete(record.marker);
				return true;
			}
			await pause(50 * (attempt + 1));
		}
		return false;
	}

	/** Stops the reaper, with SIGKILL when it has not exited `stopMs` after SIGTERM, then removes the markers. */
	stop(): Promise<void> {
		this.stopping ??= this.stopOnce();
		return this.stopping;
	}

	private async stopOnce(): Promise<void> {
		const child = this.child;
		this.failure ??= "the macos reaper was stopped";
		if (child) {
			child.stdin.end();
			child.kill("SIGTERM");
			const deadline = setTimeout(() => child.kill("SIGKILL"), this.deps.stopMs ?? 1000);
			await this.exited;
			clearTimeout(deadline);
		}
		this.made.clear();
		rmSync(this.deps.markerDir, { recursive: true, force: true });
	}

	private onData(data: string): void {
		this.buffer += data;
		for (let newline = this.buffer.indexOf("\n"); newline !== -1; newline = this.buffer.indexOf("\n")) {
			const line = this.buffer.slice(0, newline);
			this.buffer = this.buffer.slice(newline + 1);
			const waiting = this.waiting.shift();
			if (!waiting) continue;
			clearTimeout(waiting.timer);
			try {
				const reply = JSON.parse(line) as unknown;
				if (typeof reply === "object" && reply !== null && "error" in reply)
					waiting.reject(new Error(`the macos reaper failed: ${String(reply.error)}`));
				else waiting.resolve(reply);
			} catch {
				waiting.reject(new Error("the macos reaper wrote a line that is not JSON"));
			}
		}
	}

	private request(message: Record<string, string | ReapIdentity[]>): Promise<unknown> {
		const child = this.child;
		if (!child || this.failure !== undefined)
			return Promise.reject(new Error(this.failure ?? "the macos reaper is not started"));
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				// A reply that comes later would answer the wrong request, so a late reaper is a broken one.
				this.failure = "the macos reaper did not answer in time";
				child.kill("SIGKILL");
			}, this.deps.timeoutMs ?? 10_000);
			this.waiting.push({ resolve, reject, timer });
			child.stdin.write(`${JSON.stringify(message)}\n`);
		});
	}
}

/** A file's device and inode, or a note that it is missing or not a regular file. */
function fileIdentity(path: string): string {
	try {
		const stat = lstatSync(path, { bigint: true });
		return stat.isFile() ? `${stat.dev}:${stat.ino}` : "not a regular file";
	} catch {
		return "missing";
	}
}

export interface DarwinLiveness {
	cwds: Set<string>;
	tmpDirs: Set<string>;
}

/**
 * The working directory and TMPDIR of every process this user can read on macos, through the reaper's source run
 * once (`proc_pidinfo` and `sysctl KERN_PROCARGS2`, as `/proc` gives them on linux). Undefined when it cannot be known:
 * python fails, or the listing does not show `ownPid` with the working directory `ownCwd` and a readable environment,
 * which every correct listing does.
 */
export function darwinLiveness(python: string | undefined, ownPid: number, ownCwd: string): DarwinLiveness | undefined {
	if (!python) return undefined;
	try {
		const out = execFileSync(python, [...PYTHON_FLAGS, "-c", REAPER_SOURCE, "live", String(ownPid)], {
			env: {},
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
			timeout: 10_000,
			stdio: ["ignore", "pipe", "ignore"],
		});
		const reply = checked(LiveReply, JSON.parse(out), "liveness");
		if (!reply.own.env || reply.own.cwd !== realpathSync(ownCwd)) return undefined;
		return { cwds: new Set(reply.cwds), tmpDirs: new Set(reply.tmpdirs) };
	} catch {
		return undefined;
	}
}
