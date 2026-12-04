// Git smart-HTTP pkt-lines (docs/plan.md P6 `brokers/git.ts`): the receive-pack command list the git broker reads
// before the pack, the report-status it answers with and reads from the upstream, and the upload-pack requests it
// forwards.
import { describe, expect, it } from "vitest";
import {
	acceptedRefs,
	checkUploadPackRequest,
	encodeReportStatus,
	MAX_PKT_LENGTH,
	MAX_REF_BYTES,
	parseReceivePackPrelude,
	parseReportStatus,
	pktLine,
} from "../../src/broker/pktline.ts";

const conformance = { tags: ["conformance"] };
const ZERO = "0".repeat(40);
const A = "a".repeat(40);
const B = "b".repeat(40);
const FLUSH = "0000";
const CAPS = "report-status side-band-64k agent=git/2.45.0";

const pkt = (text: string): string => pktLine(Buffer.from(text)).toString("latin1");
const request = (...parts: string[]): Buffer => Buffer.from(parts.join(""), "latin1");

describe("pktLine", () => {
	it("prefixes a payload with its length, the four length bytes included", () => {
		expect(pktLine(Buffer.from("a\n")).toString()).toBe("0006a\n");
		expect(() => pktLine(Buffer.alloc(65517))).toThrow();
	});
});

