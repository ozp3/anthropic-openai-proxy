# Anthropic ↔ OpenAI API Format Proxy

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-green)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[🇬🇧 English](#english) &nbsp;|&nbsp; [🇹🇷 Türkçe](#turkce)

<a id="english"></a>

A local proxy that performs bidirectional protocol translation between the **Anthropic Messages API** used by Claude Code and the **OpenAI Chat Completions API** used by OpenAI-compatible LLM backends.

> Claude Code → (Anthropic) → Proxy → (OpenAI) → vLLM / SGLang / Any OpenAI-compatible backend

## Features

- **Bidirectional format conversion** — Anthropic Messages API ↔ OpenAI Chat Completions API
- **Thinking (reasoning) support** — Converts `<think>` blocks into Anthropic native `type: "thinking"` content blocks
- **Tool calling** — Parses both native OpenAI tool calls and XML/JSON tool calls embedded in text
- **Live streaming (v3)** — thinking and text reach Claude Code token by token; only the `<tool_call>` region is buffered and parsed at the end
- **Multi-model** — Use different models simultaneously via separate wrapper commands
- **SSL repair** — Complements missing intermediate CA certificates via `NODE_EXTRA_CA_CERTS`
- **Self-healing upstream calls (v2)** — learns models without tool support and retries without tools, learns each model's context window and shrinks `max_tokens`, retries 429/5xx/network errors with backoff
- **Claude Code compaction (v2)** — an input that exceeds the window is returned as `prompt is too long: N tokens > M maximum`, the message Claude Code compacts on
- **Keep-alive streaming (v2)** — `message_start` is sent immediately and `ping` every 10 s while the upstream is working

## What's new in v3

- **Upstream is always streamed.** In v1/v2 the proxy waited for the whole non-streaming answer. The server sends headers only when generation ends, and Node's built-in `fetch` drops a response whose headers take more than 300 s (`fetch failed`). Every long thinking turn was cut at exactly 5 minutes and then retried from scratch, so Claude Code sat on "Ruminating…" forever. Headers now arrive at once.
- **Thinking is visible live** as `thinking_delta` events (first delta ~0.1 s after prefill). Text streams as `text_delta`; from `<tool_call>` on, output is buffered and parsed when the stream ends. Tags split across chunks are handled.
- **Non-thinking models are learned.** For an unknown model the first answer is held until `</think>` appears; if it never does, the output is text and the model is remembered (`PROXY_NO_THINK_MODELS` seeds this).
- Non-streaming Claude Code requests also read the upstream as a stream and are aggregated, so the 300 s limit applies nowhere.

## What's new in v2

| Area | v1 | v2 |
|---|---|---|
| Tool-call prompt | Injected "use JSON, never XML" into every system prompt, contradicting the chat template's own XML history | Model's native format; old prompt only with `PROXY_TOOL_PROMPT=json` |
| Tool names | `\w+` only — MCP tools like `mcp__claude-in-chrome__navigate` were not parsed | Any name; unknown names are left as text |
| Parameter types | Every value `JSON.parse`d — a `content` of `123` became a number | Typed from the tool's `input_schema` |
| Truncated output | Missing `</tool_call>` or unclosed `<think>` leaked into text | Parsed |
| Thinking | Prompt hack | `chat_template_kwargs.enable_thinking` follows Claude Code's `thinking` (`PROXY_THINKING`), `reasoning_content` supported |
| `role: "system"` inside `messages` | Dropped (hook context never reached the model) | Merged into the single leading system message |
| Same-role neighbours | Sent as-is (Gemma templates reject) | Merged |
| `tool_result` arrays | Sent as raw JSON of the blocks | Plain text, `is_error` marked |
| Errors | All `api_error`, no retries, no timeout | Anthropic error types, retries, `PROXY_UPSTREAM_TIMEOUT_MS`, upstream aborted when the client disconnects |
| `/health` | Crashed (`BASE` undefined) | Reports version, thinking mode, learned no-tool models and context windows |

## Quick Start

### 1. Download the proxy script

```bash
mkdir -p ~/.claude/proxy
# Place anthropic-to-openai-proxy.js in this directory
```

### 2. Create a wrapper script

```bash
sudo cat > /usr/local/bin/my-llm << 'EOF'
#!/bin/bash
set -e

# Upstream configuration
export LLM_BASE_URL="${LLM_BASE_URL:-https://your-llm-api.example.com/v1}"
export LLM_API_KEY="${LLM_API_KEY:-your-api-key}"
export LLM_MODEL="${LLM_MODEL:-your-model-name}"

# SSL (if needed)
export NODE_EXTRA_CA_CERTS="${NODE_EXTRA_CA_CERTS:-$HOME/.claude/proxy/ca-bundle.pem}"

# Proxy
PROXY_PORT="${PROXY_PORT:-18999}"
PROXY_URL="http://127.0.0.1:${PROXY_PORT}"
PROXY_SCRIPT="$HOME/.claude/proxy/anthropic-to-openai-proxy.js"

start_proxy_if_needed() {
    if lsof -i ":${PROXY_PORT}" -sTCP:LISTEN -t >/dev/null 2>&1; then
        return 0
    fi
    echo "[my-llm] Starting proxy (port ${PROXY_PORT})..." >&2
    PROXY_PORT="$PROXY_PORT" \
    LLM_BASE_URL="$LLM_BASE_URL" \
    LLM_API_KEY="$LLM_API_KEY" \
    LLM_MODEL="$LLM_MODEL" \
    NODE_EXTRA_CA_CERTS="$NODE_EXTRA_CA_CERTS" \
    nohup node "$PROXY_SCRIPT" > "$HOME/.claude/proxy/proxy.log" 2>&1 &

    for i in $(seq 1 25); do
        sleep 0.2
        curl -s "${PROXY_URL}/health" >/dev/null 2>&1 && break
    done
}

export ANTHROPIC_BASE_URL="$PROXY_URL"
export ANTHROPIC_AUTH_TOKEN="${LLM_API_KEY}"
export ANTHROPIC_MODEL="${LLM_MODEL}"
export ANTHROPIC_DEFAULT_OPUS_MODEL="${LLM_MODEL}"
export ANTHROPIC_DEFAULT_SONNET_MODEL="${LLM_MODEL}"
export ANTHROPIC_DEFAULT_HAIKU_MODEL="${LLM_MODEL}"
export CLAUDE_CODE_SUBAGENT_MODEL="${LLM_MODEL}"
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export DISABLE_GROWTHBOOK=1

start_proxy_if_needed || exit 1
exec claude "$@"
EOF

sudo chmod +x /usr/local/bin/my-llm
```

### 3. Usage

```bash
# Interactive
my-llm

# One-shot
my-llm -p "What is 1+1?"

# Simultaneously with DeepSeek (completely independent)
deepseek
```

## Architecture

```
┌──────────────┐     Anthropic API      ┌──────────────────┐     OpenAI API       ┌───────────────────┐
│              │ ──────────────────────▶ │                  │ ──────────────────▶  │                   │
│  Claude Code │                        │  Format Proxy    │                      │  OpenAI-compatible│
│  (client)    │ ◀────────────────────── │  localhost:18999  │ ◀──────────────────  │  LLM Backend      │
│              │     Anthropic API       │                  │     OpenAI API       │  (vLLM/SGLang)    │
└──────────────┘                        └──────────────────┘                      └───────────────────┘
```

## Format Conversion Details

### Request: Anthropic → OpenAI

| Anthropic | OpenAI |
|---|---|
| `system` (top-level field) | `messages[0]` → `role: "system"` |
| `messages[].content[{type: "tool_use", ...}]` | `tool_calls[{function: {arguments: "json_string"}}]` |
| `messages[].content[{type: "tool_result", ...}]` | Separate message: `role: "tool"` |
| `tools[].input_schema` | `tools[].function.parameters` |
| `tool_choice: {type: "auto"}` | `tool_choice: "auto"` |
| `stop_sequences` | `stop` |

### Response: OpenAI → Anthropic

| OpenAI | Anthropic |
|---|---|
| `finish_reason: "stop"` | `stop_reason: "end_turn"` |
| `finish_reason: "length"` | `stop_reason: "max_tokens"` |
| `finish_reason: "tool_calls"` | `stop_reason: "tool_use"` |
| `<think>...</think>` (in text) | `{type: "thinking", thinking: "...", signature: ""}` |
| `<tool_call>...</tool_call>` (in text) | `{type: "tool_use", id, name, input}` |
| ` ```json {"tool_calls":[...]} ``` ` (in text) | `{type: "tool_use", id, name, input}` |

### Thinking (Reasoning)

`<think>` blocks in the model output are converted to Anthropic API's native `type: "thinking"` content blocks. Claude Code renders these with a "Thought for Xs" indicator; Ctrl+O expands/collapses the thinking content.

```
Model output:   <think>Reasoning steps...</think> Final answer
                        ↓
Anthropic:      [
                  {type: "thinking", thinking: "Reasoning steps...", signature: ""},
                  {type: "text", text: "Final answer"}
                ]
```

### Streaming SSE

The proxy sends non-streaming requests upstream (more consistent model behavior), then synthesizes SSE events from the response for Claude Code:

```
message_start
  └→ content_block_start (thinking)
       └→ content_block_delta (thinking_delta) × N
       └→ content_block_stop
  └→ content_block_start (text)
       └→ content_block_delta (text_delta)
       └→ content_block_stop
  └→ content_block_start (tool_use)
       └→ content_block_delta (input_json_delta)
       └→ content_block_stop
  └→ message_delta (stop_reason + usage)
  └→ message_stop
```

## Configuration

| Environment Variable | Default | Description |
|---|---|---|
| `LLM_BASE_URL` | — | Upstream OpenAI API base URL |
| `LLM_API_KEY` | `""` | API key |
| `LLM_MODEL` | — | Model name |
| `PROXY_PORT` | `18999` | Proxy port |
| `NODE_EXTRA_CA_CERTS` | — | Additional CA certificate (for SSL chain repair) |
| `PROXY_LOG` | `"1"` | `"0"` = errors only |
| `MODEL_UPSTREAM_MAP` | — | `substring=url,substring=url` per-model upstream |
| `PROXY_THINKING` | `auto` | `auto` follows Claude Code's `thinking` field, `on` / `off` force it |
| `PROXY_NO_TOOLS_MODELS` | — | `substring,substring` models that get no `tools` (also learned at runtime) |
| `PROXY_NO_THINK_MODELS` | — | `substring,substring` models that never write `</think>` (also learned at runtime) |
| `PROXY_TOOL_PROMPT` | `native` | `json` restores the v1 JSON tool-call prompt |
| `PROXY_UPSTREAM_TIMEOUT_MS` | `900000` | Upstream request timeout |
| `PROXY_RETRIES` | `2` | Retries for 429 / 5xx / network errors |

For a model ID Claude Code does not know, also set `CLAUDE_CODE_MAX_CONTEXT_TOKENS` to the model's real window in the wrapper; otherwise Claude Code assumes a default window.

## Edge Cases

- **Duplicate system messages** — Claude Code may send the system prompt in both the top-level `system` field and the `messages` array. The proxy detects and merges them.
- **Incomplete SSL chain** — When the upstream server doesn't send the intermediate CA certificate, Node.js `fetch` fails. Use `NODE_EXTRA_CA_CERTS` to supply the missing CA.
- **Streaming vs non-streaming divergence** — Some models behave differently in streaming mode (e.g., omit tool calls). The proxy always uses non-streaming upstream requests and synthesizes SSE.
- **Orphan `</think>`** — Models may use `</think>` without an opening `<think>` tag. All text before `</think>` is treated as thinking.
- **Embedded XML/JSON tool calls** — When the model doesn't support native tool calling, it may embed `<tool_call>` XML or ` ```json ``` ` blocks. Both formats are parsed.
- **Server without a tool parser** — vLLM rejects `tools` with `"auto" tool choice requires --enable-auto-tool-choice`. The proxy remembers the model and retries without tools.
- **Context errors** — `max_tokens` larger than the window is shrunk and retried; an input larger than the window becomes `prompt is too long`.

## Tests

```bash
node --test
```

## Comparison with Other Solutions

| | This proxy | [local-openai2anthropic](https://github.com/dongfangzan/local-openai2anthropic) |
|---|---|---|
| **Language** | Node.js (single file, 0 dependencies) | Python 3.12+ (pip package) |
| **Setup** | `node script.js` | `pip install` + daemon config |
| **Tool calling** | Native + embedded XML/JSON parsing | Native only |
| **Thinking** | `<think>` → native `type: "thinking"` | Native `reasoning_effort` parameter |
| **Daemon** | Manual (nohup) | `oa2a start/stop/restart` |
| **Dashboard** | None | Web interface |
| **Streaming** | Non-streaming → SSE synthesis | Native streaming |

## File Structure

```
~/.claude/proxy/
├── anthropic-to-openai-proxy.js   # Main proxy script
├── ca-bundle.pem                  # Additional SSL CA certificates (optional)
├── proxy.log                      # Log file
└── proxy.pid                      # PID file

/usr/local/bin/
└── my-llm                         # Wrapper script (Claude Code launcher)
```

## License

MIT

---

<a id="turkce"></a>

# Anthropic ↔ OpenAI API Format Proxy (Türkçe)

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-green)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Claude Code'un kullandığı **Anthropic Messages API** ile OpenAI-uyumlu LLM backend'lerin kullandığı **OpenAI Chat Completions API** arasında çift yönlü protokol çevirisi yapan yerel proxy.

> Claude Code → (Anthropic) → Proxy → (OpenAI) → vLLM / SGLang / Herhangi OpenAI-uyumlu backend

## Özellikler

- **Çift yönlü format dönüşümü** — Anthropic Messages API ↔ OpenAI Chat Completions API
- **Thinking (reasoning) desteği** — `<think>` bloklarını Anthropic native `type: "thinking"` content block'larına dönüştürür
- **Tool calling** — Hem native OpenAI tool call'ları hem de text içine gömülü XML/JSON tool call'ları parse eder
- **Canlı akış (v3)** — düşünme ve metin Claude Code'a token token gider; yalnız `<tool_call>` bölgesi tamponlanıp sonda ayrıştırılır
- **Çoklu model** — Farklı modelleri farklı wrapper komutlarla aynı anda kullanabilme
- **SSL tamiri** — Eksik intermediate CA sertifikalarını `NODE_EXTRA_CA_CERTS` ile tamamlama
- **Kendini onaran upstream çağrısı (v2)** — araç desteği olmayan modeli öğrenip araçsız yeniden dener, her modelin bağlam penceresini öğrenip `max_tokens`'ı kısar, 429/5xx/ağ hatalarında bekleyerek yeniden dener
- **Claude Code sıkıştırması (v2)** — pencereyi aşan girdi `prompt is too long: N tokens > M maximum` olarak döner; Claude Code bu mesajla sıkıştırma yapar
- **Canlı tutulan akış (v2)** — `message_start` hemen gider, upstream çalışırken 10 sn'de bir `ping` atılır

## v3'te neler değişti

- **Upstream her zaman akışlı.** v1/v2'de proxy akışsız cevabın tamamını bekliyordu. Sunucu başlıkları üretim bitince gönderiyor, Node'un yerleşik `fetch`'i ise 300 sn'den geç gelen başlıkta isteği düşürüyor (`fetch failed`). Her uzun düşünme tam 5. dakikada kesilip baştan deneniyor, Claude Code "Ruminating…"de sonsuza kadar kalıyordu. Başlıklar artık hemen geliyor.
- **Düşünme canlı görünür**: `thinking_delta` olayları (prefill'den ~0,1 sn sonra ilk parça). Metin `text_delta` olarak akar; `<tool_call>`'dan itibaren çıktı tamponlanır, akış bitince ayrıştırılır. Parçalara bölünen etiketler doğru işlenir.
- **Düşünmeyen modeller öğrenilir.** Bilinmeyen modelde ilk cevap `</think>` görülene kadar tutulur; hiç görülmezse çıktı metindir ve model hatırlanır (`PROXY_NO_THINK_MODELS` ile baştan verilebilir).
- Claude Code'un akışsız istekleri de upstream'i akışla okuyup birleştirir; 300 sn sınırı hiçbir yolda kalmaz.

## v2'de neler değişti

| Alan | v1 | v2 |
|---|---|---|
| Araç prompt'u | Her sistem prompt'una "JSON kullan, asla XML kullanma" ekleniyordu; şablonun geçmişte gösterdiği XML ile çelişiyordu | Modelin kendi biçimi; eski prompt yalnız `PROXY_TOOL_PROMPT=json` ile |
| Araç adları | Yalnız `\w+`: `mcp__claude-in-chrome__navigate` gibi MCP araçları ayrıştırılmıyordu | Her ad; bilinmeyen ad metin olarak kalır |
| Parametre tipleri | Her değer `JSON.parse` ediliyordu: `123` içerikli `content` sayıya dönüyordu | Aracın `input_schema`'sına göre tiplenir |
| Kesik çıktı | Kapanmamış `</tool_call>` ya da `<think>` metne sızıyordu | Ayrıştırılır |
| Düşünme | Prompt hilesi | `chat_template_kwargs.enable_thinking` Claude Code'un `thinking` alanını izler (`PROXY_THINKING`), `reasoning_content` desteklenir |
| `messages` içindeki `role: "system"` | Atılıyordu (kanca bağlamı modele hiç ulaşmıyordu) | Baştaki tek system mesajına eklenir |
| Art arda aynı rol | Olduğu gibi gidiyordu (Gemma şablonları reddediyor) | Birleştirilir |
| `tool_result` dizileri | Blokların ham JSON'u gidiyordu | Düz metin, `is_error` işaretli |
| Hatalar | Hepsi `api_error`, yeniden deneme ve zaman aşımı yok | Anthropic hata tipleri, yeniden deneme, `PROXY_UPSTREAM_TIMEOUT_MS`, istemci koparsa upstream iptal |
| `/health` | Çöküyordu (`BASE` tanımsız) | Sürüm, düşünme kipi, öğrenilen araçsız modeller ve bağlam pencereleri |

## Hızlı Başlangıç

### 1. Proxy script'ini indirin

```bash
mkdir -p ~/.claude/proxy
# anthropic-to-openai-proxy.js dosyasını bu dizine koyun
```

### 2. Wrapper script oluşturun

```bash
sudo cat > /usr/local/bin/my-llm << 'EOF'
#!/bin/bash
set -e

# Upstream yapılandırması
export LLM_BASE_URL="${LLM_BASE_URL:-https://your-llm-api.example.com/v1}"
export LLM_API_KEY="${LLM_API_KEY:-your-api-key}"
export LLM_MODEL="${LLM_MODEL:-your-model-name}"

# SSL (gerekirse)
export NODE_EXTRA_CA_CERTS="${NODE_EXTRA_CA_CERTS:-$HOME/.claude/proxy/ca-bundle.pem}"

# Proxy
PROXY_PORT="${PROXY_PORT:-18999}"
PROXY_URL="http://127.0.0.1:${PROXY_PORT}"
PROXY_SCRIPT="$HOME/.claude/proxy/anthropic-to-openai-proxy.js"

start_proxy_if_needed() {
    if lsof -i ":${PROXY_PORT}" -sTCP:LISTEN -t >/dev/null 2>&1; then
        return 0
    fi
    echo "[my-llm] Proxy başlatılıyor (port ${PROXY_PORT})..." >&2
    PROXY_PORT="$PROXY_PORT" \
    LLM_BASE_URL="$LLM_BASE_URL" \
    LLM_API_KEY="$LLM_API_KEY" \
    LLM_MODEL="$LLM_MODEL" \
    NODE_EXTRA_CA_CERTS="$NODE_EXTRA_CA_CERTS" \
    nohup node "$PROXY_SCRIPT" > "$HOME/.claude/proxy/proxy.log" 2>&1 &

    for i in $(seq 1 25); do
        sleep 0.2
        curl -s "${PROXY_URL}/health" >/dev/null 2>&1 && break
    done
}

export ANTHROPIC_BASE_URL="$PROXY_URL"
export ANTHROPIC_AUTH_TOKEN="${LLM_API_KEY}"
export ANTHROPIC_MODEL="${LLM_MODEL}"
export ANTHROPIC_DEFAULT_OPUS_MODEL="${LLM_MODEL}"
export ANTHROPIC_DEFAULT_SONNET_MODEL="${LLM_MODEL}"
export ANTHROPIC_DEFAULT_HAIKU_MODEL="${LLM_MODEL}"
export CLAUDE_CODE_SUBAGENT_MODEL="${LLM_MODEL}"
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export DISABLE_GROWTHBOOK=1

start_proxy_if_needed || exit 1
exec claude "$@"
EOF

sudo chmod +x /usr/local/bin/my-llm
```

### 3. Kullanım

```bash
# İnteraktif
my-llm

# One-shot
my-llm -p "1+1 kaçtır?"

# DeepSeek ile aynı anda (tamamen bağımsız)
deepseek
```

## Mimari

```
┌──────────────┐     Anthropic API      ┌──────────────────┐     OpenAI API       ┌───────────────────┐
│              │ ──────────────────────▶ │                  │ ──────────────────▶  │                   │
│  Claude Code │                        │  Format Proxy    │                      │  OpenAI-uyumlu    │
│  (istemci)   │ ◀────────────────────── │  localhost:18999  │ ◀──────────────────  │  LLM Backend      │
│              │     Anthropic API       │                  │     OpenAI API       │  (vLLM/SGLang)    │
└──────────────┘                        └──────────────────┘                      └───────────────────┘
```

## Format Dönüşüm Detayları

### İstek: Anthropic → OpenAI

| Anthropic | OpenAI |
|---|---|
| `system` (üst düzey alan) | `messages[0]` → `role: "system"` |
| `messages[].content[{type: "tool_use", ...}]` | `tool_calls[{function: {arguments: "json_string"}}]` |
| `messages[].content[{type: "tool_result", ...}]` | Ayrı mesaj: `role: "tool"` |
| `tools[].input_schema` | `tools[].function.parameters` |
| `tool_choice: {type: "auto"}` | `tool_choice: "auto"` |
| `stop_sequences` | `stop` |

### Cevap: OpenAI → Anthropic

| OpenAI | Anthropic |
|---|---|
| `finish_reason: "stop"` | `stop_reason: "end_turn"` |
| `finish_reason: "length"` | `stop_reason: "max_tokens"` |
| `finish_reason: "tool_calls"` | `stop_reason: "tool_use"` |
| `<think>...</think>` (text içinde) | `{type: "thinking", thinking: "...", signature: ""}` |
| `<tool_call>...</tool_call>` (text içinde) | `{type: "tool_use", id, name, input}` |
| ` ```json {"tool_calls":[...]} ``` ` (text içinde) | `{type: "tool_use", id, name, input}` |

### Thinking (Reasoning)

Model çıktısındaki `<think>` blokları, Anthropic API'nin native `type: "thinking"` content block'larına dönüştürülür. Claude Code bunları "Thought for Xs" göstergesiyle render eder, Ctrl+O ile expand/collapse yapılabilir.

```
Model çıktısı:  <think>Reasoning adımları...</think> Final cevap
                        ↓
Anthropic:      [
                  {type: "thinking", thinking: "Reasoning adımları...", signature: ""},
                  {type: "text", text: "Final cevap"}
                ]
```

### Streaming SSE

Upstream'e non-streaming istek atılır (model davranışı daha tutarlı), cevap SSE event'lerine bölünerek Claude Code'a stream edilir:

```
message_start
  └→ content_block_start (thinking)
       └→ content_block_delta (thinking_delta) × N
       └→ content_block_stop
  └→ content_block_start (text)
       └→ content_block_delta (text_delta)
       └→ content_block_stop
  └→ content_block_start (tool_use)
       └→ content_block_delta (input_json_delta)
       └→ content_block_stop
  └→ message_delta (stop_reason + usage)
  └→ message_stop
```

## Konfigürasyon

| Ortam Değişkeni | Varsayılan | Açıklama |
|---|---|---|
| `LLM_BASE_URL` | — | Upstream OpenAI API base URL'i |
| `LLM_API_KEY` | `""` | API anahtarı |
| `LLM_MODEL` | — | Model adı |
| `PROXY_PORT` | `18999` | Proxy portu |
| `NODE_EXTRA_CA_CERTS` | — | Ek CA sertifikası (SSL zincir tamiri için) |
| `PROXY_LOG` | `"1"` | `"0"` = sadece hatalar |
| `MODEL_UPSTREAM_MAP` | — | `alt_dize=url,alt_dize=url` modele göre upstream |
| `PROXY_THINKING` | `auto` | `auto` Claude Code'un `thinking` alanını izler, `on` / `off` zorlar |
| `PROXY_NO_TOOLS_MODELS` | — | `alt_dize,alt_dize` `tools` gönderilmeyecek modeller (çalışırken de öğrenilir) |
| `PROXY_NO_THINK_MODELS` | — | `alt_dize,alt_dize` hiç `</think>` yazmayan modeller (çalışırken de öğrenilir) |
| `PROXY_TOOL_PROMPT` | `native` | `json` v1'in JSON araç prompt'unu geri getirir |
| `PROXY_UPSTREAM_TIMEOUT_MS` | `900000` | Upstream istek zaman aşımı |
| `PROXY_RETRIES` | `2` | 429 / 5xx / ağ hatasında yeniden deneme sayısı |

Claude Code'un tanımadığı bir model adında wrapper'a `CLAUDE_CODE_MAX_CONTEXT_TOKENS` ile modelin gerçek penceresini de yazın; yoksa Claude Code varsayılan bir pencere kabul eder.

## Edge Case'ler

- **Çift system mesajı** — Claude Code hem `system` alanında hem `messages` içinde system gönderebilir. Proxy tespit edip birleştirir.
- **SSL eksik zincir** — Upstream sunucu ara sertifika göndermediğinde Node.js `fetch`'i hata verir. `NODE_EXTRA_CA_CERTS` ile eksik CA eklenir.
- **Streaming vs non-streaming farkı** — Bazı modeller streaming modda tool call yazmaz. Proxy her zaman non-streaming istek atar, cevabı SSE'ye çevirir.
- **Yetim `</think>`** — Model `<think>` açılış tag'i olmadan sadece `</think>` kullanabilir. `</think>` öncesindeki tüm text thinking olarak alınır.
- **Gömülü XML/JSON tool call** — Model native tool calling desteklemediğinde `<tool_call>` XML'i veya ` ```json ``` ` bloğu içinde tool call gömebilir. Her iki format da parse edilir.
- **Araç ayrıştırıcısı olmayan sunucu** — vLLM `tools` gelince `"auto" tool choice requires --enable-auto-tool-choice` der. Proxy modeli hatırlar ve araçsız yeniden dener.
- **Bağlam hataları** — Pencereden büyük `max_tokens` kısılıp yeniden denenir; pencereden büyük girdi `prompt is too long` olur.

## Testler

```bash
node --test
```

## Diğer Çözümlerle Karşılaştırma

| | Bu proxy | [local-openai2anthropic](https://github.com/dongfangzan/local-openai2anthropic) |
|---|---|---|
| **Dil** | Node.js (tek dosya, 0 bağımlılık) | Python 3.12+ (pip paketi) |
| **Kurulum** | `node script.js` | `pip install` + daemon konfigürasyonu |
| **Tool call** | Native + gömülü XML/JSON parse | Yalnızca native |
| **Thinking** | `<think>` → native `type: "thinking"` | Native `reasoning_effort` parametresi |
| **Daemon** | Manuel (nohup) | `oa2a start/stop/restart` |
| **Dashboard** | Yok | Web arayüzü |
| **Streaming** | Non-streaming → SSE sentezi | Gerçek streaming |

## Dosya Yapısı

```
~/.claude/proxy/
├── anthropic-to-openai-proxy.js   # Ana proxy script'i
├── ca-bundle.pem                  # Ek SSL CA sertifikaları (opsiyonel)
├── proxy.log                      # Log dosyası
└── proxy.pid                      # PID dosyası

/usr/local/bin/
└── my-llm                         # Wrapper script (Claude Code başlatıcı)
```

## Lisans

MIT
