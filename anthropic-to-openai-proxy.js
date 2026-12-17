#!/usr/bin/env node

/**
 * Anthropic Messages API → OpenAI Chat Completions API Proxy (v3)
 *
 * Claude Code içeriden Anthropic formatında konuşur. Bu proxy istekleri OpenAI
 * formatına çevirip upstream LLM'e iletir, cevabı tekrar Anthropic formatına çevirir.
 *
 * v3: upstream her zaman akışlı; düşünme ve metin canlı akar, <tool_call> bölgesi
 *     tamponlanıp sonda ayrıştırılır (Node fetch'in 300 sn başlık zaman aşımı biter);
 *     düşünmeyen modeller ilk cevapta öğrenilir (PROXY_NO_THINK_MODELS).
 *
 * v2 ile gelenler:
 *   - Modelin kendi araç biçimi (chat template) kullanılır; sistem prompt'una
 *     "JSON ile çağır, XML kullanma" dayatması eklenmez (geçmişteki XML ile çelişiyordu).
 *   - XML araç çağrısı ayrıştırıcısı: tire/nokta içeren adlar (mcp__a-b__c),
 *     kapanmamış etiketler, <tool_call>{json}</tool_call> biçimi; parametreler
 *     aracın şemasına göre tiplenir ("123" string ise string kalır).
 *   - Düşünme kontrolü: chat_template_kwargs.enable_thinking (PROXY_THINKING).
 *   - reasoning_content / reasoning alanları thinking bloğu olur.
 *   - Araç desteği olmayan modeller hatadan öğrenilir, araçsız yeniden denenir.
 *   - Bağlam/max_tokens hataları: model penceresi öğrenilir, max_tokens kısılıp
 *     yeniden denenir; girdi pencereyi aşıyorsa Claude Code'un sıkıştırmayı
 *     tetiklediği "prompt is too long" hatası döner.
 *   - 429/5xx ve ağ hatalarında geri çekilmeli yeniden deneme, istemci koparsa iptal.
 *   - Akış: başlıklar ve message_start hemen gider, beklerken ping atılır;
 *     hata Anthropic SSE "error" olayı olarak iletilir.
 *   - tool_result içindeki blok dizileri düz metne çevrilir, is_error işaretlenir.
 *
 * Kullanım: node anthropic-to-openai-proxy.js [port] [upstream-url]
 *
 * Ortam değişkenleri:
 *   LLM_BASE_URL, LLM_API_KEY, LLM_MODEL      upstream
 *   PROXY_PORT                                 varsayılan 18999
 *   MODEL_UPSTREAM_MAP                         "alt_dize=url,alt_dize=url"
 *   PROXY_THINKING                             auto | on | off (varsayılan auto:
 *                                              Claude Code'un thinking alanını izler)
 *   PROXY_NO_TOOLS_MODELS                      "alt_dize,alt_dize" araçsız modeller
 *   PROXY_NO_THINK_MODELS                      "alt_dize,alt_dize" düşünmeyen modeller
 *   PROXY_TOOL_PROMPT                          "json" → eski JSON araç prompt'u
 *   PROXY_UPSTREAM_TIMEOUT_MS                  varsayılan 900000
 *   PROXY_RETRIES                              varsayılan 2
 *   PROXY_LOG=0                                debug log kapalı
 */

const http = require("node:http");

const VERSION = "3";

// ─── Konfigürasyon ───────────────────────────────────────────────────────────

