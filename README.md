<p align="center">
  <h1 align="center">LLM-VERIFIER</h1>
  <p align="center">
    <b>Pick the best of N agent attempts — with calibrated scores you can audit.</b>
    <br />
    Works with Codex, Claude Code, CodeBuddy, DSH, Hermes, and any MCP client.
  </p>
  <p align="center">
    <a href="#-quick-start">⚡ Quick Start</a> ·
    <a href="#-integrations">🔌 Integrations</a> ·
    <a href="#-how-it-works">🔬 How It Works</a> ·
    <a href="#-the-math">🧮 The Math</a>
  </p>
  <p align="center">
    <a href="https://www.npmjs.com/package/llm-verifier"><img alt="npm" src="https://img.shields.io/npm/v/llm-verifier?color=cb3837&logo=npm"></a>
    <a href="#-license"><img alt="license" src="https://img.shields.io/badge/license-MIT-blue"></a>
    <img alt="node" src="https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white">
    <img alt="mcp" src="https://img.shields.io/badge/MCP-stdio-black">
    <img alt="types" src="https://img.shields.io/badge/types-TypeScript-3178c6?logo=typescript&logoColor=white">
  </p>
</p>

---

## What is this?

A verifier that compares two pieces of agent work head to head on one explicit
criterion, and derives the score from the judge model's **token probability
distribution** instead of a single sampled verdict.

Why that matters: a judge torn between "A" and "C" carries its uncertainty in
the logprobs. Sampling throws that away and hands back one letter. Taking the
expected value keeps it — which makes close comparisons far less noisy and
repeated runs stable.

|  | LLM-as-a-Judge | **llm-verifier** |
|---|---|---|
| Output | one sampled score | expected value over the distribution |
| Range | discrete 1-5 | continuous [0,1] |
| Comparison | each item alone | pairwise, round-robin |
| Audit | the number | prompt + raw reply + distribution, on disk |
| Re-run cost | full price | free from cache |

Reach it four ways — all four execute the same code path, so a tool call over
MCP and a shell command cannot drift apart:

| Surface | For | Entry point |
|---|---|---|
| 🔌 **MCP server** | Codex, Claude Code, CodeBuddy, DSH, Hermes, any MCP client | `llm-verifier mcp` |
| ⌨️ **CLI** | any agent that can run a shell command, CI, scripts | `llm-verifier score\|select\|record` |
| 🧩 **Agent skill** | Claude Code / CodeBuddy skill loaders | `skill/SKILL.md` |
| 📦 **Library** | embedding in your own runtime | `import { scorePair } from "llm-verifier"` |

> The scoring logic is a port of a Python research harness. Benchmark numbers
> reported for that harness describe **the harness, not this package** — nothing
> here re-measures them.

---

## ⚡ Quick Start

```bash
npm install -g llm-verifier

# a judge key, from the environment only — never a CLI flag
export LLM_VERIFIER_API_KEY=...
export LLM_VERIFIER_PROVIDER=openai-compatible
export LLM_VERIFIER_MODEL=deepseek-chat
export LLM_VERIFIER_BASE_URL=https://api.deepseek.com
# or, for Gemini:  export GEMINI_API_KEY=...

echo '{
  "problem": "Fix the race condition in SessionRegistry.close()",
  "traceA": "<what candidate A did>",
  "traceB": "<what candidate B did>",
  "criterion": { "name": "correctness",
                 "description": "Does it remove the race without breaking callers?" }
}' | llm-verifier score --pretty
```

```json
{ "scoreA": 0.9947, "scoreB": 0.3, "winner": "A",
  "recordId": "a3b1c2d4-...", "trace": { "...": "5 stages, all ran" } }
```

Requires Node 20+ and a judge model that returns top-k logprobs. If it does
not, the run **fails loudly** rather than returning a neutral 0.5.

Build from source instead:

```bash
npm install && npm run build && npm link
```

---

## 🔌 Integrations

### MCP Server

Every MCP client takes the same stdio shape. Codex — `~/.codex/config.toml`:

```toml
[mcp_servers.llm-verifier]
command = "llm-verifier"
args = ["mcp"]
```

Claude Code:

```bash
claude mcp add llm-verifier -- llm-verifier mcp
```

CodeBuddy / Workbuddy / DSH / Hermes / anything else — drop this into the
client's MCP config (`.mcp.json`, `mcp.json`, or its settings UI):

```json
{
  "mcpServers": {
    "llm-verifier": {
      "command": "llm-verifier",
      "args": ["mcp"]
    }
  }
}
```

