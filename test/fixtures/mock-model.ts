// A local OpenAI-compatible chat completions endpoint on 127.0.0.1 that replays scripted assistant turns and records
// every request. pi 1.7.0 reaches it through a custom provider in `<agent dir>/models.json` (api `openai-completions`),
// which works in a separate pi process, unlike pi-ai's in-memory faux provider. Nothing here touches the network.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface ScriptedToolCall {
	name: string;
	arguments: Record<string, unknown>;
	id?: string;
}

/** One assistant turn: optional text, then optional tool calls. A turn with tool calls ends with `tool_calls`. */
export interface ScriptedTurn {
	text?: string;
	toolCalls?: ScriptedToolCall[];
	/** How long the answer waits before it is sent, as a slow model's would. */
	delayMs?: number;
}

export interface ModelRequest {
	model: string;
	stream: boolean;
	messages: unknown[];
	tools: string[];
	body: Record<string, unknown>;
}

/** A scripted turn, or a function of the request that returns one (to echo a tool result, for instance). */
export type Turn = ScriptedTurn | ((request: ModelRequest) => ScriptedTurn);

export const MOCK_PROVIDER = "ikeda-mock";
export const MOCK_MODEL = "mock-model";
/** Sent as the API key. Obviously fake, so a leak of it is harmless and easy to spot. */
export const MOCK_API_KEY = "ikeda-fake-model-key-not-real";

export interface MockModel {
	/** Base URL including `/v1`, as pi's `baseUrl` wants it. */
	readonly url: string;
	/** Every request in arrival order, across all models. */
	readonly requests: ModelRequest[];
	/** Requests that arrived after the script ran out. Each got a plain "script exhausted" stop turn. */
	readonly overruns: number;
	/** Turns not yet consumed for the main model. */
	readonly pending: number;
	/** Appends turns for the main model. */
	script(...turns: Turn[]): void;
	/** Sends requests for `model` to `responder` instead of the main script (a judge model, for instance). */
	route(model: string, responder: (request: ModelRequest) => ScriptedTurn): void;
	/** A `models.json` object for pi's agent directory, declaring the main model and every routed one. */
	piModels(): Record<string, unknown>;
	close(): Promise<void>;
}

export async function startMockModel(turns: Turn[] = []): Promise<MockModel> {
	const queue: Turn[] = [...turns];
	const requests: ModelRequest[] = [];
	const routes = new Map<string, (request: ModelRequest) => ScriptedTurn>();
	let overruns = 0;

	const next = (request: ModelRequest): ScriptedTurn => {
		const routed = routes.get(request.model);
		if (routed) return routed(request);
		const turn = queue.shift();
		if (!turn) {
			overruns++;
			return { text: "mock-model: script exhausted" };
		}
		return typeof turn === "function" ? turn(request) : turn;
	};

	const server = createServer((req, res) => {
		handle(req, res).catch((error: unknown) => {
			if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: String(error) } }));
		});
	});

	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const path = (req.url ?? "").split("?")[0];
		if (req.method === "GET" && path === "/v1/models") {
			json(res, 200, { object: "list", data: [MOCK_MODEL, ...routes.keys()].map((id) => ({ id, object: "model" })) });
			return;
		}
		if (req.method !== "POST" || path !== "/v1/chat/completions") {
			json(res, 404, { error: { message: `mock-model: no route for ${req.method} ${path}` } });
			return;
		}
		const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
		const tools = Array.isArray(body.tools) ? body.tools : [];
		const request: ModelRequest = {
			model: String(body.model),
			stream: body.stream === true,
			messages: Array.isArray(body.messages) ? body.messages : [],
			tools: tools.map((tool) => String((tool as { function?: { name?: unknown } }).function?.name)),
			body,
		};
		requests.push(request);
		const turn = next(request);
		if (turn.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, turn.delayMs));
		if (res.destroyed) return;
		if (request.stream) stream(res, request.model, turn);
		else json(res, 200, completion(request.model, turn));
	}

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const { port } = server.address() as AddressInfo;
	const url = `http://127.0.0.1:${port}/v1`;

	return {
		url,
		requests,
		get overruns() {
			return overruns;
		},
		get pending() {
			return queue.length;
		},
		script: (...more) => {
			queue.push(...more);
		},
		route: (model, responder) => {
			routes.set(model, responder);
		},
		piModels: () => ({
			providers: {
				[MOCK_PROVIDER]: {
					name: "ikeda mock model",
					baseUrl: url,
					api: "openai-completions",
					apiKey: MOCK_API_KEY,
					compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false },
					models: [MOCK_MODEL, ...routes.keys()].map((id) => ({
						id,
						name: id,
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128000,
						maxTokens: 4096,
					})),
				},
			},
		}),
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

function json(res: ServerResponse, status: number, value: unknown): void {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(value));
}

function toolCalls(turn: ScriptedTurn) {
	return (turn.toolCalls ?? []).map((call, index) => ({
		index,
		id: call.id ?? `call_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
		type: "function" as const,
		function: { name: call.name, arguments: JSON.stringify(call.arguments) },
	}));
}

const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };

function completion(model: string, turn: ScriptedTurn) {
	const calls = toolCalls(turn);
	return {
		id: `chatcmpl-${randomUUID()}`,
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model,
		choices: [
			{
				index: 0,
				message: { role: "assistant", content: turn.text ?? null, ...(calls.length ? { tool_calls: calls } : {}) },
				finish_reason: calls.length ? "tool_calls" : "stop",
			},
		],
		usage,
	};
}

function stream(res: ServerResponse, model: string, turn: ScriptedTurn): void {
	const id = `chatcmpl-${randomUUID()}`;
	const created = Math.floor(Date.now() / 1000);
	const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) =>
		`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices, ...extra })}\n\n`;
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
	res.write(chunk([{ index: 0, delta: { role: "assistant" }, finish_reason: null }]));
	if (turn.text) res.write(chunk([{ index: 0, delta: { content: turn.text }, finish_reason: null }]));
	const calls = toolCalls(turn);
	for (const call of calls) res.write(chunk([{ index: 0, delta: { tool_calls: [call] }, finish_reason: null }]));
	res.write(chunk([{ index: 0, delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }]));
	res.write(chunk([], { usage }));
	res.end("data: [DONE]\n\n");
}
