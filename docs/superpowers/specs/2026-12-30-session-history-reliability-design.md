# Session history reliability design

**Date:** 2026-12-30
**Status:** Approved direction; implementation plan pending builder check

## Intent

Make the `session-history` Claude Code plugin reliable enough to manage real historical transcripts without risking data loss, stale state, or unsafe terminal rendering. Establish a small core layer before adding search and richer information architecture.

The plugin must remain compatible with the separately maintained `claude-code-mods` fork at `https://github.com/winvictorty/claude-code-mods`, especially its `prompt-timeline` and `status-band` plugins.

## Why now

The current implementation is concentrated in `hooks/register.tsx` and combines UI rendering, transcript discovery, cache management, session switching, recycle-bin file operations, and timer lifecycle. The latest feature history shows search was reverted after several focus and timing fixes. Further UI work on top of the current state would compound the same concurrency and lifecycle risks.

The current implementation also assumes a local Unix terminal layout. Claude Code plugin surfaces now include terminal, desktop, mobile, and VS Code, while hosted/remote sessions may not have a local transcript path. These conditions need explicit behavior instead of silent fallback.

## Goals

1. Prevent accidental data loss during delete, restore, and permanent-delete operations.
2. Make current-session detection, switching, refreshing, and timer lifecycle deterministic.
3. Sanitize transcript-derived titles before rendering them in terminal UI.
4. Make unsupported environments explicit: non-terminal surfaces, hosted/remote sessions without local transcripts, and unsupported platform file operations.
5. Introduce testable boundaries and automated validation without changing the user-facing feature set unnecessarily.
6. Preserve coexistence with `claude-code-mods` and avoid naming, hook, state, or UI ownership collisions.
7. Prepare a stable foundation for a later search and information-architecture pass.

## Non-goals

- Do not modify or vendor `claude-code-mods`.
- Do not change the behavior or identifiers of `prompt-timeline`, `status-band`, or other external plugins.
- Do not add prompt/tool hooks, permission-policy hooks, or prompt rewriting.
- Do not redesign the complete visual language in this phase.
- Do not restore search in the reliability phase.
- Do not support destructive overwrite of an existing transcript during restore.
- Do not claim hosted/remote transcript management when no local transcript is available.

## Anti-goals

- A click must never appear to fail when the transcript was already moved or deleted.
- A restore must never overwrite a transcript created after the conflict check.
- A stale in-memory `currentId` must never authorize deletion of the active session.
- A failed refresh must not silently discard a later `turn.complete` update.
- A title must not be able to emit terminal control sequences or expose obvious secret-shaped content unmodified.
- A new pane or command must not collide with `claude-code-mods` identifiers.

## Constraints

- Keep the plugin's existing identifiers: pane `session-history`, command `/session-history`.
- Existing Claude Code plugin APIs are authoritative: `session.id`, `session.info`, `session.load`, `session.model`, `fs.read/list/exists`, `process.run`, `ui.open`, `ui.render`, `clock.every`, and command registration.
- `session.load` is terminal-oriented. It must not be presented as a working switch action on unsupported surfaces.
- The plugin is local-first and must not send transcript content to external services.
- Do not rely on `claude-code-mods` internal module variables or state. Coexistence must be based on independent identifiers and defensive placement/lifecycle behavior.
- Maintain a clean install path and correct marketplace metadata.

## Approaches considered

### A. Patch the existing single file

Fix the known races and add tests in `hooks/register.tsx` without introducing explicit repository/store/adapter boundaries.

This is the fastest path, but leaves UI, filesystem operations, and lifecycle state coupled. Future search and surface support would continue adding risk to one module.

### B. Establish a small core layer before product expansion — chosen

Separate pure/path/title logic, transcript/recycle-bin repository operations, session/lifecycle state orchestration, and Pane rendering. Keep the plugin small; this is not a framework rewrite.

This costs more upfront but makes destructive operations, concurrency, surface compatibility, and tests explicit. It also creates a safe seam for a later search feature.

### C. Restore search and add product features first

This would provide visible functionality quickly, but would build on the current refresh, switching, cache, and lifecycle weaknesses. It is likely to repeat the recent focus/timing regressions and is rejected.

## Design

### 1. Core modules

Create a small set of modules under `hooks/`:

- `domain.ts`: `Entry`, `Trashed`, `Meta`, path helpers, title extraction/sanitization, filename parsing, and other pure functions.
- `repository.ts`: transcript listing, metadata reading, recycle-bin discovery, and guarded file operations. It receives an engine interface or narrow adapter rather than owning UI state.
- `session-adapter.ts`: reads current session/environment facts and wraps session switching/model restoration. It exposes capability flags for local transcript access, terminal switching, platform, hosted, and remote conditions.
- `store.ts`: owns view state, refresh serialization/pending refresh, per-item operation state, switching tokens, current-session refresh, and invalidation callbacks.
- `register.tsx`: registers hooks/command, opens the pane when appropriate, and renders state. It should not directly implement filesystem transactions.

If the plugin SDK's type setup makes a full split impractical, preserve the same boundaries as functions in separate sections and add tests around the pure/repository seams. The builder may choose the smallest implementation that satisfies the contracts.

### 2. Safe title handling

- Remove C0 controls, DEL, and terminal escape/OSC sequences before rendering.
- Normalize whitespace after control removal.
- Use `custom-title`, then `ai-title`, then a sanitized first user prompt.
- Apply conservative secret-shaped masking for common API-key/private-key/token patterns. If a value is clearly secret-shaped, prefer a neutral placeholder over displaying the full prompt.
- Truncate by Unicode code point after sanitization, not by raw UTF-16 code unit.
- Keep title extraction independent of rendering so it can be unit-tested.