const PORT = parseInt(process.argv[2], 10) || parseInt(process.env.PROXY_PORT, 10) || 18999;
const UPSTREAM_BASE = (process.argv[3] || process.env.LLM_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
const UPSTREAM_API_KEY = process.env.LLM_API_KEY || "";
const UPSTREAM_MODEL = process.env.LLM_MODEL || "gpt-4o";
const THINKING_MODE = (process.env.PROXY_THINKING || "auto").toLowerCase();
const TOOL_PROMPT_MODE = (process.env.PROXY_TOOL_PROMPT || "native").toLowerCase();
const UPSTREAM_TIMEOUT_MS = parseInt(process.env.PROXY_UPSTREAM_TIMEOUT_MS, 10) || 900000;
const MAX_RETRIES = Number.isFinite(parseInt(process.env.PROXY_RETRIES, 10))
  ? parseInt(process.env.PROXY_RETRIES, 10)
  : 2;
const PING_INTERVAL_MS = 10000;

// Model → Upstream routing
const MODEL_ROUTING = {};
(process.env.MODEL_UPSTREAM_MAP || "").split(",").forEach((pair) => {
  const i = pair.indexOf("=");
  if (i > 0) MODEL_ROUTING[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
});

function getUpstreamForModel(model) {
  for (const [pattern, url] of Object.entries(MODEL_ROUTING)) {
    if ((model || "").includes(pattern)) return url.replace(/\/+$/, "");
  }
  return UPSTREAM_BASE;
}

// Araç desteği olmayan modeller: ortamdan tohum + çalışırken öğrenilen
const NO_TOOLS_PATTERNS = (process.env.PROXY_NO_TOOLS_MODELS || "")
  .split(",").map((x) => x.trim()).filter(Boolean);
const learnedNoTools = new Set();
function modelSupportsTools(model) {
  if (learnedNoTools.has(model)) return false;
  return !NO_TOOLS_PATTERNS.some((p) => (model || "").includes(p));
}

// Düşünme davranışı (model → true: </think> yazar, false: hiç düşünmez).
// Bilinmeyen modelde ilk cevap </think> görülene kadar tamponlanır.
const learnedThinker = new Map();
(process.env.PROXY_NO_THINK_MODELS || "").split(",").map((x) => x.trim()).filter(Boolean)
  .forEach((m) => learnedThinker.set(m, false));
function thinkerState(model) {
  for (const [k, v] of learnedThinker) if (model === k || model.includes(k)) return v;
  return undefined;
}

// Öğrenilen bağlam pencereleri (model → token)
const learnedContext = new Map();

const LOG_ENABLED = process.env.PROXY_LOG !== "0";

function log(level, msg, data) {
  if (!LOG_ENABLED && level === "debug") return;
  const ts = new Date().toISOString();
  const extra = data === undefined ? "" : typeof data === "string" ? data.slice(0, 800) : JSON.stringify(data).slice(0, 800);
  console.error(`[${ts}] [${level}] ${msg}`, extra);
}

// ─── ID üretici ──────────────────────────────────────────────────────────────

let idCounter = 0;
function genId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${(++idCounter).toString(36)}`;
}

// ─── Eski (isteğe bağlı) JSON araç prompt'u ──────────────────────────────────

const LEGACY_JSON_TOOL_PROMPT =
  "When a tool is needed, output the tool call after </think> as:\n" +
  '```json\n{"tool_calls":[{"name":"TOOL_NAME","arguments":{"param":"value"}}]}\n```\n\n';

// ─── Anthropic → OpenAI: Sistem prompt ───────────────────────────────────────

function convertSystemToOpenAI(system) {
  if (!system) return null;
  if (typeof system === "string") return system;
  if (Array.isArray(system)) {
    return system.filter((b) => b.type === "text").map((b) => b.text).join("\n\n");
  }
  return null;
}

// ─── Anthropic → OpenAI: Mesaj dönüşümü ──────────────────────────────────────

function imageBlockToOpenAI(img) {
  if (img.source?.type === "url") return { type: "image_url", image_url: { url: img.source.url } };
  return {
    type: "image_url",
    image_url: { url: `data:${img.source?.media_type || "image/png"};base64,${img.source?.data || ""}` },
  };
}

/** tool_result içeriğini düz metne çevirir (blok dizisini JSON'a gömmek yerine). */
function toolResultToText(tr) {
  let text;
  if (typeof tr.content === "string") text = tr.content;
  else if (Array.isArray(tr.content)) {
    text = tr.content
      .map((b) => {
        if (b.type === "text") return b.text || "";
        if (b.type === "image") return "[image]";
        return JSON.stringify(b);
      })
      .join("\n");
  } else if (tr.content) text = JSON.stringify(tr.content);
  else text = "";
  if (tr.is_error) text = `Error: ${text}`;
  return text;
}

function convertAnthropicMessages(messages) {
  const out = [];

  for (const msg of messages || []) {
    // Claude Code kanca bağlamını messages içinde role:"system" olarak gönderebiliyor;
    // convertRequest bunları baştaki tek system mesajına taşır.
    if (msg.role === "system") {
      const t = typeof msg.content === "string" ? msg.content : convertSystemToOpenAI(msg.content);
      if (t) out.push({ role: "system", content: t });
      continue;
    }
    if (typeof msg.content === "string") {
      out.push({ role: msg.role, content: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content)) {
      out.push({ role: msg.role, content: "" });
      continue;
    }

    const textBlocks = msg.content.filter((b) => b.type === "text");
    const toolUseBlocks = msg.content.filter((b) => b.type === "tool_use");
    const toolResultBlocks = msg.content.filter((b) => b.type === "tool_result");
    const imageBlocks = msg.content.filter((b) => b.type === "image");

    if (msg.role === "assistant") {
      const textContent = textBlocks.map((b) => b.text).join("");
      const m = { role: "assistant", content: textContent || null };
      if (toolUseBlocks.length > 0) {
        m.tool_calls = toolUseBlocks.map((tu) => ({
          id: tu.id,
          type: "function",
          function: { name: tu.name, arguments: JSON.stringify(tu.input || {}) },
        }));
      } else if (!textContent) {
        m.content = "";
      }
      out.push(m);
      continue;
    }

    // user: önce tool sonuçları (OpenAI sırası: assistant.tool_calls → tool mesajları)
    for (const tr of toolResultBlocks) {
      out.push({ role: "tool", tool_call_id: tr.tool_use_id, content: toolResultToText(tr) });
      // tool_result içindeki görseller tool mesajında taşınamaz → ayrı user mesajı
      if (Array.isArray(tr.content)) {
        const imgs = tr.content.filter((b) => b.type === "image");
        if (imgs.length) out.push({ role: "user", content: imgs.map(imageBlockToOpenAI) });
      }
    }

    if (textBlocks.length === 0 && imageBlocks.length === 0) continue;

    if (imageBlocks.length > 0) {
      const arr = textBlocks.map((b) => ({ type: "text", text: b.text }));
      for (const img of imageBlocks) arr.push(imageBlockToOpenAI(img));
      out.push({ role: "user", content: arr });
    } else {
      out.push({ role: "user", content: textBlocks.map((b) => b.text).join("\n\n") });
    }
  }

  return out;
}

// ─── Anthropic → OpenAI: Tool tanımları ──────────────────────────────────────

function convertToolsToOpenAI(tools) {
  if (!tools || !Array.isArray(tools)) return undefined;
  return tools
    .filter((t) => t.type === "custom" || !t.type || t.type === "function")
    .map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description || "", parameters: t.input_schema || { type: "object", properties: {} } },
    }));
}

// ─── OpenAI → Anthropic: Stop reason ─────────────────────────────────────────

function mapFinishReason(reason) {
  switch (reason) {
    case "length":
      return "max_tokens";
    case "tool_calls":
      return "tool_use";
    default:
      return "end_turn";
  }
}

// ─── Cevap ayrıştırma: thinking + gömülü araç çağrıları ─────────────────────

/** Şemaya göre parametre değerini tipler. */
function coerceParam(raw, propSchema) {
  const value = raw.replace(/^\n/, "").replace(/\n$/, "");
  const t = propSchema?.type;
  const types = Array.isArray(t) ? t : t ? [t] : [];
  if (types.length === 1 && types[0] === "string") return value;
  const trimmed = value.trim();
  try {
    return JSON.parse(trimmed);
  } catch {}
  if (types.includes("number") || types.includes("integer")) {
    const n = Number(trimmed);
    if (!Number.isNaN(n)) return n;
  }
  if (types.includes("boolean")) {
    if (/^true$/i.test(trimmed)) return true;
    if (/^false$/i.test(trimmed)) return false;
  }
  return value;
}

const PARAM_RE = /<parameter=([^>\s]+)\s*>([\s\S]*?)(?:<\/parameter>|(?=<parameter=)|$(?![\s\S]))/g;

/**
 * Model metnini işler.
 * @param {string} rawText
 * @param {Map<string, object>} toolSchemas  ad → input_schema (yalnız istekte araç varsa dolu)
 * Dönüş: { cleanText, thinkingBlocks: string[], toolCalls: Array<{id, name, input}> }
 */
function cleanResponse(rawText, toolSchemas) {
  let text = rawText || "";
  const thinkingBlocks = [];
  const toolCalls = [];

  // ── Düşünme: <think>…</think> ve açılışı olmayan …</think> ──
  text = text.replace(/<think>([\s\S]*?)<\/think>/gi, (_, inner) => {
    if (inner.trim()) thinkingBlocks.push(inner.trim());
    return "";
  });
  const orphan = text.indexOf("</think>");
  if (orphan !== -1) {
    const t = text.slice(0, orphan).replace(/^\s*<think>/i, "").trim();
    if (t) thinkingBlocks.push(t);
    text = text.slice(orphan + "</think>".length);
  }
  // Kapanmamış <think> (max_tokens'ta kesilmiş): tamamı düşünmedir
  const openOnly = text.search(/<think>/i);
  if (openOnly !== -1) {
    const t = text.slice(openOnly + 7).trim();
    if (t) thinkingBlocks.push(t);
    text = text.slice(0, openOnly);
  }

  const hasTools = toolSchemas && toolSchemas.size > 0;
  const known = (name) => !hasTools || toolSchemas.has(name);

  // ── Qwen XML: <tool_call><function=AD><parameter=P>…</parameter></function></tool_call> ──
  // Kapanış etiketleri metnin sonunda eksik olabilir.
  const xmlRe = /<tool_call>\s*<function=([^>\s]+)\s*>([\s\S]*?)(?:<\/function>\s*(?:<\/tool_call>|$)|<\/tool_call>|$(?![\s\S]))/g;
  text = text.replace(xmlRe, (whole, name, body) => {
    if (!known(name)) return whole;
    const schema = toolSchemas?.get(name);
    const input = {};
    for (const m of body.matchAll(PARAM_RE)) {
      input[m[1]] = coerceParam(m[2], schema?.properties?.[m[1]]);
    }
    toolCalls.push({ id: genId("toolu"), name, input });
    return "";
  });

  // ── Hermes: <tool_call>{"name":…, "arguments":{…}}</tool_call> ──
  text = text.replace(/<tool_call>\s*(\{[\s\S]*?\})\s*(?:<\/tool_call>|$(?![\s\S]))/g, (whole, json) => {
    try {
      const obj = JSON.parse(json);
      const args = typeof obj.arguments === "string" ? JSON.parse(obj.arguments) : obj.arguments || obj.parameters || {};
      if (obj.name && known(obj.name)) {
        toolCalls.push({ id: genId("toolu"), name: obj.name, input: args });
        return "";
      }
    } catch {}
    return whole;
  });

  // ── Eski JSON blok biçimi: ```json {"tool_calls":[…]} ``` ──
  text = text.replace(/```json\s*(\{[\s\S]*?\})\s*```/g, (whole, json) => {
    try {
      const obj = JSON.parse(json);
      if (Array.isArray(obj.tool_calls)) {
        const calls = obj.tool_calls.filter((tc) => tc.name && known(tc.name));
        if (calls.length === obj.tool_calls.length && calls.length > 0) {
          for (const tc of calls) toolCalls.push({ id: genId("toolu"), name: tc.name, input: tc.arguments || {} });
          return "";
        }
      }
    } catch {}
    return whole;
  });

  text = text.replace(/^\s*Thinking Process:\s*$/m, "").trim();
  return { cleanText: text, thinkingBlocks, toolCalls };
}

/** OpenAI cevabından Anthropic content bloklarını üretir (akışlı/akışsız ortak). */
function buildContentBlocks(openaiResp, toolSchemas) {
  const choice = openaiResp.choices?.[0];
  const msg = choice?.message || {};
  const blocks = [];

  const reasoning = msg.reasoning_content || msg.reasoning;
  if (typeof reasoning === "string" && reasoning.trim()) {
    blocks.push({ type: "thinking", thinking: reasoning.trim(), signature: "" });
  }

  const { cleanText, thinkingBlocks, toolCalls } = cleanResponse(
    typeof msg.content === "string" ? msg.content : "",
    toolSchemas
  );
  for (const t of thinkingBlocks) blocks.push({ type: "thinking", thinking: t, signature: "" });
  if (cleanText) blocks.push({ type: "text", text: cleanText });

  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      let input = {};
      try {
        input = JSON.parse(tc.function?.arguments || "{}");
      } catch {}
      blocks.push({ type: "tool_use", id: tc.id || genId("toolu"), name: tc.function?.name, input });
    }
  }
  for (const tc of toolCalls) blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.input });

  const hasToolUse = blocks.some((b) => b.type === "tool_use");
  // Yalnız düşünme varsa Claude Code boş cevap görmesin
  if (!blocks.some((b) => b.type === "text" || b.type === "tool_use")) {
    blocks.push({ type: "text", text: "" });
  }
  const stopReason = hasToolUse ? "tool_use" : mapFinishReason(choice?.finish_reason);
  const usage = {
    input_tokens: openaiResp.usage?.prompt_tokens || 0,
    output_tokens: openaiResp.usage?.completion_tokens || 0,
  };
  return { blocks, stopReason, usage };
}

// ─── Anthropic isteği → OpenAI isteği ────────────────────────────────────────

function wantsThinking(anthropicBody) {
  if (THINKING_MODE === "on") return true;
  if (THINKING_MODE === "off") return false;
  const t = anthropicBody.thinking?.type;
  return t === "enabled" || t === "adaptive";
}

function convertRequest(anthropicBody, opts = {}) {
  const model = anthropicBody.model || UPSTREAM_MODEL;
  const messages = convertAnthropicMessages(anthropicBody.messages);
  const toolsAllowed = !opts.noTools && modelSupportsTools(model);
  const tools = toolsAllowed ? convertToolsToOpenAI(anthropicBody.tools) : undefined;

  let systemText = convertSystemToOpenAI(anthropicBody.system) || "";
  if (tools && tools.length && TOOL_PROMPT_MODE === "json") {
    systemText = LEGACY_JSON_TOOL_PROMPT + systemText;
  }

  // Tek system mesajı, en başta (vLLM şablonları bunu ister)
  const otherSystem = messages.filter((m) => m.role === "system").map((m) => m.content);
  const rest = messages.filter((m) => m.role !== "system");
  const sys = [systemText, ...otherSystem].filter(Boolean).join("\n\n");
  const finalMessages = sys ? [{ role: "system", content: sys }, ...mergeSameRole(rest)] : mergeSameRole(rest);

  const req = {
    model,
    messages: finalMessages,
    // Upstream her zaman akışlı: akışsız istekte başlıklar cevap bitince gelir ve
    // Node fetch'in 300 sn başlık zaman aşımı uzun düşünmeleri keser.
    stream: true,
    stream_options: { include_usage: true },
  };

  let maxTokens = anthropicBody.max_tokens;
  if (opts.maxTokens) maxTokens = opts.maxTokens;
  if (maxTokens) req.max_tokens = maxTokens;
  if (anthropicBody.temperature !== undefined) req.temperature = anthropicBody.temperature;
  if (anthropicBody.top_p !== undefined) req.top_p = anthropicBody.top_p;
  if (anthropicBody.stop_sequences?.length) req.stop = anthropicBody.stop_sequences;

  if (!opts.noTemplateKwargs) {
    req.chat_template_kwargs = { enable_thinking: wantsThinking(anthropicBody) };
  }

  if (tools && tools.length) {
    req.tools = tools;
    const tc = anthropicBody.tool_choice;
    if (tc?.type === "auto") req.tool_choice = "auto";
    else if (tc?.type === "any") req.tool_choice = "required";
    else if (tc?.type === "none") req.tool_choice = "none";
    else if (tc?.type === "tool" && tc.name) req.tool_choice = { type: "function", function: { name: tc.name } };
  }

  return req;
}

/**
 * Art arda gelen aynı roldeki user/assistant mesajlarını birleştirir
 * (Gemma gibi şablonlar user/assistant sırasının değişmesini zorunlu tutar).
 * tool mesajlarına ve tool_calls taşıyan assistant mesajlarına dokunmaz.
 */
function mergeSameRole(msgs) {
  const toParts = (c) => (typeof c === "string" ? (c ? [{ type: "text", text: c }] : []) : c || []);
  const out = [];
  for (const m of msgs) {
    const prev = out[out.length - 1];
    const mergeable =
      prev && prev.role === m.role && (m.role === "user" || m.role === "assistant") && !prev.tool_calls && !m.tool_calls;
    if (!mergeable) {
      out.push({ ...m });
      continue;
    }
    if (typeof prev.content === "string" && typeof m.content === "string") {
      prev.content = [prev.content, m.content].filter(Boolean).join("\n\n");
    } else {
      prev.content = [...toParts(prev.content), ...toParts(m.content)];
    }
  }
  return out;
}

function toolSchemaMap(anthropicBody, openaiReq) {
  const map = new Map();
  if (!openaiReq.tools) return map;
  for (const t of anthropicBody.tools || []) {
    if (t.name) map.set(t.name, t.input_schema || {});
  }
  return map;
}

// ─── Upstream çağrısı: yeniden deneme + hata öğrenme ────────────────────────

class UpstreamError extends Error {
  constructor(status, body, anthropicType, message) {
    super(message);
    this.status = status;
    this.body = body;
    this.anthropicType = anthropicType;
  }
}

function anthropicErrorType(status) {
  if (status === 400 || status === 413 || status === 422) return "invalid_request_error";
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 429) return "rate_limit_error";
  if (status === 529 || status === 503) return "overloaded_error";
  return "api_error";
}

/** Bağlam hatasını çözümler: {ctx, input, requested} */
function parseContextError(text) {
  let m = text.match(/input \((\d+) tokens\) is longer than the model's context length \((\d+) tokens\)/i);
  if (m) return { ctx: +m[2], input: +m[1] };
  m = text.match(/maximum context length of (\d+) tokens[\s\S]*?(\d+) tokens from the input messages and (\d+) tokens for the completion/i);
  if (m) return { ctx: +m[1], input: +m[2], requested: +m[3] };
  m = text.match(/maximum context length (?:is|of) (\d+)[\s\S]*?(?:requested|resulted in) (\d+) tokens/i);
  if (m) return { ctx: +m[1], total: +m[2] };
  m = text.match(/max_tokens=(\d+)\s*cannot be greater than max_model_len(?:=max_total_tokens)?=(\d+)/i);
  if (m) return { ctx: +m[2], requested: +m[1] };
  m = text.match(/(?:input|prompt)[^.]*?(\d+) tokens[^.]*?(?:maximum|limit)[^.]*?(\d+)/i);
  if (m && /too long|exceed/i.test(text)) return { ctx: +m[2], input: +m[1] };
  return null;
}

function estimateInputTokens(openaiReq) {
  const s = JSON.stringify(openaiReq.messages) + (openaiReq.tools ? JSON.stringify(openaiReq.tools) : "");
  return Math.ceil(s.length / 3);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function callUpstream(anthropicBody, signal) {
  const model = anthropicBody.model || UPSTREAM_MODEL;
  const opts = {};
  const ctx = learnedContext.get(model);
  if (ctx && anthropicBody.max_tokens) {
    const est = estimateInputTokens(convertRequest(anthropicBody));
    const room = ctx - est - 256;
    if (room > 0 && room < anthropicBody.max_tokens) opts.maxTokens = Math.max(1024, room);
  }

  let attempt = 0;
  let netRetries = 0;
  for (;;) {
    attempt++;
    const openaiReq = convertRequest(anthropicBody, opts);
    const url = `${getUpstreamForModel(model)}/chat/completions`;
    log("debug", `→ upstream #${attempt}`, {
      model,
      msgs: openaiReq.messages.length,
      tools: openaiReq.tools?.length || 0,
      max_tokens: openaiReq.max_tokens,
      thinking: openaiReq.chat_template_kwargs?.enable_thinking,
      cc_thinking: anthropicBody.thinking?.type,
    });

    let resp;
    try {
      resp = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(UPSTREAM_API_KEY ? { Authorization: `Bearer ${UPSTREAM_API_KEY}` } : {}),
        },
        body: JSON.stringify(openaiReq),
        signal: AbortSignal.any([signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]),
      });
    } catch (e) {
      if (signal.aborted) throw e;
      if (netRetries < MAX_RETRIES) {
        netRetries++;
        log("error", `Ağ hatası, yeniden deneniyor (${netRetries})`, e.message);
        await sleep(1000 * 2 ** netRetries);
        continue;
      }
      throw new UpstreamError(502, "", "api_error", `Upstream bağlantı hatası: ${e.message}`);
    }

    if (resp.ok) {
      return { resp, openaiReq };
    }

    const errText = await resp.text();
    log("error", `Upstream ${resp.status}`, errText);

    if (attempt > 6) {
      throw new UpstreamError(resp.status, errText, anthropicErrorType(resp.status), `Upstream returned ${resp.status}: ${errText.slice(0, 500)}`);
    }

    // Araç desteği yok → öğren, araçsız tekrar
    if (resp.status === 400 && /tool[_ ]choice requires|tool-call-parser|does not support (tools|function)/i.test(errText) && openaiReq.tools) {
      learnedNoTools.add(model);
      opts.noTools = true;
      log("info", `Araç desteği yok, öğrenildi: ${model}`);
      continue;
    }

    // chat_template_kwargs reddedildi → bir daha gönderme
    if (resp.status === 400 && /chat_template_kwargs|enable_thinking/i.test(errText) && !opts.noTemplateKwargs) {
      opts.noTemplateKwargs = true;
      continue;
    }

    // Bağlam / max_tokens
    const ce = resp.status === 400 ? parseContextError(errText) : null;
    if (ce) {
      learnedContext.set(model, ce.ctx);
      const input = ce.input ?? (ce.total && ce.requested ? ce.total - ce.requested : undefined) ?? estimateInputTokens(openaiReq);
      const room = ce.ctx - input - 256;
      if (ce.input !== undefined && ce.input >= ce.ctx - 1024) {
        // Girdi pencereye sığmıyor → Claude Code'un tanıdığı mesaj (otomatik sıkıştırma)
        throw new UpstreamError(400, errText, "invalid_request_error", `prompt is too long: ${ce.input} tokens > ${ce.ctx} maximum`);
      }
      const next = Math.max(1024, Math.min(room, (openaiReq.max_tokens || room) - 1));
      if (next < (openaiReq.max_tokens || Infinity)) {
        log("info", `max_tokens kısılıyor: ${openaiReq.max_tokens} → ${next} (pencere ${ce.ctx})`);
        opts.maxTokens = next;
        continue;
      }
      throw new UpstreamError(400, errText, "invalid_request_error", `prompt is too long: ${input} tokens > ${ce.ctx} maximum`);
    }

    // Geçici hatalar
    if ((resp.status === 429 || resp.status >= 500) && netRetries < MAX_RETRIES) {
      netRetries++;
      const ra = parseInt(resp.headers.get("retry-after"), 10);
      await sleep(Number.isFinite(ra) ? Math.min(ra, 30) * 1000 : 1000 * 2 ** netRetries);
      continue;
    }

    throw new UpstreamError(resp.status, errText, anthropicErrorType(resp.status), `Upstream returned ${resp.status}: ${errText.slice(0, 500)}`);
  }
}

