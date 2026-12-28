# Gemini `/goal` support via native `agy` `/goal`

Status: implementation-ready design specification (verified against Codex 0.174.0 and `agy` 1.5.27).

## 1. Objective and non-goals

Support Codex's stock `/goal` commands (`/goal <objective>`, `/goal resume`, `/goal pause`, `/goal clear`, `/goal edit`, `/goal`) and the TUI goal banner when a `gemini/*` model is selected, by delegating the continuation loop to `agy`'s native ACP `/goal` command while keeping Codex `goals_1.sqlite`, rollout history, and model switching consistent.

Non-goals:
- No modifications to `codex`, `codex app-server`, or `agy`.
- No tool relay from `agy` to Codex (per `docs/architecture.md` section 3.9, `agy` connects directly to translated Codex `mcp_servers` via ACP `mcpServers`).
- No `gemini/*` model ever sent to `codex app-server` (section 3.2).
- No shim-owned inter-turn continuation timer or unattended headless loop with zero UI clients attached (stays inside section 3.9's third-party ACP UI boundary and avoids `on-request` permission hangs).

Mid-turn steering during a Gemini `/goal` turn is supported via `turn/steer` on the active `agy acp` session (see `docs/architecture.md` section 3.6); press Esc to pause and sync immediately.

## 2. Verified spike facts

All items below were verified against isolated runs of Codex 0.174.0 and `agy` 1.5.27:

### SPIKE G1, G3b, and G4 (`codex app-server` 0.174.0)
1. **Paused creation on untouched threads:** `thread/goal/set({ threadId, objective, tokenBudget, status: 'paused', origin: 'automatic' })` creates a goal even on a fresh unnamed thread without starting a native turn. It creates the thread rollout immediately (so `prepareSyncThread` sees an existing rollout and skips naming unless `thread/name/set` is called explicitly). `batchPresent` (`session/sync.mjs:111-136`) accepts `thread/name/set` + `thread/goal/set(..., status: 'paused', origin: 'automatic')` followed by the first `thread/inject_items` on a brand-new thread with zero native turns.
2. **All statuses accepted and `status == null` semantics:** `thread/goal/set` accepts `paused`, `complete`, `blocked`, `usageLimited`, `budgetLimited`, and `active` for both `origin: 'user'` and `origin: 'automatic'`. Only `status: 'active'` starts a native turn. When `params.status == null`, Codex defaults to `'active'` only when no goal exists (`existing == null`), and preserves `existing.status` when editing an existing `paused`/`complete` goal (used by `/goal edit` "Leave paused").
3. **`origin: 'automatic'` writes no rollout `response_item`:** Setting `objective`, `tokenBudget`, and `status` with `origin: 'automatic'` appends only `event_msg/thread_goal_updated` to the rollout -- zero model-visible `<codex_internal_context source="user_goal">` `response_item` messages. In contrast, `origin: 'user'` appends `"User set the goal: ... User set goal status: \"paused\"."` into model history.
4. **TUI wire behavior and `thread/resume` snapshots:** Calling `thread/goal/set({ threadId, status: 'active', origin: 'user' })` on an idle thread immediately emits `thread/goal/updated(active)` followed by server-pushed `turn/started(inProgress)` with no client `turn/start`. On both cold and warm `thread/resume`, `codex app-server` automatically emits a `thread/goal/updated` snapshot right after its `thread/resume` reply.
5. **Cold resume of an `active` Codex goal:** Resuming a thread whose Codex goal is `active` in `goals_1.sqlite` immediately emits `thread/goal/updated(active)` and starts a native turn (`turn/started(inProgress)`).
6. **Usage persistence limits:** Resending `objective` (same or changed) does not reset `tokensUsed` or `timeUsedSeconds`. Clearing and creating a new goal changes `createdAt`; editing `objective` keeps `createdAt` unchanged. `ThreadGoalSetParams` has no `tokensUsed` or `timeUsedSeconds` fields, so Gemini usage cannot be written directly into `goals_1.sqlite`.
7. **In-flight native goal turns:** Pausing with `origin: 'automatic'` while a native goal turn is `inProgress` does not abort it, stops further continuations, and never auto-reactivates -- but the in-flight turn can still call `update_goal(status: 'complete')` before ending.
8. **Forks:** `thread/fork` gives the fork `goal: null` by default. `thread/fork({ threadId, deferGoalContinuation: true })` copies the goal onto the fork, preserving `createdAt` and `status` (including `status: 'active'` if the source goal was `active`).
9. **Shared-service writer calls:** `openRunWriter` (`writer.call` in `session/control.mjs:5-42`) can execute `thread/goal/set` on a shared `codex --listen` server and broadcasts `thread/goal/updated` to remaining subscribers even after the initiating client disconnects.

### SPIKE G2, G3a, and G4 (`agy` 1.5.27 ACP)
1. **Native `/goal` over ACP and `available_commands_update` timing:** `available_commands_update` advertises `goal` (`"Run until the specified goal is completely finished."`), arriving asynchronously ~23 ms *after* the `session/new` response (and ~4 ms after `session/load`). Sending `/goal <text>` (including multi-line objectives) in one ACP `session/prompt` activates `agy`'s built-in `goal_stop_hook`, which drives continuations inside that single `session/prompt` until Gemini emits `<!-- GOAL_COMPLETE -->` or `<!-- GOAL_CANCELLED -->` (matched anywhere in the response, not only on a standalone line).
2. **Persistent `GoalState` after `session/cancel` and raw DB copy, and clean rebuild proof:**
   - `session/cancel` stops an active `/goal` cleanly in ~6 ms with `stopReason: 'cancelled'` and full `usage` (does not hit the 15 s SIGKILL fallback).
   - **However, `agy` leaves `GoalState` active in its SQLite DB after `session/cancel`.** Sending a subsequent plain (non-`/goal`) prompt to `session/load(id)` -- or to a raw `copyConversation` fork of it -- causes `goal_stop_hook` to hijack the plain prompt and force continuation.
   - Ending via `<!-- GOAL_CANCELLED -->` (or `<!-- GOAL_COMPLETE -->`) cleanly deactivates `GoalState`; subsequent plain prompts end normally in one step.
   - **Clean rebuild verified (SPIKE G4):** Exporting a cancelled `/goal` conversation (`exportConversation`), dropping `artifact` entries, and writing a fresh conversation via `planImport` -> `writeConversation` (even with the `"/goal ..."` user step text preserved) disarms `GoalState` completely; a subsequent plain prompt completes in one step (`stopReason: 'end_turn'`, `postUsage: 1`) with no `goal_stop_hook` hijacking.
3. **Failed `run_command` replay behavior (`checkReplay`):** During `session/load`, `agy` omits `rawOutput` for failed `read_file`/`write_file`/`edit_file` steps, **but emits `rawOutput: { output: ... }` (`actual.text = { output: ... }`) on failed `run_command` steps**. `planImport` (`adapters/agy/import.mjs:53`) must therefore always include `text` on failed tool replay events so `guard.mjs:86-91` matches both omitted `actual.text` and `run_command`'s `{ output: text }` wrapper.
4. **Export and Codex projection:** `adapters/agy/export.mjs` exports `agy`'s internal stop-hook step as `{ kind: 'artifact', artifactType: 101 }`, which `adapters/codex/project.mjs` (`toInjectItems`) drops cleanly while retaining all assistant messages and tool calls.
5. **Exact token usage and resumed `usage_update` quirk:**
   - `session/prompt` returns aggregated `usage: { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens }`.
   - On a resumed session (`session/load`), `agy` emits one initial `usage_update` at the start of `session/prompt` carrying the **prior** conversation's context size before any model output. Every **post-output** `usage_update` (emitted after the first `agent_message_chunk`, `agent_thought_chunk`, or `tool_call` of the turn) is that step's exact token count; summing post-output `usage_update.used` matches `result.usage.totalTokens` exactly even on cached multi-iteration runs.
6. **Process cleanup:** Closing `agy acp`'s stdin mid-`/goal` causes `agy` to exit cleanly (`code: 0`) in ~712 ms, preventing orphaned background loops after a bridge crash.

### Unverified live signals and known limitations
- Quota exhaustion and Verification Required could not be triggered synthetically without burning real quota or tripping account eligibility. Binary strings confirm `STOP_REASON_QUOTA_EXHAUSTED` and `Verification Required` exist in `agy` 1.5.27. The design preserves structured ACP error metadata and fails closed to `paused` on any unrecognized error.
- **Native-model budget limitation:** Because Codex `ThreadGoalSetParams` cannot accept `tokensUsed` or `timeUsedSeconds`, Codex's internal `tokenBudget` enforcement after switching from Gemini back to a native model only sees Codex's own `tokensUsed` (the TUI still displays the combined `codex + offset` totals via `projectGoal`).

## 3. Architectural structure (functional core, imperative shell)

Consistent with `docs/architecture.md` section 2.1:

- **Core (`session/gemini-goal.mjs`):** Pure functions over plain data. No I/O, no `Date.now()`, no `randomUUID()`, no classes, no hidden mutable state.
  - `buildGoalPrompt(objective, { resume }) -> { acpText, displayText }`
  - `buildGoalPauseNote(goal, usageOffset) -> string`
  - `projectGoal(codexGoal, goalRun, usageOffset, now) -> ThreadGoal | null`
  - `createGoalMonitor(baseTokensUsed, tokenBudget) -> monitor`
  - `resetGoalStepOnSteer(monitor) -> monitor`
  - `trackGoalUpdate(monitor, update) -> { monitor, cancelReason, checkpoint }`
  - `classifyGoalEnd(turn, { stopReason, usage, liveTokens, baseTokensUsed, baseTimeUsedSeconds, tokenBudget, cancelReason, error }) -> { status, dirtySegment, tokensDelta, durationSeconds, warning }`
  - `accountUsageOffset(offset, codexCreatedAt, turnId, tokensDelta, durationSeconds) -> offset`
  - `planInjectBatches(entries, projectBatch, { maxItems, maxBytes }) -> batches`
- **Shell (`session/gemini-router.mjs`, `session/gemini-turn.mjs`, `session/sync.mjs`, `session/control.mjs`, `session/ledger-events.mjs`, `adapters/codex/index.mjs`, `adapters/agy/acp-check.mjs`, `adapters/agy/guard.mjs`, `adapters/agy/import.mjs`, `adapters/agy/export.mjs`):**
  - Runs a Gemini `/goal` turn through the same `running` map, per-thread `pending` queue, `openWriter`, `stageAttach`, `checkpoint`, and `syncGeminiTurn` pipeline as ordinary Gemini turns.
  - Because `running.has(threadId)` stays `true` for the entire goal run, existing guards automatically protect `{ sandbox, approvalPolicy, cwd }` against concurrent `thread/resume` overrides and eliminate inter-turn continuation timers.

## 4. State ownership and persistence

**Single durable owner:** Codex `goals_1.sqlite` is always the durable source of truth for goal `objective`, `tokenBudget`, `createdAt`, and every non-active status (`paused`, `complete`, `blocked`, `usageLimited`, `budgetLimited`).

`threads/<threadId>.json` (mode `0600`, atomic temp+rename under the thread writer lock) gains minimal fields for state that Codex cannot hold:

```js
// 1. On each segment record in state.segments[] (and on terminal checkpoint):
goalDirty?: true // set by default when a /goal turn starts; cleared only on clean GOAL_COMPLETE / GOAL_CANCELLED

// 2. Present ONLY while a Gemini /goal turn is running or awaiting post-crash/close reconciliation:
goalRun?: {
  turnId: string,
  startedAt: number,                    // ms epoch when turn started
  liveTokens: number,                   // updated on post-output usage_update checkpoints and sync-failure fallback
  codexCreatedAt: number,               // Codex goal.createdAt at start (0 until Codex replies)
  pendingStatus: ThreadGoalStatus | null, // non-null after turn ends until Codex confirms status write
} | null

// 3. Cumulative Gemini usage offset for the current Codex goal:
goalUsageOffset?: {
  createdAt: number,                    // binds offset to one Codex goal; mismatch ignores stale offset
  tokensUsed: number,
  timeUsedSeconds: number,
  lastAccountedTurnId: string | null,   // idempotency guard across crashes
} | null

// 4. Last paused Gemini goal turn for which a cross-provider goal-state developer note was injected:
goalNoteFor?: string | null
```

### Ownership and recovery rules
1. **No split ownership:** Every bridge-issued `thread/goal/set` uses `origin: 'automatic'`, so Codex stores every terminal/paused status without polluting the rollout with model-visible user messages. Once Codex confirms the end-of-turn status write, `goalRun` is cleared atomically.
2. **Stale `goalRun` liveness check:** Never use per-connection `ownerId` (shared-service connections each have their own `ownerId`) and never use bare `!running.has(threadId)` (which misclassifies a crashed `goalRun` inside `start()` after the new turn is added to `running`). Instead, after `own(threadId)` succeeds (guaranteeing no other bridge process owns the thread), a persisted `state.goalRun` is stale iff:
   `running.get(threadId)?.id !== state.goalRun.turnId && !activatingGoals.has(threadId)`.
   `opened()` must also call `own(threadId)` whenever `state.goalRun` exists (in addition to `choice || saved || state.segments.length || state.terminal`).
3. **Sync recovery gate and safe reconciliation (never corrupt `pendingSync`, never clobber plain-Codex changes):**
   - `recoverTerminal` does **not** touch `goalRun` (since `runGeminiTurn` calls `recoverTerminal` on every turn).
   - Run async `reconcileGoalRun(ctx)` inside `routeCodex` whenever `state.goalRun` exists (on `thread/resume` even if `pendingSync` and `terminal` are absent, on `historyWrites`, inside `start()` right after `recoverTerminal(ctx)` and before `runGeminiTurn` executes the new prompt, and before any bridge-issued `thread/goal/set`, `thread/goal/clear`, or model switch), always *after* `recover(threadId)` succeeds.
   - **Hard invariant:** Never issue `thread/goal/set` while `pendingSync` exists or if `recoverTerminal` / `syncGeminiTurn` threw. If sync failed, keep `goalRun.pendingStatus` persisted locally and defer the Codex status write until sync recovery succeeds.
   - When `reconcileGoalRun` finds a stale `goalRun` (with no `pendingSync`):
     1. Call `thread/goal/get({ threadId })` on Codex first.
     2. Locate the saved display record for `goalRun.turnId` (if present in `state.segments`).
     3. Compute `durationSeconds = Math.round((display?.turn.durationMs ?? 0) / 1000)` (never `now - startedAt`, which would count offline downtime).
     4. Determine `{ status, dirtySegment }`:
        - If `goalRun.pendingStatus != null`, use `status = goalRun.pendingStatus` and `dirtySegment = !['complete'].includes(status)` (or check display markers if `status === 'paused'`).
        - Else if `display == null` (crashed before first checkpoint), use `{ status: 'paused', dirtySegment: true }`.
        - Else classify from `display.turn` via `classifyGoalEnd`, passing `codexGoal?.tokenBudget ?? null` and `baseTokensUsed` from `codexGoal` + `goalUsageOffset` (so crashes after `<!-- GOAL_COMPLETE -->` or budget exhaustion preserve the true terminal status).
     5. Account `goalRun.liveTokens` and `durationSeconds` into `goalUsageOffset` (guarded by `lastAccountedTurnId === goalRun.turnId`).
     6. If `!dirtySegment`, clear `segment.goalDirty` on the segment containing `goalRun.turnId`.
     7. Write `thread/goal/set({ threadId, status, origin: 'automatic' })` **only** if `codexGoal != null && codexGoal.createdAt === goalRun.codexCreatedAt && codexGoal.status === 'paused'` (so a goal completed, replaced, or resumed in plain `codex` after a direct-mode quit is never overwritten).
     8. Atomically clear `goalRun`.
4. **Segment hygiene (`goalDirty` -- dirty by default, clean rebuild on Gemini-only threads and `checkReplay` fix):**
   - Put `goalDirty: true` on the first `terminal` checkpoint record of every Gemini `/goal` turn. Copy `goalDirty` onto the segment in **both** `sync.mjs`'s `finish()` (when pushing `display`) and `sync.mjs:239-246` (`if (!items.length)`).
   - Clear `segment.goalDirty` **only** when `classifyGoalEnd` confirms a clean `<!-- GOAL_COMPLETE -->` or `<!-- GOAL_CANCELLED -->` exit (so even a sync failure followed by a retry on the same connection can never reuse a dirty conversation).
   - Fix `adapters/agy/import.mjs:53` to always include `text` in `replay.push({ kind: 'tool', id: call.id, name: call.name, args, status: failed ? 'failed' : 'completed', text })` (existing `guard.mjs:86-91` handles both omitted `actual.text` and `run_command`'s `{ output: text }` wrapper), add a failed `run_command` fixture to `guard.mjs`, and default `call.argumentsJson || '{}'` in `adapters/agy/export.mjs:35`.
   - In `openSegment` (`session/gemini-turn.mjs`): when the latest segment has `segment.goalDirty === true`:
     - If the segment has matching `afterCodexTurnId === anchor`, matching `ledgerRevision`, and no extra unsynced steps in `agy` (including when `cwd` changed, since `importConversation` loads in `ctx.cwd`), **rebuild directly from its own export**: run `exportConversation(segment.agyConversationId)`, drop `artifact` entries, and call `importConversation(..., { cwd: ctx.cwd })`. This works identically on Gemini-only threads with zero native Codex turns (verified in SPIKE G4).
     - Otherwise (history changed on Backend A, or export unavailable), fall back to normal Codex `captureHistory` -> `importConversation`.
   - In `cutGeminiHistory` (`session/sync.mjs`): for any segment with `segment.goalDirty === true` on a fork (`source !== target`), rebuild it via `exportConversation` -> drop `artifact` -> `importConversation` (dropping `goalDirty`; falling back to `agyConversationId: undefined` in `catch`) instead of `copyConversation`, so Gemini-only dirty forks retain their history without inheriting `agy`'s active `GoalState`.
5. **Goal-bound usage offset and safe `projectGoal`:**
   - `projectGoal(codexGoal, goalRun, usageOffset, now)` applies `usageOffset` only when `usageOffset?.createdAt === codexGoal.createdAt`.
   - `projectGoal` **ignores `goalRun`** whenever `goalRun == null`, `goalRun.pendingStatus != null`, `usageOffset?.lastAccountedTurnId === goalRun.turnId`, or `(goalRun.codexCreatedAt !== 0 && goalRun.codexCreatedAt !== codexGoal.createdAt)`. This prevents terminal statuses from being rewritten back to `'active'` and prevents double-counting `liveTokens`/elapsed time during end-of-turn finalization.
   - Keep `updatedAt` in Unix seconds (`Math.floor(now / 1000)`).
   - Because `createdAt` scopes `usageOffset`, no file write is needed inside `notification()` on `thread/goal/cleared`.

## 5. RPC routing, model switching, and lifecycle

### 5.1 `agy` capability check (`supportsGoal`)
- Extend `acpCheck` (`adapters/agy/acp-check.mjs:47-58`) to:
  1. Buffer `session/update` notifications that arrive before `session/new` returns (when `params.sessionId` is unset) and match them once the returned `sessionId` is known.
  2. Provide a small helper to wait for a matching `session/update` notification outside an active `call()`.
- In `verifyInstallation()` (`adapters/agy/guard.mjs`), after `session/new`, check buffered notifications and wait up to a bounded timeout (e.g. 2 s) for `available_commands_update`, check whether `availableCommands` includes `goal`, and store `supportsGoal: boolean` in `verified.json`. If the wait times out without seeing `available_commands_update`, fail verification rather than caching `supportsGoal: false`.
- Validate `typeof verdict.supportsGoal === 'boolean'` in `installation()` and return `supportsGoal` on **both** the cached path (`installation()`) and the fresh path (`verifyInstallation()`). Because `adapterHash` already hashes `guard.mjs` and `acp-check.mjs`, no `importerVersion` bump is needed.

### 5.2 `thread/goal/get`
- Forward to Backend A (`call('thread/goal/get', params)`).
- If `result.goal` is non-null, pass `(result.goal, (active?.isGoal || activatingGoals.has(threadId)) ? state.goalRun : null, state.goalUsageOffset, Date.now())` to `projectGoal` (which automatically ignores `goalRun` once `pendingStatus != null` or `lastAccountedTurnId === goalRun.turnId`).

### 5.3 `thread/goal/set`
- **Before any bridge goal mutation:** run `recover(threadId)` (if `pendingSync` or `terminal` exists) and `reconcileGoalRun` (if stale `goalRun` exists). Reject if `syncInProgress(dir, threadId)`.
- **While a Gemini turn is running (`running.has(threadId)` or `activatingGoals.has(threadId)`):**
  - If the running turn is already aborted (for example, the TUI interrupted it and then sent `/goal resume`), await `active.done` and handle the request again as if the thread were idle.
  - If the running turn is a normal (non-goal) Gemini turn and the request activates a goal, save the goal as `paused` in Codex, record `thread.nextGoal`, and reply immediately with status `active`. Do not wait for the turn: the TUI awaits this reply in its event loop and cannot draw or read keys until it arrives. Start the goal after the turn. If the TUI sends queued input first, start the goal after that turn. `/goal pause`, `/goal clear`, an interrupt, or a switch to another model cancels the waiting goal.
  - If `running.get(threadId)?.isGoal && params.status === 'paused'`: abort `active.controller`, await `active.done`; if `params.objective != null || params.tokenBudget !== undefined` and no `pendingSync` exists after `active.done`, apply those edits via `thread/goal/set({ threadId, ...(params.objective != null && { objective: params.objective }), ...(params.tokenBudget !== undefined && { tokenBudget: params.tokenBudget }), status: 'paused', origin: 'automatic' })`; return `{ goal }` projected with `goalUsageOffset`.
  - Any other `thread/goal/set` while a Gemini turn is running or activating: throw `'Finish or interrupt the active Gemini turn first (press Esc)'` (handled by `routeCodex`'s error boundary; see `docs/architecture.md` section 3.8).
- **While idle and `!thread.choice` (native model):**
  - Pass through `thread/goal/set` to Backend A, and if `result.goal` matches `state.goalUsageOffset?.createdAt`, project the reply via `projectGoal` so cumulative usage stays visible.
- **While idle and `thread.choice` is a Gemini model:**
  - First query `existing = (await call('thread/goal/get', { threadId })).goal`.
  - Branch: **Activating** iff `params.status === 'active' || (params.status == null && !existing)`. Otherwise **Non-activating** (including `/goal edit` "Leave paused" where `params.status == null && existing?.status !== 'active'`).
  - **Activating:**
    1. Pre-flight validation *before* `own(threadId)` or any Codex write:
       - Validate `!backend?.facts?.supportsGoal` (`'Installed Antigravity does not advertise /goal support'`).
       - Validate `selectModel(backend.families, thread.choice.model, thread.choice.effort)` (rejects removed models cleanly).
       - Validate permission policy: reject if `approvalPolicy === 'never' && sandbox?.type !== 'dangerFullAccess'` (`'Gemini /goal requires --yolo or on-request approvals'`), and in shared mode run the same policy checks as `start()` (`approvalsReviewer`, `dangerFullAccess`, `['never', 'on-request']`, `!shared.closing`).
       - Check `thread/turns/list (limit: 1)`: if Backend A has an `inProgress` turn (for example, a compaction), save the goal as `paused`, record `thread.nextGoal`, and reply immediately with status `active`, as for a normal Gemini turn. Poll every 250 ms outside the per-thread request queue and start the goal after that turn ends. The same requests cancel the waiting goal. If another client opens the thread with the same model, the goal keeps waiting.
       - If `!existing && !params.objective`, reject (objective required).
    2. Acquire `own(threadId)`. If the thread has no rollout yet (untouched new thread), call `thread/name/set` with `threadName(params.objective ?? existing.objective)` *before* `thread/goal/set` creates the rollout.
    3. In shared mode, open `writer = await shared.openWriter(threadId)` (after `shared.starting.add(threadId)`).
    4. Wrap Steps 5-9 in `try / catch` cleanup that removes `threadId` from `activatingGoals`, clears `goalRun`, closes `writer`, and releases `shared.starting` if any step fails before `running.set(threadId, active)` succeeds:
    5. Generate `turnId = randomUUID()`, add `threadId` to `activatingGoals` (shared on `sharedGeminiRuntime` in shared mode), and persist `goalRun: { turnId, startedAt: now, liveTokens: 0, codexCreatedAt: existing?.createdAt ?? 0, pendingStatus: null }` **before** calling Codex `thread/goal/set` so `notification()` rewrites Codex's `paused` event to `active` across all subscribers with zero banner flicker.
    6. Persist objective/budget to Codex in `paused` state using `origin: 'automatic'`:
       `const saved = await goalCall('thread/goal/set', { threadId, ...(params.objective != null && { objective: params.objective }), ...(params.tokenBudget !== undefined && { tokenBudget: params.tokenBudget }), status: 'paused', origin: 'automatic' })` (where `goalCall = writer?.call ?? call`).
    7. Update `goalRun.codexCreatedAt = saved.goal.createdAt` (and clear `goalUsageOffset` if `goalUsageOffset && goalUsageOffset.createdAt !== saved.goal.createdAt`).
    8. Compute `projected = projectGoal(saved.goal, goalRun, state.goalUsageOffset, now)`.
    9. Start the Gemini goal turn (`isGoal: true`, using `turnId`, `writer`, `acpText` and `displayText` from `buildGoalPrompt(saved.goal.objective, { resume: params.objective == null })`, `{ sandbox, approvalPolicy, cwd }` from `thread.settings`), setting `running.set(threadId, active)` before removing `threadId` from `activatingGoals`, then call `shared?.syncDetachTimer(threadId)`.
    10. Reply to `thread/goal/set` with `{ goal: projected }` (NOT `{ turn }`), emit `thread/goal/updated { threadId, turnId: null, goal: projected }`, and emit `turn/started` + user item events for the Gemini goal turn.
  - **Non-activating (`paused`, `complete`, `blocked`, `usageLimited`, `budgetLimited`, or `params.status == null && existing`):**
    - Forward `thread/goal/set` to Backend A with `origin: 'automatic'` (preventing spurious `<codex_internal_context>` `response_item` writes that would go unnoticed by `lastTurn`/`ledgerRevision`) and return `{ goal: projectGoal(result.goal, null, state.goalUsageOffset, Date.now()) }`.

### 5.4 `thread/goal/clear`
- Reject while `running.has(threadId)` or `activatingGoals.has(threadId)`.
- Run `recover(threadId)` and `reconcileGoalRun` if needed.
- **Forward `thread/goal/clear` to Backend A first**; only after it succeeds, atomically clear `goalRun`, `goalUsageOffset`, and `goalNoteFor` and return the result.

### 5.5 State-based notification rewriting
Store `activatingGoals` on `sharedGeminiRuntime` (`shared?.activatingGoals ?? new Set()`) so all shared-service subscribers observe activation state.

In `geminiRouting.notification(message)`:
- On `thread/goal/updated`: read in-memory `active = running.get(threadId)`, `activating = activatingGoals.has(threadId)`, and `state = readState(dir, threadId)`.
  - Pass `liveGoalRun = (active?.isGoal || activating) ? state.goalRun : null` into `projectGoal(message.params.goal, liveGoalRun, state.goalUsageOffset, Date.now())`. Because `projectGoal` itself ignores `goalRun` once `pendingStatus != null` or `lastAccountedTurnId === goalRun.turnId`, terminal updates are never rewritten back to `'active'` and never double-count usage.
- Never write files inside `notification()`.

### 5.6 Model switching, cold resume, and per-turn overrides
- **Non-Gemini -> Gemini (`thread/settings/update` ONLY when `!thread.choice && isGemini(model)`):**
  - Query `thread/goal/get`. If `goal?.status === 'active'`:
    - Check `thread/turns/list (limit: 1)`. If `inProgress`, reject with `'Finish or pause the active Codex goal before switching to Gemini'` (handled by `routeCodex`'s error boundary; see `docs/architecture.md` section 3.8).
    - If idle, pause Codex's goal via `thread/goal/set({ threadId, status: 'paused', origin: 'automatic' })` before acquiring `own()` and switching `thread.choice` to Gemini.
- **Per-turn Gemini override on `turn/start` when `!thread.choice && isGemini(selected(params))`:**
  - Same active Codex goal check before starting the Gemini turn so Codex cannot race a native goal turn against an ad-hoc Gemini turn; if rejected, `start()` converts it into a failed turn (`turn/completed { status: 'failed' }`).
- **Cold and warm `thread/resume` (`adapters/codex/index.mjs:169-197`):**
  - Hold `thread/goal/updated` and `thread/settings/updated` notifications for `openedId` while `thread/resume` is in flight (before `send({ id, result })`), and re-project + send the latest held notification of each type immediately *after* `send({ id, result })`. Goal snapshots then never overtake the resume reply or precede `reconcileGoalRun`, and the settings that `--yolo` changes on resume never show the Codex model in place of Gemini. If the resume fails, send only the held settings update, because Codex keeps the new permissions.
  - Run `recover(thread.id)` (when `pendingSegment` or `terminal` exists) and `reconcileGoalRun` (whenever `state.goalRun` exists) *before* calling `gemini.opened(...)`.
  - Check `thread/goal/get` whenever `userThread(base.thread)` and `(isGemini(selection.model) || (!selection.model && readState(ledgerDir, thread.id).selection))`: if Codex's goal is `active` (SPIKE G4: Codex already started a native goal turn on resume), pass `{ ...selection, model: base.model }` to `gemini.opened(...)` (overriding any `gemini-default.json`-injected `-m gemini/*` as well as saved `state.selection`) and emit a `warning` (`'Thread resumed with an active Codex goal; pause it before switching to Gemini'`).
- **Gemini -> Non-Gemini (`thread/settings/update` when `thread.choice && !isGemini(model)`):**
  - Rejected while `running.has(threadId)`.
  - When idle: run `recover(threadId)` then `reconcileGoalRun` (if stale `goalRun` exists), forward `thread/settings/update` to Backend A, and clear only `selection` (never wiping an unreconciled `goalRun` if `pendingSync` existed). Retain `goalUsageOffset` (bound to `createdAt`) so cumulative usage remains accurate.
  - After the Codex `thread/settings/update` call succeeds (and also when `gemini.opened(...)` opens a thread on a non-Gemini model, such as `thread/resume` with a non-Gemini `-m` override that clears a saved Gemini selection), if the Codex goal is `paused`, `state.goalUsageOffset?.createdAt === goal.createdAt`, and persisted `goalNoteFor` differs from `goalUsageOffset.lastAccountedTurnId`, inject one `developer` message via `thread/inject_items` summarizing the paused goal objective (first 200 characters) and Gemini usage (`tokensUsed`, `timeUsedSeconds`), then persist `goalNoteFor = goalUsageOffset.lastAccountedTurnId` (emitting a warning without failing the switch or open if injection fails). Because Codex does not store Gemini usage, this lets Claude and OpenAI see the paused goal state even though `get_goal` does not include Gemini usage. The note fires once per paused Gemini goal run (and again after a later `/goal resume` and pause), and `importableConversation` strips `developer` messages on re-import back into Gemini.

### 5.7 `/compact`, `thread/fork`, `thread/revert`, `thread/unsubscribe`, and shared detach
- **`thread/compact/start`:** Reject with `'Finish or interrupt the active Gemini turn first (press Esc)'` when `running.get(threadId)?.isGoal` is true in **both** direct mode and shared mode (prevents direct-mode `/compact` from hanging indefinitely and blocking the per-thread queue ahead of `/goal pause`).
- **`thread/fork`:**
  - Pass `Boolean(fork && params.deferGoalContinuation)` from `session/ledger-events.mjs:42` into `cutGeminiHistory`.
  - In `cutGeminiHistory` (`session/sync.mjs`): copy `goalUsageOffset` to the fork only when `deferGoalContinuation` is true (preserving `createdAt`); never copy `goalRun`; rebuild `goalDirty` segments via `exportConversation` -> drop `artifact` -> `importConversation` (falling back to `agyConversationId: undefined` on error).
  - If `deferGoalContinuation` is true and the fork opens with a Gemini choice while its copied Codex goal has `status === 'active'`, pause the fork's goal (`origin: 'automatic'`).
- **`thread/unsubscribe`:** Existing direct-mode abort+sync applies (leaves `goalDirty: true`, writes `paused` to Codex if transport is still open; on direct-mode socket `close()`, writes local `goalRun.pendingStatus` and reconciles on next `thread/resume`).
- **Shared-service subscriber detach (`syncDetachTimer` in `session/control.mjs`):**
  - Track `pendingAttaches` (incremented in `stageAttach` *only* when not returning early at `session/control.mjs:75`, decremented idempotently in its cleanup callback) and `detachTimers` in `session/control.mjs`.
  - Define one helper `syncDetachTimer(id)`:
    - Always clear any existing timer for `id` if `subscribers.get(id)?.size > 0`, `pendingAttaches.get(id) > 0`, or `!running.get(id)?.isGoal`.
    - Otherwise (0 subscribers, 0 pending attaches, active Gemini goal `active = running.get(id)`), schedule a **30-second reconnect grace timer** bound to `active.id` that re-checks `running.get(id)?.id === active.id && !(subscribers.get(id)?.size) && !pendingAttaches.get(id)` before calling `active.controller.abort()`.
  - Call `syncDetachTimer(id)` on `detach()`, inside `stageAttach`'s idempotent cleanup callback (covering `finishAttach(false)` when a resume fails), and right after `running.set(threadId, active)`. Clear any timer on `subscribe`, `stageAttach`, `turn/completed`, and `shared.close()`.

## 6. Prompt construction, live guardrails, checkpointing, and chunked sync

### 6.1 Prompt construction (`buildGoalPrompt`)
- Pass `acpPromptText` separately into `runGeminiTurn` (do not derive ACP text from `turn.items[0]` or run `mapMentions` over the objective, preserving `$var` and paths verbatim).
- Append the foreground note (`Run commands in the foreground and wait for them to finish. Background commands stop when this turn ends.`) after a blank line in `acpText` for both new and resumed goals, keeping `/goal ` as the first token and `displayText` unchanged:
  - New goal (`params.objective != null`): `acpText = '/goal ' + objective + '\n\nRun commands in the foreground and wait for them to finish. Background commands stop when this turn ends.'`, `displayText = '/goal ' + objective`.
  - Resumed goal (`params.objective == null`): `acpText = '/goal Continue working toward the active thread goal:\n\n' + objective + '\n\nRun commands in the foreground and wait for them to finish. Background commands stop when this turn ends.'`, `displayText = '/goal resume'`.

### 6.2 Live ACP guardrails inside `session/prompt`
Update `adapters/agy/acp-check.mjs:56` to attach `code: message.error.code` and `data: message.error.data` to thrown ACP errors. (`acpCheck` already returns the full `session/prompt` result including `usage`.)

On every `session/update` during a Gemini `/goal` turn, run pure `trackGoalUpdate(monitor, update)`:
1. **Track output onset:** Set `monitor.sawOutput = true` on the first `agent_message_chunk`, `agent_thought_chunk`, or `tool_call`. Ignore any `usage_update` arriving while `!monitor.sawOutput` (skips the replayed prior-context `usage_update` emitted after `session/load`).
2. **Per-chunk Verification Required guard (independent of `usage_update`):** On **every** `agent_message_chunk`, append text to `monitor.stepText` and immediately test `/^⚠\uFE0F?\s*Verification Required$/u` against both `chunk.trim()` and `monitor.stepText.trim()`. Return `cancelReason: 'verificationRequired'` immediately on iteration 1 so `agy`'s stop hook cannot loop and `events.mjs:14` still attaches the recovery hint.
3. **Zero-usage repeated-text breaker:** On non-empty trimmed `agent_message_chunk` updates with no intervening `usage_update` or completed tool, count consecutive identical trimmed chunks (`identicalZeroUsageChunks`); if `>= 3`, return `cancelReason: 'noProgress'`. Reset on any `usage_update` or completed tool.
4. **Pending-tool-aware no-progress circuit breaker:**
   - Maintain `pendingToolIds` (Set of in-flight `toolCallId`s), `sawCompletedTool`, and `deferredIdleCheck`:
     - On `tool_call` or `tool_call_update` with `status === 'completed'`: remove `toolCallId` from `pendingToolIds`, set `sawCompletedTool = true`, reset `idleSteps = 0`, clear `deferredIdleCheck = false`.
     - On `tool_call` or `tool_call_update` with `status === 'failed'`: remove `toolCallId` from `pendingToolIds`; if `pendingToolIds.size === 0 && deferredIdleCheck && !sawCompletedTool`, increment `idleSteps += 1`, clear `deferredIdleCheck = false`, and return `cancelReason: 'noProgress'` if `idleSteps >= 3`.
     - On `tool_call` with any non-terminal status: add `toolCallId` to `pendingToolIds`.
   - On each post-output `usage_update` with `used > 0`:
     - Check whether `monitor.stepText` (after stripping fenced/inline code) already contains `<!-- GOAL_COMPLETE -->` or `<!-- GOAL_CANCELLED -->`; if so, do **not** trigger `noProgress` (prevents aborting a completed 3-step audit turn right before `session/prompt` returns).
     - Else if `monitor.sawCompletedTool`, reset `idleSteps = 0`.
     - Else if `monitor.pendingToolIds.size > 0`, set `deferredIdleCheck = true` (do not abort a tool that is still running or awaiting user approval).
     - Else increment `idleSteps += 1`; if `idleSteps >= 3`, return `cancelReason: 'noProgress'`.
     - Reset `monitor.sawCompletedTool = false`, `monitor.stepText = ''`, `monitor.identicalZeroUsageChunks = 0`.
5. **Live `tokenBudget` enforcement:** On each post-output `usage_update` with `used > 0`, add `used` to `monitor.liveTokens`. If `monitor.tokenBudget != null && (monitor.baseTokensUsed + monitor.liveTokens) >= monitor.tokenBudget`, return `cancelReason: 'budgetLimited'`.
6. On any non-null `cancelReason`, the shell records `cancelReason` and aborts `controller` (`session/cancel`).
7. **Idle check-in and idle timeout (both ordinary and `/goal` turns):** During each `session/prompt` iteration, the bridge tracks `lastContentAt` on content updates only (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, and permission requests; metadata updates such as `usage_update`, `session_info_update`, `available_commands_update`, and `config_option_update` do not reset it). Every 5 s (or `idleMs / 2` when shorter), when the iteration has received a `session/update` (or a check-in has already been sent, or nothing has arrived for `2x CODEX_GEMINI_IDLE_MS` so a fully silent prompt cannot hang forever), no foreground tool is in flight (including when `agy` keeps a backgrounded `run_command` `in_progress` after a subsequent model chunk), no permission prompt is open, no steer is queued (a queued steer at `>= 2x CODEX_GEMINI_IDLE_MS` cancels the silent prompt instead), outer `signal` is not aborted, and `now - lastContentAt` reaches the idle threshold (`CODEX_GEMINI_IDLE_MS` when set; otherwise `180000` ms after a backgrounded `run_command` and `600000` ms for ordinary silent generation):
   - **First idle in the turn:** emits `warning` (`Gemini produced no output for <n>s. It may be waiting on a background command. Sending it a check-in prompt.`) and queues one internal `[bridge]` steer through `steer.queue`, reusing the in-process steer loop.
   - **Second idle in the same turn:** emits `warning` (`Gemini is still idle after a check-in. Ending the turn.`), closes `steer`, records `cancelReason = 'idleTimeout'`, aborts the prompt with `promptController` (`session/cancel`), completes an ordinary turn as `completed`, and passes `cancelReason: 'idleTimeout'` to `classifyGoalEnd` for a `/goal` turn (`paused`, `dirtySegment: true`, with the `/goal resume` warning). Outer `signal` (Esc) always wins and stays `interrupted`.

### 6.3 Long-turn checkpoint throttling and chunked sync
- **Checkpoint throttling:** For `isGoal: true` turns, call `checkpoint()` (persisting both `terminal` with `goalDirty: true` and `goalRun.liveTokens`) on the first checkpoint, on every post-output `usage_update`, and on `item/completed` events throttled to at most once every 5 seconds -- never on every streamed `agent_message_chunk` delta.
- **Chunked `thread/inject_items` (`planInjectBatches`):**
  - Split exported `agy` entries into contiguous batches bounded by `maxItems` (e.g. 200 projected items) and `maxBytes` (e.g. 2 MB serialized JSON).
  - Precompute the set of `callId`s that actually have a `tool_result` at a later step index in the export. Cut batches **only at step boundaries where no answered `callId` is open across the boundary** (so `toInjectItems` never fabricates an `unknownOutcome` or throws `Unpaired Gemini tool result` on the next batch, while unanswered interrupted `tool_call`s do not block splitting). Allow a single oversized item or call+result pair to form its own batch.
  - Record an explicit `final: boolean` flag on `pendingSync`. Intermediate batches (`final: false`) advance `syncedStepCount` without attaching `display` or deleting `terminal`. Only the final batch (`final: true`) attaches `display` and deletes `terminal` in `finish()` (gating `delete state.terminal` on `pending.final === true` rather than `Boolean(pending.display)` so callers without a display object still clear `terminal`).
  - Carry the turn's injected anchor keys across batches so a multi-batch crash recovery where only a refused assistant message remains in the tail never constructs an empty `display.refusal.anchor: []`.

### 6.4 End-of-turn classification and finalization (`classifyGoalEnd`)
`runGeminiTurn` returns structured outcome data (`{ turn, stopReason, usage, liveTokens, cancelReason, error, syncFailed }`, preserving `error.code`/`error.data` and `usage`), and finalization executes inside `active.done` using `ctx.call` (`writer?.call ?? call`) **before** `writer?.close()` so finalization succeeds even if the initiating shared-service client disconnected.

| Condition | Codex status | Clear segment `goalDirty`? |
| --- | --- | --- |
| `cancelReason === 'budgetLimited'` or (`tokenBudget != null && baseTokensUsed + turnTokens >= tokenBudget`) | `budgetLimited` | `false` (stays dirty) |
| ACP error matching `STOP_REASON_QUOTA_EXHAUSTED` / quota exhaustion | `usageLimited` | `false` (stays dirty) |
| `cancelReason === 'userInterrupt'` (user Esc via `turn/interrupt`, no error) | `paused` (+ warning with cumulative usage and `/goal resume` hint) | `false` (stays dirty) |
| `/goal pause`, `thread/unsubscribe`, detach timeout, or `cancelReason` (`verificationRequired` / `noProgress` / `idleTimeout`) | `paused` (+ warning on guardrail/idle stop; none on `/goal pause` or `unsubscribe`) | `false` (stays dirty) |
| Any other turn error (`agy` exit, import cancelled/failed) | `paused` | `false` (stays dirty) |
| `stopReason === 'end_turn'` and final turn item is `agentMessage` containing `<!-- GOAL_COMPLETE -->` (outside fenced/inline code) | `complete` | `true` (clean) |
| `stopReason === 'end_turn'` and final turn item is `agentMessage` containing `<!-- GOAL_CANCELLED -->` (outside fenced/inline code) | `paused` | `true` (clean) |
| `stopReason === 'end_turn'` with neither marker (e.g. final item is a tool call or ambiguous exit) | `paused` (fail-closed) | `false` (stays dirty) |

Finalization order:
1. If `syncGeminiTurn` succeeded (`!syncFailed`):
   - Atomically persist `goalRun.pendingStatus = status`, update `goalUsageOffset` (guarded by `lastAccountedTurnId = turn.id`, adding `usage?.totalTokens ?? liveTokens` and `Math.round(turn.durationMs / 1000)`), and clear `segment.goalDirty` iff `!dirtySegment` (otherwise `goalDirty: true` remains on the segment).
   - Call `ctx.call('thread/goal/set', { threadId, status, origin: 'automatic' })` on Codex (note: `projectGoal` ignores `goalRun` because `pendingStatus != null` and `lastAccountedTurnId === goalRun.turnId`, so the resulting Codex notification carries the true terminal status and exact single-counted usage).
   - Atomically clear `goalRun`.
   - Emit `thread/goal/updated { threadId, turnId: null, goal: projected }` and `turn/completed`.
2. If `syncGeminiTurn` failed (`syncFailed`, so `pendingSync` still exists):
   - Persist `goalRun.pendingStatus = status` (preserving true `complete`/`budgetLimited`/`usageLimited`/`paused`) and `goalRun.liveTokens = usage?.totalTokens ?? liveTokens` locally (`segment.goalDirty` is already `true` via checkpoint) without calling Codex `thread/goal/set`.
   - Emit a local `thread/goal/updated { threadId, turnId: null, goal: { ...codexGoal, status: 'paused', ... } }` so the TUI banner does not remain stuck on `'active'`, followed by `turn/completed` with the sync error.

## 7. Architecture doc updates

Update `docs/architecture.md` alongside implementation:
- **Section 3.1 (store table):** document `goalRun`, `goalUsageOffset`, and `goalDirty` in `threads/<threadId>.json`.
- **Section 3.5 (compaction):** document rejecting direct-mode `/compact` during an active Gemini goal turn.
- **Section 3.6 (interrupt):** document Esc pausing a Gemini `/goal` turn and leaving `goalDirty: true` on the segment.
- **Section 3.11 (method table):** move `thread/goal/get`, `thread/goal/set`, and `thread/goal/clear` out of pass-through and document their Gemini handling.

## 8. Testing plan

1. **Pure core tests (`gemini-goal.test.mjs`, no mocks):**
   - `buildGoalPrompt`: new vs resume text, `$var` and multi-line objective preserved verbatim.
   - `trackGoalUpdate`: ignores pre-output `usage_update` on resumed turns; sums post-output `usage_update.used` against `baseTokensUsed + liveTokens >= tokenBudget`; detects Verification Required on chunk 1 (`chunk.trim()` and `stepText.trim()`) without `usage_update`; triggers `noProgress` on 3 identical zero-usage chunks; tracks `pendingToolIds` so `usage_update` before tool completion/approval does not prematurely abort; skips `noProgress` when `stepText` already has `<!-- GOAL_COMPLETE -->` / `<!-- GOAL_CANCELLED -->`; counts `status: 'completed'` on both `tool_call` and `tool_call_update` while ignoring denied/failed calls.
   - `classifyGoalEnd`: `<!-- GOAL_COMPLETE -->` and `<!-- GOAL_CANCELLED -->` inline or standalone, ignored in fenced/inline code, ignored when final item is `dynamicToolCall`, cumulative budget check (`base + turn >= budget`), quota error -> `usageLimited`, sets `dirtySegment` accurately.
   - `projectGoal` and `accountUsageOffset`: ignores `goalRun` when `pendingStatus != null`, `lastAccountedTurnId === goalRun.turnId`, or `codexCreatedAt` mismatches; keeps `updatedAt` in Unix seconds; ignores `usageOffset` on `createdAt` mismatch; idempotent on repeated `lastAccountedTurnId`.
   - `planInjectBatches`: never splits between a `tool_call` and a later `tool_result` in the export, allows splits after unanswered interrupted `tool_call`s, allows a single oversized item/pair as its own batch.
2. **Router, sync, and shim tests (`shim.test.mjs`, `sync.test.mjs`, `agy-store.test.mjs`):**
   - `import.mjs` / `guard.mjs`: failed `run_command` replay includes `text` and passes `checkReplay`; `export.mjs` defaults empty `argumentsJson` to `'{}'`; `verifyInstallation` buffers/waits for `available_commands_update`, validates `typeof verdict.supportsGoal === 'boolean'`, and returns `supportsGoal` on fresh and cached paths.
   - `/goal` activation runs pre-flight (`supportsGoal`, `selectModel`, permissions, `openWriter`) before Codex writes, sets shared `activatingGoals` + `goalRun` before `thread/goal/set(..., 'paused', origin: 'automatic')`, names fresh threads from `objective`, replies `{ goal }`, emits `turnId: null` on `thread/goal/updated`, and never writes `origin: 'user'` rollout messages.
   - `/goal edit` ("Leave paused", `status == null` on existing paused goal) does not activate a Gemini goal turn and forwards with `origin: 'automatic'`; live `/goal pause` applies accompanying `objective`/`tokenBudget` edits after `active.done`.
   - `goalDirty` is set on checkpoint by default (and preserved on `if (!items.length)` syncs), cleared only on clean marker exit, triggers direct `exportConversation` -> drop `artifact` -> `importConversation` rebuild on Gemini-only threads (including across `cwd` changes and `thread/fork`).
   - Switching Claude -> Gemini is rejected while a native goal turn is `inProgress`; cold `thread/resume` with an `active` Codex goal keeps the native model with a warning even when `gemini-default.json` injects `-m gemini/*`; `thread/fork({ deferGoalContinuation: true })` pauses an `active` fork goal when opened on Gemini; switching Gemini -> Claude runs `recover` + `reconcileGoalRun` and clears only `selection`.
   - `thread/resume` buffers `thread/goal/updated` and `thread/settings/updated` until after `send({ id, result })` and re-projects after `reconcileGoalRun`.
   - Stale `goalRun` reconciliation uses `running.get(threadId)?.id !== state.goalRun.turnId && !activatingGoals.has(threadId)` after `own()`, calls `thread/goal/get` before `classifyGoalEnd` (`createdAt` + `status === 'paused'` guard, `display == null` fallback, display `durationMs`), runs in `start()` and on `thread/resume` even without `pendingSync`/`terminal`, and skips Codex writes if `pendingSync` exists.
   - Finalization uses `ctx.call` (`writer?.call ?? call`) before `writer?.close()` so it succeeds after initiating client disconnect, preserves true `pendingStatus` + `liveTokens` on sync failure, and emits a local `paused` notification on sync failure.
   - `syncDetachTimer` handles `detach()`, failed `stageAttach` (`finishAttach(false)`), `stageAttach` early return, and `turnId` match before aborting; direct-mode `/compact` is rejected during an active Gemini goal.
   - Chunked `thread/inject_items` gates `delete state.terminal` on explicit `pending.final === true`, preserves non-empty `refusal.anchor`, and recovers cleanly across mid-batch crashes.
3. **Live integration test (`CODEX_AGY_INTEGRATION=1`):**
   - Multi-step `/goal` through real `codex app-server` + `agy` 1.5.27:
     1. Complete a 2-step goal on a **Gemini-only thread (zero native turns)** via `<!-- GOAL_COMPLETE -->` and verify `thread/goal/get` reports `status: 'complete'` with accurate `tokensUsed` and zero Codex tool runs.
     2. Interrupt a `/goal` (including a failed/interrupted `run_command` step) via `turn/interrupt` on a Gemini-only thread, then send a plain Gemini prompt and verify `goalDirty` rebuilds cleanly through `importConversation` (passing `checkReplay`) and completes in one step without `goal_stop_hook` hijacking it.
     3. Verify `verifyInstallation()` captures `supportsGoal: true` on both fresh and cached reads.
