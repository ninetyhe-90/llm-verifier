# Feature Specification: OpenClaw LLM Call-Chain Verifier

**Feature Branch**: `002-openclaw-call-chain-verifier`

**Created**: 2026-07-06

**Status**: Draft

**Input**: User description: "给 OpenClaw 做一个类似一样的大模型调用链路评判，要做到类似当前源码一样可以跟踪这次大模型调用效果"

## Clarifications

### Session 2026-07-06

- Q: 实现语言与打包形态 → A: TypeScript ESM 原生 OpenClaw 插件（constitution v3.0.0 原则 II：TypeScript Native）。最初假设 Python + MCP，但参照实际 OpenClaw 插件协议文档（docs.openclaw.ai/zh-CN/plugins/building-plugins）后修正为 TypeScript + Plugin SDK。
- Q: 目标平台 → A: OpenClaw 平台（通过 ClawHub 发布 NPM 包）。
- Q: 功能范围 → A: 复刻 llm-as-a-verifier 能力（打分调用链路 + 效果跟踪），verifier 逻辑从 Python 源码移植到 TypeScript。

### Architecture Pivot (constitution v2.0.0 → v3.0.0)

The initial plan (constitution v2.0.0) assumed Python Native + MCP
server bridge. After consulting the real OpenClaw plugin protocol
(docs.openclaw.ai/zh-CN/plugins/building-plugins), this was found
incompatible: OpenClaw requires TypeScript ESM modules using the Plugin
SDK (definePluginEntry + api.registerTool), with no Python or MCP
support. Constitution was bumped to v3.0.0 (MAJOR): Principle II
redefined to TypeScript Native, Principle IV to Plugin SDK, Principle VI
to source-faithful TS port. The Python implementation was removed; the
sole integration target is `shim/*.ts`.

## User Scenarios & Testing

### User Story 1 - End-to-End Call-Chain Verification (Priority: P1)

As an OpenClaw user, when I submit a task and a candidate agent
trajectory, I want the plugin to run the full verification call chain
(prompt construction -> scoring-service call -> probability extraction
-> expected-score computation -> result reporting) and report the
verified score, so I can track whether this model call actually
succeeded at judging the trajectory.

**Why this priority**: This is the minimum viable call chain. Without
the full pipeline running end-to-end, there is nothing to track and no
verifier output to observe.

**Independent Test**: Submit one task with one trajectory. The plugin
MUST return a score derived from the scoring service's output
distribution, and MUST report each stage of the call chain it executed.

**Acceptance Scenarios**:

1. **Given** a task and a trajectory, **When** the user invokes the
   verifier, **Then** the plugin returns a normalized score in the
   documented range and a call-chain trace showing each stage ran.
2. **Given** the scoring service returns a valid probability
   distribution over score tokens, **When** the verifier computes the
   expected score, **Then** the reported score equals the
   probability-weighted expected value of that distribution.
3. **Given** the scoring service call fails, **When** the verifier
   runs, **Then** the failure is surfaced to the caller and the
   call-chain trace marks the failing stage.

---

### User Story 2 - Per-Call Effect Tracking (Priority: P2)

As a user running verification across many task/trajectory pairs, I
want each scoring-service call to be recorded with its inputs, raw
outputs, computed scores, and timing, so I can later audit whether a
given model call judged correctly and reproduce or debug any result.

**Why this priority**: "Track this model call's effect" is the user's
stated goal. Without per-call records the call chain runs blindly and
results cannot be audited or reproduced.

**Independent Test**: Run verification on three tasks. Inspect the
produced records. Each record MUST contain the prompt sent, the raw
response received, the extracted probabilities, the computed score, and
a timestamp, sufficient to reproduce the result.

**Acceptance Scenarios**:

1. **Given** verification has run on a task/trajectory pair, **When**
   the user inspects the call record, **Then** the record contains the
   exact prompt submitted to the scoring service.
2. **Given** verification has run, **When** the user inspects the call
   record, **Then** the record contains the raw token probabilities
   returned by the scoring service at the score-anchoring position.
3. **Given** verification has run, **When** the user inspects the call
   record, **Then** the record contains the final normalized score and
   a timestamp identifying when the call executed.
4. **Given** a previously recorded call, **When** the user replays the
   same prompt against the same scoring service configuration,
   **Then** the recomputed score matches the recorded score within
   documented tolerance.

---

### User Story 3 - Cached Re-Scoring (Priority: P3)

As a user iterating on evaluation criteria or repetition counts, I
want completed scoring-service calls to be cached so re-runs do not
repeat identical calls, while still letting me see which calls were
served from cache versus freshly executed, so I can control cost and
trust the trace.

**Why this priority**: The original source caches every
(pair, criterion, rep) score to disk and reuses it across runs. Parity
requires the same caching behavior; without it, iteration is
prohibitively expensive and results are not reproducible.

**Independent Test**: Run verification once, then run it again with
identical inputs. The second run MUST complete without invoking the
scoring service for any already-scored (pair, criterion, rep) and the
trace MUST mark those entries as cache hits.

**Acceptance Scenarios**:

1. **Given** a (pair, criterion, repetition) has been scored before,
   **When** the same verification is re-run, **Then** the cached score
   is reused and no new scoring-service call is made for that key.
