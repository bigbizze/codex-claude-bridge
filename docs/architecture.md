# codex-claude-bridge architecture

Status: proposal. This document defines the target design for adding Gemini
(through `agy`) next to OpenAI and Claude in one stock Codex TUI. Facts marked
**SPIKE** come from the app-server spike (Codex 0.173.0, 2026-12-03,
`~/tmp/appserver-spike`). The spike used OpenAI models through a logging proxy
between the stock TUI and a real `codex app-server`.

The code stays in JavaScript (Node ES modules). Pi stays the Claude path.

## 1. Terms

| Term | Meaning |
| --- | --- |
| TUI | The stock `codex` client. The bridge does not modify it. |
| Shim | The bridge session server. The TUI connects to it with `codex --remote`. |
| Adapter | A module of pure functions for one backend kind (section 2.2). The shell owns the backend process and transport. |
| Backend A | A real `codex app-server`, driven by the Codex adapter over app-server JSON-RPC. Codex runs the agent loop and tools. Model requests go to the model proxy. |
| Backend B | `agy acp`, driven by the agy adapter over ACP JSON-RPC. `agy` runs the agent loop and tools for Gemini. |
| Model proxy | `bridge.mjs` inside Pi. It sends each Responses request to OpenAI, or to Claude through Pi. It is a private dependency of Backend A, not part of the adapter interface. |
| Canonical history | The provider-neutral format in `history.mjs` (see `HISTORY.md`). |
| Version guard | The checks that allow or refuse an import into `agy` for the installed `agy` version. |
| Segment | A run of consecutive turns in one thread that one backend kind executed. |
| Ledger | A bridge file for each thread that records the provider and model of each model-written item, by item key (3.10). |
| Origin boundary | An entry in the canonical history that gives the provider and model of the entries after it. No provider gets it. |

## 2. Topology

```text
                     stock codex TUI
                           |  app-server JSON-RPC over WebSocket
                           |  (codex --remote unix://<runtime>/rpc)
                           v
 +----------------------------------------------------------------+
 |  Shim (session/)                                               |
 |  - thread registry: bridge thread ID -> segments               |
 |  - router: model on turn/start -> adapter                      |
 |  - canonical history (history.mjs): import/export target       |
 |  - origin ledger (provider and model of each item, 3.10)       |
 |                                                                |
 |  +--------------------------+   +---------------------------+  |
 |  | Codex adapter            |   | agy adapter               |  |
 |  | (adapters/codex/)        |   | (adapters/agy/)           |  |
 |  | - import: inject_items   |   | - import: store writer +  |  |
 |  | - export: thread items   |   |   version guard + replay  |  |
 |  | - events: pass through   |   | - export: steps reader    |  |
 |  |                          |   | - events: ACP -> app-srv  |  |
 |  +------------+-------------+   +-------------+-------------+  |
 +---------------|-------------------------------|----------------+
                 | app-server JSON-RPC (stdio)   | ACP JSON-RPC (stdio)
                 v                               v
 +-------------------------------+   +-------------------------------+
 | Backend A: codex app-server   |   | Backend B: agy acp            |
 | - Codex agent loop, tools     |   | (unmodified)                  |
 | - rollout files               |   | - agy agent loop, tools       |
 |   (~/.codex/sessions)         |   | - calls Google itself         |
 |                               |   | - ~/.gemini/antigravity-cli/  |
 |   +-----------------------+   |   |   conversations/*.db          |
 |   | Responses API         |   |   |   (agy adapter reads/writes   |
 |   | (loopback HTTP,       |   |   |   only per section 4)         |
 |   | internal to Backend A)|   |   +-------------------------------+
 |   v                       |   |
 | Model proxy (Pi process)  |   |
 | bridge.mjs + extension.ts |   |
 | - openai/*    -> OpenAI   |   |
 | - anthropic/* -> Claude   |   |
 | backend.mjs (/status)     |   |
 +-------------------------------+
```

### 2.1 Code style: functional core, imperative shell

This rule applies to all bridge code: the shim, the adapters, the agy store
code and the model proxy. It is a practical rule, not a full effect system.

- **Core: pure functions for all logic.** All decisions and all translation
  are pure functions over plain data. Examples: ACP update -> app-server
  notification, agy steps <-> canonical history, canonical -> Responses or
  Anthropic, model -> backend kind, guard facts -> verdict. A core function
  does no I/O, reads no clock, makes no random IDs and does not change its
  arguments. The caller passes IDs, times and file contents in.
- **Pipelines.** Multi-stage transforms are compositions of small functions,
  for example `rows -> decodeSteps -> toCanonical` and
  `canonical -> toSteps -> encodeSteps -> rows`.
- **Shell: plain async procedures.** The shell does I/O and calls core
  functions for each decision and transform. Sequential work is one readable
  async function, for example `switchToGemini`: run the guard, write the DB,
  `session/load`, check the replay, prompt. `await call(method, params)` is
  fine for request/response. Streams in the model proxy use ordinary stream
  code with pure chunk transforms. The shell holds no domain logic: if a
  branch decides something, move it into a core function.
- **No classes, no hidden mutable state.** Modules export functions. Do not
  pass stateful objects with methods between modules. Data is plain objects,
  arrays and strings; protobuf messages are converted at the edge. Resources
  (processes, sockets, SQLite connections) are created and used in the shell,
  and are passed to shell functions as plain arguments.
- **One explicit session state value.** The thread and segment map (section
  3.1) is one value. The shell holds it and replaces it with the result of
  pure update functions, for example `startSegment(state, ...)`,
  `endTurn(state, ...)`. It is not spread over modules or closures. A
  connection-local detail such as a JSON-RPC request ID counter may stay
  local to the transport function that owns it.
- **Pass-through bypasses the core.** Codex messages that the shim does not
  change go straight between the TUI and Backend A.
- **Tests** target core functions with recorded data (for example spike
  captures) and compare returned data. No mocks. Shell code is covered by the
  real integration checks only (guard probe, replay check).

### 2.2 Adapters

An adapter is a module of functions for one backend kind. Its logic is pure
(message builders, event mapping, history conversion). Its transport code is
shell code: it starts the backend process and sends and receives messages.
It has no class and keeps no state of its own; the session state value holds
the segment data.

| Function | Kind | Meaning |
| --- | --- | --- |
| `kind` | constant | `'codex'` or `'agy'`. |
| `models(facts)` | core | Entries that this adapter adds to `model/list`. |
| `mapEvent(segment, message, { ids, now }) -> { segment, out }` | core | One backend message -> new segment value and TUI messages (notifications, approval requests). The shell passes new IDs and the time in. |
| `mapReply(segment, reply) -> { segment, out }` | core | A TUI answer (for example an approval) -> new segment value and backend messages. |
| `toBackendHistory(canonical, facts)` | core | Codex: `thread/inject_items` items (filter, then `toOpenAI`). agy: step rows. |
| `fromBackendHistory(input, { since }) -> canonical` | core | Rollout records or step rows -> new entries in canonical form. |
| `start(env)`, `runTurn(conn, segment, params)`, `interrupt(conn)` | shell | Async procedures that do the I/O and call the core functions. |
| `importHistory(conn, canonical) -> { segmentId, stepCount }` | shell | Codex: inject with the sync journal (3.3). agy: guard, write, load and replay check (section 4). |
| `exportHistory(conn, segment) -> canonical` | shell | Read the new entries of a segment. agy: read the steps after the prompt ends (4.2). Codex: read the active history (3.5). |

`segment` is plain data for one segment of one thread, for example
`{ kind, agyConversationId, firstTurn, activeTurn }`.

The router (`route(state, turnStart) -> kind`, core) selects the adapter from
`model` on `turn/start` (section 3.2).

The Responses API is not part of this interface. Only Backend A uses it,
between `codex app-server` and the model proxy. The shim never sees those
requests. `openai/*` and `anthropic/*` are routes in the model proxy, not
adapters, because both use the Codex agent loop and Codex tools.

Rule for new providers:

- A provider that only supplies a model: add a route in the model proxy.
  Codex runs the loop.
- A provider that must run its own loop (ToS or design): add an adapter with
  its own transport. Example: another ACP agent.

Processes for one launch:

1. `launch.mjs` (bridge main process): runs the shim and both adapters, including the agy store code and
   the version guard.
2. `pi --mode rpc -e extension.ts`: runs the model proxy and the `/status` backend.
3. `codex app-server --stdio`: Backend A, configured with the `pi_claude` provider
   and the merged catalog, as the TUI is configured today.
4. `agy acp`: Backend B. It starts when the first Gemini turn runs.
5. `codex --remote unix://...`: the TUI.

All sockets are loopback or private Unix sockets in a `0700` runtime directory.

**Shared service leases.** With the shared service (`launch.mjs --serve <path>`),
the `codex` launcher (`bin/codex.mjs`) asks for a lease on `<path>:/launch`. It
sends a random 11-character lease ID and its permission policy. The service
binds a private socket for the TUI at `<dirname(path)>/<lease ID>` and keeps it
while the lease connection is open. The path depends only on the lease ID, so
it stays the same across a service restart when systemd keeps the runtime
directory (`RuntimeDirectoryPreserve=restart`). When the lease connection
drops, the launcher asks again with the same ID every second until the service
accepts it or Codex exits. It keeps a renewed lease only when the service
returns the same path. The TUI reconnects to that path by itself. A new lease
with the ID of an open lease replaces it.

At start, the service takes a lock on its socket directory. It opens
`service.lock` in that directory with `node:sqlite` and holds an exclusive
SQLite lock (`locking_mode=EXCLUSIVE`) while it runs. SQLite uses POSIX
`fcntl` locks, which work the same way on Linux and macOS. A second service on
the same directory stops with an error. The kernel releases the lock when the
process dies, so a killed service leaves no lock behind. The lock file is in
the private directory, so another user cannot take it. Under the lock, the
service removes a socket file that nothing listens on, which a killed service
leaves. It refuses a path that is not a socket or that a live process listens
on. A lease that fails to bind is refused, and the service keeps running.

**Platform differences.** `session/platform.mjs` is the only module that reads
`process.platform`. It supports Linux and macOS and gives the values that
differ: the Unix socket path limit (107 bytes on Linux, 103 on macOS) and the
default runtime directory (`XDG_RUNTIME_DIR` when set, otherwise
`tmpdir()/codex-<uid>` on Linux and `~/Library/Caches` on macOS).
Other modules use these values and do not check the OS. Code that works the
same way on both systems has no entry there.

