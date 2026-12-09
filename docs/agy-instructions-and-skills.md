# Codex instructions and skills in Gemini turns

Status: investigation notes. No code change yet.

## Question

When a Codex session switches to a `gemini/*` model, how do the Codex
`AGENTS.md` instructions and Codex skills reach `agy`? And can `agy` receive
them as if they were its own, so it treats them the way it treats its own
`GEMINI.md` and skills?

## What happens today

- **Skills.** Codex skills already reach `agy` as `agy` skills (3.3 and 3.9 in
  `architecture.md`). On each turn the shim copies each enabled Codex user or
  repository skill into a folder under the state directory and starts `agy`
  with `--add-dir <folder>`. A skill item or `$name` mention in the prompt
  becomes `/name`. A skill whose `agy` name `agy` already finds by itself is
  not copied, and its mention goes to the existing skill. Codex system and
  plugin skills are left out.
- **AGENTS.md.** Codex resolves its instruction chain (global `AGENTS.md`, then
  project docs) and sends it as a `user` message in its context.
  `importableConversation` (`session/gemini-turn.mjs`) drops `developer` and
  `system` messages but keeps that `user` message. So when the bridge imports
  Codex history into the `agy` store (4.1), the instructions reach `agy` as
  imported conversation content, not as `agy` system instructions.
- **No import, no instructions.** Nothing is imported on a Gemini-first thread,
  with `CODEX_BRIDGE_AGY_IMPORT=0`, or after the user picks "Start Gemini with
  no earlier history". In those turns the Codex `AGENTS.md` chain does not
  reach `agy` at all.
- **agy's own loading.** `agy` also loads its own files as usual: the global
  `~/.gemini/GEMINI.md`, an `AGENTS.md` or `GEMINI.md` in the workspace, and its
  own skills folder. The bridge does not turn this off.

## Problems found

1. **Duplication.** If a user keeps the same text in `~/.codex/AGENTS.md` and
   `~/.gemini/GEMINI.md`, or the repo has an `AGENTS.md`, Gemini can see the
   same instructions twice: once as `agy` system instructions and once as
   imported history. We did not verify how `agy` dedupes or ranks them.
2. **Wrong role.** Codex instructions arrive as imported user history, not as
   system instructions. The model may give them less
   weight than its own instructions, and they can be summarized away when the
   conversation is compacted.
3. **Missing instructions.** On turns with no import (see above), Gemini gets
   only `agy`'s own `GEMINI.md` and `AGENTS.md`. A user who keeps instructions
   only in `~/.codex/AGENTS.md` loses them.
4. **No fidelity check.** We have not compared a Gemini turn under the bridge
   with the same task run in `agy` directly. So we cannot say how close the
   behavior is.

## Options considered

### A. Per-session `--gemini-dir` overlay

Start `agy acp --gemini-dir <temp dir>`. Fill the temp dir with symlinks to the
real `~/.gemini` contents, but swap in a generated `GEMINI.md` (from Codex's
resolved instructions).

Conflicts with `architecture.md`:

- **3.9 (terms of service).** Account and login files can live under
  `~/.gemini`, depending on the platform. On macOS the login is in the
  keychain, and `acp-check.mjs` keeps `HOME` real for that reason while it
  isolates `--gemini-dir`. Linking the whole `~/.gemini` tree can expose these
  files through a folder the bridge made, which comes close to the bridge
  handling `agy` credentials. 3.9 forbids that.
- **4.1, 4.2, 3.4 and 3.11 (store paths).** Import, export, resume reads and
  fork copies use fixed paths under the real `~/.gemini`
  (`adapters/agy/store.mjs`). A different Gemini dir splits the store, so
  imports and conversation lookups miss.
- **Symlink writes.** If `agy` saves a file by writing a temp file and renaming
  it, the rename replaces the symlink. The change then stays in the temp dir
  and is lost.
- **4.3 (version guard).** Any `agy` behavior the bridge depends on needs a
  probe in the guard. Overlay behavior would need new probes.
- **4.1 (import).** Moving `AGENTS.md` out of imported history means removing
  Codex's `user` instruction message in `importableConversation`.

Result: not recommended as a first step.

### B. Use `agy` flags without moving the Gemini dir

`agy acp` has flags that might supply instructions and skills without touching
the home folder:

- `--agent`: picks an agent for the ACP session. It might accept a custom
  agent with its own instructions.
- `--include-default-customizations` (default true): setting it to false might
  turn off `agy`'s own `GEMINI.md` and skills. On a switch from Backend A, the
  imported `AGENTS.md` message still duplicates any instructions given by flag,
  unless the import removes it (4.1). Global skills remained visible in the probe described below.
- `--add-dir`: already used for the Codex skills folder. Open question: does
  `agy` also load an `AGENTS.md` or `GEMINI.md` from a folder given this way?
  If so, a generated instructions file in the same folder would give Codex
  instructions on every turn, including turns with no import.

In probes with agy 1.5.23, global skills stayed visible with
`--include-default-customizations=false` and with a custom agent configured
with `inheritCustomizations: false`. These probes did not establish which
instruction takes precedence when the same text arrives through two paths.
Any behavior the bridge relies on needs a version-guard probe (4.3).

### C. Keep the current approach and turn off agy's own loading

Keep importing instructions, but start `agy` with
`--include-default-customizations=false`, if that flag does what its name says.
On a switch from Backend A this fixes the duplication only, and instructions
still arrive with the wrong role. On turns with no import, Gemini would get no
global or workspace instructions at all. Not recommended.

### D. Do nothing, document the behavior

Tell users to keep Codex `AGENTS.md` and Gemini `GEMINI.md` in sync, or to keep
only one of them, and accept the differences.

## Suggested next steps

1. Run read-only checks of `--agent`, `--include-default-customizations`, and
   instruction files in an `--add-dir` folder, with a throwaway Gemini dir (`agy acp --gemini-dir <temp>`), with
   `HOME` unchanged and no credentials copied.
2. Test whether duplicate instructions actually reach the model: put a
   different marker in `GEMINI.md` and in `AGENTS.md`, run one turn, and read
   `gen_metadata` (`chatModel.messagePrompts`, as `adapters/agy/check.mjs`
   does) to see which markers reach the model and in which role. Do not rely
   on the model's own report.
3. If option B works, design it against 3.9, 4.1 and 4.3, and add guard
   probes before shipping.
