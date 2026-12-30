# Session history reliability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Refactor `session-history` into a tested, concurrency-safe, surface-aware Claude Code plugin that can coexist with `claude-code-mods` without data-loss or identifier conflicts.

**Architecture:** Keep the existing plugin identifiers and user flow, but split pure domain logic, filesystem/transcript repository operations, session capability adaptation, state orchestration, and Pane rendering. The repository owns guarded file operations; the store owns refresh/switch/delete concurrency; `register.tsx` only wires Claude Code hooks and renders state.

**Tech Stack:** TypeScript/TSX, Claude Code plugin API (`claude-code`), `claude plugin validate`, `claude plugin test`, generated plugin TypeScript declarations, shell-free filesystem APIs where supported, and CI checks.

**Spec:** `docs/superpowers/specs/2026-12-30-session-history-reliability-design.md`

## Global Constraints

- Keep pane id `session-history` and command `/session-history` unchanged.
- Do not modify or vendor `https://github.com/winvictorty/claude-code-mods`.
- Do not use identifiers owned by `claude-code-mods`, including `prompt-timeline` and `status-band`.
- Do not add prompt/tool hooks or alter engine state outside this plugin's own state.
- Do not send transcript content to external services.
- Do not restore over an existing transcript.
- Unsupported hosted/remote/no-transcript environments must show an explicit unavailable/read-only state.
- Switching controls must be disabled or replaced on surfaces where `session.load` is not supported.
- Every production change must have a focused test or validation step before integration.

## Review Focus

- A restore races with creation of the same UUID: the live transcript must survive; test no-clobber restore in Task 2.
- A transcript/sidecar move partially fails: the UI must report the actual completed state and remain retryable; test partial operations in Task 2.
- A title contains OSC/C0 controls, a secret-shaped token, emoji, or CJK: rendered output must be safe and not split Unicode; test in Task 1.
- A refresh or switch overlaps another refresh/switch: no request may be silently lost and stale completion must not clear newer state; test in Task 3.
- A hosted/remote/non-terminal session has no local transcript: the plugin must not guess a local path or offer a broken switch; test in Task 4.

---

### Task 1: Extract and secure pure domain logic

**Files:**
- Create: `hooks/domain.ts`
- Create: `hooks/domain.test.ts`
- Modify: `hooks/register.tsx` to import domain types/helpers

**Interfaces:**
- Produces `Entry`, `Trashed`, `Meta`, `Found`, `View` types.
- Produces pure functions `isRecord(value: unknown): value is Record<string, unknown>`, `separatorOf(path: string): string`, `folderOf(path: string): string`, `baseOf(path: string): string`, `join(first: string, ...rest: string[]): string`, `userText(content: unknown): string | undefined`, `cleanTitle(value: string): string`, `scanTranscript(text: string, found: Found): void`, `truncateCodePoints(value: string, max: number): string`, and `displayTitle(meta: Meta): string`.
- `register.tsx` must retain behavior ordering: custom title, then AI title, then first user prompt.

- [ ] **Step 1: Write failing tests** for path helpers, title precedence, user/tool-result filtering, C0/OSC/DEL removal, secret-shaped masking, code-point truncation, and transcript scan behavior.
- [ ] **Step 2: Run the focused plugin test** with `claude plugin test .` or the repository's configured test command and confirm the new tests fail for missing exports/unsafe behavior.
- [ ] **Step 3: Implement `hooks/domain.ts`** with no Claude Code side effects; remove the duplicated pure helpers from `register.tsx`.
- [ ] **Step 4: Run `claude plugin test .`** and confirm all domain tests pass.
- [ ] **Step 5: Run `claude plugin validate .`** and confirm the module still loads with the same pane/command identifiers.
- [ ] **Step 6: Commit** `test: cover safe session metadata domain`.

### Task 2: Build a guarded transcript/recycle-bin repository

**Files:**
- Create: `hooks/repository.ts`
- Create: `hooks/repository.test.ts`
- Modify: `hooks/register.tsx` to use repository operations