describe("parseReceivePackPrelude", () => {
	it("reads the commands and the first line's capabilities up to the flush-pkt, and where the pack starts", () => {
		const body = request(
			pkt(`${A} ${B} refs/heads/feature\0${CAPS}\n`),
			pkt(`${ZERO} ${B} refs/heads/new`),
			FLUSH,
			"PACKdata",
		);
		const prelude = parseReceivePackPrelude(body);
		expect(prelude.commands).toEqual([
			{ oldOid: A, newOid: B, ref: "refs/heads/feature" },
			{ oldOid: ZERO, newOid: B, ref: "refs/heads/new" },
		]);
		expect(prelude.capabilities).toEqual(["report-status", "side-band-64k", "agent=git/2.45.0"]);
		expect(body.subarray(prelude.packOffset).toString()).toBe("PACKdata");
	});

	it("accepts SHA-256 object ids when the capabilities say so", () => {
		const a = "a".repeat(64);
		const b = "b".repeat(64);
		const body = request(pkt(`${a} ${b} refs/heads/x\0report-status object-format=sha256`), FLUSH);
		expect(parseReceivePackPrelude(body).commands[0]?.newOid).toBe(b);
		expect(() => parseReceivePackPrelude(request(pkt(`${a} ${b} refs/heads/x\0report-status`), FLUSH))).toThrow();
	});

	it("refuses object-format declared twice, the same or different", () => {
		for (const caps of [
			"report-status object-format=sha1 object-format=sha1",
			"report-status object-format=sha1 object-format=sha256",
		])
			expect(() => parseReceivePackPrelude(request(pkt(`${A} ${B} refs/heads/x\0${caps}`), FLUSH)), caps).toThrow(
				/object-format/,
			);
	});

	it("refuses a ref name longer than MAX_REF_BYTES", () => {
		const longest = `refs/heads/${"a".repeat(MAX_REF_BYTES - "refs/heads/".length)}`;
		const body = (ref: string) => request(pkt(`${A} ${B} ${ref}\0report-status`), FLUSH);
		expect(parseReceivePackPrelude(body(longest)).commands[0]?.ref).toBe(longest);
		expect(() => parseReceivePackPrelude(body(`${longest}a`))).toThrow(/longer than/);
	});

	it("refuses object ids that are not hex of one length", () => {
		for (const [oldOid, newOid] of [
			["a".repeat(39), B],
			["A".repeat(40), B],
			["g".repeat(40), B],
			[A, "b".repeat(64)],
		])
			expect(() =>
				parseReceivePackPrelude(request(pkt(`${oldOid} ${newOid} refs/heads/x\0report-status`), FLUSH)),
			).toThrow();
		expect(() =>
			parseReceivePackPrelude(
				request(
					pkt(`${A} ${B} refs/heads/x\0report-status`),
					pkt(`${"a".repeat(64)} ${"b".repeat(64)} refs/heads/y`),
					FLUSH,
				),
			),
		).toThrow();
	});

	it("refuses a duplicate ref, a ref outside refs/, and a command that changes nothing", () => {
		expect(() =>
			parseReceivePackPrelude(
				request(pkt(`${A} ${B} refs/heads/x\0report-status`), pkt(`${ZERO} ${B} refs/heads/x`), FLUSH),
			),
		).toThrow(/twice/);
		expect(() => parseReceivePackPrelude(request(pkt(`${A} ${B} HEAD\0report-status`), FLUSH))).toThrow();
		expect(() => parseReceivePackPrelude(request(pkt(`${A} ${B} refs/heads/a b\0report-status`), FLUSH))).toThrow();
		expect(() => parseReceivePackPrelude(request(pkt(`${ZERO} ${ZERO} refs/heads/x\0report-status`), FLUSH))).toThrow();
	});

	it("refuses malformed pkt-lines", () => {
		for (const body of [
			"",
			"00",
			"zzzz",
			"0003",
			"0004",
			"0001",
			"0002",
			`0100${A}`,
			pkt(`${A} ${B} refs/heads/x\0report-status`),
			request(pkt(`${A} ${B} refs/heads/x\0report-status`), pkt(`${A} ${B} refs/heads/y\0again`), FLUSH).toString(
				"latin1",
			),
			request(pkt(`${A} ${B}\0report-status`), FLUSH).toString("latin1"),
			request(pkt(`${A}  ${B} refs/heads/x\0report-status`), FLUSH).toString("latin1"),
			request(pkt(`${A} ${B} refs/heads/x\nmore\0report-status`), FLUSH).toString("latin1"),
		])
			expect(() => parseReceivePackPrelude(Buffer.from(body, "latin1")), JSON.stringify(body.slice(0, 60))).toThrow();
	});

	it("refuses shallow lines, push options, and signed pushes", () => {
		expect(() =>
			parseReceivePackPrelude(request(pkt(`shallow ${A}`), pkt(`${A} ${B} refs/heads/x\0report-status`), FLUSH)),
		).toThrow(/shallow/);
		expect(() =>
			parseReceivePackPrelude(request(pkt(`${A} ${B} refs/heads/x\0report-status push-options`), FLUSH)),
		).toThrow(/push option/);
		expect(() =>
			parseReceivePackPrelude(request(pkt("push-cert\0report-status"), pkt("certificate version 0.1"), FLUSH)),
		).toThrow(/signed/);
		expect(() =>
			parseReceivePackPrelude(request(pkt(`${A} ${B} refs/heads/x\0report-status push-cert=1234`), FLUSH)),
		).toThrow(/signed/);
	});

	it("bounds the command list's bytes and its ref count", () => {
		const many = Array.from({ length: 3 }, (_, index) =>
			pkt(`${ZERO} ${B} refs/heads/b${index}${index === 0 ? "\0report-status" : ""}`),
		);
		expect(parseReceivePackPrelude(request(...many, FLUSH), { maxRefs: 3 }).commands).toHaveLength(3);
		expect(() => parseReceivePackPrelude(request(...many, FLUSH), { maxRefs: 2 })).toThrow(/refs/);
		const body = request(...many, FLUSH);
		expect(() => parseReceivePackPrelude(body, { maxBytes: body.length - 1 })).toThrow(/bytes/);
		expect(
			parseReceivePackPrelude(Buffer.concat([body, Buffer.alloc(100)]), { maxBytes: body.length }).packOffset,
		).toBe(body.length);
	});

	it("refuses a command list with no commands", () => {
		expect(() => parseReceivePackPrelude(Buffer.from(FLUSH))).toThrow();
	});
});