// ─── İstek işleyiciler ───────────────────────────────────────────────────────

function sendJsonError(res, status, type, message) {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type, message } }));
}

function clientAbortSignal(res) {
  const ac = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) ac.abort();
  });
  return ac.signal;
}

// ─── Upstream SSE okuyucu ────────────────────────────────────────────────────

/** Upstream OpenAI SSE akışını okur, her delta için onDelta çağırır. */
async function readUpstreamSSE(resp, onChunk) {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const part of resp.body) {
    buf += decoder.decode(part, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      let chunk;
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      if (chunk.error) throw new UpstreamError(500, data, "api_error", `Upstream stream error: ${JSON.stringify(chunk.error).slice(0, 300)}`);
      onChunk(chunk);
    }
  }
}

// ─── Akış çevirmeni: OpenAI deltaları → Anthropic SSE olayları ──────────────

const THINK_CLOSE = "</think>";
const THINK_OPEN = "<think>";
const TOOL_OPEN = "<tool_call>";

/** s'nin sonu, tag'in bir önekiyle bitiyorsa o önekin uzunluğu (bölünmüş etiket için). */
function partialTagSuffix(s, tag) {
  for (let k = Math.min(tag.length - 1, s.length); k > 0; k--) {
    if (s.endsWith(tag.slice(0, k))) return k;
  }
  return 0;
}

