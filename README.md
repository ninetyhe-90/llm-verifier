# OpenClaw LLM Verifier

An OpenClaw plugin that provides call-chain verification with logprob-based scoring, per-call tracking, and cached re-scoring. Supports Gemini / DeepSeek / OpenAI (any provider with logprobs support).

Originally a Python research framework achieving state-of-the-art on Terminal-Bench 2 (86.4%) and SWE-Bench Verified (77.8%), now ported to TypeScript as a native OpenClaw plugin.

## How It Works

```
                         OpenClaw Agent
                              |
                              | calls tool
                              v
                  +-----------------------+
                  |   Plugin (index.ts)   |
                  |   definePluginEntry   |
                  |   api.registerTool    |
                  +-----------------------+
                    |                  |
              score tool          select tool
                    |                  |
                    v                  v
          +------------------+  +------------------+
          | scorePairCriterion|  | scoreAllTrials  |
          |    Tracked()      |  |   Tracked()     |
          +------------------+  +------------------+
                    |
          5-stage call chain (traced + recorded):
                    |
  1. prompt_construction
     |  Build pairwise prompt: task + traceA + traceB + criterion
     |  (optional truncation if exceeds max_prompt_chars)
     v
  2. scoring_service_call
     |  Send prompt to LLM provider (Gemini / DeepSeek / OpenAI)
     |  Returns: text + tokens + position_logprobs
     v
  3. probability_extraction
     |  Find <score_A> / <score_B> anchor positions
     |  Extract top-k logprobs at each anchor
     |  Map tokens to values: A=20, B=19, ..., T=1
     v
  4. expected_score_computation
     |  score = (expected_value - min) / (max - min)
     |  Normalized to [0, 1]
     v
  5. reporting
     |  Persist CallRecord to records/call_records.jsonl
     |  (prompt, response, probs, score, timestamp, cacheStatus)
     |  Return: scoreA, scoreB, recordId, trace
     v
          +------------------+
          |  CallRecord      |
          |  (JSONL on disk) |
          +------------------+
              |          |
          audit       replay
```

### score tool: one pair, one criterion

```
User input:                    Output:
  problem  = "fix bug #42"       scoreA   = 0.95
  traceA   = "agent A's work"    scoreB   = 0.30
  traceB   = "agent B's work"    recordId = "uuid-xxx"
  criterion = "correctness"      trace    = { 5 stages all "ran" }
  groundTruthNote = "expected: patch applies"
```

### select tool: tournament over N trials

```
User input:                    Output:
  taskName  = "task-1"           bestTrial  = "agent-A"
  trials    = [A, B, C]          scores     = { "c1|task-1|0,1|0": {scoreI, scoreJ}, ... }
  criteria  = [c1, c2]           summary    = { freshCalls: 12, cacheHits: 0 }
  nReps     = 4                  recordsPath = "records/"

  Internally: C(3,2)=3 pairs x 2 criteria x 4 reps = 24 scoring calls
  Each pair scored on each criterion, winner gets +1 win
  Trial with most wins across all pairs = best
```

### Cache reuse (second run = zero cost)

```
First run:   24 fresh calls -> scores cached to cache/cache_task-1.json
Second run:  24 cache-hits  -> 0 fresh calls, same scores returned
             summary: { freshCalls: 0, cacheHits: 24 }
```

## Multi-Provider Support

The plugin supports any LLM provider that returns top-k logprobs:

| Provider | `provider` value | `model` | `baseUrl` | logprobs |
|---|---|---|---|----------|
| Google Gemini | `gemini` | `gemini-2.5-flash` | - (native SDK) | 支持       |
| OpenAI GPT-5 | `openai-compatible` | `gpt-5` | `https://api.openai.com` | 支持       |
| OpenAI GPT-4o | `openai-compatible` | `gpt-4o` | `https://api.openai.com` | 支持       |
| DeepSeek | `openai-compatible` | `deepseek-chat` | `https://api.deepseek.com` | 支持       |
| GLM (智谱) | `openai-compatible` | `glm-4` | `https://open.bigmodel.cn/api/paas/v4` | 支持       |
| Qwen (千问) | `openai-compatible` | `qwen-plus` | `https://dashscope.aliyuncs.com/compatible-mode` | 支持       |
| 豆包 (火山引擎) | `openai-compatible` | `doubao-pro-32k` | `https://ark.cn-beijing.volces.com/api/v3` | 支持       |
| Kimi (Moonshot) | `openai-compatible` | `moonshot-v1-8k` | `https://api.moonshot.cn` | 支持       |
| 其他 OpenAI 兼容 | `openai-compatible` | 自定义 | 自定义 | 需实测      |