describe("encodeReportStatus", () => {
	it("encodes the unpack result and each ref's ok or ng line, then a flush-pkt", () => {
		const encoded = encodeReportStatus({
			unpack: "ok",
			refs: [
				{ ref: "refs/heads/feature", ok: true },
				{ ref: "refs/heads/main", ok: false, reason: "ikeda: an update of the default branch is refused" },
			],
			sideBand64k: false,
		});
		expect(encoded.toString()).toBe(
			`${pkt("unpack ok\n")}${pkt("ok refs/heads/feature\n")}${pkt("ng refs/heads/main ikeda: an update of the default branch is refused\n")}${FLUSH}`,
		);
	});

	it("wraps the report in side-band channel 1 and closes with a flush-pkt", () => {
		const inner = encodeReportStatus({ unpack: "ok", refs: [{ ref: "refs/heads/x", ok: true }], sideBand64k: false });
		const encoded = encodeReportStatus({ unpack: "ok", refs: [{ ref: "refs/heads/x", ok: true }], sideBand64k: true });
		expect(encoded).toEqual(Buffer.concat([pktLine(Buffer.concat([Buffer.from([1]), inner])), Buffer.from(FLUSH)]));
	});

	it("keeps a reason to one line of printable text", () => {
		const encoded = encodeReportStatus({
			unpack: "unpacker error\nsecond",
			refs: [{ ref: "refs/heads/x", ok: false, reason: "bad\r\nline\u0000" }],
			sideBand64k: false,
		});
		const report = parseReportStatus(encoded, false);
		expect(report.unpack).toBe("unpacker error second");
		expect(report.refs.get("refs/heads/x")).toEqual({ ok: false, reason: "bad line" });
	});

	it("round-trips a reason holding U+2028 or U+2029 as one line", () => {
		const encoded = encodeReportStatus({
			unpack: "ok",
			refs: [{ ref: "refs/heads/x", ok: false, reason: "bad\u2028line\u2029end" }],
			sideBand64k: true,
		});
		const report = parseReportStatus(encoded, true);
		expect(report.refs.get("refs/heads/x")).toEqual({ ok: false, reason: "bad line end" });
	});

	it("refuses a ref name with a space or control character", () => {
		expect(() =>
			encodeReportStatus({ unpack: "ok", refs: [{ ref: "refs/heads/a b", ok: true }], sideBand64k: false }),
		).toThrow();
	});

	it("never throws on the longest accepted ref with the longest reason, each line within one pkt-line", () => {
		const longest = `refs/heads/a${"\u00e9".repeat((MAX_REF_BYTES - "refs/heads/a".length) / 2)}`;
		const accepted = parseReceivePackPrelude(request(pkt(`${A} ${B} ${longest}\0report-status`), FLUSH));
		const ref = accepted.commands[0]?.ref ?? "";
		expect(Buffer.byteLength(ref)).toBe(MAX_REF_BYTES);
		for (const reason of ["\u{1f600}".repeat(70_000), "x".repeat(70_000)]) {
			const encoded = encodeReportStatus({ unpack: "ok", refs: [{ ref, ok: false, reason }], sideBand64k: false });
			const report = parseReportStatus(encoded, false);
			const kept = report.refs.get(ref);
			expect(kept?.ok).toBe(false);
			expect(Buffer.byteLength(kept?.ok === false ? (kept.reason ?? "") : "")).toBeLessThanOrEqual(
				MAX_PKT_LENGTH - 4 - Buffer.byteLength(`ng ${ref} \n`),
			);
		}
	});
});