class StreamTranslator {
  /**
   * @param {(event:string, data:object)=>void} emit  Anthropic SSE yayıcı (null ise yalnız toplar)
   * @param {boolean} thinkingOn  çıktı düşünmeyle mi başlıyor (Qwen şablonu <think>'i kendisi ekler)
   * @param {Map} toolSchemas
   */
  constructor(emit, thinkingOn, toolSchemas, model = "") {
    this.emit = emit || (() => {});
    this.toolSchemas = toolSchemas;
    this.model = model;
    const known = thinkerState(model);
    this.phase = thinkingOn && known !== false ? "think" : "text"; // think | text | tool
    // Model düşündüğü bilinmiyorsa düşünme bölgesi </think> görülene kadar tamponlanır
    this.probe = this.phase === "think" && known !== true;
    this.probeBuf = "";
    this.pending = ""; // bölünmüş etiket olabilecek kuyruk
    this.toolBuf = ""; // <tool_call> sonrası her şey
    this.blocks = []; // toplanan Anthropic blokları (akışsız cevap için)
    this.open = null; // {index, type}
    this.index = 0;
    this.native = []; // native tool_calls birikimi
    this.finish = null;
    this.usage = null;
    this.sawText = false;
    this.legacyJson = TOOL_PROMPT_MODE === "json";
  }

