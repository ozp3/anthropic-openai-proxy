const test = require("node:test");
const assert = require("node:assert");
const p = require("../anthropic-to-openai-proxy.js");

const S = new Map([["Bash", { properties: { command: { type: "string" } } }]]);

/** Metni verilen boyutta parçalayıp çevirmene besler; olayları ve sonucu döndürür. */
function run(text, { thinking = true, model = "m-" + Math.random(), size = 3, finish = "stop" } = {}) {
  const events = [];
  const tr = new p.StreamTranslator((e, d) => events.push([e, d]), thinking, S, model);
  for (let i = 0; i < text.length; i += size) tr.chunk({ choices: [{ delta: { content: text.slice(i, i + size) } }] });
  tr.chunk({ choices: [{ delta: {}, finish_reason: finish }], usage: { prompt_tokens: 5, completion_tokens: 7 } });
  return { events, ...tr.end() };
}
const call = '<tool_call>\n<function=Bash>\n<parameter=command>\nls -la\n</parameter>\n</function>\n</tool_call>';

test("düşünme → metin → araç, etiketler parçalara bölünse de", () => {
  for (const size of [1, 2, 3, 7, 50]) {
    const r = run("Önce düşüneyim.\n</think>\n\nBakıyorum:\n" + call, { size });
    assert.deepStrictEqual(r.blocks.map((b) => b.type), ["thinking", "text", "tool_use"], `size=${size}`);
    assert.strictEqual(r.blocks[0].thinking, "Önce düşüneyim.");
    assert.strictEqual(r.blocks[1].text.trim(), "Bakıyorum:");
    assert.deepStrictEqual(r.blocks[2].input, { command: "ls -la" });
    assert.strictEqual(r.stopReason, "tool_use");
  }
});

test("düşünen model öğrenilince düşünme anında akar", () => {
  const model = "thinker-" + Math.random();
  run("x\n</think>\ny", { model });
  const events = [];
  const tr = new p.StreamTranslator((e, d) => events.push([e, d]), true, S, model);
  tr.chunk({ choices: [{ delta: { content: "canlı düşünme" } }] });
  assert.ok(events.some(([e, d]) => e === "content_block_delta" && d.delta.type === "thinking_delta"), "ilk parçada thinking_delta gitmeli");
});

test("düşünmeyen model: içerik metin olur ve öğrenilir", () => {
  const model = "gemma-" + Math.random();
  const r = run("Meeting tomorrow at 10am.", { model });
  assert.deepStrictEqual(r.blocks.map((b) => b.type), ["text"]);
  assert.strictEqual(r.blocks[0].text, "Meeting tomorrow at 10am.");
  const r2 = run("Second.", { model });
  assert.deepStrictEqual(r2.blocks.map((b) => b.type), ["text"]);
  assert.ok(r2.events.some(([e, d]) => e === "content_block_delta" && d.delta.type === "text_delta"));
});

test("düşünmeyen model araç çağırırsa", () => {
  const r = run("Çağırıyorum.\n" + call, { model: "nt-" + Math.random() });
  assert.deepStrictEqual(r.blocks.map((b) => b.type), ["text", "tool_use"]);
});

test("düşünme kapalı: metin ve araç", () => {
  const r = run("Tamam.\n" + call, { thinking: false });
  assert.deepStrictEqual(r.blocks.map((b) => b.type), ["text", "tool_use"]);
});

test("bütçe düşünürken biterse düşünmedir", () => {
  const r = run("uzun düşünme yarıda", { finish: "length", model: "len-" + Math.random() });
  assert.deepStrictEqual(r.blocks.map((b) => b.type), ["thinking", "text"]);
  assert.strictEqual(r.stopReason, "max_tokens");
});

test("SSE olay sırası tutarlı (start/stop eşleşir, indeksler artar)", () => {
  const r = run("a\n</think>\nb\n" + call, { size: 4 });
  const starts = r.events.filter(([e]) => e === "content_block_start").map(([, d]) => d.index);
  const stops = r.events.filter(([e]) => e === "content_block_stop").map(([, d]) => d.index);
  assert.deepStrictEqual(starts, [0, 1, 2]);
  assert.deepStrictEqual(stops, [0, 1, 2]);
});

test("model <think> açılışını kendisi yazarsa", () => {
  const r = run("<think>\niç ses\n</think>\nCevap", { size: 2 });
  assert.deepStrictEqual(r.blocks.map((b) => b.type), ["thinking", "text"]);
  assert.strictEqual(r.blocks[0].thinking, "iç ses");
  assert.strictEqual(r.blocks[1].text, "Cevap");
});

test("kısmi etiket sonu", () => {
  assert.strictEqual(p.partialTagSuffix("abc</thi", "</think>"), 5);
  assert.strictEqual(p.partialTagSuffix("abc", "</think>"), 0);
});
