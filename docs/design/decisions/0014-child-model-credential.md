---
title: "0014: where the child's model credential lives"
status: open
date: 2026-08-17
call: "The child's model credential"
---

# 0014: where the child's model credential lives

## Context

A child must reach the model API without holding the credential (`../goals-and-shape.md`, "Open calls", "The child's model credential"). The lane sits on v0's path with four gates the spawner spike must confirm: (a) the provider accepts an `http://127.0.0.2:<port>` `baseUrl` with the per-child token as `apiKey` and the request leaves through srt's proxy; (b) streaming and `cache_read_input_tokens` survive the hop unchanged; (c) which credential the lane injects (API key simple, OAuth token unverified); (d) the lane reads bodies for tools count and `tool_choice`.

## Options

- The model lane in the broker (default): holds the credential, injects it, meters per role and model, enforces ceilings; the child sees a base URL and a token in `models.json`'s `apiKey`, which pi sends only because the child's config dir has no `auth.json` (a stored credential resolves first, `pi-mono packages/ai/src/auth/resolve.ts:63-109`, `pi-mono packages/coding-agent/src/core/provider-composer.ts:341-357`), and the token is the port boundary too, since srt allowlists the bare alias and not a port.
- srt 0.0.73's experimental TLS termination with credential injection: no proxy process, but experimental.
- The key inside the child with egress allowlisted to the API host only: simplest, weakest, a declared degradation.

## Decision

Open; the spike decides which gates hold and the human decides the route. The plan starts on the lane with the fallback ordering: if (a) or (b) fails, v0 uses the declared-degradation route and the lane moves to v0.5.

## Consequences

- Default: ikeda-sandbox builds the lane in v0; cost and cache-hit reporting come from the lane. Fallback: v0's cost report reads the children's session usage records instead, the srt policy allowlists the provider host, the run summary records the degradation, and the lane slice moves to v0.5 unchanged. TLS termination: the lane's metering and ceilings move into srt's `filterRequest` hook, which is experimental and would need its own spike.
- Blocked on the call: the model-lane slice in v0 starts after the gates spike; the launcher slice does not wait.

## Evidence

The four gates in `../reviews/00-goals-and-shape.draft3.review.md`, gap 2; the spike's decision record when it lands. From `../reviews/founding-docs.review.md` ("Sandbox and lanes"), verified against srt 0.0.49 and 0.0.67: `allowedDomains` entries with a `:port` suffix are rejected by srt's config schema at load (`dist/sandbox/sandbox-config.js:12-14`, applied at `:566-568`; matching is host-only, 0.0.67 `dist/sandbox/domain-pattern.js:23-34`), so the lane's allow rule is the bare `127.0.0.2` and its token check is what separates one lane's port from another's; a request to `http://127.0.0.2:<port>` reaches srt's proxy because undici's `EnvHttpProxyAgent` matches `NO_PROXY` by exact host or dot-suffix only (`lib/dispatcher/env-http-proxy-agent.js:81-132`) and srt's `NO_PROXY` has no `127.0.0.0/8` (0.0.67 `dist/sandbox/sandbox-utils.js:430-438`), and srt's proxy forwards plain-HTTP absolute-URI requests to an allowlisted host on any port (`dist/sandbox/http-proxy.js:165-198`), while pi-ai's anthropic client never sets its own `fetch` (`pi-mono packages/ai/src/api/anthropic-messages.ts:872-934`), which is why gate (a) is expected to hold; the spike adds a probe that the credential header the lane receives (`x-api-key` for anthropic, `Authorization: Bearer` for openai-completions) carries the token and not a stored key (`../sandbox-and-brokers.md`, "The per-child config dir").