Export the API key in the shell that launches the agent rather than writing it
into these files. stdout carries JSON-RPC frames only; all logging goes to
stderr, so the transport stays clean.

### CLI

JSON in, JSON out — for agents with only shell access.

```bash
llm-verifier score  --input pair.json   --pretty
llm-verifier select --input trials.json --cache .llm-verifier/scores.json --pretty
llm-verifier record <recordId> --pretty
llm-verifier tools                      # full JSON Schema of every tool
```

Input comes from `--input FILE` or stdin. `tools` lets an agent self-describe
the interface without reading this page.

### Agent Skill

```bash
mkdir -p ~/.claude/skills/llm-verifier && cp skill/SKILL.md $_/
# CodeBuddy: ~/.codebuddy/skills/llm-verifier/SKILL.md
```

The skill drives the CLI, so `llm-verifier` must be on PATH.

### Library

```ts
import { scorePair, createProvider } from "llm-verifier";

const client = createProvider({ provider: "openai-compatible", model: "deepseek-chat" });
const { scoreA, scoreB, record } = await scorePair(client, {
  problem: "fix the race in close()",
  traceA, traceB,
  criterion: { id: "correctness", name: "correctness", description: "does it fix the bug" },
});
```

The MCP server is a separate export (`llm-verifier/mcp`) so library users don't
load the MCP SDK.

---

## 🧰 Tools

| MCP tool | CLI | What it does |
|---|---|---|
| `verifier_score` | `score` | Compare trajectory A vs B on one criterion |
| `verifier_select` | `select` | Round-robin tournament over N candidates |
| `verifier_get_record` | `record` | Re-open one scoring call for audit |

### score — one pair, one criterion

```
input                                output
  problem   = "fix bug #42"            scoreA   = 0.95
  traceA    = "agent A's work"         scoreB   = 0.30
  traceB    = "agent B's work"         winner   = "A"
  criterion = { name, description }    recordId = "uuid-..."
  groundTruthNote (optional)           trace    = { 5 stages all "ran" }
```

### select — tournament over N candidates

```
input                                output
  trials   = [A, B, C]                 bestTrial = "candidate-1"
  criteria = [c1, c2]                  wins      = { "candidate-1": 2,
  nReps    = 4                                       "candidate-2": 1,
  cacheFile = ".../scores.json"                      "candidate-3": 0 }
                                       scores    = { "c1|task|0,1|0": {...}, ... }
                                       summary   = { freshCalls: 24, cacheHits: 0 }

  C(3,2)=3 pairs x 2 criteria x 4 reps = 24 scoring calls
  each pair's scores are averaged over criteria and reps; the higher side takes
  the win, ties split 0.5/0.5; most wins overall is bestTrial
```

> **Cost grows fast:** `C(N,2) x criteria x nReps` model calls. Start with
> `nReps: 1` while iterating. Concurrency is capped (default 4, set
> `concurrency`) to stay inside provider rate limits.

### Cache — a second run is free

Pass `cacheFile` (or `--cache`) and pair scores are written there:

```
first run:   24 fresh calls  ->  summary { freshCalls: 24, cacheHits: 0 }
second run:   0 fresh calls  ->  summary { freshCalls: 0,  cacheHits: 24 }
```

Keys are `criterionId|taskName|i,j|rep`, so `criterion.id` must stay stable
across runs for reuse to happen (it defaults to `criterion.name`). Without
`cacheFile`, nothing persists between runs.

---

## 🔬 How It Works

```
                     any agent runtime
                             |
            MCP stdio  /  shell  /  skill  /  import
                             |
                    +--------v---------+
                    |  tools.ts        |  one schema + handler per tool,
                    |  verifier_score  |  shared by every surface
                    |  verifier_select |
                    +--------+---------+
                             |
        5-stage call chain (traced and recorded per call):
                             |
  1. prompt_construction
     |  task + traceA + traceB + one criterion -> pairwise prompt
     |  (optional per-field truncation via maxPromptChars)
     v
  2. scoring_service_call
     |  judge model call (Gemini native SDK or OpenAI-compatible HTTP)
     |  returns text + tokens + per-position top-k logprobs
     v
  3. probability_extraction
     |  locate the <score_A> / <score_B> anchors in the token stream
     |  read the top-k distribution at the next position
     |  map score letters to values: A=20, B=19, ..., T=1
     v
  4. expected_score_computation
     |  score = (E[value] - min) / (max - min)  ->  [0,1]
     v
  5. reporting
     |  append CallRecord to <recordsDir>/call_records.jsonl
     |  (prompt, raw reply, distribution, scores, timestamp, cacheStatus)
     v
            scores + recordId + stage trace
```

