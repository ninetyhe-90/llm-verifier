# Feature Specification: OpenClaw Verifier Plugin

**Feature Branch**: `001-openclaw-verifier-plugin`

**Created**: 2026-07-06

**Status**: Draft

**Input**: User description: "参考 llm-as-a-verifier 这个项目做一个可以使用 OpenClaw 的插件"

## User Scenarios & Testing

### User Story 1 - Trajectory Selection (Priority: P1)

As an OpenClaw user, when my agent has produced multiple candidate
trajectories for the same task, I want the plugin to automatically
evaluate them and return the one most likely to succeed, so I get the
best result without manually inspecting each trajectory.

**Why this priority**: This is the core value proposition. Without
automatic selection the plugin has no reason to exist; it is the
minimum viable outcome.

**Independent Test**: Provide one task with three candidate trajectories
where one is clearly correct and two are flawed. The plugin MUST return
the correct one. This validates the end-to-end selection pipeline on its
own.

**Acceptance Scenarios**:

1. **Given** a task description and three trajectories where only one
   ends in success, **When** the user invokes the verifier plugin,
   **Then** the plugin returns the successful trajectory as the
   selection.
2. **Given** a task with two trajectories of similar quality,
   **When** the user invokes the plugin, **Then** it returns one of
   them as the selection along with a score summary showing they were
   close.
3. **Given** a task with five trajectories of varying quality,
   **When** the user invokes the plugin, **Then** the selected
   trajectory is the one a human reviewer would also rank highest.

---

### User Story 2 - Configurable Evaluation (Priority: P2)

As an advanced user, I want to adjust the evaluation criteria and the
number of repeated verifications, so the plugin fits different task
domains (terminal tasks vs. code repair) and gives more accurate
selections in my specific scenario.

**Why this priority**: Power users and benchmark runners need tuning to
reach parity with the original project's results. Without this the
plugin works but cannot match the original's headline accuracy.

**Independent Test**: Run the same task set twice, once with one
criterion and once with three criteria. The selections MUST be able to
differ, proving the configuration actually affects evaluation.

**Acceptance Scenarios**:

1. **Given** the default configuration, **When** the user runs
   selection, **Then** it uses a sensible default set of criteria and
   repetition count.
2. **Given** the user has supplied a custom criterion and a higher
   repetition count, **When** selection runs, **Then** the scores
   reflect the custom criterion and the results have lower variance
   than the default run.

---

### User Story 3 - Score Observability (Priority: P3)

As a user, I want to see each trajectory's score and the reason it was
chosen or rejected, so I can trust the plugin's choice and investigate
when the selection looks wrong.

**Why this priority**: Trust and debuggability. Without visibility users
will not rely on the plugin for important tasks and cannot diagnose
failures.

**Independent Test**: Invoke selection on a task and inspect the
returned summary. It MUST contain a per-trajectory score and a
selection marker identifying the winner.

**Acceptance Scenarios**:

1. **Given** selection has completed, **When** the user reviews the
   output, **Then** every submitted trajectory has a numeric score
   attached.
2. **Given** a trajectory was chosen as the winner, **When** the user
   reviews the output, **Then** the winner is explicitly marked and
   its win count is visible.

---

### Edge Cases

- Only one trajectory is submitted: the plugin MUST return it directly
  with a marker indicating no comparison was possible (no tournament
  with a single candidate).
- All trajectories receive identical scores: the plugin MUST apply a
  deterministic tie-break (e.g. equal win shares, pick the first by
  submission order) and report the tie in the summary.
- The scoring service is unavailable or returns an error: the error
  MUST propagate to the caller; the plugin MUST NOT silently substitute
  a default score and pretend success.
- A trajectory's text exceeds the scoring service's input limit: the
  plugin MUST apply a single consistent truncation strategy and flag
  the affected trajectory in the summary, rather than dropping it
  silently.

## Requirements

### Functional Requirements

- **FR-001**: The plugin MUST accept a task description plus at least
  one candidate trajectory as input.
- **FR-002**: When two or more trajectories are submitted, the plugin
  MUST evaluate every unordered pair of trajectories against each other.
- **FR-003**: The plugin MUST select the trajectory with the most
  tournament wins as the optimal one, using a round-robin pairing
  scheme.
- **FR-004**: The plugin MUST be distributable as an OpenClaw package
  installable through the OpenClaw skill/plugin registry.
- **FR-005**: The plugin MUST read scoring-service credentials from the
  runtime environment; credentials MUST NOT be hardcoded or written to
  logs.
- **FR-006**: The plugin's scoring semantics MUST match the original
  llm-as-a-verifier project: same score-token granularity, same
  probability-weighted expected score, same tournament selection rule.
- **FR-007**: The plugin MUST allow the user to configure the number of
  evaluation criteria and the number of repeated verifications per pair.
- **FR-008**: The plugin MUST return, alongside the selection, a
  per-trajectory score summary.
- **FR-009**: The plugin MUST surface scoring-service failures as
  errors to the caller rather than masking them with fallback values.

### Key Entities

- **Task**: The description of the work the agent was asked to perform.
- **Trajectory**: A single complete execution record (as readable text)
  produced by an agent attempting the task.
- **Criterion**: A named evaluation dimension (name plus description)
  used to score trajectories.
- **Score**: A normalized numeric value assigned to a trajectory under
  a given criterion, derived from the scoring service's output
  distribution.
- **Selection**: The tournament result, containing the winning
  trajectory identifier, per-trajectory win counts, and the score
  summary.

## Success Criteria

### Measurable Outcomes

- **SC-001**: After installing the plugin through the OpenClaw
  registry, a user can obtain a selection by providing only a task and
  trajectories, with no additional code authoring.
- **SC-002**: On the same benchmark task sets used by the original
  project, the plugin's selection accuracy is at parity with the
  original project (no statistically significant regression).
- **SC-003**: For a single task with five candidate trajectories,
  end-to-end selection completes within a user-acceptable wait window
  (minutes, not hours).
- **SC-004**: When the user changes the number of criteria or repeated
  verifications, the selection result changes in the expected direction
  and the score variance decreases with more repetitions.

## Assumptions

- The user has OpenClaw installed and can invoke plugins.
- The user holds valid credentials for the scoring service used by the
  original project.
- Input trajectories are already formatted as readable text by the
  caller; the plugin does not parse raw agent-internal state.
- The default evaluation criteria suit general agent tasks; specialized
  domains can be configured by the user.
- The plugin's runtime environment can reach the scoring service's
  network endpoint.
- The original llm-as-a-verifier project remains the reference for
  scoring semantics; "parity" is defined against its documented
  behavior.