### 2.3 When the shim runs

Without the shim, the TUI starts its own app-server and the bridge sees only
the Responses requests. That is the current behavior. With the shim, each
message between the TUI and Backend A goes through bridge code, also in a
session that uses only OpenAI and Claude. So the shim runs only when Gemini
can be used.

At launch, the shell collects facts and the core function
`geminiAvailable(facts) -> { ok, reason }` decides:

| Fact | Check |
| --- | --- |
| `agy` binary | Found on `PATH`. |
| ACP | `agy acp` answers `initialize` within a timeout. |
| Launch mode | An interactive TUI session. Not `--check`, `--help`, `--version` or `exec`. |

- **Not available:** `launch.mjs` starts `codex` directly, as today. No shim,
  no `gemini/*` models. With `CODEX_PI_DEBUG`, it prints the reason.
- **Available:** `launch.mjs` starts Backend A and the shim, and runs the TUI
  with `--remote`. The shim adds the `gemini/*` models.
- The launcher checks the installed store adapter before exposing the models. Even an empty Gemini session needs a supported export to sync its turns back to Codex.
- The launch does not check that the account can use a model. The bridge must
  not read the credentials, so that shows on the first Gemini turn (3.8).
- With the shim, Backend A gets the same configuration that `codex` gets
  today: the provider entries, `model_catalog_json`, `chatgpt_base_url`, the
  bridge token and `CODEX_CA_CERTIFICATE`. Step 1 in section 7 confirms the
  model picker, `/status` and both providers through the shim.
  **SPIKE (shim spike):** a plain `codex app-server` without this
  configuration fails the first Claude turn with "provider `pi_claude` not
  found".
- In the user's shell, `codex` is an alias for `launch.mjs`. The shell part
  must start the real binary (`command codex` or an absolute path), not the
  alias.

For interactive sessions, Gemini discovery is on by default. Set
`CODEX_BRIDGE_GEMINI=0` for a direct launch.

## 3. Semantics

### 3.1 Ownership and source of truth

The bridge thread ID that the TUI sees is the Backend A thread ID. Every bridge
thread has a Backend A thread, also when it ran only Gemini turns. Thus names,
the session picker and `thread/list` use Codex storage.

Four stores hold thread data. Each one has one owner:

| Data | Store | Owner |
| --- | --- | --- |
| Model context for Backend A turns, including the projected Gemini turns (3.3) | Backend A rollout | Codex |
| Full Gemini segment: steps, tool output, `agy` metadata | `agy` conversation database | `agy` |
| Segment map, sync journal, display record of Gemini turns, active Gemini goal run (`goalRun`) and goal usage offset (`goalUsageOffset`) | `$XDG_STATE_HOME/codex-claude-bridge/threads/<threadId>.json` | bridge |
| Origin of each model-written item (provider, model, turn, refusal marker). No content. | `$XDG_STATE_HOME/codex-claude-bridge/threads/<threadId>.ledger.jsonl` (3.10) | bridge |
| Original refusal content | Private files under `threads/refusals/`, keyed by source thread, item ID and semantic key (3.10) | bridge |

The rollout alone cannot restore what the user saw. **SPIKE S5** shows that
injected items are raw `response_item` records. They have no turn boundary, no
turn status and no item IDs that the TUI uses. Thus the bridge keeps its own
record.

Segment record, one for each Gemini segment:

| Field | Meaning |
| --- | --- |
| `agyConversationId` | The `agy` conversation of this segment. |
| `afterCodexTurnId` | The last Backend A turn before the segment. It gives the position among the Backend A turns. |
| `importedStepCount` | Number of steps written. This is the zero-based index of the first new step. |
| `syncedStepCount` | Zero-based index of the next agy step to export. Initially equals `importedStepCount`. |
| `pendingSync` | Journal entry for a sync that started and is not confirmed (3.3). |
| `codexRevision` | Identity of the Backend A history that the import used: the last Backend A turn ID and the chain value of the last ledger record (3.10). The segment can be reused only if this still matches. |
| `goalDirty` | Set while a Gemini `/goal` turn is in flight or after an unclean exit (Esc, error, budget/quota/guardrail stop) so the next turn rebuilds the conversation without `agy`'s persistent `GoalState`. Cleared only on a clean `<!-- GOAL_COMPLETE -->` or `<!-- GOAL_CANCELLED -->` exit. |

Display record, one for each Gemini turn: a stable turn ID, stable item IDs,
start and end time, final status (`completed`, `interrupted`, `failed`), model,
warnings, and the app-server items as the TUI got them. Tool output above a size
limit is cut, with a note. The stored IDs are used again on each read, so a
resume shows the same turns with the same IDs.

Rules:

- State file writes are atomic (temp file, then rename) with mode `0600`.
- One bridge process owns a thread at a time (a lock file next to the state
  file). A second launcher on the same thread fails with a clear message.
- The shim runs the state changes of one thread one at a time. A procedure
  never writes a state value that it read before an `await` in which another
  procedure could change the thread.
- The bridge does not store a copy of the canonical history. It computes it
  from the rollout or from the `agy` database. The bridge record holds only the
  data that neither store has. The ledger holds hashes and origins, not
  content.

### 3.2 `/model` and turn routing

The router is the core function `route(state, turnStart) -> kind`. It uses the
effective model of the turn:

1. `collaborationMode.settings.model` on the `turn/start`, if present.
2. `model` on the `turn/start`, if present.
3. The model that the shim holds for the thread: the last accepted
   `thread/settings/update`, or the model from `thread/start` / `thread/resume`.

If no model results, the shim rejects the turn before it sends anything.

| Effective model | Backend kind |
| --- | --- |
| `anthropic/*` | A |
| `openai/*` | A |
| a name with no prefix (older sessions, helper threads) | A, as today |
| `gemini/*` | B |

**SPIKE S2 (corrected):** user turns from the TUI have `model`, `effort` and
`collaborationMode.settings.model`. But the TUI also starts a temporary helper
thread for the thread title (`ephemeral: true`, `threadSource: "thread_title"`).
Its `turn/start` has `model: null` and `collaborationMode: null`
(`~/tmp/appserver-spike/log.jsonl`, lines 66 and 69). So the router cannot use
the `turn/start` params only.

Helper threads (ephemeral, or a `threadSource` that is not `user`) always go to
Backend A with no change. They are not in the thread registry and never use
`agy`. Route on `ephemeral` and `threadSource` only. **SPIKE:** the title
helper has `source: "vscode"` and `threadSource: "thread_title"`, so `source`
does not identify a helper thread.

**SPIKE Q2 (answered, Codex 0.173.0, `~/tmp/shim-spike/runs/q2`):** `/model`
sends requests at selection time. There are two paths:

- "Use for this session" (`s`): one `thread/settings/update` with `model`,
  `effort`, `serviceTier` and `collaborationMode.settings`.
- Set as default (Enter): two `thread/settings/update` requests. The second has
  `model: null` and the new `effort`. Then `config/batchWrite` writes the model
  to `~/.codex/config.toml`.

Consequences for the shim:

- A `thread/settings/update` with `model: null` keeps the held selection. Only
  `effort` changes.
- A `config/batchWrite` that sets a `gemini/*` model must not reach Backend A.
  If it did, the next plain `codex` start (no shim) would get a model that its
  catalog does not have. The shim stores the default in its own state file and
  answers the TUI itself. Other `config/batchWrite` calls pass through.

**A Gemini selection is not sent to Backend A.** Backend A has no `gemini/*`
model in its catalog. If it got that selection, it would record the model in
the rollout, and later operations that Backend A starts itself (compaction
before a turn, `/compact`, `/review`) would send `gemini/*` to the model proxy,
which has no such model. Thus:

- On `thread/settings/update` (or `thread/start`) with a `gemini/*` model, the
  shim stores the selection in the session state and the state file, and
  answers the TUI itself with `{}` and a `thread/settings/updated`
  notification. Backend A keeps its last non-Gemini model.
  **SPIKE Q10 (answered, `~/tmp/shim-spike/runs/q10`):** a fake `gemini/*`
  entry in `model/list` showed in the picker. The TUI accepted the shim's `{}`
  result and notification. Backend A never saw `gemini/*`. The next
  `turn/start` carried the Gemini model, and a switch back to a Backend A
  model worked.
- **`turn/start` must always return a turn.** In Q10, when the shim answered
  `turn/start` with an error, the TUI showed "Submission could not be
  confirmed" and kept the prompt in its queue. So the shim always returns a
  turn, and reports a failure as a failed turn (`turn/completed` with an
  error), never as a JSON-RPC error. This applies to all paths in 3.8.
- On a selection of a Backend A model, the shim forwards the request and
  removes the held Gemini selection.
- The shim does no import or sync at selection time. It does that work at the
  next `turn/start`, so a user who opens `/model` and goes back causes no work.

| Change | Behavior |
| --- | --- |
| A to A (OpenAI and Claude) | No change from today. The shim sends the turn to Backend A. The model proxy routes the request. |
| B to B | Same `agy` conversation. The shim maps model and effort to an ACP model ID and calls `session/set_model` when either changed, before `session/prompt`. |
| A to B | Read the active Backend A history (3.5), import it (4.1), `session/load`, check the replay, then send the prompt. If the import is not possible, do not send the prompt: see 3.8. |
| B to A | Finish the sync of the segment first (3.3). Then send the turn to Backend A with the new model. |
| B to A to B | Reuse the earlier `agy` conversation only if no Backend A history was added (`codexRevision` matches and `syncedStepCount` equals the step count in the database). If not, import a new conversation. |

In Q13, `agy acp` 1.5.23 returned both model families (`configOptions`) and
exact model IDs (`models.availableModels`) in `session/new`. Build the picker
from the advertised Gemini 4 families and offer the efforts with matching
IDs. Neon and Hydrogen advertised low, medium, high and xhigh. Carbon
advertised low, medium and high. If the held effort exceeds the family's
maximum, select and show its highest advertised effort. The same list also
contained Claude and orchestrator entries, outside the Gemini 4 picker.

An unknown ID returned JSON-RPC error `-32602`. If selection fails, fail the
turn before sending its prompt. A successful selection alone does not establish
entitlement. A Carbon Low prompt completed on the account tested in Q13.

### 3.3 Syncing Gemini turns into Backend A