**Interfaces:**
- Consumes domain types/helpers from Task 1.
- Define a narrow filesystem/process adapter interface so tests do not execute real `mv`/`rm`.
- Produces `readProject(adapter, folder, slug): Promise<Entry[]>`, `readTrash(adapter, trashRoot): Promise<Trashed[]>`, `trashEntry(adapter, entry, trashRoot): Promise<OperationResult>`, `restoreEntry(adapter, item, projectsRoot, trashRoot): Promise<OperationResult>`, and `purgeEntry(adapter, item, trashRoot): Promise<OperationResult>`.
- `OperationResult` must distinguish `completed`, `conflict`, and `partial`/`failed` states and carry a user-safe message plus paths needing retry/cleanup.

- [ ] **Step 1: Write failing repository tests** for no-clobber restore, symlink rejection, successful transcript+sidecar move, transcript moved but sidecar failed, purge of both files, and invalid/missing trash entries.
- [ ] **Step 2: Run only repository tests** and confirm they fail before implementation.
- [ ] **Step 3: Implement repository operations** using `$.fs` rename/remove when available through the adapter; keep any process fallback isolated and platform-aware. Validate root containment and `isLink` before destructive operations.
- [ ] **Step 4: Run repository tests** and confirm success, including the race-safe no-overwrite assertion.
- [ ] **Step 5: Update `register.tsx`** so UI actions consume `OperationResult`, refresh after partial completion, and never claim a full failure after the transcript already moved.
- [ ] **Step 6: Run plugin validation and focused tests**.
- [ ] **Step 7: Commit** `feat: guard session transcript file operations`.

### Task 3: Add a deterministic session store

**Files:**
- Create: `hooks/store.ts`
- Create: `hooks/store.test.ts`
- Modify: `hooks/register.tsx` to render store state and dispatch store actions

**Interfaces:**
- Consumes repository APIs from Task 2 and a narrow session adapter from Task 4-compatible shape: `getSessionId()`, `getSessionInfo()`, `getModel()`, `loadSession(id)`, `restoreModel(model)`.
- Produces store state containing `view`, `entries`, `trashed`, `currentId`, `isRefreshing`, `pendingRefresh`, `switchingTo`, per-item operation state, and separated error fields.
- Produces actions `refresh()`, `loadTrash()`, `openSession(id)`, `trashSession(entry)`, `restoreTrashed(item)`, `purgeTrashed(item)`, and `refreshCurrentView()`.

- [ ] **Step 1: Write failing store tests** for refresh coalescing, refresh-after-turn-complete, switch duplicate suppression, stale switch completion, current-session delete protection using a fresh session id, and per-item operation locking.
- [ ] **Step 2: Run store tests** and confirm they fail before implementation.
- [ ] **Step 3: Implement the store** with one in-flight refresh plus a pending flag, switch operation token, awaited model restoration, and per-item busy keys.
- [ ] **Step 4: Run store tests** and confirm no stale operation changes current state or emits a success result.
- [ ] **Step 5: Wire Pane actions to store actions** and remove direct mutable operation logic from `register.tsx`.
- [ ] **Step 6: Run plugin validation and focused tests**.
- [ ] **Step 7: Commit** `feat: serialize session history state transitions`.

### Task 4: Add the Claude Code environment adapter and explicit degradation

**Files:**
- Create: `hooks/session-adapter.ts`
- Create: `hooks/session-adapter.test.ts`
- Modify: `hooks/register.tsx` for adapter creation and capability-aware rendering

**Interfaces:**
- Produces `SessionCapabilities` with `platform`, `surface`, `isHosted`, `isWorkspaceRemote`, `hasLocalTranscript`, and `canLoadSession`.
- Produces `createSessionAdapter($, surface?): Promise<SessionAdapter>` and `capabilitiesMessage(capabilities): string | undefined`.
- Must derive local project roots only from a non-empty local `transcriptPath`; no hosted/remote fallback to guessed `~/.claude/projects`.

