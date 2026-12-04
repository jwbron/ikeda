// Git smart-HTTP pkt-lines for the git broker (docs/plan.md P6 `brokers/git.ts`, design "Credentials and brokers"). Pure.
// Written from git's documentation of the pack protocol (gitprotocol-pack, gitprotocol-common), protocol v0 and v1.
//
// A pkt-line is four hex digits giving its length, the four included, then the payload, at most 65520 bytes in all.
// `0000` is the flush-pkt. A receive-pack request is a command list (`<old> <new> <ref>`, the first line carrying the
// client's capabilities after a NUL) ended by a flush-pkt, then the pack. The broker reads only that command list, and
// refuses what it does not handle: shallow lines, push options, and signed pushes (push-cert). Its answer, and the
// upstream's, is a report-status: `unpack <result>`, then `ok <ref>` or `ng <ref> <reason>` per ref, then a flush-pkt,
// carried on side-band channel 1 when the client asked for side-band-64k.

/** The longest pkt-line, its four length bytes included. */
export const MAX_PKT_LENGTH = 65520;
/** The most bytes of a receive-pack command list the broker reads, by default. */
export const DEFAULT_PRELUDE_BYTES = 64 * 1024;
/** The most ref updates one push may carry, by default. */
export const DEFAULT_MAX_REFS = 64;
/** The longest reason or unpack message the broker writes into a report-status line. */
const MAX_REASON_LENGTH = 1024;
/** The longest ref name, in UTF-8 bytes, the broker accepts in a command or writes into a report-status. */
export const MAX_REF_BYTES = 4096;

const FLUSH = Buffer.from("0000");
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** One pkt-line around `payload`. */
export function pktLine(payload: Buffer): Buffer {
	const length = payload.length + 4;
	if (length > MAX_PKT_LENGTH) throw new Error(`a pkt-line holds at most ${MAX_PKT_LENGTH - 4} bytes`);
	return Buffer.concat([Buffer.from(length.toString(16).padStart(4, "0")), payload]);
}

/** One read pkt-line: its payload, or null for the flush-pkt, and the offset after it. */
interface Pkt {
	payload: Buffer | null;
	next: number;
}

/** Reads the pkt-line at `offset` of `buf`, which must hold all of it. Throws on a malformed or cut one. */
function readPkt(buf: Buffer, offset: number): Pkt {
	if (offset + 4 > buf.length) throw new Error("the pkt-line stream ends before a flush-pkt");
	const header = buf.toString("latin1", offset, offset + 4);
	if (!/^[0-9a-fA-F]{4}$/.test(header)) throw new Error("malformed pkt-line length");
	const length = Number.parseInt(header, 16);
	if (length === 0) return { payload: null, next: offset + 4 };
	// 0001 and 0002 (delim and response-end) are protocol v2 only, 0003 is invalid, 0004 is an empty line.
	if (length <= 4) throw new Error(`unexpected pkt-line ${header}`);
	if (length > MAX_PKT_LENGTH) throw new Error("pkt-line longer than the protocol allows");
	if (offset + length > buf.length) throw new Error("the pkt-line stream ends inside a pkt-line");
	return { payload: buf.subarray(offset + 4, offset + length), next: offset + length };
}

/** A payload with one trailing LF dropped. */
const stripLf = (payload: Buffer): Buffer =>
	payload.length > 0 && payload[payload.length - 1] === 0x0a ? payload.subarray(0, -1) : payload;

export interface ReceiveCommand {
	oldOid: string;
	newOid: string;
	ref: string;
}

export interface ReceivePackPrelude {
	commands: ReceiveCommand[];
	capabilities: string[];
	/** The offset in the request body just after the command list's flush-pkt, where the pack (if any) starts. */
	packOffset: number;
}

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_OID = /^0+$/;
/** A printable ASCII token: a capability. */
const TOKEN = /^[\x21-\x7e]+$/;
/** No space, control character, or DEL. */
const NO_BLANK = /^[^\s\p{Cc}]+$/u;

