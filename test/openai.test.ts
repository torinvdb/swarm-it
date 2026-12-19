import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { OpenAICompatibleProvider } from "../src/providers/openai.js";

test("speaks the OpenAI chat completions format", async () => {
  const seen: { path?: string; auth?: string; body?: { model: string; messages: { role: string }[] } } = {};
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "local-model" }] }));
      seen.path = req.url;
      seen.auth = req.headers.authorization;
      seen.body = JSON.parse(body);
      res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }], usage: { prompt_tokens: 11, completion_tokens: 3 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    const p = new OpenAICompatibleProvider({ model: "local-model", baseUrl: `http://127.0.0.1:${port}/v1/`, apiKey: "k" });
    const out = await p.complete({ role: "worker", system: "sys", messages: [{ role: "user", content: "hi" }], maxTokens: 100 });
    assert.equal(out.text, '{"ok":true}');
    assert.deepEqual(out.usage, { inputTokens: 11, outputTokens: 3, estimated: false });
    assert.equal(seen.path, "/v1/chat/completions");
    assert.equal(seen.auth, "Bearer k");
    assert.equal(seen.body?.messages[0].role, "system");
    assert.match(await p.ping(), /available/);
  } finally {
    server.close();
  }
});