- [ ] **Step 1: Write failing tests** for local terminal, empty transcript path, hosted/remote, Windows platform, and non-terminal surface behavior.
- [ ] **Step 2: Run adapter tests** and confirm they fail before implementation.
- [ ] **Step 3: Implement capability detection** from `session.info()` and render explicit unavailable/read-only states where appropriate; keep `/session-history` command and pane identifiers unchanged.
- [ ] **Step 4: Disable or replace switch buttons when `canLoadSession` is false**, while keeping safe listing available when local transcripts exist.
- [ ] **Step 5: Run adapter tests, plugin validation, and typecheck**.
- [ ] **Step 6: Commit** `feat: handle session history environment capabilities`.

### Task 5: Make hook lifecycle and coexistence safe

**Files:**
- Modify: `hooks/register.tsx`
- Create: `hooks/register.test.tsx` or plugin smoke/eval fixture supported by the repository
- Modify: `.claude-plugin/plugin.json` only if a validated engine/surface constraint is supported
- Modify: `README.md`
- Modify: `.claude-plugin/marketplace.json` if metadata/install owner remains inconsistent

**Interfaces:**
- Keep `register` hook set limited to the existing session/command/Pane hooks unless a lifecycle hook is required by the verified SDK.
- `session.start` must be non-fatal if command/pane opening fails and must always call `next(e)`.
- Auto-open must inspect placement capability and not compete with `claude-code-mods` panes.

- [ ] **Step 1: Write smoke tests/checklist** for command registration, session start failure isolation, narrow terminal placement, `/clear`/session lifecycle refresh, and both plugins installed together with distinct pane/command IDs.
- [ ] **Step 2: Run the smoke checks against the current implementation** to record failing behavior.
- [ ] **Step 3: Implement idempotent/non-fatal registration, timer cleanup/ownership, explicit placement handling, and coexistence-safe hook behavior.
- [ ] **Step 4: Correct README claims** about transcript writes, supported environments, install marketplace owner, and downgrade behavior.
- [ ] **Step 5: Run smoke tests, `claude plugin validate .`, and `tsc -p .` using the generated plugin config.
- [ ] **Step 6: Commit** `fix: make session history hooks coexist safely`.

### Task 6: Add repository-level validation and CI

**Files:**
- Create: `tsconfig.json` or the plugin-authoring-generated config reference required by this build
- Create: `package.json` only if required by the supported test runner
- Create: CI workflow/config appropriate to the repository host
- Modify: `README.md` with development and verification commands

**Interfaces:**
- CI must run domain/repository/store/adapter tests, typecheck, and `claude plugin validate .`.
- No new runtime dependency is allowed unless the existing Claude Code plugin test runner requires it.

- [ ] **Step 1: Run the full local validation commands** and capture missing configuration/errors.
- [ ] **Step 2: Add the smallest supported test/typecheck configuration** for this plugin build.
- [ ] **Step 3: Run the full suite and validation**; expected result is all tests passing, typecheck clean, and plugin validation clean.
- [ ] **Step 4: Add CI using the same commands**, without adding secrets or publishing behavior.
- [ ] **Step 5: Update README development instructions**.
- [ ] **Step 6: Commit** `test: add plugin validation and CI`.

### Task 7: Whole-branch review and coexistence verification

**Files:**
- No planned production file changes; fixes only if review finds a verified defect.

- [ ] **Step 1: Run `git diff --check`, full tests, typecheck, and `claude plugin validate .`**.
- [ ] **Step 2: Run a focused code review** for data loss, path traversal/symlink handling, terminal escape rendering, stale state, and `claude-code-mods` identifier/hook collisions.
- [ ] **Step 3: If available, install/load both plugins in a disposable Claude Code session and verify `/session-history`, `prompt-timeline`, and `status-band` independently.
- [ ] **Step 4: Fix only verified issues and rerun all validation.**
- [ ] **Step 5: Summarize compatibility and remaining limitations; do not commit or push unless explicitly requested.**