function oidLength(capabilities: readonly string[]): number {
	const formats = capabilities.filter((capability) => capability.startsWith("object-format="));
	if (formats.length > 1) throw new Error("the capabilities declare object-format more than once");
	const format = formats[0];
	if (format === undefined || format === "object-format=sha1") return 40;
	if (format === "object-format=sha256") return 64;
	throw new Error(`unknown ${format}`);
}

function parseCommand(text: string, oidLen: number): ReceiveCommand {
	const parts = text.split(" ");
	if (parts.length !== 3) throw new Error("malformed command line");
	const [oldOid = "", newOid = "", ref = ""] = parts;
	if (!OID.test(oldOid) || !OID.test(newOid)) throw new Error("an object id is not lower-case hex of 40 or 64 digits");
	if (oldOid.length !== oidLen || newOid.length !== oidLen)
		throw new Error(`object ids must all be ${oidLen} digits, as the object format says`);
	if (ZERO_OID.test(oldOid) && ZERO_OID.test(newOid)) throw new Error(`the command for ${ref} changes nothing`);
	if (!ref.startsWith("refs/") || !NO_BLANK.test(ref)) throw new Error("malformed ref name");
	if (Buffer.byteLength(ref) > MAX_REF_BYTES) throw new Error(`a ref name is longer than ${MAX_REF_BYTES} bytes`);
	return { oldOid, newOid, ref };
}

/**
 * The command list at the start of a receive-pack request body. Throws when it is malformed, holds more than
 * `maxRefs` commands, does not end within `maxBytes`, or uses what the broker refuses (shallow, push options, signed
 * pushes), and on object ids of mixed or unexpected length and a ref named twice.
 */
export function parseReceivePackPrelude(
	buf: Buffer,
	options: { maxBytes?: number; maxRefs?: number } = {},
): ReceivePackPrelude {
	const maxBytes = options.maxBytes ?? DEFAULT_PRELUDE_BYTES;
	const maxRefs = options.maxRefs ?? DEFAULT_MAX_REFS;
	const commands: ReceiveCommand[] = [];
	const refs = new Set<string>();
	let capabilities: string[] = [];
	let oidLen = 40;
	let offset = 0;
	for (;;) {
		if (offset + 4 > maxBytes) throw new Error(`the push's command list is longer than ${maxBytes} bytes`);
		const pkt = readPkt(buf, offset);
		if (pkt.next > maxBytes) throw new Error(`the push's command list is longer than ${maxBytes} bytes`);
		offset = pkt.next;
		if (pkt.payload === null) break;
		let line: string;
		try {
			line = utf8.decode(stripLf(pkt.payload));
		} catch {
			throw new Error("a command line is not UTF-8");
		}
		if (line.startsWith("shallow ")) throw new Error("a push from a shallow repository is refused");
		const nul = line.indexOf("\0");
		if (commands.length === 0) {
			if (nul < 0) throw new Error("the first command line carries no capabilities");
			capabilities = line
				.slice(nul + 1)
				.split(" ")
				.filter((capability) => capability !== "");
			if (!capabilities.every((capability) => TOKEN.test(capability))) throw new Error("malformed capability");
			if (line.startsWith("push-cert") || capabilities.some((capability) => capability.startsWith("push-cert")))
				throw new Error("a signed push (push-cert) is refused");
			if (capabilities.includes("push-options")) throw new Error("push options are refused");
			oidLen = oidLength(capabilities);
			line = line.slice(0, nul);
		} else if (nul >= 0) throw new Error("only the first command line carries capabilities");
		if (/[\n\r]/.test(line)) throw new Error("malformed command line");
		const command = parseCommand(line, oidLen);
		if (refs.has(command.ref)) throw new Error(`the push names ${command.ref} twice`);
		refs.add(command.ref);
		commands.push(command);
		if (commands.length > maxRefs) throw new Error(`the push updates more than ${maxRefs} refs`);
	}
	if (commands.length === 0) throw new Error("the push carries no commands");
	return { commands, capabilities, packOffset: offset };
}

export type RefStatus = { ref: string; ok: true } | { ref: string; ok: false; reason: string };