  _start(type, extra = {}) {
    if (this.open?.type === type) return;
    this._stop();
    const block = type === "thinking" ? { type, thinking: "", signature: "" } : { type, text: "" };
    this.blocks.push(block);
    this.open = { index: this.index++, type, block };
    this.emit("content_block_start", {
      type: "content_block_start",
      index: this.open.index,
      content_block: type === "thinking" ? { type: "thinking", thinking: "", signature: "" } : { type: "text", text: "" },
      ...extra,
    });
  }

  _stop() {
    if (!this.open) return;
    if (this.open.type === "thinking") {
      this.emit("content_block_delta", { type: "content_block_delta", index: this.open.index, delta: { type: "signature_delta", signature: "" } });
    }
    this.emit("content_block_stop", { type: "content_block_stop", index: this.open.index });
    this.open = null;
  }

  _thinking(t) {
    if (!t) return;
    if (this.probe) {
      this.probeBuf += t;
      return;
    }
    this._start("thinking");
    this.open.block.thinking += t;
    this.emit("content_block_delta", { type: "content_block_delta", index: this.open.index, delta: { type: "thinking_delta", thinking: t } });
  }

  _text(t) {
    if (!this.sawText) {
      t = t.replace(/^\s+/, "");
      if (!t) return;
      this.sawText = true;
    }
    this._start("text");
    this.open.block.text += t;
    this.emit("content_block_delta", { type: "content_block_delta", index: this.open.index, delta: { type: "text_delta", text: t } });
  }