When a Gemini turn ends, the shim exports the new `agy` steps to canonical
history (4.2), projects them to Responses items (rules below), and appends them
to the Backend A thread with `thread/inject_items`.

**SPIKE S3:** `thread/inject_items` appends to an existing idle thread that
already has turns. The test injected a user message, a `function_call`, its
`function_call_output`, and an assistant message. The next turn used all of
them, also a value that was only in the tool result. The items are saved in the
rollout, and the model still used them after `codex resume`.

**SPIKE S4:** only the client connection that owns the thread can inject. A
second app-server client got `already has an active writer`. The shim owns the
Backend A connection, so it sends the inject on that connection.

**SPIKE S5:** the TUI does not show injected items, neither at once nor after a
resume. They are model history only.

**Sync must happen exactly once.** `thread/inject_items` appends an array and
returns an empty result. If the reply is lost, a second call adds the items a
second time. The procedure:

1. Wait for the terminal result of `session/prompt` (also after a cancel). Do
   not export before it.
2. Export steps starting at `syncedStepCount`, inclusive, and build the Responses items.
   An untouched Codex thread has no rollout and cannot be resumed after a crash.
   For that case, `prepareSyncThread` asks Codex to name the thread after the first prompt,
   which creates its rollout. The live dispatcher calls this before the
   first ACP prompt. The sync also checks before it journals the append.
3. Atomically save `pendingSync` in the private thread state file. It contains the step range,
   projected items, ordered hashes, and the byte offset and hash of the rollout before
   the append. The items are temporary. Keeping them allows recovery even if agy updates.
   Append the origin records for the batch. Each record has a batch ID and index.
4. Call `thread/inject_items`.
5. On success, verify the persisted batch, set `syncedStepCount`, remove `pendingSync`, write the state
   file, and only then send `turn/completed` to the TUI.

Recovery (on the next start, on resume, and before any Backend A turn): if
`pendingSync` exists, read the rollout records after the last confirmed sync
and look for the key sequence of the batch. If it is there, confirm the sync. If it is not there, inject it again. Never send the ACP prompt
again: `agy` already ran its tools. A partial batch, changed prefix or conflicting
append blocks the thread. An absent batch can be retried only after another
connection owns the thread. Recovery hashes the user text, tool arguments and
results too. The narrower origin keys in 3.10 serve a different purpose.
While a `pendingSync` cannot be resolved, the
shim refuses turns for that thread with a clear error.

Projection rules for the sync (`adapters/codex`, core). `history.mjs` keeps its
current behavior: `toOpenAI` rejects foreign `artifact` entries on purpose, and
it shows foreign reasoning summaries as historical text. So the Codex adapter
filters before it projects.

Gemini turns take text, skills and images. The shim saves an inline image from
`turn/start` as a private file named by its content hash under the state
directory, and the user item refers to it as a `localImage`. The display record
and its checkpoints then hold only a path, so a checkpoint on each streamed
chunk stays small. The ACP prompt sends the image bytes to `agy`, which stores
them in its conversation. Export reads the bytes back from `agy`, so the other
models see the image after sync. The image type comes from the file's magic
bytes. A wrong extension cannot give a type that another provider refuses.

Codex skills reach `agy` as `agy` skills. On each turn the shim reads
`skills/list` and copies each enabled user or repository skill into a folder
under the state directory, named by the hash of its content. `agy` loads that
folder with `--add-dir`, which is a supported `agy` customization path. The copy
uses the `agy` name, where each `:` becomes `-`. Its front matter keeps only
`name` and `description`, and `$name` mentions of known skills become `/name`.
`agy` ignores symbolic links in that folder, so the files are real copies. A
skill whose `agy` name `agy` already finds by itself, in the workspace
`.agents/skills` folders, `~/.agents/skills`, `~/.gemini/skills`,
`~/.gemini/config/skills` or `~/.gemini/antigravity-cli/skills`, is
not copied, and a mention of it goes to that existing skill. Built-in names are
not checked. `agy` mounts only some built-in skills, and a copied skill has a
higher priority. Copies keep the executable bit, and broken links and special
files are left out. A skill item in
the prompt becomes the `/name` text for copied and existing skills. Codex system
and plugin skills use Codex tools that `agy` does not have, so they are not
copied and a skill item for one is left out of the prompt. `agy` has its own
built-in skills for the same kind of work. A prompt with only such a skill is
refused with an error. A folder
that no turn used for seven days is removed.

The filter:

| Canonical entry from `agy` | In the injected items |
| --- | --- |
| user `message` | yes, with its text and inline images. An image that `agy` stores by reference and media that is not an image are left out. If nothing is left, a short text note says how many attachments other models cannot see, so the message is never empty. |
| assistant `message` | yes, unless it is a refusal (3.10) |
| `tool_call` with its `tool_result` | yes, as one plain assistant text `message` (`[Gemini tool call: <name>]`, `Arguments:` capped at 200 characters plus `...`, and `Result (<ok|failed|unknown>):` with captured output capped at `CODEX_GEMINI_TOOL_RESULT_CAP`, default 2000, keeping `floor(cap * 0.75)` head characters and `cap - head` tail characters joined by `[... <n> characters omitted from Gemini tool output ...]`). Explicit `DONE` results render `Result (ok):`, explicit `ERROR` results render `Result (failed):` (falling back to `Tool reported failure without details.` when empty), and non-terminal or unrecognized statuses (such as `CANCELED` or `INTERRUPTED`) render `Result (unknown):` with the verification guidance (`Execution ended without confirmation. Verify the current state before retrying.`) plus any captured partial output on a separate `Output:` line without truncating the label or guidance. Parallel calls produce one message per call in call order. Plain text prevents Claude and OpenAI from copying `agy`-only tool names as callable tools and keeps long Gemini runs from forcing immediate compaction. Direct Gemini resumes keep native `agy` history; a re-import after a Backend A turn sees the text form. |
| `tool_call` with no result (unpaired, interrupted, or cancelled) | yes, as one plain assistant text `message` with `Result (unknown):` and the verification guidance (`Execution ended without confirmation. Verify the current state before retrying.`). A call is never left without a result, and a step that did not finish is never shown as success or as a confirmed failure. |
| `reasoning` (Gemini thinking) | no. `agy` stores no signature that another provider can use. |
| `artifact` (system message, checkpoint, error message, unknown step types) | no. They stay in the `agy` database and, if useful to the user, in the display record. |

After the items are in the rollout, Backend A sends them to the model proxy as
ordinary Responses input. The proxy cannot see from the item alone that it came
from Gemini. It gets the origin from the ledger (3.10).

Injected Responses items carry no per-item timestamps: `agy` step `created_at`
is not decoded, and Codex `ResponseItem` has no time field. Real per-item
Gemini timestamps are stored in the bridge thread state file
(`$XDG_STATE_HOME/codex-claude-bridge/threads/<threadId>.json`) at
`segments[].display[].turn.items[].startedAtMs` and `completedAtMs`. Forensics
should read those records rather than the Codex rollout.

What the TUI shows:

- During a live Gemini turn, the TUI shows the stream of `agy` events that the
  shim maps. The inject does not show the turn a second time.
- For all reads, the shim builds one ordered view of Backend A turns and Gemini
  turns (3.4).

**SPIKE Q6 (partly answered, `~/tmp/shim-spike/runs/q6`):** `/compact` sent
the injected Gemini items to the model in the same way as native items. After
compaction, the next request kept the user messages (also the injected Gemini
prompt) and the summary. Codex removed all assistant messages and tool calls,
native and injected. So Codex treats injected items the same as its own, and
ledger records of removed items find no match (3.10).

Q6b repeated the test through the released bridge on Codex 0.173.0.
After manual compaction on Claude and then OpenAI, each model recalled
facts from injected tool history and the original native command.
Claude also recalled the marker after automatic compaction with a 30k
token limit and a 155 KB injected batch. All three replacements contained
user prompts and a text summary. None contained an encrypted compaction
item. The step 4 integration test on Codex 0.173.0 recovered a lost injection
reply after cold resume. A controlled Claude 429 during previous-model
compaction triggered the GPT retry. Both compaction requests contained the
injected tool history, and the requested GPT turn received the replacement
summary. The test used local provider fixtures. All model requests went to
`/v1/responses`.

For configured providers, Codex 0.173.0 defaults to remote compaction for
OpenAI and recognized Azure Responses endpoints. An explicit provider
capability can override that choice. The bridge configures `Pi Claude` on
localhost and uses the default. Selecting an `openai/*` model therefore
still uses local compaction. Forcing remote compaction is unsupported by
the bridge HTTP server. [Codex capability selection](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/model-provider/src/capabilities.rs)

Local traces are in `~/tmp/shim-spike/runs/q6b` and `q6c`.

### 3.4 Resume and history reads

The TUI does not get the full history from `thread/resume`. In the spike it
sent `thread/resume` with `excludeTurns: true`, got an empty turn list and
backward cursors, and then called `thread/turns/list` and `thread/items/list`
(log lines 168 to 180). Backend A never returns the injected Gemini items in
these responses, and it does not know a Gemini turn ID.

So, for a thread that has Gemini segments, the shim answers the history reads
itself from one merged timeline (`session/timeline.mjs`, core):

- Input: the Backend A turns (read from Backend A page by page) and the display
  record. Output: one ordered list. Each Gemini turn sits after its
  `afterCodexTurnId`.
- The shim issues its own cursors for this list. It supports `limit`, both sort
  directions, `turnId` filters, item anchors and `excludeTurns` /
  `initialTurnsPage`. Requests for a Gemini turn or item are answered from the
  display record. Requests for a Backend A turn are forwarded.
- Methods: `thread/resume`, `thread/read`, `thread/turns/list`,
  `thread/items/list`, `thread/items/read`, and the preview and model fields of
  `thread/list` for threads whose last turn is a Gemini turn.
- A thread with no Gemini segment is passed through with no change.

**SPIKE Q8 (answered, `~/tmp/shim-spike/runs/q8`, `q8p`):** the TUI accepted a
fake Gemini turn that the shim inserted into `thread/turns/list` and
`thread/items/list` on resume, and showed it in the correct position. A
shim-made cursor for the second page also worked. Observed calls:

- Resume: `thread/resume` with `excludeTurns: true`, then `thread/turns/list`
  (limit 5, descending, `itemsView: notLoaded`) and `thread/items/list`
  (limit 100, descending).