---

## 🤖 Provider Support

Any provider returning top-k logprobs works:

| Provider | `provider` | `model` | `baseUrl` |
|---|---|---|---|
| Google Gemini | `gemini` | `gemini-2.5-flash` | – (native SDK) |
| OpenAI | `openai-compatible` | `gpt-4o`, `gpt-5` | `https://api.openai.com` |
| DeepSeek | `openai-compatible` | `deepseek-chat` | `https://api.deepseek.com` |
| GLM | `openai-compatible` | `glm-4` | `https://open.bigmodel.cn/api/paas/v4` |
| Qwen | `openai-compatible` | `qwen-plus` | `https://dashscope.aliyuncs.com/compatible-mode` |
| Doubao | `openai-compatible` | `doubao-pro-32k` | `https://ark.cn-beijing.volces.com/api/v3` |
| Kimi | `openai-compatible` | `moonshot-v1-8k` | `https://api.moonshot.cn` |
| self-hosted (vLLM, SGLang) | `openai-compatible` | your model | your endpoint |

`baseUrl` works with or without a trailing `/v1`. Whether a given deployment
actually returns `top_logprobs` is worth confirming once with a real call —
support varies by provider **and** by model.

Environment variables: `GEMINI_API_KEY` / `VERTEX_API_KEY`,
`LLM_VERIFIER_API_KEY` (or `LLM_API_KEY`), `LLM_VERIFIER_PROVIDER` / `_MODEL` /
`_BASE_URL` / `_RECORDS_DIR`, and `LLM_VERIFIER_LOG=silent`.

---

## 📒 Call Records

Every scoring call is appended to `<recordsDir>/call_records.jsonl`
(`./records` by default; override with `recordsDir` or `--records-dir`):

```json
{
  "recordId": "a3b1c2d4-...",
  "prompt": "You are an expert evaluator...",
  "rawResponse": "<score_A>A</score_A><score_B>B</score_B>",
  "extractedProbabilities": {
    "scoreA": { "20": 0.9, "19": 0.1 },
    "scoreB": { "19": 0.8, "18": 0.2 }
  },
  "computedScoreA": 0.9947,
  "computedScoreB": 0.3,
  "timestamp": "2026-11-26T10:20:00.000Z",
  "cacheStatus": "fresh-call",
  "callChainTrace": { "stages": { "...": { "status": "ran", "detail": "" } } },
  "truncated": false
}
```

`llm-verifier record <recordId>` reads one back.

> ⚠️ Records embed the **full trajectories you passed in**. Treat the records
> directory as sensitive and keep it out of version control (it is gitignored
> here).

---

## 🧮 The Math

Rather than reducing each distribution to a single discrete score, the reward of
a trajectory $\tau$ on task $t$ is approximated as:

$$
R(t, \tau)
= \frac{1}{CK} \sum_{c=1}^{C} \sum_{k=1}^{K}
\sum_{g=1}^{G} p_{\theta}(v_g \mid t, c, \tau)\,\phi(v_g)
$$

- $C$ — number of criteria
- $K$ — repeated verifications (`nReps`)
- $G$ — score tokens (granularity, g=20: A–T)
- $p_{\theta}(v_g \mid t, c, \tau)$ — probability the judge $\theta$ assigns to score token $v_g$
- $\phi(v_g)$ — token to scalar (A=20, B=19, …, T=1)

To pick the best of $N$ candidates a round-robin tournament runs: for every pair
$(i,j)$ the verifier produces $R(t,\tau_i)$ and $R(t,\tau_j)$, the higher reward
takes the win, and the candidate with the most wins across all $\binom{N}{2}$
pairs is selected.

**One deliberate deviation from the Python original:** where it falls back to
0.5 on a parse failure, this port throws. A silent 0.5 is indistinguishable from
a real measurement — the one failure mode a verifier must not have.

---

## 🗂 Project Layout

```
src/
  verifier.ts   scoring core: providers, logprob extraction, trace, records,
                tournament. Host-agnostic — knows nothing about MCP or CLI
  tools.ts      tool definitions: JSON Schema + validation + handler,
                shared by every surface
  mcp.ts        MCP stdio server
  cli.ts        CLI entry (bin: llm-verifier)
  index.ts      library exports
tests/          vitest suite — no live model calls
skill/SKILL.md  agent skill definition
specs/          historical design docs from the original OpenClaw-plugin
                incarnation; kept for provenance, not current interface
```

```bash
npm install
npm run build     # tsc -> dist/
npm test          # vitest
```

---

## 📜 License

MIT
