# Phase 0 Research: OpenClaw LLM Call-Chain Verifier

**Feature**: 002-openclaw-call-chain-verifier
**Date**: 2026-07-06

Resolves all Technical Context unknowns. The constitution (v2.0.0) and
clarified spec left no NEEDS CLARIFICATION markers; this document
records the research that substantiates the plan's technical choices.

## Research Task 1: MCP Python SDK usage (score/select tool exposure)

**Decision**: Use the official `mcp` Python SDK to expose two tools,
`score` and `select`, over stdio transport.

**Rationale**:
- The `mcp` SDK provides `@mcp.tool()` decorators and a `stdio` server
  runner that OpenClaw can spawn as a child process.
- stdio is the simplest transport for a locally-installed plugin; no
  port allocation, no HTTP server lifecycle to manage.
- Tool input/output schemas are declared as typed Python (Pydantic
  models or TypedDicts) and the SDK auto-generates the JSON Schema that
  OpenClaw consumes. This satisfies Principle IV (versioned contract in
  a single source of truth: `contracts.py`).

**Alternatives considered**:
- HTTP/SSE transport: rejected for a local plugin; adds port-management
  complexity and a always-on server lifecycle without benefit.
- Hand-rolled JSON-RPC: rejected; reinvents the SDK and risks protocol
  drift (Principle IV).

## Research Task 2: OpenClaw TS shim structure

**Decision**: A minimal `shim/` directory with `package.json` (declaring
`openclaw.compat.pluginApi` + `openclaw.build.openclawVersion`) and a
`manifest.json` that points OpenClaw to the Python MCP server command
(`uv run python scripts/mcp_server.py`).

**Rationale**:
- OpenClaw is a TypeScript platform; it discovers capabilities via
  ClawHub packages with plugin manifests. The shim is the
  ClawHub-publishable unit (Principle I).
- The shim contains ZERO verifier logic (Principle II: no TS runtime
  dependency for verifier logic). Its only job is to declare the MCP
  server endpoint so OpenClaw spawns it and talks MCP.
- `package.json` declares the `python`/`uv` runtime requirements in
  `metadata.openclaw.requires.bins` (constitution: OpenClaw Plugin
  Constraints).

**Alternatives considered**:
- Embed verifier in TS: rejected by constitution Principle II.
- No shim, raw MCP server: rejected; OpenClaw installs via ClawHub
  packages, so a manifest-bearing shim is the contracted distribution
  unit (Principle I).

## Research Task 3: Source fallback replacement strategy

**Decision**: The new `score_all_trials_tracked` in `call_tracker.py`
does NOT replicate the source's try/except -> `0.5` fallback. It
propagates errors by default. An explicit `collect_errors=True` opt-in
records failing keys + errors in the trace (not fake scores) and raises
an aggregated error at batch end.

**Rationale**:
- Constitution Principle I (no-fallback) and Principle VI scope note
  explicitly forbid carrying over the source's silent `0.5`-on-failure.
- A silent 0.5 poisons the tournament: `select_best` treats it as a real
  neutral score, which can flip selection. Surfacing the error preserves
  the integrity of the reward signal (Principle III).
- The `collect_errors=True` mode preserves the source's batch-progress
  property (one bad pair does not waste an entire run) without lying
  about scores. The trace records which keys failed and why; the caller
  decides whether to retry or abort.

**Alternatives considered**:
- Strict abort on first error (no collect mode): rejected; wasteful for
  large benchmark runs where one transient API error should not discard
  hundreds of completed scores.
- Keep source fallback, document it: rejected; violates no-fallback
  discipline and silently degrades parity claims.

**Deviation documentation**: Every call site that diverges from the
source carries an inline comment of the form:
`# DEVIATION from verifier_core.score_all_trials: source writes 0.5 on
# exception; here we propagate (constitution no-fallback). See plan.md.`

## Research Task 4: Call-record storage format

**Decision**: JSON Lines (`.jsonl`) files under
`records/<run-id>/<task>__<i>_<j>__<crit>__<rep>.jsonl`, one JSON object
per scoring-service call.

**Rationale**:
- The source already uses JSON files for the score cache; JSONL is the
  append-only analogue, fitting the "record every call" requirement
  (FR-003/FR-004) without a database dependency.
- Per-call records must be individually retrievable for replay
  (SC-002). JSONL keyed by (task, pair, crit, rep) makes a single
  record addressable by filename; no DB query needed.
- A run-id namespace prevents cross-run contamination and supports the
  cache-invalidation requirement (FR-005: configuration changes
  invalidate affected keys; a new run-id naturally separates configs).

**Record schema** (see data-model.md for full type):
```
{prompt, raw_response, tokens, position_logprobs, extracted_probs,
 computed_score, timestamp, cache_status, cache_key, error?}
```

**Alternatives considered**:
- SQLite: rejected; adds a dependency and a concurrency story for
  marginal gain at this scale. The source is file-based; staying
  file-based matches Principle VI (source-faithful tooling).
- Single giant JSON: rejected; append-unfriendly, rewrite-on-every-call
  risks corruption on crash (spec Edge Case: corrupted cache must be
  reported, not masked).

## Research Task 5: Parity verification approach

**Decision**: `tests/test_parity.py` imports `verifier_core` unchanged
and asserts that `call_tracker`'s wrapped functions produce identical
outputs to the core's for a fixed set of synthetic logprob fixtures.
`verifier_core.py` itself is NOT modified, so the offline `run_*.py`
entries remain the behavioral reference.

**Rationale**:
- Principle V demands behavioral parity be asserted, not assumed. Since
  the core is reused verbatim, parity is structurally guaranteed for the
  reused functions; tests pin the guarantee and catch any future drift
  if someone refactors the core.
- Principle VI scope note: the only behavioral divergence is
  error-handling (no-fallback). `test_call_tracker.py` explicitly
  asserts that `score_all_trials_tracked` RAISES where the source would
  write 0.5, documenting the intentional divergence.

**Alternatives considered**:
- Golden-file comparison against a full benchmark run: rejected as
  flaky (depends on live Gemini calls); use deterministic logprob
  fixtures instead.
