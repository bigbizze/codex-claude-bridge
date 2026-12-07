# Codex instructions and skills in Gemini turns

Status: investigation notes. No code change yet.

## Question

When a Codex session switches to a `gemini/*` model, how do the Codex
`AGENTS.md` instructions and Codex skills reach `agy`? And can `agy` receive
them as if they were its own, so it treats them the way it treats its own
`GEMINI.md` and skills?

## What happens today

- **Skills.** When the user mentions a skill, `adapters/agy/prompt.mjs` looks it
  up with Codex `skills/list`, reads its `SKILL.md`, and puts the full text into
  the prompt inside `<skill><name>...</name><path>...</path>...</skill>` tags.
  To `agy`, this is ordinary user prompt text. It is not a skill that `agy`
  loaded.
- **AGENTS.md.** Codex resolves its instruction chain (global `AGENTS.md`, then
  project docs) and sends it as part of its own context. When the bridge
  imports Codex history into the `agy` store (4.1 in `architecture.md`), those
  instructions reach `agy` as imported conversation content. They are not
  `agy` system instructions.
- **agy's own loading.** `agy` also loads its own files as usual: the global
  `~/.gemini/GEMINI.md`, an `AGENTS.md` or `GEMINI.md` in the workspace, and its
  own skills folder. The bridge does not turn this off.

## Problems found

1. **Duplication.** If a user keeps the same text in `~/.codex/AGENTS.md` and
   `~/.gemini/GEMINI.md`, or the repo has an `AGENTS.md`, Gemini can see the
   same instructions twice: once as `agy` system instructions and once as
   imported history. We did not verify how `agy` dedupes or ranks them.
2. **Wrong role.** Codex instructions and skills arrive as user or history
   text, not as system instructions or skills. The model may give them less
   weight than its own instructions, and they can be summarized away when the
   conversation is compacted.
3. **Two skill sources.** A Codex skill pasted into the prompt and an `agy`
   skill with a similar name can both apply in one turn.
4. **No fidelity check.** We have not compared a Gemini turn under the bridge
   with the same task run in `agy` directly. So we cannot say how close the
   behavior is.

## Options considered

### A. Per-session `--gemini-dir` overlay

Start `agy acp --gemini-dir <temp dir>`. Fill the temp dir with symlinks to the
real `~/.gemini` contents, but swap in a generated `GEMINI.md` (from Codex's
resolved instructions) and a skills folder made from the Codex skills.

Conflicts with `architecture.md`:

- **3.9 (terms of service).** Credentials live under the Gemini dir. A copied
  or linked folder that holds them comes close to the bridge handling `agy`
  credentials, which 3.9 forbids.
- **4.1 and 3.8 (import paths).** The importer and recovery code use fixed
  paths under the real `~/.gemini`. A different Gemini dir splits the store, so
  imports and conversation lookups miss.
- **Symlink writes.** If `agy` saves a file by writing a temp file and renaming
  it, the rename replaces the symlink. The change then stays in the temp dir
  and is lost.
- **4.3 (version guard).** Any `agy` behavior the bridge depends on needs a
  probe in the guard. Overlay behavior would need new probes.
- **3.3 and 4.1 (projection and replay).** Instructions would move out of the
  replayed history, so the projection and replay rules would change.

Result: not recommended as a first step.

### B. Use `agy` flags without moving the Gemini dir

`agy acp` has flags that might supply instructions and skills without touching
the home folder:

- `--agent`: picks an agent for the ACP session. It might accept a custom
  agent with its own instructions.
- `--include-default-customizations` (default true): setting it to false might
  turn off `agy`'s own `GEMINI.md` and skills. That would remove the
  duplication.
- `--add-dir`: adds a directory to the workspace. It might make a folder of
  Codex skills or a generated instructions file visible to `agy`.

None of this has been tested. Each flag needs a read-only check of what it
actually does, and anything the bridge relies on needs a version-guard probe
(4.3).

### C. Keep the current approach and turn off agy's own loading

Keep pasting skills and importing instructions, but start `agy` with
`--include-default-customizations=false`, if that flag does what its name says.
This fixes the duplication only. Instructions and skills still arrive with the
wrong role.

### D. Do nothing, document the behavior

Tell users to keep Codex `AGENTS.md` and Gemini `GEMINI.md` in sync, or to keep
only one of them, and accept the differences.

## Suggested next steps

1. Run read-only checks of `--agent`, `--include-default-customizations` and
   `--add-dir` with a throwaway Gemini dir (`agy acp --gemini-dir <temp>`), with
   `HOME` unchanged and no credentials copied.
2. Test whether duplicate instructions actually reach the model: put a unique
   marker in both `GEMINI.md` and `AGENTS.md`, then ask the model to list where
   it saw it.
3. If option B works, design it against 3.3, 3.9, 4.1 and 4.3, and add guard
   probes before shipping.