### 3. Repository and filesystem safety

- Prefer plugin filesystem APIs such as rename/remove where the available SDK supports the required operation; otherwise isolate process-command fallbacks behind a platform-aware adapter.
- Never restore over an existing target. The final move must be no-clobber/atomic or must verify nonexistence at the operation boundary and report a conflict without overwriting.
- Treat transcript and sidecar as a transaction with explicit states. If the second move fails, report partial completion accurately, refresh both source and destination views, and leave enough information for a retry or cleanup; do not claim the whole operation failed when the transcript already moved.
- Validate recycle-bin directories and entries are not symlinks before destructive operations. Use `fs.list` metadata (`isLink`) and re-check containment under the expected root before moving/removing.
- Serialize destructive operations per item and disable/ignore duplicate presses while an operation is active.
- Use unique destination names when moving a transcript into the recycle bin; preserve the existing timestamp-based format unless a safer compatible format is needed.

### 4. Session state and concurrency

- Determine the active session with `await $.session.id()` at delete time, not only from a cached render snapshot.
- Serialize or token-guard session switching. A second switch press while one is pending must be ignored or explicitly supersede the first; stale completion handlers must not clear a newer indicator or emit misleading success/model toasts.
- Treat model restoration as part of a switch result with an explicit warning if it cannot be completed. Do not let it race a later switch.
- Replace `isBusy` early returns with a pending-refresh flag or queue. A refresh requested during a refresh must run once after the current refresh completes.
- Separate list and trash refresh state enough that an error in one does not erase the other view's useful state.
- Keep current-session pinning derived from fresh session state after a successful switch.

### 5. Lifecycle and surface compatibility

- Read `session.info()` once per relevant refresh and expose `platform`, `isHosted`, `isWorkspaceRemote`, and `transcriptPath` capability facts.
- If there is no local transcript path or the session is hosted/remote, show a clear read-only/unavailable state instead of falling back to a guessed `~/.claude/projects` directory.
- Only auto-open the docked pane when the current placement/surface can support it. Preserve the existing explicit `/session-history` fallback message for narrow terminals.
- On non-terminal surfaces, render the list only if local transcript access is available, but disable or replace session-switch controls because `session.load` is terminal-only.
- Keep `session-history` and `/session-history` identifiers unchanged. Do not use `prompt-timeline`, `status-band`, or any identifier owned by `claude-code-mods`.
- Avoid shared global state, shared engine state keys, or assumptions about hook order with `claude-code-mods`. Each hook should call `next` according to the plugin contract.
- Ensure reload/session lifecycle does not leave duplicate commands or duplicate timers. Use the supported timer lifecycle semantics and make registration idempotent where possible.

### 6. Coexistence with `claude-code-mods`

The external fork is treated as an installed peer, not a dependency. Compatibility rules:

- No changes to the external fork.
- No duplicate command or Pane IDs.
- No interception of its prompt/tool hooks.
- No writes to engine state keys unless explicitly namespaced to this plugin and required by the plugin contract.
- Do not assume this plugin is the only `session.start` or `ui.render` hook.
- Auto-open behavior must tolerate another plugin opening a pane at session start; failures are non-fatal and must not prevent `next(e)`.
- Keep transcript scanning bounded and avoid multiplying full scans merely because another plugin also observes turns.
- Add an integration/smoke checklist that installs both plugins and verifies both panes/commands remain available.

### 7. Tests and validation

Add:

- Pure unit tests for path helpers, title cleaning, secret masking, Unicode truncation, transcript scanning, filename parsing, and conflict decisions.
- Repository tests with mocked filesystem/process adapters for successful operations, partial failures, symlink entries, no-clobber restore, and retry behavior.
- Store tests for refresh coalescing, switching tokens, current-session delete protection, and per-item busy state.
- Plugin validation via `claude plugin validate`.
- Type checking using the plugin-authoring-generated TypeScript configuration.
- A plugin smoke/eval test covering pane rendering, command registration, session start, turn completion, unsupported surfaces, and both plugins installed together where the local test harness allows it.
- CI that runs typecheck, unit tests, and plugin validation.

## Rollout order

1. Add the design boundaries and pure tests without changing the user-visible flow.
2. Implement repository safety and operation serialization.
3. Implement session store concurrency and lifecycle fixes.
4. Add surface/environment capability detection and explicit degradation.
5. Update Pane rendering for operation state, errors, and unsupported environments.
6. Validate with both this plugin and the `claude-code-mods` fork installed.
7. Only after this phase is stable, plan search/time/project context as a separate product change.

## Open builder decisions

The implementation agent may choose:

- Whether the repository uses `$.fs.rename/remove` directly or a narrowly scoped process fallback, based on the installed SDK's exact capabilities.
- The smallest module split that preserves plugin validation and hot reload behavior.
- The exact secret patterns and neutral placeholder wording, provided full secrets are never rendered.
- Whether per-item busy state is represented by a map, operation token, or equivalent state machine.
- The exact smoke-test harness, provided it covers the stated event and coexistence scenarios.

## Acceptance criteria

- `session-history` and `/session-history` continue to work in a supported terminal session.
- Deleting, restoring, and purging cannot overwrite an existing transcript and accurately report partial failures.
- The active session cannot be deleted because of stale cached state.
- Repeated refresh/switch/delete presses do not cause duplicate operations or stale success messages.
- Titles render without terminal control sequences and do not expose obvious secret-shaped prompts verbatim.
- Hosted/remote/no-transcript and unsupported surfaces show an explicit state rather than silently reading a guessed directory or offering a broken switch.
- `claude-code-mods` can be installed alongside this plugin without command/Pane collision or broken hook behavior.
- Typecheck, plugin validation, unit tests, and CI all pass.