  /** İçerik parçası: düşünme / metin / araç bölgesine dağıtır. */
  content(piece) {
    let s = this.pending + piece;
    this.pending = "";
    while (s) {
      if (this.phase === "tool") {
        this.toolBuf += s;
        return;
      }
      if (this.phase === "think") {
        if (!this.thinkStarted) {
          // Model bazen <think> açılışını kendisi yazar
          const lead = s.replace(/^\s+/, "");
          if (THINK_OPEN.startsWith(lead) && lead.length < THINK_OPEN.length) {
            this.pending = s;
            return;
          }
          if (lead.startsWith(THINK_OPEN)) s = lead.slice(THINK_OPEN.length);
          this.thinkStarted = true;
        }
        const i = s.indexOf(THINK_CLOSE);
        if (i !== -1) {
          this._thinking(s.slice(0, i));
          if (this.probe) {
            // Düşünen model: öğren, tamponu düşünme olarak boşalt
            this.probe = false;
            learnedThinker.set(this.model, true);
            const buf = this.probeBuf;
            this.probeBuf = "";
            this._thinking(buf);
          }
          this._stop();
          this.phase = "text";
          s = s.slice(i + THINK_CLOSE.length);
          continue;
        }
        const k = partialTagSuffix(s, THINK_CLOSE);
        this._thinking(s.slice(0, s.length - k));
        this.pending = s.slice(s.length - k);
        return;
      }
      // text
      if (this.legacyJson) {
        this.toolBuf += s;
        return;
      }
      // Düşünme kapalıyken model yine de <think> yazarsa
      if (!this.sawText) {
        const lead = s.replace(/^\s+/, "");
        if (lead.startsWith(THINK_OPEN)) {
          this.phase = "think";
          this.thinkStarted = true;
          s = lead.slice(THINK_OPEN.length);
          continue;
        }
        if (lead && THINK_OPEN.startsWith(lead)) {
          this.pending = s;
          return;
        }
      }
      const j = s.indexOf(TOOL_OPEN);
      if (j !== -1) {
        this._text(s.slice(0, j));
        this.phase = "tool";
        this.toolBuf += s.slice(j);
        return;
      }
      const k = partialTagSuffix(s, TOOL_OPEN);
      this._text(s.slice(0, s.length - k));
      this.pending = s.slice(s.length - k);
      return;
    }
  }

