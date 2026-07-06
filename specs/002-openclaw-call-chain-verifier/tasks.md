# Tasks: OpenClaw LLM Call-Chain Verifier

**Input**: Design documents from `/specs/002-openclaw-call-chain-verifier/`

**Prerequisites**: plan.md (required), spec.md (required), research.md, data-model.md, contracts/mcp-tools.md, constitution v2.0.0

**Tests**: REQUIRED. Constitution Principle V (Test-First, NON-NEGOTIABLE) mandates TDD: tests written and failing before implementation, then made green.

**Organization**: Tasks grouped by user story (US1=P1 MVP, US2=P2, US3=P3) for independent implementation and testing.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: Can run in parallel (different files, no dependencies on incomplete tasks)
- **[Story]**: Which user story this task belongs to (US1, US2, US3)
- Include exact file paths in descriptions

## Path Conventions

- Verifier core + integration: `scripts/` (mirrors source layout, Principle VI)
- TS shim: `shim/`
- Tests: `tests/` at repository root
- Records: `records/<run-id>/`
- Cache: `cache/` (existing source pattern)

---

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: Project initialization, dependency wiring, test harness.

- [x] T001 Create project structure per plan.md: ensure `tests/`, `shim/`, `records/` directories exist; add `mcp` and `pytest` to `pyproject.toml` dependencies under `scripts/` project
- [x] T002 [P] Configure pytest in `pyproject.toml` (testpaths=tests, fixtures dir) and add a `tests/conftest.py` with shared logprob fixtures (synthetic `tokens` + `position_logprobs` arrays) so tests run with NO live Gemini calls
- [x] T003 [P] Add `uv run pytest` as the quality gate in any CI/lint config; verify `uv sync` installs `google-genai`, `mcp`, `pytest`, `tqdm`

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: Core infrastructure that MUST be complete before ANY user story. Verifier core stays unchanged (parity baseline); shared types and schemas defined here.

**CRITICAL**: No user story work can begin until this phase is complete.

- [x] T004 [P] Pin source behavior in `tests/test_parity.py`: import `scripts/verifier_core` and assert `extract_score`, `select_best`, reward normalization produce expected outputs on the shared fixtures. This test MUST pass against the UNCHANGED core (proves the integration layer does not regress the source). Mark `verifier_core.py` as do-not-modify in a module docstring comment.
- [x] T005 [P] Define MCP tool schemas as the single source of truth in `scripts/contracts.py`: typed input/output models (Pydantic or TypedDict) for `score` and `select` tools per `contracts/mcp-tools.md`, including `CallRecord`, `CallChainStage`, `CallChainSummary`, error code constants (`SCORING_SERVICE_FAILED`, `NO_VALID_PROBS`, `CACHE_CORRUPT`, `INPUT_TOO_LONG`)
- [x] T006 [P] Validate `scripts/contracts.py` schemas in `tests/test_mcp_contract.py` (schema half): assert required fields, type constraints, and that the `score` output `trace.stages` contains exactly the 5 stage names in order
- [x] T007 [P] Define the no-fallback batch-scoring contract in `tests/test_call_tracker.py` (error-propagation half, RED first): assert that a failing `call_gemini` causes `score_all_trials_tracked` to RAISE and writes NO `{"score_i":0.5,"score_j":0.5}` cache entry; contrast docstring references plan.md deviation table

**Checkpoint**: Foundation ready - core pinned, schemas defined, test harness green for schema/parity tests. User story implementation can begin.

---

## Phase 3: User Story 1 - End-to-End Call-Chain Verification (Priority: P1) [MVP]

**Goal**: Submit one task + one trajectory pair; the plugin runs the full call chain (prompt -> scoring service -> probability extraction -> expected score -> report) and returns the verified score + stage trace.

**Independent Test**: Invoke the `score` MCP tool with one (problem, trace_i, trace_j, criterion) tuple; receive a normalized score in [0,1] and a trace showing all 5 stages ran. (Scenario 2 in quickstart.md)

### Tests for User Story 1 (TDD - write FIRST, must FAIL)

- [x] T008 [P] [US1] Contract test for `extract_score` parity in `tests/test_extract_score.py`: feed synthetic logprob fixtures (valid score tokens at anchor, no-valid-token case, text-fallback case) and assert normalized scores match `verifier_core.extract_score` outputs
- [x] T009 [P] [US1] Contract test for reward normalization in `tests/test_reward_norm.py`: assert expected-score = probability-weighted mean of valid token values, normalized to [0,1] via (x-min)/(max-min)
- [x] T010 [P] [US1] Integration test for the `score` tool in `tests/test_mcp_contract.py` (score half): call the `score` tool handler with `use_cache=false` and a monkeypatched `call_gemini` returning a fixture response; assert `score_i`/`score_j` in [0,1], `cache_status=="fresh"`, all 5 stages `"ran"`

