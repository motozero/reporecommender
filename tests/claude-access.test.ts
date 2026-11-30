// Unit tests for how Claude requests are routed. They run offline with a fake
// AI binding and a stubbed fetch, so no gateway or model is called.
//
// Run: npm test

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { callClaude, claudeAccess, MODELS, supportsTemperature, type AiGatewayBinding } from "../src/claude.ts";

type GatewayRequest = Parameters<ReturnType<AiGatewayBinding["gateway"]>["run"]>[0];
type Seen = { gatewayId?: string; request?: GatewayRequest };
type FetchCall = { url: string; key: string | null };

function fakeAi(status: number, text: string, seen: Seen): AiGatewayBinding {
  return {
    gateway(gatewayId) {
      seen.gatewayId = gatewayId;
      return {
        async run(request) {
          seen.request = request;
          const body = status === 200 ? { content: [{ type: "text", text }] } : { error: { message: text } };
          return new Response(JSON.stringify(body), { status });
        },
      };
    },
  };
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function stubFetch(text: string, calls: FetchCall[]): void {
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), key: new Headers(init?.headers).get("x-api-key") });
    return new Response(JSON.stringify({ content: [{ type: "text", text }] }), { status: 200 });
  };
}

describe("Claude access", () => {
  it("prefers the AI Gateway when the binding and gateway id are set", () => {
    const access = claudeAccess({ AI: fakeAi(200, "", {}), AI_GATEWAY_ID: " reporecommender-com ", ANTHROPIC_API_KEY: "sk-ant-test" });
    assert.equal(access?.via, "gateway");
    assert.equal(access?.via === "gateway" ? access.gatewayId : null, "reporecommender-com");
  });

  it("uses the direct key without the binding, and nothing without either", () => {
    assert.deepEqual(claudeAccess({ ANTHROPIC_API_KEY: "sk-ant-test" }), { via: "direct", apiKey: "sk-ant-test" });
    assert.equal(claudeAccess({ AI_GATEWAY_ID: "reporecommender-com" }), null);
    assert.equal(claudeAccess({}), null);
  });

  it("sends Messages API requests through the gateway with no provider key", async () => {
    const seen: Seen = {};
    const calls: FetchCall[] = [];
    stubFetch("direct", calls);
    const access = claudeAccess({ AI: fakeAi(200, "from gateway", seen), AI_GATEWAY_ID: "reporecommender-com" });
    assert.ok(access);
    const text = await callClaude({ access, model: "claude-test", user: "hi", feature: "rank" });
    assert.equal(text, "from gateway");
    assert.equal(seen.gatewayId, "reporecommender-com");
    assert.equal(seen.request?.provider, "anthropic");
    assert.equal(seen.request?.endpoint, "v1/messages");
    assert.equal(seen.request?.headers["x-api-key"], undefined);
    assert.equal(seen.request?.headers["anthropic-version"], "2023-06-01");
    assert.deepEqual(seen.request?.headers["cf-aig-metadata"], { app: "reporecommender", feature: "rank" });
    assert.equal((seen.request?.query as { model?: string } | undefined)?.model, "claude-test");
    assert.equal(calls.length, 0);
  });

  it("falls back to Anthropic directly when the gateway has no usable key", async () => {
    const calls: FetchCall[] = [];
    stubFetch("from anthropic", calls);
    const access = claudeAccess({ AI: fakeAi(401, "missing key", {}), AI_GATEWAY_ID: "reporecommender-com", ANTHROPIC_API_KEY: "sk-ant-test" });
    assert.ok(access);
    const text = await callClaude({ access, model: "claude-test", user: "hi" });
    assert.equal(text, "from anthropic");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, "https://api.anthropic.com/v1/messages");
    assert.equal(calls[0]?.key, "sk-ant-test");
  });

  it("leaves temperature out for Opus 5.5 and keeps it for older models", async () => {
    assert.equal(supportsTemperature(MODELS.extract), false);
    assert.equal(supportsTemperature(MODELS.reason), false);
    assert.equal(supportsTemperature("claude-sonnet-4-6"), true);
    const seen: Seen = {};
    const access = claudeAccess({ AI: fakeAi(200, "ok", seen), AI_GATEWAY_ID: "reporecommender-com" });
    assert.ok(access);
    await callClaude({ access, model: MODELS.reason, user: "hi", temperature: 0.2 });
    assert.equal("temperature" in (seen.request?.query as Record<string, unknown>), false);
    await callClaude({ access, model: "claude-sonnet-4-6", user: "hi", temperature: 0 });
    assert.equal((seen.request?.query as { temperature?: number }).temperature, 0);
  });

  it("explains a refusal instead of returning empty text", async () => {
    const refusingAi: AiGatewayBinding = {
      gateway: () => ({
        run: async () => new Response(JSON.stringify({ stop_reason: "refusal", content: [] }), { status: 200 }),
      }),
    };
    const access = claudeAccess({ AI: refusingAi, AI_GATEWAY_ID: "reporecommender-com" });
    assert.ok(access);
    await assert.rejects(callClaude({ access, model: MODELS.extract, user: "hi" }), /Claude declined this request/);
  });

  it("returns real Anthropic errors from the gateway without a second call", async () => {
    const calls: FetchCall[] = [];
    stubFetch("from anthropic", calls);
    const access = claudeAccess({ AI: fakeAi(429, "rate limited", {}), AI_GATEWAY_ID: "reporecommender-com", ANTHROPIC_API_KEY: "sk-ant-test" });
    assert.ok(access);
    await assert.rejects(callClaude({ access, model: "claude-test", user: "hi" }), /Anthropic 429/);
    assert.equal(calls.length, 0);
  });
});