  chunk(c) {
    if (c.usage) this.usage = c.usage;
    for (const ch of c.choices || []) {
      const d = ch.delta || {};
      const r = d.reasoning_content || d.reasoning;
      if (r) {
        if (this.open?.type === "text") this._stop();
        this._thinking(r);
      }
      if (d.content) this.content(d.content);
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const i = tc.index ?? 0;
          this.native[i] = this.native[i] || { id: tc.id, name: "", args: "" };
          if (tc.id) this.native[i].id = tc.id;
          if (tc.function?.name) this.native[i].name += tc.function.name;
          if (tc.function?.arguments) this.native[i].args += tc.function.arguments;
        }
      }
      if (ch.finish_reason) this.finish = ch.finish_reason;
    }
  }

  /** Akış bitti: kalanları boşalt, araç çağrılarını ayrıştırıp yayınla. */
  end() {
    if (this.pending) {
      const p = this.pending;
      this.pending = "";
      if (this.phase === "think") this._thinking(p);
      else if (this.phase === "tool") this.toolBuf += p;
      else this._text(p);
    }
    if (this.probe) {
      // </think> hiç gelmedi
      this.probe = false;
      const buf = this.probeBuf;
      this.probeBuf = "";
      if (this.finish === "length") {
        // Bütçe düşünürken bitti: düşünmedir, modeli öğrenme
        this._thinking(buf);
      } else {
        // Düşünmeyen model: içerik metindir (araç çağrısı da olabilir)
        learnedThinker.set(this.model, false);
        log("info", `Düşünmeyen model öğrenildi: ${this.model}`);
        this.phase = "text";
        this.content(buf);
        if (this.pending) {
          const p = this.pending;
          this.pending = "";
          if (this.phase === "tool") this.toolBuf += p;
          else this._text(p);
        }
      }
    }
    const calls = [];
    if (this.toolBuf) {
      const { cleanText, thinkingBlocks, toolCalls } = cleanResponse(this.toolBuf, this.toolSchemas);
      for (const t of thinkingBlocks) this._thinking(t);
      if (cleanText) {
        if (this.open?.type === "thinking") this._stop();
        this._text(cleanText);
      }
      calls.push(...toolCalls);
    }
    for (const n of this.native.filter(Boolean)) {
      let input = {};
      try {
        input = JSON.parse(n.args || "{}");
      } catch {}
      calls.push({ id: n.id || genId("toolu"), name: n.name, input });
    }
    this._stop();
    for (const tc of calls) {
      const index = this.index++;
      this.blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.input });
      this.emit("content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: tc.id, name: tc.name, input: {} } });
      this.emit("content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(tc.input || {}) } });
      this.emit("content_block_stop", { type: "content_block_stop", index });
    }
    if (!this.blocks.some((b) => b.type === "text" || b.type === "tool_use")) {
      // Yalnız düşünme ya da hiç çıktı yok: Claude Code boş cevap görmesin
      this._start("text");
      this._stop();
    }
    const stopReason = calls.length ? "tool_use" : mapFinishReason(this.finish);
    const usage = { input_tokens: this.usage?.prompt_tokens || 0, output_tokens: this.usage?.completion_tokens || 0 };
    return { blocks: this.blocks.map((b) => (b.type === "thinking" ? { ...b, thinking: b.thinking.trim() } : b)), stopReason, usage };
  }
}

// ─── İstek işleyiciler ───────────────────────────────────────────────────────