/**
 * Text kept to one line of printable characters: each run of control characters or U+2028 and U+2029 (line breaks to
 * a JavaScript `.`, so a parsed report-status line would not match) a space, the ends trimmed.
 */
const oneLine = (text: string): string =>
	text
		.replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
		.trim()
		.slice(0, MAX_REASON_LENGTH);

/** `text` cut to at most `maxBytes` UTF-8 bytes, on a character boundary. */
function truncateUtf8(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text) <= maxBytes) return text;
	let kept = "";
	let bytes = 0;
	for (const character of text) {
		const size = Buffer.byteLength(character);
		if (bytes + size > maxBytes) break;
		kept += character;
		bytes += size;
	}
	return kept;
}

/**
 * A report-status for the body of an HTTP 200 receive-pack answer. `unpack` is `ok` or the unpacker's error. Each ref
 * gets `ok <ref>` or `ng <ref> <reason>`. With `sideBand64k` the report goes on side-band channel 1, then a flush-pkt.
 */
export function encodeReportStatus(report: {
	unpack: string;
	refs: readonly RefStatus[];
	sideBand64k: boolean;
}): Buffer {
	const unpack = oneLine(report.unpack) || "failed";
	const lines = [`unpack ${unpack}\n`];
	for (const status of report.refs) {
		if (!NO_BLANK.test(status.ref) || Buffer.byteLength(status.ref) > MAX_REF_BYTES)
			throw new Error("malformed ref name in a report-status");
		if (status.ok) {
			lines.push(`ok ${status.ref}\n`);
			continue;
		}
		// The reason gets what is left of one pkt-line after `ng <ref> ` and the LF, so no accepted ref can overflow it.
		const budget = MAX_PKT_LENGTH - 4 - Buffer.byteLength(`ng ${status.ref} \n`);
		lines.push(`ng ${status.ref} ${truncateUtf8(oneLine(status.reason) || "refused", budget)}\n`);
	}
	const inner = Buffer.concat([...lines.map((line) => pktLine(Buffer.from(line))), FLUSH]);
	if (!report.sideBand64k) return inner;
	const chunk = MAX_PKT_LENGTH - 5;
	const packets: Buffer[] = [];
	for (let start = 0; start < inner.length; start += chunk)
		packets.push(pktLine(Buffer.concat([Buffer.from([1]), inner.subarray(start, start + chunk)])));
	return Buffer.concat([...packets, FLUSH]);
}

/** Reads pkt-lines from the start of `buf` to a flush-pkt, which must end `buf`. Returns the payloads. */
function readToFlush(buf: Buffer): Buffer[] {
	const payloads: Buffer[] = [];
	let offset = 0;
	for (;;) {
		const pkt = readPkt(buf, offset);
		offset = pkt.next;
		if (pkt.payload === null) break;
		payloads.push(pkt.payload);
	}
	if (offset !== buf.length) throw new Error("bytes after the report-status's flush-pkt");
	return payloads;
}

export interface ReportStatus {
	/** `ok`, or the upstream unpacker's error. */
	unpack: string;
	refs: Map<string, { ok: boolean; reason?: string }>;
}

/**
 * An upstream's report-status, side-band channel 1 demultiplexed first when `sideBand64k` is on (channel 2 progress
 * is skipped, channel 3 is the upstream's fatal error and throws). Throws on anything but a whole, well-formed report.
 */
