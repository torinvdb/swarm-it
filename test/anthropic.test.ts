import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { AnthropicProvider } from "../src/providers/anthropic.js";

test("speaks the Anthropic Messages API with fallbacks, retries and refusals", async () => {
  const seen: { headers?: Record<string, unknown>; body?: Record<string, unknown> }[] = [];
  let calls = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url?.startsWith("/v1/models/")) return res.end(JSON.stringify({ id: "claude-opus-5-5" }));
      calls++;
      seen.push({ headers: req.headers, body: JSON.parse(body) });
      if (calls === 1) {
        res.statusCode = 529;
        res.setHeader("retry-after", "0.01");
        return res.end(JSON.stringify({ error: { message: "overloaded" } }));
      }
      if (calls === 3) return res.end(JSON.stringify({ content: [], stop_reason: "refusal", usage: { input_tokens: 1, output_tokens: 0 } }));
      res.end(JSON.stringify({ content: [{ type: "thinking", thinking: "" }, { type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 7, output_tokens: 2 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    const p = new AnthropicProvider({ baseUrl: `http://127.0.0.1:${port}`, env: { ANTHROPIC_API_KEY: "k" } });
    const req = { role: "worker", system: "sys", messages: [{ role: "user" as const, content: "hi" }], maxTokens: 100 };
    const out = await p.complete(req);
    assert.equal(out.text, "ok");
    assert.deepEqual(out.usage, { inputTokens: 7, outputTokens: 2, estimated: false });
    assert.equal(calls, 2, "a 529 is retried");
    assert.equal(seen[1].headers?.["x-api-key"], "k");
    assert.equal(seen[1].headers?.["anthropic-beta"], "server-side-fallback-2026-07-01");
    assert.equal(seen[1].body?.fallbacks, "default");
    await assert.rejects(p.complete(req), /declined/);
    assert.match(await p.ping(), /available/);

    const bearer = new AnthropicProvider({ baseUrl: `http://127.0.0.1:${port}`, model: "claude-haiku-5-5", env: { ANTHROPIC_AUTH_TOKEN: "t" } });
    await bearer.complete(req);
    const last = seen[seen.length - 1];
    assert.equal(last.headers?.authorization, "Bearer t");
    assert.equal(last.body?.fallbacks, undefined);
  } finally {
    server.close();
  }
});
