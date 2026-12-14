# Updating the bridge for a new Antigravity CLI

Give this prompt to the agent working in the bridge checkout.

> Diagnose the change introduced by the installed agy update and restore Gemini switching in the stock Codex TUI. Read sections 3 and 4 of docs/architecture.md. Record the OS, Codex version, agy version, resolved executable path, SHA-256 and exact failing check. Keep a copy of the old executable if one is available. Keep diagnostic fixtures in a private directory under ~/tmp. Use synthetic prompts. Exclude credentials, real conversation content and live thinking signatures from reports and fixtures.
>
> Start with npm ci and node adapters/agy/check.mjs. Check ACP initialization, the advertised models and effort IDs, the SQLite user_version and sqlite_schema, the protobuf fields the adapter reads or writes, and replay. Use a fresh disposable home to create reference conversations with the new binary. Use SQLite backup for snapshots of open databases so committed WAL rows are included. Record which check changed and whether that change affects import, export, model selection, tool permissions, cancellation or resume.
>
> If the schema or wire format changed, derive the new manifest from the installed binary and fresh native conversations. Compare user input, assistant output, a linked tool call and result, a failed call and a long conversation. Check the order, content, status and IDs against ACP replay. Check which fields the model receives separately. Keep exact schema checks on each reused database and keep the per-import replay check. Unknown schemas must still refuse resume. Never repair an existing user conversation or the shared picker index to make the check pass.
>
> Keep all live inference in the official agy runtime. Use ACP directly without relaying live tools to Codex (forward only translated Codex MCP server definitions in mcpServers during turns, and keep mcpServers empty during verification checks). Preserve the separate import setting. If Google has changed its terms, document what the current terms say about an ACP UI and what remains unspecified about private store imports.
>
> Run the guard again from a fresh verification cache. Run the regression suite with CODEX_ROUTING_INTEGRATION=1 and CODEX_AGY_INTEGRATION=1, once with CODEX_BRIDGE_GEMINI=0 and once with it set to 1. Set PI_ANTHROPIC_MODULE to the installed Pi Anthropic Messages module. When authorized to spend one Gemini turn and create a disposable conversation under the signed-in home, run node adapters/agy/check.mjs --live. The mixed-session test is CODEX_AGY_LIVE=1 node --test gemini.integration.test.mjs and also uses a Gemini turn.
>
> Update the tested-version notes and add a regression test for the specific failure. Report the old and new behavior, files changed, commands run and unverified cases. State whether verification reached the actual model input or only ACP replay.