export function parseReportStatus(buf: Buffer, sideBand64k: boolean): ReportStatus {
	let inner = buf;
	if (sideBand64k) {
		const data: Buffer[] = [];
		for (const payload of readToFlush(buf)) {
			const channel = payload[0];
			if (channel === 1) data.push(payload.subarray(1));
			else if (channel === 3) throw new Error(`upstream error: ${oneLine(payload.subarray(1).toString("utf8"))}`);
			else if (channel !== 2) throw new Error("unknown side-band channel");
		}
		inner = Buffer.concat(data);
	}
	const payloads = readToFlush(inner);
	let lines: string[];
	try {
		lines = payloads.map((payload) => utf8.decode(stripLf(payload)));
	} catch {
		throw new Error("the report-status is not UTF-8");
	}
	const [first, ...rest] = lines;
	if (first === undefined || !first.startsWith("unpack "))
		throw new Error("the report-status does not start with unpack");
	const unpack = first.slice("unpack ".length);
	if (/\p{Cc}/u.test(unpack)) throw new Error("the report-status's unpack line holds a control character");
	if (rest.length === 0) throw new Error("the report-status names no ref");
	const refs = new Map<string, { ok: boolean; reason?: string }>();
	for (const line of rest) {
		const match = /^(ok|ng) (\S+)(?: (.+))?$/.exec(line);
		const [, verdict, ref = "", reason] = match ?? [];
		if (!match || (verdict === "ok") !== (reason === undefined)) throw new Error("malformed report-status line");
		if (!NO_BLANK.test(ref)) throw new Error("malformed ref name in the report-status");
		if (reason !== undefined && /\p{Cc}/u.test(reason))
			throw new Error("the report-status's ng reason holds a control character");
		if (refs.has(ref)) throw new Error(`the report-status names ${ref} twice`);
		refs.set(ref, verdict === "ok" ? { ok: true } : { ok: false, reason: oneLine(reason ?? "") || "refused" });
	}
	return { unpack, refs };
}

/** An argument the client chooses as text: printable ASCII, no space. */
const ARG = "[\\x21-\\x7e]{1,1024}";
const OID_TEXT = "(?:[0-9a-f]{40}|[0-9a-f]{64})";
/**
 * The lines an upload-pack request may hold, protocol v0 and v1 negotiation (gitprotocol-pack) and protocol v2's
 * `ls-refs`, `fetch`, and `object-info` commands (gitprotocol-v2). `server-option` is not among them: it would carry
 * free text to the upstream.
 */
const UPLOAD_PACK_LINES: readonly RegExp[] = [
	new RegExp(`^want ${OID_TEXT}(?: [\\x21-\\x7e]{1,256}){0,64}$`),
	new RegExp(`^(?:have|shallow|oid) ${OID_TEXT}$`),
	/^(?:deepen|deepen-since) [0-9]{1,20}$/,
	new RegExp(`^(?:deepen-not|filter|want-ref|ref-prefix|packfile-uris) ${ARG}$`),
	/^(?:done|thin-pack|no-progress|include-tag|ofs-delta|deepen-relative|sideband-all|wait-for-done|peel|symrefs|unborn|size)$/,
	/^command=(?:ls-refs|fetch|object-info)$/,
	new RegExp(`^(?:agent|session-id)=${ARG}$`),
	/^object-format=(?:sha1|sha256)$/,
];

/**
 * Throws unless `buf` is a whole upload-pack request: pkt-lines to its end (flush-pkts, and protocol v2's delim-pkt),
 * each line one of `UPLOAD_PACK_LINES`, ending with a flush-pkt or a `done` line. Anything else, opaque bytes
 * included, is refused, so a read carries only negotiation to the upstream.
 */
export function checkUploadPackRequest(buf: Buffer): void {
	let offset = 0;
	let last: "flush" | "delim" | "done" | "line" | undefined;
	while (offset < buf.length) {
		if (offset + 4 > buf.length) throw new Error("the request ends inside a pkt-line");
		if (buf.toString("latin1", offset, offset + 4) === "0001") {
			offset += 4;
			last = "delim";
			continue;
		}
		const pkt = readPkt(buf, offset);
		offset = pkt.next;
		if (pkt.payload === null) {
			last = "flush";
			continue;
		}
		const line = stripLf(pkt.payload).toString("latin1");
		if (!UPLOAD_PACK_LINES.some((pattern) => pattern.test(line)))
			throw new Error("the request holds a line that is not upload-pack negotiation");
		last = line === "done" ? "done" : "line";
	}
	if (last !== "flush" && last !== "done") throw new Error("the request does not end with a flush-pkt or done");
}

/** The refs the upstream confirmed, in report order: none unless the pack unpacked. */
export function acceptedRefs(report: ReportStatus): string[] {
	if (report.unpack !== "ok") return [];
	return [...report.refs].flatMap(([ref, status]) => (status.ok ? [ref] : []));
}