### Implementation for User Story 1

- [x] T011 [US1] Implement `call_gemini_tracked` in `scripts/call_tracker.py`: wrap `verifier_core.call_gemini`, return `(text, tokens, position_logprobs)` unchanged but also emit a `CallChainStage` for `scoring_service_call`. Add inline comment: reuses core verbatim, only adds tracing (Principle VI).
- [x] T012 [US1] Implement `score_pair_criterion_tracked` in `scripts/call_tracker.py`: orchestrate the 5-stage chain using `verifier_core.create_prompt_for_criterion` + `call_gemini_tracked` + `verifier_core.extract_score`; return `(score_i, score_j, trace_stages)`. Stages: prompt_construction, scoring_service_call, probability_extraction, expected_score_computation, result_reporting.
- [x] T013 [US1] Implement the `score` MCP tool handler in `scripts/mcp_server.py`: register via `mcp` SDK `@mcp.tool()`, accept input per `contracts.py` `ScoreInput`, call `score_pair_criterion_tracked`, return `ScoreOutput` (scores + cache_status + trace). Reads API key via `verifier_core.create_gemini_client` (env-only).
- [x] T014 [US1] Add error mapping in `scripts/mcp_server.py` `score` handler: map `call_gemini` exceptions -> `SCORING_SERVICE_FAILED`, empty-probs -> `NO_VALID_PROBS`, each carrying `failing_stage` + `cache_key`. NO fallback score returned (constitution no-fallback).

**Checkpoint**: User Story 1 fully functional - `score` tool runs end-to-end with a trace, testable independently via `uv run pytest tests/test_mcp_contract.py -k score`.

---

## Phase 4: User Story 2 - Per-Call Effect Tracking (Priority: P2)

**Goal**: Each scoring-service call is recorded (prompt, raw response, extracted probabilities, computed score, timestamp) and persisted so any result can be audited and replayed.

**Independent Test**: Run `score` on three pairs; inspect `records/<run-id>/*.jsonl`; each record contains prompt, raw response, probs, score, timestamp. Replaying the same prompt yields a matching score. (Scenario 2 + SC-002 in quickstart.md)

### Tests for User Story 2 (TDD - write FIRST, must FAIL)

- [x] T015 [P] [US2] Contract test for `CallRecord` completeness in `tests/test_call_tracker.py` (record half): after a `score` call, assert the written JSONL record contains `cache_key`, `prompt`, `raw_response`, `tokens`, `position_logprobs`, `extracted_probs`, `computed_score`, `timestamp` (ISO 8601), `cache_status=="fresh"`, `error==null`
- [x] T016 [P] [US2] Replay test in `tests/test_call_tracker.py` (replay half): re-invoke `score` with `use_cache=false` and the same fixture; assert recomputed score matches the first within tolerance (SC-002)

### Implementation for User Story 2

- [x] T017 [US2] Implement `CallRecord` persistence in `scripts/call_tracker.py`: write one JSON object per call to `records/<run-id>/<task>__<i>_<j>__<crit>__<rep>.jsonl` (append-only). Build the record from the `score_pair_criterion_tracked` internals (prompt from `create_prompt_for_criterion`, response from `call_gemini_tracked`, probs from `extract_score`).
- [x] T018 [US2] Extend `score_pair_criterion_tracked` in `scripts/call_tracker.py` to populate and return the full `CallRecord` (not just scores + stages); wire it into the `score` MCP tool output's `call_record` field per `contracts/mcp-tools.md`
- [x] T019 [US2] Implement truncation policy in `scripts/call_tracker.py`: when prompt + trace exceeds the model input limit, apply a single consistent truncation, flag the `CallRecord` (e.g., `truncated: true`), and proceed (spec Edge Case: do not drop). Document the limit constant at the call site.

**Checkpoint**: User Stories 1 AND 2 work independently - every `score` call produces a complete, replayable record on disk.

---

## Phase 5: User Story 3 - Cached Re-Scoring (Priority: P3)

**Goal**: Completed scoring calls are cached by (pair, criterion, rep, config); re-runs serve from cache with zero fresh calls, and the trace marks each entry cache-hit vs fresh.

**Independent Test**: Run `select` on a 2-trial task once, then again with identical inputs; second run's `trace.summary.fresh_calls==0`, all `cache_hit`. (Scenario 3 in quickstart.md)