async function handleNonStreaming(res, body) {
  const signal = clientAbortSignal(res);
  try {
    const { resp, openaiReq } = await callUpstream(body, signal);
    const tr = new StreamTranslator(null, !!openaiReq.chat_template_kwargs?.enable_thinking, toolSchemaMap(body, openaiReq), openaiReq.model);
    await readUpstreamSSE(resp, (c) => tr.chunk(c));
    const { blocks, stopReason, usage } = tr.end();
    const out = {
      id: genId("msg"),
      type: "message",
      role: "assistant",
      model: body.model,
      content: blocks,
      stop_reason: stopReason,
      stop_sequence: null,
      usage,
    };
    log("debug", "← cevap", { types: blocks.map((b) => b.type), stopReason, usage });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(out));
  } catch (e) {
    if (signal.aborted) return;
    log("error", "Akışsız istek hatası", e.message);
    sendJsonError(res, e.status || 500, e.anthropicType || "api_error", e.message);
  }
}

/**
 * Akışlı istek: upstream akışı canlı olarak Anthropic SSE'ye çevrilir.
 * Düşünme ve metin anında gider; <tool_call> bölgesi tamponlanıp sonda ayrıştırılır.
 * İlk parça gelene kadar (prefill) ping atılır.
 */
async function handleStreaming(res, body) {
  const signal = clientAbortSignal(res);
  const emit = (event, data) => {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {}
  };

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  emit("message_start", {
    type: "message_start",
    message: {
      id: genId("msg"),
      type: "message",
      role: "assistant",
      model: body.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });
  let lastWrite = Date.now();
  const emitTracked = (e, d) => {
    lastWrite = Date.now();
    emit(e, d);
  };
  const ping = setInterval(() => {
    if (Date.now() - lastWrite >= PING_INTERVAL_MS) emitTracked("ping", { type: "ping" });
  }, PING_INTERVAL_MS / 2);

  try {
    const { resp, openaiReq } = await callUpstream(body, signal);
    const tr = new StreamTranslator(emitTracked, !!openaiReq.chat_template_kwargs?.enable_thinking, toolSchemaMap(body, openaiReq), openaiReq.model);
    await readUpstreamSSE(resp, (c) => tr.chunk(c));
    clearInterval(ping);
    const { blocks, stopReason, usage } = tr.end();
    log("debug", "← SSE", { types: blocks.map((b) => b.type), stopReason, usage });
    emit("message_delta", {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens },
    });
    emit("message_stop", { type: "message_stop" });
    res.end();
  } catch (e) {
    clearInterval(ping);
    if (signal.aborted) return;
    log("error", "Akış hatası", e.message);
    emit("error", { type: "error", error: { type: e.anthropicType || "api_error", message: e.message } });
    res.end();
  }
}

function handleCountTokens(res, body) {
  const s =
    (convertSystemToOpenAI(body.system) || "") +
    JSON.stringify(body.messages || []) +
    (body.tools ? JSON.stringify(body.tools) : "");
  const est = Math.ceil(s.length / 3.5);
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ input_tokens: est }));
}

// ─── HTTP Sunucu ─────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  const path = new URL(req.url, `http://localhost:${PORT}`).pathname.replace(/\/+$/, "") || "/";

  if (req.method === "GET" && (path === "/" || path === "/health")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        status: "ok",
        version: VERSION,
        upstream: UPSTREAM_BASE,
        model: UPSTREAM_MODEL,
        thinking: THINKING_MODE,
        noTools: [...NO_TOOLS_PATTERNS, ...learnedNoTools],
        contexts: Object.fromEntries(learnedContext),
        thinkers: Object.fromEntries(learnedThinker),
      })
    );
    return;
  }

  if (req.method === "GET" && path === "/v1/models") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: UPSTREAM_MODEL, type: "model", display_name: UPSTREAM_MODEL, created_at: "2024-01-01T00:00:00Z" }], has_more: false }));
    return;
  }

  if (req.method !== "POST") return sendJsonError(res, 405, "invalid_request_error", "Method not allowed");

  let raw = "";
  try {
    raw = await new Promise((resolve, reject) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  } catch {
    return sendJsonError(res, 400, "invalid_request_error", "Failed to read body");
  }

  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return sendJsonError(res, 400, "invalid_request_error", "Invalid JSON");
  }

  try {
    if (path === "/v1/messages") {
      if (body.stream) await handleStreaming(res, body);
      else await handleNonStreaming(res, body);
    } else if (path === "/v1/messages/count_tokens") {
      handleCountTokens(res, body);
    } else {
      log("debug", `Bilinmeyen uç: ${path}`);
      sendJsonError(res, 404, "not_found_error", `Unsupported endpoint: ${path}`);
    }
  } catch (e) {
    log("error", `İşleyici hatası ${path}`, e.message);
    sendJsonError(res, 500, "api_error", e.message);
  }
});

server.requestTimeout = 0; // uzun üretimlerde Node'un 5 dk sınırı kesmesin
server.headersTimeout = 60000;

if (require.main === module) {
  server.listen(PORT, "127.0.0.1", () => {
    const fs = require("node:fs");
    if (process.env.PROXY_PID_FILE) fs.writeFileSync(process.env.PROXY_PID_FILE, String(process.pid));
    log("info", `Proxy v${VERSION} http://127.0.0.1:${PORT} → ${UPSTREAM_BASE} (thinking=${THINKING_MODE}, tool_prompt=${TOOL_PROMPT_MODE})`);
  });

  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      log("info", `${sig}, kapanıyor`);
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 2000).unref();
    });
  }
} else {
  module.exports = { cleanResponse, coerceParam, parseContextError, convertAnthropicMessages, convertRequest, buildContentBlocks, StreamTranslator, partialTagSuffix };
}