- Resume picker: `thread/read` and `thread/turns/list` (limit 1) on about 10
  threads.

Q8b passed on Codex 0.173.0. A real app-server integration test paged through
Claude, Gemini and GPT one turn at a time, reconnected between pages, reversed
direction, filtered items by turn, used an exclusive item anchor, and read
Gemini item IDs in stored order. The Gemini display fixture was saved with
the sync journal and recovered on cold resume.

Continuing after a resume:

- If the last segment is Gemini, no Backend A history was added after it
  (`codexRevision`), and its database passes the checks for an existing file
  (4.3), the next Gemini turn uses `session/load` on that conversation.
- If not, the next Gemini turn imports again (4.1).
- If the `agy` database is gone, the visible history is still complete, because
  it comes from the display record. Only the `agy` metadata of that segment is
  lost.

### 3.5 Compaction and the active history

- Backend A compaction does not change. It runs on the rollout, which includes
  the synced Gemini turns.
- `agy` manages its own context inside a Gemini segment. The shim does not
  trigger it.
- While the selected model is `gemini/*`, `/compact` (`thread/compact/start`)
  rejects during an active Gemini `/goal` turn in both direct and shared modes.
  For ordinary Gemini turns in direct mode it waits for the turn to finish syncing,
  then runs on the thread's Backend A model, which is never `gemini/*`. The shim
  rejects `/review` (`review/start`) with a clear message.

**Reading the active Backend A history (Q11, answered).** An import needs the
history that the model would get now: after compaction, after rollbacks, on
the current branch, with the injected items. The other representations are not
enough: app-server turn items are a display view with no injected items,
`fromTranscript('codex-jsonl')` gives an archive that the projections reject,
and `handoff.mjs` keeps messages from before a compaction.

Selected method: **capture through `thread/sample`**
(`~/tmp/shim-spike/runs/q11`). The shim calls `thread/sample` on Backend A
with `{ threadId, expectedTurnId, prompt, responsesapiClientMetadata }`.
Backend A then sends one Responses request to the model proxy, built in the
same way as a real turn. The spike showed:

- The input was exactly the active history after compaction, plus the last
  reply and the probe prompt.
- The sample is not saved. The rollout did not change.
- The custom metadata arrives in `x-codex-turn-metadata`.

Procedure:

1. The shim makes a nonce and calls `thread/sample` with
   `responsesapiClientMetadata: { "x-codex-bridge-capture": nonce }`.
2. The proxy sees the nonce in the request metadata. It does not call a
   model. It removes the probe prompt (the last user item), stores the input
   for the nonce, and answers with an empty completed response.
3. The shim gets the input from the proxy by nonce and runs `fromResponses`
   and `withOrigins` (3.10) on it.

Q11b passed on Codex 0.173.0. An untouched thread has no rollout to sample.
The caller supplies an empty history when there is no source turn. Codex
rejects sampling without the experimentalApi initialization capability.
The Claude-thread integration test captured the active history without a
second provider request. A registered one-use nonce identifies the probe.

If the active history cannot be read exactly, or it contains an item that
cannot go to another provider (for example an OpenAI `compaction` item with
`encrypted_content`), the switch does not happen without the user's decision
(3.8).

### 3.6 Interrupt

- The shim sends `turn/interrupt` to the backend that owns the active turn, also
  if the user changed the model selection after the turn started.
- Backend A: forward with no change.
- Backend B: send ACP `session/cancel`, close open permission prompts (and tell
  the TUI that the request is resolved), wait for the terminal result of
  `session/prompt`, end the turn as `interrupted`, then sync the steps that
  `agy` wrote (3.3). Calls with no result get the unknown-outcome text. For an
  active Gemini `/goal` turn, interrupting pauses the Codex goal (`origin: 'automatic'`)
  and leaves `goalDirty: true` on the segment so the next turn rebuilds without
  `agy`'s persistent `GoalState`.
- During a Gemini turn (normal or `/goal`), `turn/steer` is supported in-process
  on the active `agy acp` session. The router checks `expectedTurnId`, awaits
  `active.steer.skillNames` (resolved once `skills/list` completes, or rejected
  if the turn ends or is aborted first), validates and prepares the input
  upfront using cached `active.cwd` and those resolved skill names
  (normalizing any rejection to JSON-RPC `-32600` so the TUI restores the message
  into the composer, and re-checking that the turn is still live after async
  validation), enqueues the steer, and replies `{ turnId }` without emitting
  `userMessage` items yet. `runGeminiTurn` holds steers during the startup window
  (before the first prompt `session/update`, up to `2x CODEX_GEMINI_IDLE_MS` if
  no update arrives; `available_commands_update` and `config_option_update` do
  not count, because `agy` sends them before it starts the prompt and does not
  answer a cancel sent that early), while any foreground tool calls
  are in flight (a backgrounded `run_command` does not block a steer),
  and while a permission modal is open (`Allow once` waits for the approved tool
  to complete; `Deny once` flushes the permission reply before sending
  `session/cancel`). At the next safe boundary (when `session/prompt` returns
  `end_turn`, or `cancelled` after steer cancellation; non-steerable stop
  reasons such as `refusal`, `content_filter`, or `max_tokens` end the turn and
  preserve their `stopReason`), the loop drains and coalesces all queued
  steers, closes any open `agentMessage`, emits `userMessage` items with echoed
  `clientId`, accumulates `usage`, resets per-step goal monitor fields while
  preserving `sawOutput: true` and `liveTokens`, and sends a plain follow-up
  `session/prompt` (no `/goal` prefix even in `/goal` mode) on the same `agy acp`
  process and `sessionId`. Outer cancellation (Esc, `/goal pause`, unsubscribe,
  or goal guardrails) always preempts queued steers. Mutating `thread/queue/*`
  methods remain rejected during an active Gemini turn, while read-only
  `thread/queue/list` passes through.
- The TUI can send queued input as `turn/start` before it learns that the bridge
  started a goal turn. If the model, effort, cwd, approval policy and sandbox type
  match the goal turn, the router queues the input as a steer and replies with the goal
  turn. If the goal turn is ending, the router waits for it and then starts a
  normal turn.
- Idle check-in and timeout (`CODEX_GEMINI_IDLE_MS`; otherwise `600000` ms for
  ordinary silent generation and `180000` ms after a backgrounded `run_command`;
  `2x` that threshold if a prompt receives no `session/update` at all) reuse
  this steer loop; see `docs/gemini-goals.md` (sections 6.2 and 6.4).

### 3.7 Permissions and approvals

Q7 tested command approvals through the pass-through proxy on Codex 0.173.0.
The TUI returned `accept` and `cancel` with the original request IDs. Both
requests received `serverRequest/resolved`. Only the accepted command created
its file. The file edit completed without an approval prompt.

- Backend A: server requests (approvals, user input, MCP requests) go from
  Backend A to the TUI through the shim, and the answers go back, results and
  errors. Codex runs the tools.
- Backend B: ACP `session/request_permission` becomes `item/tool/requestUserInput`
  with "Allow once" and "Deny once", as `gemini-tui/session.mjs` does now. `agy`
  runs the tool after the answer. The TUI shows `agy` shell (`execute`) and
  file-read (`read`) tool calls as `commandExecution` items, and other tool
  calls as `dynamicToolCall` items.
- The shim gives each request to the TUI its own ID and stores
  `{ backend, connection generation, threadId, turnId, backend request ID }` in
  the session state. An answer is accepted only if the entry still exists. A
  late answer after a cancel, a disconnect or a backend restart is dropped. It
  can never approve a different request.
- **Codex sandbox and approval settings do not apply to `agy`.** `agy` uses its
  own permission rules. The earlier spike saw a file read in the workspace with
  no permission request. The shim shows a notice when a thread first changes to
  Gemini. With approval policy `never` and full filesystem access (`--yolo`),
  the shim starts `agy` with `--dangerously-skip-permissions`, on the direct
  path and in the shared service. With `never` and any other sandbox, it
  answers each `agy` permission request with a denial.
- Each `agy` session is bound to its bridge thread and to the working directory
  of that thread. A change of working directory starts a new segment.

### 3.8 Errors

Report Backend A's startup error when it exits before initialization. In Q7,
Codex rejected the removed `untrusted` policy on stderr while the TUI reported
an initialization timeout. The successful run used `on-request`. Two separate
starts reached initialization and then timed out in `account/read` during
workspace routing discovery.

Warnings to the user are app-server `warning` notifications, or an agent
message in a Gemini turn. There is no warning item type.

`routeCodex` owns a single error boundary for dispatched RPCs:

1. **Reply first:** send the JSON-RPC error reply (`fail(id, error)`) for
   requests (`id !== undefined`) before any warning or logging, and never send
   error replies for notifications.
2. **TUI warnings for swallowed live RPCs:** Codex TUI hides `error.message`
   behind a generic `... failed in TUI` line for `thread/goal/set`,
   `thread/goal/clear`, and `thread/settings/update` while staying alive, and
   permanently suppresses identical `warning` strings after `F2` is dismissed
   with `Esc`. For those three methods on non-helper threads, `routeCodex` sends
   a per-connection numbered `warning` (`[n] <method>: <message>`) on the
   requesting socket only. Active-turn rejections tell the user to finish or
   interrupt the active Gemini turn (`press Esc`).
3. **Non-throwing durable rejection log and fatal warnings:** every rejected
   dispatch (and `pickerPage` failure) is appended as one sanitized JSON line
   (`{ at, method, threadId, code, message }`, never logging `params`) to
   `stateDir/bridge.log` (mode `0600`, rotated to `bridge.log.old` above 1 MB)
   in interactive mode, or to `stderr` in `--serve` mode. For fatal TUI-exiting
   rejections (`thread/compact/start`, `review/start`), the reason is also
   written to `CODEX_PI_WARNINGS_FILE` so `launch.mjs` prints it directly under
   Codex's exit message.
4. **Q10 failed turns:** Gemini `turn/start` keeps sync recovery inside
   `runGeminiTurn` and converts post-`already active` pre-flight failures into
   failed turns (`turn/completed { status: 'failed' }`) so rejected prompts do
   not wedge in the TUI follow-up queue.