### Tests for User Story 3 (TDD - write FIRST, must FAIL)

- [x] T020 [P] [US3] Contract test for cache reuse in `tests/test_call_tracker.py` (cache half): run `score` twice with same `cache_key`; assert second call returns `cache_status=="cache-hit"`, makes NO `call_gemini` invocation (assert mock not called), and reuses the first score
- [x] T021 [P] [US3] Contract test for tournament selection in `tests/test_tournament.py`: feed a fixture score cache and assert `select_best` picks the trial with the most wins (including tie -> 0.5/0.5 split), matching `verifier_core.select_best`
- [x] T022 [P] [US3] Integration test for the `select` tool in `tests/test_mcp_contract.py` (select half): call `select` with 2 trials, 1 criterion, 1 rep, monkeypatched `call_gemini`; assert `winner`, `wins`, `trace.summary` counts, and `records_path` populated

### Implementation for User Story 3

- [x] T023 [US3] Implement `score_all_trials_tracked` in `scripts/call_tracker.py`: mirror `verifier_core.score_all_trials` job generation (cache key `"{crit_id}|{task_name}|{i},{j}|{rep}"`, `ThreadPoolExecutor`, `tqdm` progress, periodic cache save) BUT with NO try/except->0.5 fallback. On exception: record error `CallRecord`, do NOT write a fake cache entry. Add `collect_errors=True` opt-in that aggregates failures and raises at end. Inline `# DEVIATION` comment per plan.md.
- [x] T024 [US3] Implement cache-hit/fresh marking in `score_all_trials_tracked`: when a key is in `cached`, emit a `cache-hit` `CallRecord` (reusing prior record fields, no `call_gemini`); otherwise emit `fresh`. Surface counts in `CallChainSummary`.
- [x] T025 [US3] Implement the `select` MCP tool handler in `scripts/mcp_server.py`: accept `SelectInput` per `contracts.py`, call `score_all_trials_tracked` then `verifier_core.select_best`, return `SelectOutput` (winner, wins, trace + summary, records_path). Map batch failures -> `BATCH_SCORING_FAILED` with aggregated `failures` list.
- [x] T026 [US3] Implement cache-corruption handling in `scripts/call_tracker.py`: if `cache_file` is unreadable/invalid JSON, report `CACHE_CORRUPT` and re-score from scratch (spec Edge Case: report, do not mask with stale values)

**Checkpoint**: All user stories independently functional. `select` runs the tournament with caching; re-runs are zero-fresh-call.

---

## Phase 6: Polish & Cross-Cutting Concerns

**Purpose**: Integration packaging, docs, security, final validation.

- [x] T027 [P] Create the OpenClaw TS shim in `shim/package.json` (declare `openclaw.compat.pluginApi` + `openclaw.build.openclawVersion` + `metadata.openclaw.requires.bins` listing `python`/`uv`) and `shim/manifest.json` (point to `uv run python scripts/mcp_server.py` over stdio). Shim contains ZERO verifier logic (Principle II).
- [x] T028 [P] Validate the TS shim manifest in `tests/test_shim_manifest.py`: assert required manifest fields present, the declared command is the MCP server entry, no verifier logic files referenced in the shim
- [x] T029 [P] Update `README.md` from the original Python-only description to the OpenClaw MCP plugin port: prerequisites (Python 3.11+, uv, Gemini/Vertex key), how to run the MCP server, how to install the shim in OpenClaw, link to quickstart.md
- [x] T030 [P] Audit and document every no-fallback deviation: grep `scripts/` for `# DEVIATION` comments, ensure each references plan.md source-to-integration mapping table and research.md Task 3. Verify NO silent `0.5`-on-failure remains in the integration layer (only in the unchanged `verifier_core.py` offline path).
- [x] T031 [P] Security audit in `scripts/`: confirm API key is read only via `os.environ` in `create_gemini_client` (never accepted as tool input, never written to `CallRecord`/logs); confirm no network egress beyond the configured scoring endpoint (SSRF-safe)
- [x] T032 Run all quickstart.md validation scenarios: Scenario 1 (offline parity), 2 (score tool), 3 (cache re-run), 4 (no-fallback error), 5 (OpenClaw e2e if available). Record pass/fail; scenarios 2-4 are the CI gate (deterministic fixtures, no live Gemini)
- [x] T033 [P] Add module docstrings to `scripts/call_tracker.py`, `scripts/mcp_server.py`, `scripts/contracts.py` stating their role, the source module they mirror, and the constitution principle governing them (Principle VI traceability)

---

## Dependencies & Execution Order

### Phase Dependencies