2. **Given** some calls are served from cache and some are fresh,
   **When** the user reviews the trace, **Then** each entry is marked
   as either cache-hit or fresh-call.
3. **Given** the user changes the prompt template or scoring
   configuration, **When** verification re-runs, **Then** previously
   cached entries are NOT reused for affected keys (cache key reflects
   inputs that affect the call).

---

### Edge Cases

- The scoring service returns a response with no usable probability
  data at the score-anchoring position: the verifier MUST surface this
  as an error identifying the affected call, not silently substitute a
  default score.
- The probability distribution at the anchor position contains no
  valid score tokens: the verifier MUST surface an error, not fall back
  to a neutral score.
- A trajectory's text plus the prompt exceeds the scoring service's
  input limit: the verifier MUST apply a single consistent truncation
  strategy, flag the affected call in the record, and proceed rather
  than dropping it.
- The cache store is corrupted or unreadable: the verifier MUST report
  the corruption and re-score from scratch rather than masking it with
  stale or default values.
- Concurrent verification calls target the same cache key: the
  verifier MUST NOT produce duplicate scoring-service calls for the
  same key within a single run (deduplicate by key).

## Requirements

### Functional Requirements

- **FR-001**: The plugin MUST execute a verification call chain
  consisting of, in order: prompt construction, scoring-service
  invocation, probability extraction at the score-anchoring position,
  expected-score computation, and result reporting.
- **FR-002**: The plugin MUST compute the expected score as the
  probability-weighted expected value of the score tokens at the
  anchoring position, normalized to the documented range, matching the
  original source's computation.
- **FR-003**: The plugin MUST record, for every scoring-service call,
  the submitted prompt, the raw response, the extracted probabilities,
  the computed score, and a timestamp.
- **FR-004**: The plugin MUST persist these records in a structured
  store that allows later retrieval and replay verification.
- **FR-005**: The plugin MUST cache scoring results keyed by the
  inputs that affect the call (pair identity, criterion, repetition,
  and prompt-determining configuration).
- **FR-006**: On re-run, the plugin MUST serve cached results without
  invoking the scoring service for already-scored keys, and MUST mark
  each result as cache-hit or fresh-call in the trace.
- **FR-007**: The plugin MUST surface scoring-service failures and
  probability-extraction failures as errors to the caller, without
  substituting default scores.
- **FR-008**: The plugin MUST mark each call-chain stage in the trace
  so a user can see which stages executed and which, if any, failed.
- **FR-009**: The plugin MUST be distributable as an OpenClaw package
  installable through the OpenClaw skill/plugin registry.

### Key Entities

- **Call Chain**: The ordered sequence of stages (prompt construction,
  scoring-service call, probability extraction, expected-score
  computation, reporting) executed for one verification.
- **Scoring Service Call**: A single invocation of the external model
  that scores a trajectory, carrying a prompt and returning a
  probability distribution over tokens.
- **Score Anchor**: The position in the scoring service's response
  where the score token is expected, used to locate the probability
  distribution used for expected-score computation.
- **Call Record**: The persisted artifact of one scoring-service call:
  prompt, raw response, extracted probabilities, computed score,
  timestamp, cache status.
- **Cache Key**: The composite identifier of a scored
  (pair, criterion, repetition, configuration) tuple, used to retrieve
  or store cached results.

## Success Criteria

### Measurable Outcomes

- **SC-001**: A user can submit a task and a trajectory and receive a
  verified score plus a call-chain trace, with no additional code
  authoring beyond invoking the plugin.
- **SC-002**: For any recorded scoring-service call, a user can
  retrieve the full call record and replay the prompt to obtain a
  matching score within documented tolerance.
- **SC-003**: On a re-run with identical inputs, the number of fresh
  scoring-service calls is zero; all results are served from cache.
- **SC-004**: When the scoring service fails, the user receives a
  clear error identifying the failing stage and the affected call,
  rather than a silently degraded result.
- **SC-005**: On the same benchmark task sets used by the original
  source, the verifier's computed scores match the original source's
  scores within documented tolerance (call-chain parity).

## Assumptions

- The user has OpenClaw installed and can invoke plugins.
- The plugin is implemented and packaged in Python, consistent with the
  original source's language; the OpenClaw integration mechanism is
  resolved in planning (see Clarifications). This supersedes any
  earlier TypeScript-native assumption and should be reconciled with
  the constitution via /speckit.constitution.
- The user holds valid credentials for the scoring service used by the
  original source.
- Input trajectories are already formatted as readable text by the
  caller; the plugin does not parse raw agent-internal state.
- The default scoring configuration (granularity, repetition count,
  criteria set) matches the original source's defaults; users can
  override via configuration.
- The plugin's runtime environment can reach the scoring service's
  network endpoint.
- "Tracking this model call's effect" means: every scoring-service call
  is recorded with enough detail to audit and reproduce, and the
  call-chain trace shows which stages ran.
- Cache is keyed on inputs that affect the scoring-service call;
  configuration changes that alter the prompt invalidate affected
  cache entries.
- Implementation language and OpenClaw integration model are user-given
  constraints governed by the constitution (Python via MCP); this spec
  does not re-litigate them and remains technology-agnostic in its
  requirements.