| Error | Behavior |
| --- | --- |
| `agy` exits | Fail the active turn. Sync the steps that the database has. On the next Gemini turn, start `agy acp` again and `session/load` the conversation. |
| Backend A exits | Fail the active turn and stop the TUI with a clear message, as `launch.mjs` does now when Pi exits. |
| "Verification Required" | Show the recovery text in the agent message, as now. |
| Import is not possible (guard refuses, import is off, active history cannot be read, replay check fails) | Do not send the prompt. Keep the thread and the prompt. Ask the user (`item/tool/requestUserInput`): "Start Gemini with no earlier history" or "Cancel". The request gives the exact reason. Only after "Start" does the shim open an empty `agy` conversation and send the prompt. The display record marks that this segment started with no history. |
| Replay check fails after import | As the row above. Also: close the `agy` session, then move the files that the bridge wrote (`.db`, `-wal`, `-shm`) out of `~/.gemini` into the bridge state directory, mode `0600`, and put the path in the message. |
| Sync into Backend A fails or is not confirmed | Keep `pendingSync`. Retry by the recovery procedure (3.3). Refuse more turns on the thread until it is resolved. |
| Model proxy errors | No change from today (usage-limit waits, compaction fallback). |

### 3.9 Terms of service rule

The rule is about who runs tools and who uses credentials. It is not about
which process sees a tool call.

