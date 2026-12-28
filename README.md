# Codex Claude Bridge

Use Claude, OpenAI and Gemini in the stock Codex TUI. Choose a model with
`/model` and continue in the same thread. Claude uses your Pi login, OpenAI
uses your Codex login, and Gemini runs through the official Antigravity CLI.
The default model is `anthropic/claude-opus-5-6` with medium reasoning effort.

## Installation

Requirements: Node.js 22.16 or newer, the `codex` and `pi` CLIs on `PATH`, and
Anthropic access configured in Pi, and OpenAI access configured with `codex login`.
`openssl` is optional. It is necessary only to show Claude and Gemini limits in `/status`.
The combined model picker and routing are tested with Codex 0.173.0 and Pi 1.7.0.
Use Pi 1.3.0 or newer. Pi's catalog service sends older Pi versions an older
Anthropic model list, so newer models such as `claude-fable-5-2` are missing
from `/model` even after `pi update --models`.

Install those CLI versions if they are not already available:

```bash
npm install -g @openai/codex@0.173.0 @earendil-works/pi-coding-agent@1.7.0
```

For Pi's managed install, run `pi update`, then `pi update --models`.

Clone this repository and enter its directory:

```bash
git clone https://github.com/bigbizze/codex-claude-bridge.git
cd codex-claude-bridge
```

Run `npm ci` to install the bridge dependencies.
Start `pi` and run `/login anthropic` to configure authentication, then exit Pi.
Credentials stay in Pi's auth store; do not copy them into this checkout.

From the checkout, run:

```bash
node --test bridge.test.mjs
node launch.mjs --check
node launch.mjs
```

To use `codex-claude` from any directory, add an alias to `~/.bashrc` with the
absolute path to your checkout. Replace the example path below:

```bash
alias codex-claude='node "/absolute/path/to/codex-claude-bridge/launch.mjs"'
```

Open a new Bash shell or run `source ~/.bashrc` to load the alias. Moving the
checkout requires updating this alias. The bridge does not require a separate
OpenAI API key when using your ChatGPT login. Anthropic usage is billed through
Pi's configured account; OpenAI usage uses your Codex account or API key.

## Usage

```bash
codex-claude
codex-claude exec 'Explain this project'
codex-claude -c model_reasoning_effort='"high"'
codex-claude -c model_reasoning_effort='"xhigh"'
codex-claude -c model_reasoning_effort='"max"'
codex-claude --check
```

`--check` starts the bridge and asks Codex to parse both model catalogs. It makes no model inference request. `CODEX_CLAUDE_MODEL` selects another authenticated `anthropic/` starting model. Codex sandbox and approval settings apply to OpenAI and Claude turns.

The effort picker includes extra high (`xhigh`) and `max` when Pi's model metadata
maps those values to native provider levels. Claude Opus 5.5 supports both.
Medium remains the default. Restart the bridge to load an updated picker.

## Gemini in the same thread

Sign in with the official `agy` CLI. Start `codex-claude` in a terminal and
open `/model`. The picker shows the Gemini 4 families and effort levels
advertised by your installation. Model availability for your account is
checked by Antigravity when you send a prompt. The mixed-session route was
tested with Codex 0.173.0 and agy 1.5.23 on Linux.

If `agy` cannot sign in when the shared service starts, for example before the
login keyring is unlocked, the picker shows the models from the last successful
start. The bridge checks `agy` again when you select a missing Gemini model or
send a Gemini prompt.

Earlier Codex turns are imported into a new Gemini conversation by default.
To turn store import off:

```sh
CODEX_BRIDGE_AGY_IMPORT=0 codex-claude
```