- **Setup (Phase 1)**: No dependencies - start immediately
- **Foundational (Phase 2)**: Depends on Phase 1 - BLOCKS all user stories
- **User Stories (Phase 3-5)**: All depend on Foundational completion
  - US1 (Phase 3) has no story dependencies - MVP
  - US2 (Phase 4) extends US1's `score_pair_criterion_tracked` (adds records) - depends on US1
  - US3 (Phase 5) adds `score_all_trials_tracked` + `select` - depends on US1 (reuses tracked scorer)
- **Polish (Phase 6)**: Depends on all user stories complete

### User Story Dependencies

- **US1 (P1)**: Starts after Foundational. No dependencies on other stories. [MVP]
- **US2 (P2)**: Starts after US1 (extends `score_pair_criterion_tracked` with record persistence). Independently testable.
- **US3 (P3)**: Starts after US1 (reuses tracked scorer in batch form). Independently testable. US2's record format is reused but US3 can proceed if US1 is done (records written by US3's batch path use the same `CallRecord` shape from Foundational T005).

### Within Each User Story

- Tests written FIRST and FAIL (Red) - constitution Principle V
- Then implementation makes tests pass (Green)
- Core wrapper before MCP entry (call_tracker before mcp_server)
- Story complete and independently testable before next priority

### Parallel Opportunities

- Phase 1: T002, T003 in parallel (different config files)
- Phase 2: T004, T005, T006, T007 all [P] (different files: test_parity, contracts, test_mcp_contract, test_call_tracker)
- Phase 3: T008, T009, T010 tests in parallel (different test files)
- Phase 4: T015, T016 tests in parallel
- Phase 5: T020, T021, T022 tests in parallel
- Phase 6: T027, T028, T029, T030, T031, T033 all [P] (different files)

---

## Parallel Example: User Story 1

```bash
# Launch all US1 tests together (TDD - must fail first):
Task: "Contract test extract_score parity in tests/test_extract_score.py"
Task: "Contract test reward normalization in tests/test_reward_norm.py"
Task: "Integration test score tool in tests/test_mcp_contract.py (score half)"

# Then implement in dependency order (NOT parallel - same file call_tracker.py):
Task: "call_gemini_tracked in scripts/call_tracker.py"
Task: "score_pair_criterion_tracked in scripts/call_tracker.py (depends on above)"
Task: "score MCP handler in scripts/mcp_server.py (depends on above)"
```

---

## Implementation Strategy

### MVP First (User Story 1 Only)

1. Complete Phase 1: Setup
2. Complete Phase 2: Foundational (CRITICAL - blocks all stories; pins parity + defines schemas)
3. Complete Phase 3: User Story 1 (score tool end-to-end with trace)
4. **STOP and VALIDATE**: `uv run pytest tests/test_mcp_contract.py -k score` green; quickstart Scenario 2 passes
5. The `score` tool is demoable: one pair scored with a full stage trace

### Incremental Delivery

1. Setup + Foundational -> foundation ready (parity pinned, schemas defined)
2. Add US1 -> `score` tool works independently -> MVP demo
3. Add US2 -> per-call records on disk -> replayable (SC-002)
4. Add US3 -> `select` tool + caching -> zero-fresh-call re-runs (SC-003)
5. Polish -> TS shim + README + security audit -> ClawHub-publishable

### TDD Discipline (Constitution Principle V, NON-NEGOTIABLE)

- Every implementation task has a preceding test task (RED first)
- Tests use synthetic logprob fixtures (no live Gemini calls) - see `tests/conftest.py` (T002)
- `verifier_core.py` is NEVER modified; `tests/test_parity.py` (T004) enforces this
- No-fallback deviations are tested explicitly: `test_call_tracker.py` asserts errors propagate where the source would write 0.5

### Commit Discipline (Project Memory)

- Run `uv run pytest` and confirm green before ANY commit
- If tests cannot run, withhold the commit and report "unverified, not committing"
- Commit after each task or logical group; never commit red tests

---

## Notes

- [P] tasks = different files, no dependencies on incomplete tasks
- [Story] label maps task to specific user story for traceability
- `verifier_core.py` is treated as a read-only parity baseline throughout (Principle VI)
- The only behavioral divergence from the source is error handling (no-fallback); every divergence carries a `# DEVIATION` comment (Principle VI scope note)
- Avoid: modifying `verifier_core.py`, silent fallback scores, live Gemini calls in tests, verifier logic in the TS shim

---

## Phase 7: Convergence

**Purpose**: Close gaps between spec/plan/constitution and the implemented code, found by `/speckit.converge`.

