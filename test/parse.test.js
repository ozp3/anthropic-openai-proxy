const test = require("node:test");
const assert = require("node:assert");
const p = require("../anthropic-to-openai-proxy.js");

const S = new Map([
  ["Bash", { properties: { command: { type: "string" }, timeout: { type: "number" } } }],
  ["mcp__claude-in-chrome__navigate", { properties: { url: { type: "string" } } }],
  ["Write", { properties: { content: { type: "string" }, file_path: { type: "string" } } }],
]);
const call = (name, params, close = true) =>
  `<tool_call>\n<function=${name}>\n` +
  Object.entries(params).map(([k, v]) => `<parameter=${k}>\n${v}\n</parameter>\n`).join("") +
  (close ? "</function>\n</tool_call>" : "");

test("düşünme + Qwen XML çağrısı, sayı parametresi tiplenir", () => {
  const r = p.cleanResponse("Analiz\n</think>\n\n" + call("Bash", { command: "ls -la", timeout: 5000 }), S);
  assert.deepStrictEqual(r.toolCalls.map((c) => [c.name, c.input]), [["Bash", { command: "ls -la", timeout: 5000 }]]);
  assert.strictEqual(r.thinkingBlocks.length, 1);
  assert.strictEqual(r.cleanText, "");
});

test("tire içeren MCP araç adı", () => {
  const r = p.cleanResponse(call("mcp__claude-in-chrome__navigate", { url: "https://x.y" }), S);
  assert.strictEqual(r.toolCalls[0].name, "mcp__claude-in-chrome__navigate");
});

test("string şemalı parametre sayıya çevrilmez", () => {
  const r = p.cleanResponse(call("Write", { content: "123", file_path: "/a" }), S);
  assert.strictEqual(r.toolCalls[0].input.content, "123");
});

test("kapanmamış çağrı ve çok satırlı içerik", () => {
  const r = p.cleanResponse("Tamam.\n" + call("Write", { content: "a\n\n  b", file_path: "/b" }, false), S);
  assert.strictEqual(r.cleanText, "Tamam.");
  assert.strictEqual(r.toolCalls[0].input.content, "a\n\n  b");
});

test("iki çağrı, Hermes JSON, bilinmeyen araç metinde kalır", () => {
  assert.strictEqual(p.cleanResponse(call("Bash", { command: "a" }) + "\n" + call("Bash", { command: "b" }), S).toolCalls.length, 2);
  const h = p.cleanResponse('<tool_call>\n{"name": "Bash", "arguments": {"command": "pwd"}}\n</tool_call>', S);
  assert.deepStrictEqual(h.toolCalls[0].input, { command: "pwd" });
  const u = p.cleanResponse(call("Foo", { x: 1 }), S);
  assert.strictEqual(u.toolCalls.length, 0);
  assert.match(u.cleanText, /function=Foo/);
});

test("kesik <think> düşünme olarak ayrılır", () => {
  const r = p.cleanResponse("<think>uzun düşünme kesildi", S);
  assert.strictEqual(r.thinkingBlocks.length, 1);
  assert.strictEqual(r.cleanText, "");
});

test("bağlam hata biçimleri", () => {
  assert.deepStrictEqual(
    p.parseContextError("maximum context length of 262144 tokens. You requested a total of 10000053 tokens: 53 tokens from the input messages and 10000000 tokens for the completion"),
    { ctx: 262144, input: 53, requested: 10000000 }
  );
  assert.deepStrictEqual(p.parseContextError("max_tokens=10000000cannot be greater than max_model_len=max_total_tokens=131072."), { ctx: 131072, requested: 10000000 });
  assert.deepStrictEqual(p.parseContextError("The input (600012 tokens) is longer than the model's context length (262144 tokens)."), { ctx: 262144, input: 600012 });
});

test("messages içindeki system ana system'e gider, aynı roller birleşir", () => {
  const r = p.convertRequest({
    model: "m",
    system: "S",
    messages: [
      { role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] },
      { role: "system", content: [{ type: "text", text: "HOOK" }] },
      { role: "user", content: "c" },
    ],
  });
  assert.deepStrictEqual(r.messages, [
    { role: "system", content: "S\n\nHOOK" },
    { role: "user", content: "a\n\nb\n\nc" },
  ]);
});

test("tool_result dizisi düz metin, is_error işaretli", () => {
  const m = p.convertAnthropicMessages([
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "yok" }], is_error: true }] },
  ]);
  assert.deepStrictEqual(m[1], { role: "tool", tool_call_id: "t1", content: "Error: yok" });
});