With import off you can start a fresh Gemini conversation. When earlier
history cannot be imported, choose whether to start Gemini with no earlier
history or cancel. The bridge keeps the original thread. Completed Gemini
turns are saved in agy and added to Codex history so OpenAI and Claude can
use them. Images go both ways: Gemini receives pasted or local images and
images from earlier turns, and images sent to Gemini reach OpenAI and Claude
history. Resume through the bridge to see the merged timeline. A new
Gemini-first thread is named after its first prompt so Codex can save it before a turn.
Your Codex user and repository skills are available to Gemini under their Gemini
names, for example `$pr:review:no-file` becomes `/pr-review-no-file`. When a skill
with the same Gemini name already exists in `~/.gemini/config/skills` or the
workspace, Gemini uses that skill.
Enabled local MCP servers from your Codex config are forwarded to Antigravity
over ACP (stdio, and HTTP when advertised). Antigravity spawns and connects to
those MCP servers directly per turn, so stateful servers such as Playwright keep
tab and DOM state across steers within one turn or `/goal` run and reset between
separate turns. MCP servers with Codex `enabled_tools` or `disabled_tools`
filters are skipped for Gemini with a warning because Antigravity cannot enforce
per-tool MCP filters. Image outputs from Gemini MCP tools sync to Claude and OpenAI as
text references, and image outputs from Claude or OpenAI MCP tools import into
Gemini as `[image omitted]` placeholders.
Set `CODEX_BRIDGE_GEMINI=0` to use the direct Codex launcher.

Antigravity runs its own tools under its own permissions. Codex displays tool
activity and permission requests. With `--yolo` (approval policy `never` and full
filesystem access), Antigravity runs with `--dangerously-skip-permissions` and
asks no permission questions. With `never` and a restricted sandbox, the bridge
denies Gemini tool requests that require approval and shows a warning. Backend stderr goes to `app-server.log` in the launcher's temporary
directory (removed on exit). Rejected bridge RPCs are logged as JSON lines (without prompt parameters) to
`${XDG_STATE_HOME:-~/.local/state}/codex-claude-bridge/bridge.log` (mode `0600`, rotated to `bridge.log.old` above 1 MB) in interactive mode,
or to stderr in `--serve` mode. You can steer an active Gemini turn (including `/goal` runs) by sending a message mid-turn; the bridge waits for any running tools or open permission prompts to finish before redirecting Gemini in the same turn. If a Gemini turn produces no content for 10 minutes (3 minutes after a backgrounded command, or `CODEX_GEMINI_IDLE_MS` when set), the bridge warns you and sends one `[bridge]` check-in prompt in the same turn; a second idle period ends the turn (or pauses a `/goal` with a `/goal resume` warning). Press Esc to interrupt immediately; interrupting a Gemini `/goal` turn emits a pause warning with cumulative usage and a `/goal resume` hint. Finish the active
turn before changing providers. Fork, `/side` and revert keep the Gemini turns
before the cut point. A fork continues the Gemini conversation in its own copy.
While Gemini is selected, `/compact` waits for an active Gemini turn to
finish syncing. The thread’s backing Claude or OpenAI model then summarizes the
history. Switch to Claude or OpenAI before using `/review`.