- [ ] T034 Extend cache key to include prompt-determining configuration (or document parity-priority deviation) per FR-005, US3/AC3 (partial) — `src/openclaw_verifier/verifier.py` `score_all_trials_traced` cache key currently `f"{crit_id}|{task_name}|{i},{j}|{rep}"` omits config; either hash granularity/prompt-template/config into the key so config changes invalidate affected entries, or add an inline comment documenting why parity with `verifier_core.score_all_trials` takes priority over FR-005's config-inclusive key
- [ ] T035 Define error code constants (SCORING_SERVICE_FAILED, NO_VALID_PROBS, CACHE_CORRUPT, INPUT_TOO_LONG) in `src/openclaw_verifier/schemas.py` and reference them in `mcp_server.py` error mapping per Constitution IV, contracts/mcp-tools.md, tasks T005 (partial)
- [ ] T036 Add MCP contract versioning: define CONTRACT_VERSION constant and surface it in ScoreOutput/SelectOutput or shim manifest per Constitution IV (partial)
- [ ] T037 Add OpenClaw package distribution flow: build/publish script or ClawHub publishing documentation per FR-009 (partial) — `shim/` declares the plugin but no build/publish path exists
- [ ] T038 Add benchmark parity test marked @pytest.mark.live (skipped in default CI) that runs `scripts/verifier_core` scoring on real `data/` trajectories and asserts scores match cached source results within tolerance per SC-005 (partial)
- [ ] T039 Add explicit `truncated: bool` field to `CallRecord` and set it True when `_truncate` triggers in `score_pair_criterion_traced` per Edge Case 3 (partial) — `src/openclaw_verifier/call_record.py` + `src/openclaw_verifier/verifier.py`

---

## Phase 8: Architecture Pivot (Python MCP -> TypeScript Native Plugin)

**Purpose**: Constitution v3.0.0 MAJOR bump. The real OpenClaw plugin protocol (docs.openclaw.ai/zh-CN/plugins/building-plugins) requires TypeScript ESM + Plugin SDK, NOT Python/MCP. Phase 7 tasks T034-T036 (MCP-specific) are superseded; T037/T038/T039 remain relevant but retargeted to TS.

**Completed in this phase**:
- [x] Constitution v2.0.0 -> v3.0.0 (Principle II: Python -> TypeScript; IV: MCP -> Plugin SDK; VI: source-faithful port)
- [x] shim/package.json rewritten to real protocol (type:module, peerDependencies.openclaw, openclaw.extensions/compat/build)
- [x] shim/openclaw.plugin.json created (id/contracts.tools/activation/configSchema)
- [x] shim/verifier.ts: full TS port of verifier_core.py (GRANULARITY/SCALE/callGemini/extractScoreStrict/scorePairCriterion/scoreAllTrials/selectBest, no 0.5 fallback)
- [x] shim/index.ts: definePluginEntry + api.registerTool(score, select) with TypeBox schemas
- [x] shim/tsconfig.json + vitest.config.ts
- [x] shim/manifest.json (old MCP manifest) deleted
- [x] pnpm install + tsc build: zero errors, dist/ generated
- [x] @google/genai TS SDK field names verified (responseLogprobs/logprobs/thinkingConfig/logprobsResult.chosenCandidates/topCandidates match actual .d.ts)
- [x] TS test suite: 9 tests green (extractScoreStrict parity, selectBest parity, manifest validation)
- [x] T037 (build/publish): pnpm build + npm pack flow validated

**Superseded by architecture pivot**:
- T034 (cache key config): retarget to shim/verifier.ts scoreAllTrials cache key
- T035 (error codes): retarget to TS error handling (ScoreExtractionError already thrown)
- T036 (MCP contract versioning): N/A — Plugin SDK uses openclaw.plugin.json contracts, not MCP versioning

**Remaining work**:
- [ ] T040 Update plan.md Project Structure to reflect shim/ TS layout (was scripts/ Python) per Constitution VI (partial)
- [ ] T041 Update spec.md Clarifications to record the TS pivot decision (remove duplicate Clarifications section D1) per spec.md:11-31 (partial)
- [ ] T042 Dispose of Python src/openclaw_verifier/: either delete or mark as deprecated parity-reference, since the integration target is now shim/*.ts per Constitution II v3.0.0 (partial)
- [ ] T043 Add TS integration test for score/select tool execute() with mocked @google/genai callGemini, asserting tool result shape (content + details) per Constitution V (missing)
- [ ] T044 Add cache reuse test in TS: run scoreAllTrials twice, second run zero fresh calls (port of test_cache_reuse.py) per FR-006/SC-003 (missing)
