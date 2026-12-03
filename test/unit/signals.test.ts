// ikeda's process-wide SIGTERM, SIGINT, and SIGHUP listeners (src/pi/signals.ts), over a fake signal host.
import { describe, expect, it } from "vitest";
import { type ShutdownSignal, type SignalHost, signalGuard } from "../../src/pi/signals.ts";

function fakeHost(existing: Partial<Record<ShutdownSignal, Array<() => void>>> = {}) {
	const listeners: Record<ShutdownSignal, Array<() => void>> = {
		SIGTERM: [...(existing.SIGTERM ?? [])],
		SIGINT: [...(existing.SIGINT ?? [])],
		SIGHUP: [...(existing.SIGHUP ?? [])],
	};
	const exits: number[] = [];
	const host: SignalHost = {
		on(signal, handler) {
			listeners[signal].push(handler);
		},
		listeners: (signal) => [...listeners[signal]],
		exit: (code) => {
			exits.push(code);
		},
		slot: {},
	};
	const signal = (name: ShutdownSignal = "SIGTERM") => {
		for (const listener of [...listeners[name]]) listener();
	};
	return { host, listeners, exits, signal };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("ikeda's signal listeners", () => {
	for (const [name, code] of [
		["SIGTERM", 143],
		["SIGINT", 130],
		["SIGHUP", 129],
	] as const) {
		it(`run the attached shutdown, then exit ${code} on ${name}, with only listeners older than them`, async () => {
			const { host, exits, signal } = fakeHost({ [name]: [() => undefined] });
			const order: string[] = [];
			signalGuard(host).attach(async () => {
				order.push("shutdown");
			});
			signal(name);
			await settle();
			order.push(`exit ${exits.join(",")}`);
			expect(order).toEqual(["shutdown", `exit ${code}`]);
		});
	}

	it("act when srt's listener (one function on SIGINT and SIGTERM) was added after them", async () => {
		const { host, listeners, exits, signal } = fakeHost();
		let shutdowns = 0;
		signalGuard(host).attach(async () => {
			shutdowns++;
		});
		const srt = () => undefined;
		listeners.SIGTERM.push(srt);
		listeners.SIGINT.push(srt);
		signal("SIGINT");
		await settle();
		expect(shutdowns).toBe(1);
		expect(exits).toEqual([130]);
	});

	it("do nothing for a signal pi's mode handles, and act for one it does not", async () => {
		const { host, listeners, exits, signal } = fakeHost();
		let shutdowns = 0;
		signalGuard(host).attach(async () => {
			shutdowns++;
		});
		// pi's print and rpc modes: a handler each for SIGTERM and SIGHUP, none for SIGINT.
		listeners.SIGTERM.unshift(() => undefined);
		listeners.SIGHUP.unshift(() => undefined);
		signal("SIGTERM");
		signal("SIGHUP");
		await settle();
		expect(shutdowns).toBe(0);
		expect(exits).toEqual([]);
		signal("SIGINT");
		await settle();
		expect(shutdowns).toBe(1);
		expect(exits).toEqual([130]);
	});

	it("do nothing in interactive mode, whatever the signal", async () => {
		const { host, exits, signal } = fakeHost();
		const guard = signalGuard(host);
		let shutdowns = 0;
		guard.attach(async () => {
			shutdowns++;
		});
		guard.setMode("tui");
		for (const name of ["SIGTERM", "SIGINT", "SIGHUP"] as const) signal(name);
		await settle();
		expect(shutdowns).toBe(0);
		expect(exits).toEqual([]);
	});

	it("are installed once per host, and run the newest attached shutdown (a reload)", async () => {
		const { host, listeners, signal } = fakeHost();
		const ran: string[] = [];
		const detachOld = signalGuard(host).attach(async () => {
			ran.push("old");
		});
		detachOld();
		signalGuard(host).attach(async () => {
			ran.push("new");
		});
		expect(listeners.SIGTERM).toHaveLength(1);
		signal("SIGTERM");
		await settle();
		expect(ran).toEqual(["new"]);
	});

	it("exit within their bound when the shutdown hangs, and at once on a second signal", async () => {
		const { host, exits, signal } = fakeHost();
		const guard = signalGuard(host, 20);
		guard.attach(() => new Promise(() => undefined));
		signal();
		await settle();
		expect(exits).toEqual([]);
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(exits).toEqual([143]);
		const second = fakeHost();
		signalGuard(second.host, 10_000).attach(() => new Promise(() => undefined));
		second.signal("SIGINT");
		second.signal("SIGHUP");
		expect(second.exits).toEqual([129]);
	});

	it("exit when the shutdown throws, or when none is attached", async () => {
		const { host, exits, signal } = fakeHost();
		signalGuard(host).attach(async () => {
			throw new Error("cleanup failed");
		});
		signal();
		await settle();
		expect(exits).toEqual([143]);
		const bare = fakeHost();
		signalGuard(bare.host);
		bare.signal("SIGINT");
		await settle();
		expect(bare.exits).toEqual([130]);
	});
});