describe("parseReportStatus", () => {
	it("reads the unpack result and each ref's status", () => {
		const report = parseReportStatus(
			request(pkt("unpack ok\n"), pkt("ok refs/heads/a\n"), pkt("ng refs/heads/b non-fast-forward\n"), FLUSH),
			false,
		);
		expect(report.unpack).toBe("ok");
		expect([...report.refs]).toEqual([
			["refs/heads/a", { ok: true }],
			["refs/heads/b", { ok: false, reason: "non-fast-forward" }],
		]);
		expect(acceptedRefs(report)).toEqual(["refs/heads/a"]);
	});

	it("demultiplexes side-band channel 1 split over several packets, skipping progress", () => {
		const inner = request(pkt("unpack ok\n"), pkt("ok refs/heads/a\n"), FLUSH);
		const band = (channel: number, bytes: Buffer) => pktLine(Buffer.concat([Buffer.from([channel]), bytes]));
		const body = Buffer.concat([
			band(2, Buffer.from("Resolving deltas: 100%\r")),
			band(1, inner.subarray(0, 7)),
			band(2, Buffer.from("remote: hello\n")),
			band(1, inner.subarray(7)),
			Buffer.from(FLUSH),
		]);
		const report = parseReportStatus(body, true);
		expect(acceptedRefs(report)).toEqual(["refs/heads/a"]);
	});

	it("refuses an error on side-band channel 3", () => {
		const body = Buffer.concat([pktLine(Buffer.from("\x03fatal: denied")), Buffer.from(FLUSH)]);
		expect(() => parseReportStatus(body, true)).toThrow(/upstream error/);
	});

	it("records no ref as accepted when the pack did not unpack", () => {
		const report = parseReportStatus(
			request(pkt("unpack index-pack failed\n"), pkt("ok refs/heads/a\n"), FLUSH),
			false,
		);
		expect(report.unpack).toBe("index-pack failed");
		expect(acceptedRefs(report)).toEqual([]);
	});

	it("refuses invalid UTF-8 and a control character in a status ref or the unpack line", () => {
		const bytes = (...parts: (string | Buffer)[]): Buffer =>
			Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part, "latin1") : part)));
		for (const body of [
			request(pkt("unpack ok\n"), pkt("ok refs/heads/a\u0000\n"), FLUSH),
			request(pkt("unpack ok\n"), pkt("ok refs/heads/\u001b[31ma\n"), FLUSH),
			request(pkt("unpack ok\n"), pkt("ng refs/heads/\u0000a reason\n"), FLUSH),
			request(pkt("unpack ok\u0000\n"), pkt("ok refs/heads/a\n"), FLUSH),
			bytes(pkt("unpack ok\n"), pktLine(Buffer.from([0x6f, 0x6b, 0x20, 0x72, 0xff, 0xfe, 0x0a])), FLUSH),
			bytes(pkt("unpack ok\n"), pktLine(Buffer.from("ng refs/heads/a bad \xc3(\n", "latin1")), FLUSH),
		])
			expect(() => parseReportStatus(body, false), JSON.stringify(body.toString("latin1"))).toThrow();
	});

	it("refuses a control character in an ng reason", () => {
		for (const line of ["ng refs/heads/a bad\u001b[31m\n", "ng refs/heads/a bad\u0007\n", "ng refs/heads/a bad\r\n"])
			expect(() => parseReportStatus(request(pkt("unpack ok\n"), pkt(line), FLUSH), false), line).toThrow();
	});

	it("refuses a report that is cut short, out of order, repeats a ref, or holds unknown lines", () => {
		for (const body of [
			request(pkt("unpack ok\n"), pkt("ok refs/heads/a\n")),
			request(pkt("ok refs/heads/a\n"), FLUSH),
			request(pkt("unpack ok\n"), pkt("ok refs/heads/a\n"), pkt("ok refs/heads/a\n"), FLUSH),
			request(pkt("unpack ok\n"), pkt("option refname refs/heads/a\n"), FLUSH),
			request(pkt("unpack ok\n"), pkt("ng refs/heads/a\n"), FLUSH),
			request(pkt("unpack ok\n"), FLUSH, "trailing"),
		])
			expect(() => parseReportStatus(body, false), body.toString()).toThrow();
	});
});

describe("checkUploadPackRequest", () => {
	const DELIM = "0001";
	it("takes protocol v0 negotiation and protocol v2's ls-refs and fetch", () => {
		for (const body of [
			request(pkt(`want ${A} multi_ack_detailed side-band-64k thin-pack ofs-delta agent=git/2.45.0\n`), FLUSH),
			request(pkt(`want ${A}\n`), pkt(`shallow ${B}\n`), pkt("deepen 1\n"), FLUSH, pkt(`have ${B}\n`), pkt("done\n")),
			request(
				pkt("command=ls-refs\n"),
				pkt("agent=git/2.45.0\n"),
				pkt("object-format=sha1\n"),
				DELIM,
				pkt("peel\n"),
				pkt("symrefs\n"),
				pkt("ref-prefix refs/heads/\n"),
				FLUSH,
			),
			request(
				pkt("command=fetch\n"),
				pkt("agent=git/2.45.0\n"),
				DELIM,
				pkt("thin-pack\n"),
				pkt("ofs-delta\n"),
				pkt("filter blob:none\n"),
				pkt(`want ${A}\n`),
				pkt(`have ${B}\n`),
				pkt("done\n"),
				FLUSH,
			),
		])
			expect(() => checkUploadPackRequest(body), body.toString()).not.toThrow();
	});

	it(
		"refuses opaque bytes, unknown lines, free-text server options, and cut or unterminated requests",
		conformance,
		() => {
			for (const body of [
				Buffer.from("not a pkt-line"),
				Buffer.alloc(0),
				request(pkt("hello there\n"), FLUSH),
				request(pkt("command=fetch\n"), DELIM, pkt("server-option=anything\n"), FLUSH),
				request(pkt(`want ${A} two words\x00\n`), FLUSH),
				request(pkt(`want ${A.slice(1)}\n`), FLUSH),
				request(pkt(`want ${A}\n`)),
				request(pkt(`want ${A}\n`), "0002"),
				request(pkt(`want ${A}\n`), FLUSH, "00"),
				request(pkt(`want ${A}\n`), FLUSH, "zzzz"),
				request(pkt(`filter ${"x".repeat(1025)}\n`), FLUSH),
			])
				expect(() => checkUploadPackRequest(body), body.toString()).toThrow();
		},
	);
});