### Configure in openclaw.json

```json
{
  "plugins": {
    "openclaw-llm-verifier": {
      "provider": "openai-compatible",
      "apiKey": "sk-deepseek-...",
      "model": "deepseek-chat",
      "baseUrl": "https://api.deepseek.com"
    }
  }
}
```

Or use environment variables (no plugin config needed):
```bash
# Gemini (default)
export GEMINI_API_KEY=your_key
# or
export VERTEX_API_KEY=your_vertex_key

# DeepSeek / OpenAI-compatible
export LLM_API_KEY=sk-deepseek-...
```

## Prerequisites

- Node.js 22.19+ / Node 23.11+ / Node 24+
- pnpm (for development)
- An LLM API key (Gemini / DeepSeek / OpenAI) with logprobs support

## Install

```bash
# Install from npm (latest)
openclaw plugins install openclaw-llm-verifier

# Or specific version
openclaw plugins install openclaw-llm-verifier@0.4.0

# Verify
openclaw plugins inspect openclaw-llm-verifier --runtime --json
```

### Offline install (no npm registry needed)

If your server cannot access npm registry, download the .tgz package and install locally:

```bash
# Download the package (from npm or get it from the author)
npm pack openclaw-llm-verifier --pack-destination /tmp

# Install from local .tgz file
openclaw plugins install npm-pack:/tmp/openclaw-llm-verifier-0.4.0.tgz --force

# Verify
openclaw plugins inspect openclaw-llm-verifier --runtime --json
```

## Development

```bash
cd shim
pnpm install
pnpm run build        # tsc -> dist/
pnpm test             # vitest (20 tests, no live LLM calls)
```

## Project Structure

```
shim/                           # OpenClaw TypeScript plugin
  package.json                  # npm package metadata + openclaw plugin fields
  openclaw.plugin.json          # manifest: id, contracts.tools, configSchema
  index.ts                      # plugin entry: definePluginEntry + registerTool(score, select)
  verifier.ts                   # core logic: LLM client + scoring + tracking + tournament
  *.test.ts                     # vitest test suite (20 tests)
  tsconfig.json                 # ESM compilation config
  vitest.config.ts              # test runner config
```

## The Math

Rather than reducing each distribution into a single discrete score (as in LLM-as-a-Judge), **LLM-as-a-Verifier** approximates the reward of a trajectory $\tau$ on task $t$ as:

$$
R(t, \tau)
= \frac{1}{CK} \sum_{c=1}^{C} \sum_{k=1}^{K}
\sum_{g=1}^{G} p_{\theta}(v_g \mid t, c, \tau)\,\phi(v_g)
$$

**Where:**

- $C$ = number of evaluation criteria
- $K$ = number of repeated verifications
- $G$ = number of score tokens (granularity level, g=20: A-T)
- $p_{\theta}(v_g \mid t, c, \tau)$ = probability assigned by model $\theta$ to score token $v_g$
- $\phi(v_g)$ = maps each scoring token to a scalar value (A=20, B=19, ..., T=1)

To pick the best trajectory among $N$ candidates, a round-robin tournament is run. For every pair $(i, j)$ the verifier produces $R(t, \tau_i)$ and $R(t, \tau_j)$. The trajectory with the higher reward receives a win; the trajectory with the most wins across all $\binom{N}{2}$ pairs is selected.

## Call Record Format

Every scoring call is persisted to `records/call_records.jsonl`:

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
  "computedScoreB": 0.3000,
  "timestamp": "2026-07-07T10:20:00.000Z",
  "cacheStatus": "fresh-call",
  "callChainTrace": { "stages": { ... 5 stages ... } },
  "truncated": false
}
```

Records can be loaded by `recordId` for audit or replay verification.