Google expressly permits wrapping the unmodified runtime with a third-party
UI over ACP. The bridge leaves Google credentials and live tool execution
inside agy. The published terms do not expressly address creating a new
private conversation database for history import. Import is on by default; set `CODEX_BRIDGE_AGY_IMPORT=0` to turn it off. A
successful schema check establishes technical compatibility. [Antigravity terms](https://antigravity.google/terms/)

Run `node adapters/agy/check.mjs` after an update. The guard checks the
executable, schema, used protobuf fields and replay in a temporary home.
The bridge creates a new database per import and resumes it by ID. It checks the
stored tool calls and results even when agy omits a result from its ACP replay. If the
saved schema differs, it refuses to resume. To verify the actual model input
with a disposable conversation and one Gemini turn, run
`node adapters/agy/check.mjs --live`. [Prompt for an agent handling an agy update](docs/update-agy.md)

## Switch providers

Use `/model` and choose an OpenAI model such as `openai/gpt-6-astra`, or choose an
`anthropic/` model to switch back. Finish or interrupt the current turn first.
The bridge routes the next request to the selected provider without creating
a new conversation. OpenAI model names, context limits, instructions, and effort
choices come from the installed Codex binary's bundled catalog. Upgrade Codex
and restart the bridge to update that list. The bridge removes the `persistent`
effort, because Codex changes `/goal` for every model when one model offers it.

Picker names are the exact provider-prefixed slugs (`anthropic/claude-opus-5-5`,
`openai/gpt-6-astra`). The picker starts with the latest available release of each
pinned family, in this order: Claude Fable, Claude Opus, GPT Astra, Gemini
Carbon, Gemini Neon. Other current families follow, then unrecognized names,
then older releases. Missing families are skipped. Older Claude releases are
sorted by family and version; older OpenAI releases keep their catalog priority.
Latest entries are selected from available
models, not a fixed list of releases. Hidden models remain hidden. The bridge
strips `openai/` for upstream requests; existing sessions using unprefixed OpenAI
slugs still work.

For an existing bridge conversation, exit its old client and resume through the
updated launcher, then use `/model`:

```bash
codex-claude resume <session-id>
```

When Codex switches to a smaller context window, it may first ask the previous
model to compact the conversation. If that request is rate limited (429), the
bridge retries compaction once with the model selected for the current turn.
This also covers automatic pre-turn compaction for a model compatibility change.
The retry uses the destination's normal credentials and history adapter. A
destination error, including a context-size error, is returned to Codex.

The fallback requires Codex's compaction metadata and persisted
`thread_settings_applied`/`task_started` records (tested with Codex 0.164.0).
The bridge reads those records under `CODEX_HOME` without changing them and
matches the exact thread and turn. It does not guess from the launch model,
reroute ordinary requests, or retry after output has begun. If the selection
cannot be verified, the original error is preserved. Restart an existing bridge
to load this fix, resume the conversation, and select the destination with
`/model` before retrying your prompt.

The saved session retains both providers' original reasoning items. Both routes
import the active history into a provider-neutral canonical format, then use
separate destination adapters. Each outgoing request omits the other provider's encrypted reasoning and keeps readable
summaries as historical text. Legacy Claude custom-tool item IDs are normalized
to OpenAI's `ctc_` prefix on outgoing requests; tool call/result associations and
saved IDs are preserved. Switching back reuses the original reasoning items
still present in the active history, including after a restart; no positional
patch or separate sidecar is needed. Claude model associations are retained so
Pi can normalize reasoning when changing between different Claude models.
Normal Codex compaction can still replace old active context with a summary.
Codex owns the native session file.

The canonical format also imports Anthropic Messages and saved Claude Code and
Codex transcripts while retaining all original fields and archive bytes. See
[Canonical conversation history](HISTORY.md) for the schema, adapter contracts,
and the distinction between lossless archives and active model input.

OpenAI requests use Codex's authentication and refresh handling. The bridge sends
them to the ChatGPT Codex endpoint for a ChatGPT login, or the OpenAI API for an
API key. It does not inherit a custom OpenAI proxy/base URL from Codex config.
Keep launching mixed sessions through `codex-claude`; plain `codex resume` does
not perform this request conversion.

## Runtime

Each launch starts one Pi RPC process with only this project's `proxy/extension.ts` enabled. That extension serves the Responses API directly on an OS-assigned loopback port. The Codex process receives a random per-launch token in a separate `x-codex-bridge-token` header, leaving its normal OpenAI authorization header intact. The bridge token is never forwarded to OpenAI. Ports and services are never shared between launches. The launcher stops its Pi process and removes its temporary catalogs when Codex exits.

Pi owns Anthropic authentication and token refresh. Claude requests use `ctx.modelRegistry.streamSimple()` with reasoning effort supplied directly. OpenAI requests and responses retain the native Responses protocol, including tool records and OpenAI reasoning state. Codex owns OpenAI authentication and refresh; the bridge does not read or write its credential store. There are no runtime npm dependencies in this project, no edits to installed packages, and no patch-package step.

The launcher generates a Codex model catalog using Pi's model names, input modalities, reasoning support, and context limits. This avoids the model metadata fallback warning. `proxy/codex-instructions.md` preserves Codex's generic coding instructions, copied from OpenAI Codex tag `rust-v0.156.1`, `codex-rs/models-manager/prompt.md`. Its obsolete shell-based apply_patch example was replaced with the custom tool input format. See `LICENSE.codex` for the source license.

Thinking blocks and provider signatures are encrypted into Responses reasoning items so tool loops can continue after a restart. The encryption key is stored at `${XDG_STATE_HOME:-~/.local/state}/codex-claude-bridge/reasoning.key` with mode 0600. Keep this key if you need to resume bridge sessions. Pi OAuth credentials remain in Pi's own auth store.

## Shared service

`launch.mjs --serve <socket>` runs one bridge for all `codex` launches. The
`codex` launcher in `bin/codex.mjs` connects to
`$XDG_RUNTIME_DIR/codex-bridge/app.sock` on Linux or
`~/Library/Caches/codex-bridge/app.sock` on macOS. If `XDG_RUNTIME_DIR` is set,
it is used on both systems. On Linux without it, the folder is under
`$TMPDIR/codex-<uid>`. Set `CODEX_BRIDGE_SOCKET` to use
another path. The socket folder must be private (`0700`) and owned by you. If
the service restarts, open TUIs reconnect by themselves when the socket folder
stays in place. In shared-service mode, Gemini MCP forwarding resolves
`mcp_servers` config and environment variables from the shared service process
rather than per-client `-c` flags. Known `--serve` limitations: if the launcher
is killed with `SIGKILL`, `codex app-server --listen` ignores stdin EOF and can
remain running as an orphan until stopped; and if a `thread/inject_items` sync
times out after 30 s, the persistent `app-server` process stays alive across
client reconnects, so recovering that thread requires restarting the shared
service.

New threads start in the folder where you ran `codex`. The launcher gives this
folder to the service and does not pass `-C` to Codex, because Codex refuses
`/resume` for sessions from other folders when a remote TUI has `-C`. For this
reason the resume list has no `Cwd` filter and shows sessions from all folders.
Type part of a folder path to search for its sessions. If you pass `-C` yourself,
the filter and the restriction both return.

When a folder has no saved trust decision, the launcher does pass `-C`, because a
remote TUI asks about trust only then. `/resume` for other folders works after you
answer and start `codex` again.

With `tui.resume_cwd = "current"` in the Codex config, a remote TUI needs `-C` to
resume. Run `codex -C .` or remove that setting.

All launches share one service config, but a launch can switch an MCP server
from that config on or off for the threads it opens:

```bash
alias codex-playwright='codex -c mcp_servers.playwright-ext.enabled=true'
```

The service accepts only `mcp_servers.<name>.enabled=true|false` for this.
Codex applies the value when a thread loads, and also when you resume a loaded
thread that no other session has open. If another session still has the
thread open, the resume stops with an error that tells you to close that
session. A sub-agent that is still running keeps its earlier MCP servers until
it ends.

The bridge saves the switches of the last launch that opened each thread. A
client without a launch, such as codex-phone, loads the thread with the same
MCP servers. This keeps a later `codex-playwright resume` working when another
client loaded the thread first, for example after a service restart.

On Linux, run it as a systemd user unit, for example
`~/.config/systemd/user/codex-bridge.service`:

```ini
[Service]
Environment="CODEX_BRIDGE_STOCK_CODEX=/path/to/stock/codex"
RuntimeDirectory=codex-bridge
RuntimeDirectoryMode=0700
RuntimeDirectoryPreserve=restart
WorkingDirectory=%h
ExecStart=/path/to/node /path/to/codex-claude-bridge/launch.mjs --serve %t/codex-bridge/app.sock --yolo
Restart=on-failure
[Install]
WantedBy=default.target
```

On macOS, run it as a launchd agent. Create the socket folder first with
`mkdir -m 700 ~/Library/Caches/codex-bridge`, then save
`~/Library/LaunchAgents/codex-bridge.plist` and load it with
`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/codex-bridge.plist`.
Use full paths in the plist, because launchd does not expand `~` or
variables. Do not use `$TMPDIR` for the socket folder. macOS clears it at boot
and removes files in it that are older than 3 days:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>codex-bridge</string>
  <key>ProgramArguments</key><array>
    <string>/path/to/node</string><string>/path/to/codex-claude-bridge/launch.mjs</string>
    <string>--serve</string><string>/Users/you/Library/Caches/codex-bridge/app.sock</string><string>--yolo</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>CODEX_BRIDGE_STOCK_CODEX</key><string>/path/to/stock/codex</string>
    <key>PATH</key><string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>
  </dict>
  <key>WorkingDirectory</key><string>/Users/you</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
</dict></plist>
```

## Usage limits

`/status` shows your Claude and Gemini subscription limits (5-hour and weekly)
below the ChatGPT limits. Codex reads limits only from its ChatGPT backend, and
it requires HTTPS for that backend. So each launch does these steps:

1. It creates a CA and a `localhost` certificate with `openssl`, valid for 30
   days, in the temporary run folder. It deletes the CA private key after it
   signs the certificate, so the CA cannot sign other certificates.
2. Pi serves a loopback HTTPS proxy. The proxy sends every request to
   `https://chatgpt.com` without changes. In the `/wham/usage` response, it
   adds a `claude` entry from Anthropic's usage endpoint and, when `agy` is
   available and `CODEX_BRIDGE_GEMINI` is not `0`, a `gemini` entry from
   `agy usage --json`. Each `/status` asks both providers for a fresh reading.
   Each bridge session runs its own
   Pi process, so all sessions share the last reading and request timing in
   `${XDG_STATE_HOME:-~/.local/state}/codex-claude-bridge/claude-usage.json`
   and `gemini-usage.json` (mode 0600). Across sessions, each provider is read
   at most once every 30 s. After a rate limit or failure, reads pause for 1
   minute, then 2, 4 and so on up to 15 minutes, and the last good reading from
   the past 10 minutes is shown instead.
3. Codex starts with `chatgpt_base_url` set to the proxy and
   `CODEX_CA_CERTIFICATE` set to the CA. This adds one trusted CA for that
   Codex process only. The system certificates stay trusted. If you already set
   `CODEX_CA_CERTIFICATE` or `SSL_CERT_FILE`, the bridge adds its CA to a copy
   of that file. The proxy accepts only requests whose path starts with a
   per-launch secret. This secret is in the Codex command line, so it is not
   the bridge token. The proxy adds no credentials, so a user who can read the
   secret can see only your Claude and Gemini usage. If you use TLS inspection,
   set `NODE_EXTRA_CA_CERTS` for the bridge so the proxy can reach `chatgpt.com`.

If `openssl` is missing, or a provider usage read fails and there is no reading
from the past 10 minutes, `/status` omits that provider's row.
`codex-claude --check` shows when a provider usage read is backed off and when
the next read is allowed. Set `CODEX_BRIDGE_STATUS=0` to turn this off. Claude
and Gemini limits do not appear in the status line or in `/usage` analytics.

When a model reaches its usage limit before it sends any output, the bridge
can wait until the limit resets and then send the same request again. Codex
shows `Working` during the wait, and the turn continues after the reset. The
launcher also prints the model, reset time and remaining minutes to stderr when
the wait starts, and a message when it retries. These notices appear even without
`CODEX_PI_DEBUG`; they do not change Codex's `Working` label. Press Esc to cancel
the wait. For example: `[pi-codex] anthropic/claude-opus-5-5 usage limit reached;
waiting until 04:00 PM (25 min)`. The
bridge gets the reset time from the provider usage endpoint (for OpenAI, first
from the error). It waits for the latest reset of the full windows that apply
to the model, for example the 5-hour, weekly and model-specific weekly limits. It waits in steps of 1 minute against the wall clock, so it
also works after the computer sleeps. Press Esc to stop the wait. Set
`CODEX_PI_DEBUG=1` to see the reason and the reset time in the bridge log.

| Variable | Default | Effect |
| --- | --- | --- |
| `CODEX_BRIDGE_WAIT_CLAUDE` | on | Set to `0` to fail Claude limit errors at once. |
| `CODEX_BRIDGE_WAIT_OPENAI` | off | Set to `1` to wait for OpenAI limits. When on, Codex cannot offer its own limit options, such as a model switch, for that request. |
| `CODEX_BRIDGE_WAIT_MAX` | `6h` | Longest wait, for example `90m` or `2h`. A number without a unit is minutes. A later reset fails at once. An invalid value uses `6h` and causes a warning. |

The bridge waits at most 3 times for one request, so one request can wait
for up to 3 times `CODEX_BRIDGE_WAIT_MAX`. A limit error after output
has started fails the turn as before.

Both usage endpoints are undocumented, so a provider can change them. If that
occurs, nothing else stops: `/status` shows the ChatGPT limits only, and a
limit error is returned at once instead of a wait. The bridge records each
changed format, removed endpoint or proxy certificate failure, and prints the
list after Codex exits under `codex-claude-bridge warnings`. Network failures
and temporary server errors are not in this list.

`codex-claude --check` also reads the Claude and Gemini usage sources and the
ChatGPT limits through the `/status` proxy. It makes no model request, so it
uses no usage. It exits with an error if a format changed or if Codex does not
show a row for an available provider.

## Supported and unsupported operations

Supported: text, base64 images, developer instructions, streamed output, namespace/function/custom tools (including apply_patch), tool results, reasoning effort, reasoning signature replay, cache-aware token usage, cancellation, full-history resume, and multi-agent messages.

Codex multi-agent sessions send messages between agents as `agent_message` input items. Claude receives each one as user text: the plain header (message type, task name, sender) and the payload. When an OpenAI model wrote the message, Codex encrypts the payload for OpenAI models only, so Claude sees a placeholder in its place. OpenAI models receive the item unchanged.

Claude receives readable tool names: `functions` tools keep their names, other namespaces become `<namespace>__<name>`, and characters outside `[a-zA-Z0-9_-]` become `_`. Tool names that are equal when case is ignored are rejected, because Pi's Claude OAuth transport maps returned names without case sensitivity. When Claude calls an undeclared name, the bridge sends that name to Codex unchanged. Codex returns `unsupported call: <name>` as the tool result, and Claude can correct the call in the same turn. The bridge never maps an unknown name to a declared tool.

For Claude, unsupported requests fail explicitly: provider-hosted tools, remote image URLs, input files, Responses compaction items, background Responses jobs, previous_response_id continuation, and forced tool selection. Codex's native web search stays disabled for mixed sessions so their histories can return to Claude. Local/MCP tools can still run through Codex. Claude custom grammar tools are adapted to a JSON string argument; the provider does not enforce the original grammar.

The request limit is 16 MiB. Model requests time out after 10 minutes without
provider activity. A usage-limit wait does not count toward this timeout. Each provider event resets this timer; local SSE heartbeats
do not. An active response can run longer than 10 minutes. Network errors and
interrupted/incomplete responses remain errors. A simple successful prompt does
not establish compatibility with every Codex feature.

## Updates and troubleshooting

To update the bridge, exit any running bridge sessions and run these commands
from your repository checkout:

```bash
git pull --ff-only
node --test bridge.test.mjs
node launch.mjs --check
```

Restart `codex-claude` after the update. Your existing alias still works.
For Claude requests, results from in-flight tools are grouped directly after
their calling assistant message, even when user steering arrives first. Saved
history retains its original order. Duplicate call IDs or results are rejected
locally before inference.

If a saved conversation repeatedly fails with `unexpected tool_use_id` after a
pause or interruption, update the bridge, exit the old client/bridge process,
and run `codex-claude resume <session-id>`. Updating files alone does not reload
the code in a running bridge. The pairing fix repairs the outgoing request on
each replay; do not delete tool records, roll back turns, or replace the session.
Before recovery, keep a private backup of the full session JSONL, its parent
rollouts (if its session metadata contains `history_base` or `forked_from_id`),
and the existing `reasoning.key` described above. Follow parent references
recursively: paginated forks may require their source rollouts to reload.
Never regenerate the key to repair this error.

To check interruption replay through the installed Pi's actual Anthropic
serializer without credentials or network requests:

```bash
PI_ANTHROPIC_MODULE=/absolute/path/to/pi-ai/dist/api/anthropic-messages.js \
  node --test pi-history.integration.test.mjs
```

For Claude requests with thinking enabled, the bridge requests Anthropic's
`updates` display mode. Codex shows progress as commentary. This mode omits
reasoning summaries. The bridge keeps the signed blocks for replay.

Assistant text before a tool call is marked as commentary so Codex can show its
working indicator while the tool input is generated. Final responses are marked
as final answers.
The bridge adds a user continuation message when a retry ends with retained
assistant text. It omits unfinished thinking-only assistant turns from provider
requests, because Claude rejects those turns. Existing conversation files are
preserved. Pi can retry failed connection attempts twice before response
streaming starts. It does not repeat a response after streaming starts.
This updates only the bridge, not Codex or Pi. If Git reports local changes or
divergent history, resolve those before retrying; do not discard your changes.

Validated with Codex 0.173.0, Pi 1.7.0, and Node 24.22.3. The Pi 0.87.1 to 1.5.2 upgrade did not require bridge changes.

| Change | What to check |
| --- | --- |
| Codex upgrade | Run `codex-claude --check`, then a small tool call. Responses events, tool schemas, catalog fields, and the generic coding prompt can change. |
| Codex features that use the ChatGPT backend fail | Set `CODEX_BRIDGE_STATUS=0` to remove the `/status` proxy, then run `codex-claude --check`. |
| `codex-claude-bridge warnings` after exit | Each line gives the cause and the fix. A changed format means a provider changed a usage endpoint: Claude limits in `/status` and limit waits stay off until the bridge is updated. Other features work. |
| Pi upgrade | Run `codex-claude --check`. The extension API, model catalog, and authentication transport can change. |
| Claude access error | Run `pi auth check --provider anthropic`; use `/login anthropic` in Pi if needed. Subscription limits and model availability still apply. |
| OpenAI access error | Run `codex login`, then restart the bridge. OpenAI access uses Codex credentials, not Pi credentials. |
| OpenAI models missing from `/model` | Exit the old bridge process, resume with the updated `codex-claude`, and run `codex-claude --check` if the list is still missing. |
| New Claude model/client-version error | Update Pi; its provider transport owns the client version. Updating Claude Code alone does not update Pi's transport. |
| New Claude model missing from `/model` | Check `pi --version`. Pi versions before 1.3.0 receive an older model catalog. Run `pi update`, then `pi update --models`, and restart the bridge. |
| Node/PATH change | Ensure `node`, `pi`, and `codex` are available in the same shell. The alias depends on this project remaining at its current path. |
| Existing old session | Exit and relaunch it. A running Node process keeps its already-loaded implementation. |

Run `npm test` for local protocol tests. Set `CODEX_PI_DEBUG=1` for provider completion/error diagnostics on stderr; the bridge does not write prompt or credential logs.

## License

The bridge code is licensed under MIT; see `LICENSE`.
`proxy/codex-instructions.md` is derived from OpenAI Codex and retains its Apache-2.0
license; see `LICENSE.codex` and `NOTICE`. Its source and modification are
described above. The package metadata identifies this combination as
`MIT AND Apache-2.0`.