- `agy` runs its own agent loop and its own tools. No live Gemini tool call is
  ever sent to Codex to run, and the shim starts no relay from `agy` to Codex
  tools. (The prototype in `spike/gemini/` did relay tools through MCP. The "do
  not ship" decision in `gemini-subscription-spike.md` is about that prototype.)
- The shim translates enabled local Codex `mcp_servers` from `config/read` into
  ACP `mcpServers` (`adapters/agy/mcp.mjs`) so `agy` spawns or connects to those
  MCP servers directly over ACP (stdio and, when advertised, HTTP). Any server
  that configures Codex `enabled_tools` or `disabled_tools` filters (or an
  invalid filter value) is skipped for Gemini with a warning before resolving
  credentials because Antigravity cannot enforce per-tool MCP filters (only
  absent/`null` filters or an empty `disabled_tools: []` with no `enabled_tools`
  are forwarded).
- Codex receives Gemini tool calls only in two inert forms: display events for
  the TUI, and completed history items in the rollout (3.3). A test confirms
  that injection, load, cancel and resume cause zero tool runs in Codex.
- Gemini requests never go through the model proxy. The shim never sends a
  `gemini/*` model to Backend A (3.2).
- The bridge never reads or uses Antigravity credentials. It only starts the
  unmodified `agy` binary through its ACP interface.
- Codex skills reach `agy` as skill files in a folder given with `--add-dir`,
  a documented `agy` option. `agy` reads and runs them with its own loop and tools.
- Import and export happen only between completed turns.
- A third-party UI through ACP is permitted by the terms (checked 2026-12-03).
  The terms do not address a write of a new conversation file into the private
  `agy` store. A passed version guard proves technical compatibility only. So
  the store import is a separate setting. It is on by default; the user turns
  it off with `CODEX_BRIDGE_AGY_IMPORT=0`. When it is off, a switch to Gemini uses the
  "Import is not possible" path in 3.8. The README states this.

### 3.10 Origin ledger, origin boundaries and refusals

**The canonical history records which provider and model wrote each
model-written entry.** The bridge does not find this by rules about the
content of a request. It records the origin when the item is created, in a
ledger that the bridge owns, and reads it back later.

#### Ledger

One append-only file for each thread:
`$XDG_STATE_HOME/codex-claude-bridge/threads/<threadId>.ledger.jsonl`, mode
`0600`. It holds no conversation content.

| Record | Fields | Writer |
| --- | --- | --- |
| `item` | `key`, `chain`, `itemId`, `provider`, `model`, `turnId`, optional `refusal: { provider, sourceThreadId }` | The proxy records completed assistant messages and tool calls. Step 4 adds the writer for injected Gemini items. |
| `refusal` | `chain`, `refusal` | Marks an item emitted before Pi reported the terminal refusal reason. |
| `revert` | `turnIds` | The shim, when Backend A confirms a rollback. |

- `chain` is `sha256(previous chain + key)`. The first record uses an empty
  previous value. It gives each position in the ledger an identity.
  `codexRevision` (3.1) uses the chain value of the last record.
- A thread has one active turn, so the proxy and the shim do not append at the
  same time. Each record is one `write` call on a file opened in append mode.
- The shim copies the ledger when it forwards a `thread/fork`.
- If the ledger is lost, nothing fails. All origins become `unknown`.
- A ledger error never fails a model request. If an append or a read fails,
  the proxy continues without it and writes a line to the diagnostics.

#### Item key

Only two kinds have a ledger record: assistant `message` and `tool_call`. Only
a model writes them. The other kinds get an origin without a record:

| Kind | Origin |
| --- | --- |
| assistant `message`, `tool_call` | Ledger lookup. |
| `tool_result` | The origin of the call with the same `callId`. |
| `reasoning` | The origin of the next entry that has a ledger record in the same turn. Its content differs between formats (encrypted content, summaries), so it has no key. `state.provider` stays as a second source. |
| user `message`, `tool_definitions`, `goal_objective`, `agent_message` | None. Codex or the user wrote them. |

The key identifies an item. It does not prove that the item is unchanged. So it
uses the smallest set of fields that Codex must keep:

| Kind | Key input |
| --- | --- |
| assistant `message` | `["v1", "message", "assistant", text]`. `text` is the text of all `text` parts, joined with no separator. So the key does not depend on how the text is split into parts. Synced Gemini tool calls are projected as plain assistant `message` items (3.3), so the ledger records and matches them under this key. |
| `tool_call` | `["v1", "tool_call", callId, name]`. Codex must keep `callId` to pair the result. Used for Backend A tool calls and legacy Gemini tool calls synced before the text form. |

Not in the key: item IDs, status, times, token counts, `native`, tool
arguments (a new serialization changes the bytes), `isError` (`fromResponses`
always sets it to `false`), image detail, annotations, encrypted content.

Canonical encoder: one core function, `itemKey(entry)` in `session/ledger.mjs`.

- Input: a canonical entry as `history.mjs` defines it.
- Encoding: the JSON array above, UTF-8, then SHA-256, as a hex string.
- No text normalization. The text is used byte for byte.
- A change of the encoding gets a new version tag. Old records stay readable,
  because a lookup computes the key with the version of each record.

Adapter contract:

- An adapter maps its native items **to** canonical entries (`fromResponses`
  and `fromAnthropic` exist; the `agy` step mapping is new). It never computes
  a key. No mapping **from** a key exists, because a key is a one-way hash.
- A writer computes the key from the item in the form that goes to Codex: it
  runs the emitted Responses item through `fromResponses` and then `itemKey`.
  The later lookup uses the same two functions, so both sides use one code
  path.
- One contract test for each writer: emit an item, send it through a real
  Backend A (output item or `thread/inject_items`), read it from the next
  Responses request, and compare the keys.

**SPIKE Q9 (answered, `~/tmp/shim-spike/runs/q9`, `keys.mjs`):** all 5 keys
matched after a round trip and after a cold resume, for model output and for
injected items. Codex keeps our item IDs on model output and gives its own IDs
to injected items. In Q9b, real Claude used `apply_patch` through Pi. A cold
Codex resume sent the custom call and reply to a local capture endpoint. Both
semantic keys and their Anthropic origin matched (`~/tmp/shim-spike/step2/`).

#### Lookup and boundaries

`withOrigins(history, ledger)` (core) walks the history in order with a cursor
into the ledger:

1. Ignore `item` records whose `turnId` is in a `revert` record.
2. For each assistant `message` and `tool_call`, find the first record at or
   after the cursor with the same key. When both sides have a model output ID,
   it must also match. This distinguishes equal replies after compaction or
   rollback. If a match exists, use its origin and move
   the cursor after it. If none exists, the origin is `unknown` and the cursor
   stays.
3. Insert a boundary entry before the first entry of each run with one origin:

```text
{ kind: 'origin', provider: 'openai' | 'anthropic' | 'google' | 'unknown', model, turnId }
```

Matching in ledger order separates two items with the same key, for example
two "Done." replies from different providers. Compaction removes the start of
the history; the cursor then skips the records of the removed items.

Boundaries exist only in the canonical history. Each projection (to OpenAI, to
Claude, to `agy` steps) uses them and writes nothing for them. No provider
gets a boundary. `history.mjs` already handles `tool_definitions` entries this
way for Claude messages. One pure step gives each model-written entry the
origin of its boundary before a projection runs, so the projection rules read
one entry at a time.

The proxy needs the thread ID to open the ledger. `compaction.mjs` already
reads `thread_id` and `turn_id` from the request metadata. **SPIKE Q9:**
`thread_id` is in `x-codex-turn-metadata` on every request, also the title
helper (`thread_source: thread_title`) and compaction. A request with no
thread ID still gets no lookup and no ledger record.

#### Refusals

A refusal is an assistant output in which the provider or the model declined
the request. The writer sets the `refusal` field of the ledger record, because
it has the provider response at that time. Q12 found two places where the
content can disappear before a later history lookup.

- In a synthetic OpenAI stream, one completed assistant message contained
  ordinary text and a `refusal` part. The TUI, rollout and next request
  all omitted the whole message, including its ordinary text.
- Source inspection of Pi 1.7.0 showed that it preserves Anthropic's
  `rawStopReason: "refusal"` and maps it to an error. The proxy now recognizes
  that structured reason. A controlled Anthropic stream through Pi 1.7.0
  verified partial text followed by the refusal signal.
- The `agy` binary contains `STOP_REASON_CONTENT_FILTER`. Its meaning on a
  live ACP turn still needs confirmation.

The proxy saves the original parts or provider explanation and gives Codex
a displayable assistant text item with the same position in the turn. Replay
looks up each surviving item in place. A compaction or rollback that removes
the item also removes it from replay. A fork inherits the ledger and can read
the original captures. In direct mode the proxy obtains the parent ID from
the fork's rollout header on the first request with inherited assistant history.

Rules:

1. Persist each identified refusal and keep it visible in the thread. For
   Gemini use the native conversation and display record. For Backend A use
   the captured content when the rollout omits it.
2. A projection for a model of the **same provider** as the origin includes the
   refusal with no change.
3. A projection for a model of a **different provider** leaves the refusal out.
   The user message before it stays. The adapter must still produce a valid
   sequence for its provider.
4. The rule uses the provider, not the model. Two models of one provider share
   refusals.
5. An entry with the origin `unknown` has no ledger record, so the bridge
   cannot know that it is a refusal. It is handled as an ordinary message. One
   exception: an OpenAI `refusal` content part is visible in the item.
   `fromResponses` sets the refusal marker with the provider `openai` on an
   assistant message that has such a part, also when the ledger has no record.
6. A message with a `refusal` part and other parts: a projection for a
   different provider removes the `refusal` part and keeps the other parts. If
   no part remains, it removes the entry. A projection for an OpenAI model
   keeps the message with no change.

The Responses importer recognizes native refusal parts even in threads that
predate the ledger.

A removed refusal changes the message sequence that Claude gets. `bridge.mjs`
has fixes that depend on the sequence: a history that ends in an assistant
turn, and turns that have thinking only (table in 7.1). The refusal rule needs
tests for these cases: a refusal as the last entry, a refusal between two user
messages, and a refusal after a reasoning entry.

| Path | Effect |
| --- | --- |
| Model proxy, OpenAI to Claude or Claude to OpenAI | The destination projection drops refusals whose origin is the other provider. |
| Sync from `agy` into the rollout (3.3) | A Gemini refusal is not injected, because every Backend A model has a different provider. It stays in the `agy` database and the display record. |
| Import into `agy` (4.1) | OpenAI and Claude refusals are left out. Gemini refusals from earlier segments are included. They come from the display record, because the rollout does not have them. |

### 3.11 Method handling in the shim

**Default: pass through.** The shim forwards each message between the TUI and
Backend A with no change, in both directions: requests, results, errors and
notifications. This includes each method that the shim does not know. The shim
handles only the methods in the table below. Thus a new Codex method works
with no bridge change.

The base for the shim is the spike proxy (`~/tmp/appserver-spike/proxy.mjs`),
which forwards all messages. It is not the dispatch of `gemini-tui/launch.mjs`,
which rejects each method that is not in its list.

One exception needs work by hand: a new Codex method that reads or changes
thread history. Backend A does not know the Gemini turns, so its answer does
not include them. This affects only threads that have Gemini segments. When
the tested Codex version changes, compare the method list of the new
app-server schema (`codex app-server generate-ts`) with this table.

Method names are from the Codex 0.173.0 schema. Confirm each one when the shim
is built (Q7).

| Methods | Handling |
| --- | --- |
| `initialize`, `account/*`, `config/*` (except below), `configRequirements/read`, `collaborationMode/list`, `hooks/list`, `model/list`, `skills/list`, `plugin/installed`, `thread/name/set`, `thread/readState/update`, `thread/backgroundTerminals/list`, `thread/loaded/list` | Pass through. |
| `thread/goal/get`, `thread/goal/set`, `thread/goal/clear` | Codex `goals_1.sqlite` remains the durable owner. `thread/goal/get` forwards and projects live `goalRun` / `goalUsageOffset` totals. When `gemini/*` is selected, activating `thread/goal/set` persists `paused` (`origin: 'automatic'`) to Codex and delegates execution to `agy` native `/goal` inside a single turn; non-activating updates forward with `origin: 'automatic'`; `paused` during a Gemini goal aborts, syncs, and applies edits. `thread/goal/clear` rejects during an active Gemini turn, forwards first, then clears local goal state. See `docs/gemini-goals.md`. |
| `config/batchWrite` that sets a `gemini/*` model | Store in the shim state file; answer the TUI itself (3.2). |
| All requests and notifications of helper threads | Pass through. |
| `thread/start` | Forward. With a `gemini/*` model: forward with the default Backend A model and hold the Gemini selection. |
| `thread/settings/update`, `turn/settings/update` | 3.2. `model: null` keeps the held selection. Selecting a Gemini model skips history recovery; switching away from Gemini recovers pending sync, reconciles stale goal runs before forwarding, and injects a one-time paused-Gemini-goal developer note when unnoted paused Gemini goal usage exists (deduped via `goalNoteFor`, warning without failing on error). The router orders settings changes and history writes per thread, blocks both during an active Gemini turn or goal activation, and awaits pass-through updates while `shared.writers` holds the thread. Interrupts and permission answers can arrive while a request is waiting. |
| `turn/start` | Route (3.2). Always return a turn; keep Gemini recovery inside `runGeminiTurn` and report post-`already active` pre-flight failures as failed turns. |
| `thread/sample` | Sent by the shim to Backend A for capture (3.5). Not used by the TUI in the spike. |
| `turn/interrupt` | To the owner of the active turn (3.6). |
| `turn/steer`, `thread/queue/*` | Forward for a Backend A turn. During a Gemini turn, handle `turn/steer` in-process (3.6), reject mutating `thread/queue/*` methods via `isMutatingMethod`, and let `thread/queue/list` pass through. |
| `thread/compact/start` | In direct mode, wait for an ordinary active Gemini turn to finish syncing, then forward. Reject during an active Gemini `/goal` turn or in `--serve` mode (3.8). |
| `review/start` | Forward. Reject while the selection is `gemini/*` (3.8). |
| `thread/resume`, `thread/read`, `thread/turns/list`, `thread/items/list`, `thread/items/read`, `thread/list` | Merged timeline for threads with Gemini segments (3.4). Others pass through. Opening a thread on a non-Gemini model (including `thread/resume` or `thread/start` with a non-Gemini `-m` override that clears a saved Gemini selection) runs the same paused-Gemini-goal developer note injection, `goalNoteFor` deduplication, and warning-on-failure behavior as `thread/settings/update`. Failed direct-mode resumes release detached writer locks in `finally`; non-user helper resumes do not consume a CLI `-m` override. |
| `thread/revert`, `thread/fork` | Forward for threads with no Gemini segment. Unattached idle `thread/fork` (`codex fork <id>`) works without a prior `thread/resume` when clean, rejects with a resume hint when unrecovered sync exists, and releases direct-mode source locks when detached. On success, append a `revert` record to the ledger, or copy the ledger to the fork (3.10). For threads with Gemini segments, the shim first lists the native turns from the newest turn back to the cut turn. Segments anchored after a removed turn are removed, and their display turn IDs go into the `revert` record. A fork through `lastTurnId` keeps that turn and removes the segment after it, because Codex drops the items injected after `lastTurnId`. A fork copies every kept agy conversation to a new ID so that the two threads do not share agy steps, even after a later rewind in the fork. If a copy fails, the fork imports the Codex history again on its next Gemini turn. A helper fork (`/side`) never runs Gemini, so it gets no agy copies and no Gemini state. |
| `thread/unsubscribe` | Attached-gated for both active and idle threads: abort active Gemini work if any, forward, and clean up `attached`, `shared.detach`, direct writer locks, and `threads`. |
| Server requests from Backend A | Forward both ways with the ID mapping in 3.7. |

## 4. agy import, export and version guard

The store import is on by default. The user turns it off with
`CODEX_BRIDGE_AGY_IMPORT=0` (3.9). Export and the checks of existing files do
not need the setting, because they do not write into `~/.gemini`.

### 4.1 Import: canonical history to `agy`

Write one new `~/.gemini/antigravity-cli/conversations/<uuid>.db`. Do not write
other files. `agy` adds the summary row in `conversation_summaries.db` itself
after the first turn.

Input: the active Backend A history with origins (3.5, 3.10), after the
projection rules for `agy`: refusals of other providers are left out, and
Gemini refusals of earlier segments are added from the display record.

The tested recipe (`agy` 1.5.18 and 1.5.23, `~/tmp/agy-req`):

1. Copy the clean template database that the guard probe made with the
   installed `agy` (4.3).
2. In `trajectory_meta`: set `cascade_id` to the UUID in the file name, and
   set `trajectory_id` to a different new UUID.
3. Delete the row in `trajectory_metadata_blob`.
4. Write one `steps` row for each step, with these columns only: `idx`,
   `step_type`, `status`, `metadata`, `step_payload`. `step_payload` is the
   serialized `gemini_coder.Step`. The `metadata` column is the serialized step
   metadata (the same value as the metadata field in the payload).
5. Leave `gen_metadata`, `executor_metadata`, `parent_references` and
   `battle_mode_infos` empty. Write no thinking signatures.

| Canonical | Step | Fields |
| --- | --- | --- |
| user `message` | `CORTEX_STEP_TYPE_USER_INPUT` | `userInput.userResponse` (the model reads this) and `userInput.items[].text` (the replay shows this). |
| assistant `message` | `CORTEX_STEP_TYPE_PLANNER_RESPONSE` | `plannerResponse.response`. |
| `tool_call` | same planner step | `plannerResponse.toolCalls[]` with `id`, `name`, `argumentsJson`. Foreign tool names, for example `shell`, stay as written. |
| `tool_result` | `CORTEX_STEP_TYPE_GENERIC` | `generic.result.result`, `generic.args`, and `metadata.toolCall` with `id`, `name` and `argumentsJson` equal to the call. This is the set that the test used. A fixture without the link showed neither the call nor the result to the model. A link with the ID only is not tested. |
| `reasoning` | not written | `agy` shows `plannerResponse.thinking` in the replay, but does not send it to the model. |
| `origin` | not written | Used for the refusal rule only. |

Status:

- A step is `DONE` only if the canonical entry is complete: a message, or a
  call that has a result.
- A call with no result (interrupted, cancelled, failed) gets a result step
  with a text that says the outcome is unknown. The importer never writes a
  call without a result, and never shows an unfinished call as success.

Writing the file:

1. Create the file in the same directory with a temp name that does not end in
   `.db`.
2. Set `journal_mode=DELETE` (the template uses WAL), write all rows in one
   transaction, and close the connection. Then no `-wal` or `-shm` file exists.
3. Rename it to `<uuid>.db` with a no-replace rename (link, then unlink). If
   the name exists, stop.
4. The importer never changes an existing file in `~/.gemini`, so it needs no
   backup. If a later version must change a shared file, it copies that file to
   the bridge state directory before each write.
5. To remove a conversation that the bridge wrote (3.8): first close the `agy`
   session (`session/close`), then move the `.db`, `-wal` and `-shm` files.

The import returns the conversation ID and `importedStepCount`.

Facts from tests:

- A corrupt step row loads with no error. `agy` drops that step and all later
  steps, and gives no warning. Thus the replay check (4.3, step 5) is mandatory.
- `agy` does not send thinking text to the model. Gemini does not see past
  Claude or OpenAI reasoning.

### 4.2 Export: `agy` to canonical history

Read only.

- Run the export after the terminal result of `session/prompt`.
- `agy` databases use WAL mode. A copy of the `.db` file alone can miss the
  newest steps. Read with the SQLite backup API or `VACUUM INTO` a temp file in
  the bridge state directory, and read that file. Never copy the raw file.
- Check the SQLite schema of the file before the read (4.3, step 2).
- Decode `steps.step_payload` as `gemini_coder.Step`, from
  zero-based index `importedStepCount`, inclusive.

Mapping, as seen in real conversations:

| Step | Canonical |
| --- | --- |
| `USER_INPUT` | user `message`, from `userInput.userResponse`. |
| `PLANNER_RESPONSE` | assistant `message` from `response`; `tool_call` entries from `toolCalls[]`; `reasoning` from `thinking`. |
| `GENERIC` | `tool_result`. All real tool steps have this type, also `run_command`. Text from `generic.result.result`; call link from `metadata.toolCall.id`. `generic.result.payload` is a `google.protobuf.Any` (for example `exa.cortex.core.tools.RunCommand`). The exporter keeps it as bytes and does not decode it. |
| `SYSTEM_MESSAGE`, `CHECKPOINT`, `ERROR_MESSAGE`, each unknown type | `artifact` with `provider: 'google'`. Never dropped by the exporter. |

- Status `CANCELED` or `ERROR` on a tool step: the result is not success. The
  canonical `tool_result` gets `isError: true` and the unknown-outcome text if
  the step has no result text.
- Add `source.format: 'agy-steps'` to `history.mjs`, and keep the decoded steps
  and step indexes in `source.value`, as the other formats do.
- One module owns the conversion: `adapters/agy/import.mjs` and
  `adapters/agy/export.mjs`. `history.mjs` only registers the format name and
  calls them.

### 4.3 Version guard

`agy` updates itself. The bridge cannot pin the version. It can only detect it.
The shell reads the `agy` version and binary hash each time it starts
`agy acp`.

Cache: `$XDG_STATE_HOME/codex-claude-bridge/agy-verified/<key>/`, where the key
is a hash of: the binary hash, `schema.json`, `fields.json` and the importer
version, plus hashes of the guard and adapter source files. The directory holds
the verdict and the clean template database. The guard checks the template hash before reuse. The
cache lets the bridge skip steps 3 and 4 only. Steps 2 and 5 always run.

1. **Binary hash.** SHA-256 of the resolved `agy` binary. Compute the cache
   key.
2. **SQLite schema, for each file.** Each database that the bridge reads or
   reuses (export, resume of a segment) must match `adapters/agy/schema.json`:
   `sqlite_schema` and `user_version`. This is the check that
   `adapters/agy/store.mjs` performs for the Gemini-only launcher too.
3. **Protobuf fields** (cached). Extract the embedded `FileDescriptorProto` set
   from the binary. Compare only the messages, fields and enum values that the
   importer and exporter use (`adapters/agy/fields.json`): field number, name,
   type and label. Changes in other messages do not block.
4. **Behavior probe** (cached). Start the installed `agy` with `HOME=<temp>`,
   create one conversation, and check its schema (step 2). Keep a copy as the
   clean template. Then import the fixed test fixtures, `session/load` each
   one, and compare the replay with the expected events. Each `agy` call has a
   timeout; a timeout is a failure. Fixtures: text only; a call with a result;
   a call with the unknown-outcome result; a long history.
5. **Replay check on each import.** After each real import, `session/load` and
   compare the replay with the intended history: count, order, text, tool calls
   and results. The guard also checks the stored step bytes. On 1.5.23 ACP
   reports a failed tool call without its result text. For failed calls the
   guard checks the text in SQLite and checks the ID, name, arguments and
   failed status in ACP. A mismatch quarantines the new database.
6. **Live check (optional, uses quota).** A command, not automatic. Import a
   test history into the real `~/.gemini`, run one short turn, and read
   `gen_metadata`. Confirm that the prompt has the user text, the model text,
   and the linked tool call and result. The command removes the test database
   after the check.

Limit of the replay check: the replay shows `userInput.items[].text`, but the
model reads `userInput.userResponse`. A correct replay proves that `agy` parsed
all steps. It does not prove what the model gets. Only step 6 proves that. So
run step 6 for each new `agy` version before that version is added to the
tested list in the README.

If a check fails: no import, and the exact reason goes to the user (for example
"`agy` 1.6.0: field `PlannerResponse.response` changed type") through the
"Import is not possible" path in 3.8. Export uses steps 1 to 3.

### 4.4 Protobuf in Node

- `adapters/agy/descriptors.mjs` reads the relevant serialized
  `FileDescriptorProto` records from the installed binary. It verifies the
  fields against the manifest. The codec uses a small registry built from
  those fields and calls `fromBinary` and `toBinary` from `@bufbuild/protobuf`.
- The repo stores `adapters/agy/fields.json` (the list of used fields) and the
  extraction code. It does not store the Google descriptor files.

## 5. Module boundaries

```text
launch.mjs            shell entry point: start processes, start the shim, cleanup
session/
  shim.mjs            shell: TUI WebSocket server, dispatch, pass-through, turn procedures
  gemini-router.mjs   shell: selected model, request dispatch and ownership
  router.mjs          core: route(state, turnStart) -> kind; effective model
  sync.mjs            shell: atomic thread state, display records and sync recovery
  timeline.mjs        core: merged turn list, shim cursors (3.4)
  ledger.mjs          core: itemKey, chain, withOrigins; shell: append and read (3.10)
adapters/
  codex/
    index.mjs         core message builders; shell stdio transport
    project.mjs       core: canonical -> inject items (filter, then toOpenAI) (3.3)
  session/capture.mjs implements the authenticated thread/sample capture (3.5)
  agy/
    acp-check.mjs     ACP transport for probes and live turns (session/gemini-turn.mjs)
    events.mjs        core: ACP update -> app-server notification mapping
    descriptors.mjs   core: parse descriptors from binary bytes; shell reads the file
    store.mjs         shell: SQLite read (backup API) and write (temp file, rename)
    import.mjs        core: canonical -> Step values -> row values
    export.mjs        core: row values -> Step values -> canonical
    guard.mjs         core: compare facts (hash, schema, fields) -> verdict;
                      shell part runs the probe and replay check
    fields.json       protobuf fields that the bridge uses
    schema.json       SQLite schema that the bridge was written for
proxy/                (runs inside Pi)
  extension.ts        Pi entry point
  bridge.mjs          Responses server, Claude translation, OpenAI forwarding;
                      writes ledger records for its output, applies withOrigins,
                      answers capture requests without a model call (3.5)
  routing.mjs         OpenAI forwarder
  compaction.mjs      previous-model compaction fallback
  usage.mjs, limits.mjs, backend.mjs   usage, waits, /status backend
  model-catalog.mjs   catalog merge
history.mjs           canonical history; adds the origin entry, the refusal field
                      and the agy-steps format name
support: certs.mjs, warnings.mjs
```

| Module | Interface |
| --- | --- |
| `session/state.mjs` | `startSegment(state, ...)`, `endTurn(state, ...)`, etc. -> new state |
| `session/router.mjs` | `effectiveModel(state, turnStart)`, `route(state, turnStart) -> kind` |
| `session/timeline.mjs` | `merge(codexTurns, displayRecord) -> turns`; `page(turns, cursor, params) -> { data, cursors }` |
| `session/ledger.mjs` | `itemKey(entry) -> hex`; `nextRecord(previousChain, entry, origin) -> record`; `withOrigins(history, records) -> history`; shell: `appendRecords(threadId, records)`, `readRecords(threadId)` |
| `adapters/*/index.mjs` | the adapter functions (section 2.2) |
| `adapters/codex/project.mjs` | `toInjectItems(canonical) -> items` |
| `adapters/agy/guard.mjs` | `verifyInstallation(options)`, `importConversation(history, options)`, `exportConversation(id, options)`, `assertResumable(id, options)` |
| `adapters/agy/import.mjs` | `planImport(history) -> { steps, replay }` |
| `adapters/agy/export.mjs` | `fromAgyRows(rows) -> canonical` |
| `adapters/agy/store.mjs` (shell) | `snapshot(file, target)`, `readRows(file, id, fromStep)`, `writeConversation(home, template, steps)` |
| `history.mjs` | current `fromResponses`, `toOpenAI`, `toAnthropic`. The projections skip `origin` entries and apply the refusal rule. |

Current file mapping:

| Current file | Target |
| --- | --- |
| `launch.mjs` | `launch.mjs`. When Gemini is available (2.3), it starts the shim and runs the TUI with `--remote`. If not, it starts `codex` directly, as today. `--check`, `--help`, `--version` and `exec` keep their current behavior. |
| `bridge.mjs`, `extension.ts`, `routing.mjs`, `compaction.mjs`, `usage.mjs`, `limits.mjs`, `backend.mjs` | `proxy/`, with no behavior change. The move changes relative imports, test paths, the `package.json` file list and the extension path that `launch.mjs` gives to Pi. Refactor to the section 2.1 style as each file moves, by the rules in `provider-neutral-refactor.md`. |
| `model-catalog.mjs` | `proxy/model-catalog.mjs`. After agy discovery the launcher adds `gemini/*` entries to the catalog file used by the stock app-server. The Responses proxy keeps its own catalog. |
| `history.mjs`, `HISTORY.md` | stay; add `origin`, `refusal`, `agy-steps`. |
| `app-server.mjs` | replaced. The class with a mutable pending map is removed. Pure message builders go to `adapters/codex/index.mjs`; the stdio JSON-RPC transport becomes a shell function there, and it forwards server requests. |
| `gemini-tui/launch.mjs` | split into `session/shim.mjs`, `session/state.mjs` and `adapters/agy/index.mjs`. |
| `gemini-tui/session.mjs` | `adapters/agy/events.mjs`, and the permission code goes to `adapters/agy/index.mjs`. |
| `gemini-tui/store.mjs` | `adapters/agy/guard.mjs` (SQLite schema check). |
| `gemini-tui/package.json` | removed. Its `ws` dependency moves to the root `package.json`. |
| `handoff.mjs` | removed at the end (section 7). |
| `certs.mjs`, `warnings.mjs` | stay. |

## 6. Spike results and open questions

Answered:

| Question | Answer |
| --- | --- |
| Q1: does `thread/inject_items` work on an existing thread, and do later turns and resume use it? | Yes (S3). Only the owning connection can inject (S4). The result is empty and the call is not idempotent. |
| Q3: does each turn carry the model? | User turns: yes. Helper threads: no, `model` is `null` (S2, corrected in 3.2). |
| Q4: which methods does the TUI use? | See the method table in 3.11. |
| Q5: does the TUI show Gemini items twice after resume? | No. It does not show injected items at all (S5). The shim adds them through the merged timeline (3.4). |
| Q2: what does `/model` send? | `thread/settings/update` at selection time. The default path also sends a second update with `model: null` and `config/batchWrite` (3.2). |
| Q6 and Q6b: does compaction use injected history? | Manual compaction passed on real Claude and OpenAI. Automatic compaction passed on Claude (3.3). |
| Q7: do server requests work through the shim? | Command accept/cancel passed in the spike. In step 1, real Codex completed file-change denial, plan-mode user input, review and MCP form elicitation. After an interrupt, a late accept for the old ID did not approve the new file change. |
| Q12: which refusal data reaches the bridge? | Pi exposes the raw Anthropic reason. Step 2 preserves mixed OpenAI messages and Claude refusal text across provider switches and resume (3.10). |
| Q9b: do real Claude replies and custom calls keep their keys? | Both keys matched on cold resume through the live bridge (3.10). |
| Q13: where do model and effort choices come from? | ACP advertises exact IDs per family. Selection rejected an unknown ID. A real Carbon Low turn completed (3.2). |
| Q8: does the TUI accept shim turns, items and cursors? | Yes, for resume and a second page (3.4). Some cases still open, see below. |
| Q9: do ledger keys survive a round trip, and does each request carry `thread_id`? | Yes to both, with a fake model (3.10). |
| Q10: does the TUI accept a shim-made settings result? | Yes. `turn/start` must always return a turn (3.2). |
| Q11: how to read the active Backend A history? | `thread/sample` capture at the proxy (3.5). |

Open:

| Question | Needed for |
| --- | --- |
| **Q6b (answered):** the stock bridge uses local compaction. The 429 fallback passed with an injected tool call and result. | 3.3 |
| **Q8b (answered):** filtered reads and paging across reconnect passed. | 3.4 |
| **Q11b (answered):** empty threads have no native turn. Sampling Claude history requires experimentalApi and makes no upstream call through the capture handler. | 3.5 |
| **Q12 (Gemini, tested on 1.5.23):** Neon declined a request to quote a novel in the stock TUI. SQLite recorded a completed planner reply with `STOP_REASON_STOP_PATTERN`. A second direct ACP run declined the same request with `stopReason: end_turn`. Both are ordinary completion values. Neither identified the reply as a refusal. | 3.10 |

## 7. Migration order

Gemini does not show in `/model` until step 7. Each earlier step leaves the
current OpenAI and Claude behavior unchanged. Each step must pass the tests in
7.1, with the integration flags set.

1. **Shim for Backend A only (implemented).** With `CODEX_BRIDGE_GEMINI=1`,
   an interactive launch and a successful ACP probe, the TUI connects to the
   private shim socket. Each client connection has its own Backend A process
   and request IDs. Codex handles cancellation within that connection. Routing
   and compaction integration tests use the socket when the flag is set.
   Live checks on Codex 0.173.0 covered the combined picker, both usage rows,
   OpenAI → Claude → OpenAI recall across compaction, cold resume, and Q7. The prototype
   evidence and step 1 probe results are under `~/tmp/shim-spike/`.
2. **Ledger and refusal capture (implemented).** Both launch modes track
   model-written messages and calls. Real Codex integration tests exercise
   provider switches, cold resume, fork, rollback and compaction with
   controlled OpenAI and Claude refusals. Q9b also passed through live Pi
   and Claude. The Gemini portion of Q12 belongs to the ACP adapter.
3. **agy store (implemented).** `adapters/agy/guard.mjs` exposes import, export,
   and resume checks. The Gemini-only launcher uses the resume check.
   `node adapters/agy/check.mjs` verifies the installed executable.
   On agy 1.5.23 the live check also found the imported user and assistant
   text and the linked tool call and result in the recorded model input.
4. **Sync (implemented).** `adapters/codex/project.mjs` projects Gemini history.
   `session/sync.mjs` exports a terminal turn, journals its batch and injects
   it through the owning Codex connection. The shim recovers pending work on
   resume and before a new turn. Step 7 connects the live ACP dispatcher to
   this sync procedure. Q6b is answered in 3.3.
5. **Timeline (implemented).** Save terminal Gemini display items with sync. Merge, page and resume through the shim (3.4).
6. **Active history (implemented).** `session/capture.mjs` requests a sample and retrieves canonical history from the authenticated proxy (3.5).
7. **Enable Gemini (implemented).** Add the `agy` adapter, held selection (3.2), model list
   (Q13), approvals, interrupt and the error paths in 3.8. Add `gemini/*` to
   `model/list` only when these pass: exactly-once sync with a crash between
   each two steps, paging in both directions, resume, a late approval answer,
   and the zero-tool-run test in 3.9.
8. **Move the proxy files into `proxy/` (implemented).** Follow
   [provider-neutral-refactor.md](provider-neutral-refactor.md) for this step.
   Before a file moves, confirm each row of the table in 7.1 for that file.
9. **Documents (implemented).** Update `README.md` and `HISTORY.md`. Add the terms of service
   note and the import setting. Update `gemini-subscription-spike.md`: its "do
   not ship" decision is about the MCP relay prototype. Add the agent prompt
   for `agy` updates. Remove `gemini-tui/` and `spike/`.
10. **Remove the switch commands (implemented):** `handoff.mjs`, its tests, `parseSwitch`,
    and the `switch-to-*` code and help text in `launch.mjs`.

The live mixed-session test used real Codex and agy with a local Claude fixture.
The synthetic model adapter test registered a third Responses adapter, executed
two harmless commands, restarted Codex, switched to Claude and back, and
checked the encrypted continuation on the second call and both execution counts.
The update prompt is in [update-agy.md](update-agy.md).

### 7.1 Existing behavior that must not change

The table lists the fixes in the merged PRs for the OpenAI and Claude paths.
A default `npm test` skips the tests with real Codex and Pi. A step is
complete only when these also pass:

- `CODEX_ROUTING_INTEGRATION=1`: `routing.integration.test.mjs`,
  `compaction.integration.test.mjs`, `launch.integration.test.mjs`.
- `PI_ANTHROPIC_MODULE=<path>`: `pi-history.integration.test.mjs`.
- `CODEX_HANDOFF_INTEGRATION=1`: `handoff.integration.test.mjs`, until step 10.

| PR | Behavior | Files | Tests |
| --- | --- | --- | --- |
| #1 | Switch commands and handoff. Removed in step 10. | `handoff.mjs`, `app-server.mjs`, `launch.mjs` | `handoff.test.mjs`, `handoff.integration.test.mjs` |
| #2 | Canonical history; `/model` between OpenAI and Claude in one thread; names with no prefix go to OpenAI; foreign reasoning is not sent as native state; combined model picker. | `history.mjs`, `bridge.mjs`, `routing.mjs`, `model-catalog.mjs`, `launch.mjs` | `history.test.mjs`, `routing.test.mjs`, `model-catalog.test.mjs`, `bridge.test.mjs`, `routing.integration.test.mjs`, `launch.integration.test.mjs` |
| #2, #3 | Claude replay: tool results stay with their calls across user steering; an interrupted goal has exactly one result; turns with thinking only are left out; a history that ends in assistant output is retried with no prefill; working status during tool generation. | `history.mjs`, `bridge.mjs` | `history.test.mjs`, `bridge.test.mjs`, `pi-history.integration.test.mjs` |
| #4, #6 | A rate limit on a compaction for the previous model is retried on the selected model, also in a resumed session. | `compaction.mjs`, `bridge.mjs`, `routing.mjs` | `compaction.test.mjs`, `compaction.integration.test.mjs` |
| #5 | Inline tool declarations (`additional_tools`) in compacted history. | `history.mjs`, `bridge.mjs` | `history.test.mjs`, `bridge.test.mjs`, `pi-history.integration.test.mjs` |
| #7 | Readable Claude tool names; a call to a tool that is not declared goes to Codex unchanged. | `bridge.mjs` | `bridge.test.mjs` |
| #8 | Claude limits in `/status` through the backend proxy; waits for usage-limit resets; proxy secret; `SSL_CERT_FILE` is kept. | `backend.mjs`, `usage.mjs`, `limits.mjs`, `certs.mjs`, `bridge.mjs`, `launch.mjs` | `backend.test.mjs`, `usage.test.mjs`, `limits.test.mjs`, `bridge.test.mjs` |
| #9 | `agent_message` items go to Claude as user text; Claude usage is shared across sessions and backs off after a 429; wait notices show without debug mode. | `history.mjs`, `usage.mjs`, `warnings.mjs` | `history.test.mjs`, `usage.test.mjs`, `warnings.test.mjs` |
| #10 | The handoff working directory check resolves symlinks. Removed in step 10. | `handoff.mjs` | `handoff.test.mjs` |
| #11 | Goal objective items with no call ID go to Claude as user context. | `history.mjs` | `history.test.mjs`, `pi-history.integration.test.mjs` |
| #13 | Later code-mode `exec` outputs for one call go to Claude as user text. | `history.mjs` | `history.test.mjs` |

Where the new design touches these paths:

| Change | Paths at risk | Protection |
| --- | --- | --- |
| The shim (steps 1 and 7) | All of them, because the shim carries each app-server message. `/status` (#8) and the model picker (#2) also depend on the Backend A configuration. | The shim runs only when Gemini is available (2.3). Pass-through is the default (3.11). The integration tests run with and without the shim. |
| Ledger writes and `withOrigins` in the proxy (step 2) | Each model request. | A ledger error never fails a request (3.10). `origin` entries are removed before each projection. |
| Refusal rule (step 2) | Claude replay (#2, #3). | The sequence tests in 3.10. |
| Injected Gemini items in the rollout (step 4) | Compaction and its fallback (#4, #6); tool pairing for Claude (#3, #13). | Q6b. Each injected call has exactly one result (3.3). |
| Move to `proxy/` (step 8) | All proxy files. | Confirm each row of the first table for the file that moves. |
