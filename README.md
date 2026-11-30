# Runtime prompt injector

A DeepSeek Harness plugin that injects the current content of one or more
prompt files — a `SOUL.md` being the conventional default — into the prompt the
agent receives on **every round**. Edit the file and the change takes effect on
the next model step, in a continuing session, with no restart and no new
session.

It generalizes the "load a SOUL.md" idea into a runtime prompt injector: any
number of Markdown/text files, each placed independently as a system-prompt
prefix section, a suffix section, or a dynamic runtime-context snapshot, with
filesystem watching and automatic directory discovery.

## Why hot reload just works here

The Hermes agent keeps a continuing session's system prompt verbatim (to keep
the provider prefix cache warm), so editing its `SOUL.md` does not reach a
long-running conversation until `/new`; Hermes added an explicit
`hermes sessions refresh-prompts` epoch to work around that.

DeepSeek Harness has a different design. The `systemPrompt` service assembles
the prompt before **every model step**, and a registered section or context can
supply its text through a function provider that is re-evaluated on each
assembly. This plugin registers function-backed providers that read a file
store, so the newest on-disk content is naturally picked up on the next round.
There is no stored prompt to refresh and no command to run.

The store uses two complementary freshness mechanisms, so correctness does not
depend on filesystem events being delivered:

1. **`fs.watch`** on each file's directory (and each discovery directory),
   debounced by `debounceMs`, for immediate invalidation on save.
2. **Stat polling on every read.** The function provider runs once per model
   step anyway; the store re-`stat`s each source (throttled, default ≥200 ms)
   and reloads when existence, size, or mtime changed. This also self-heals a
   watcher whose directory did not exist when the plugin started — for example
   when `~/.dsh/prompts` is created after boot — and survives dropped watches.

References:

- Hermes context/SOUL files: <https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/context-files.md>
- Hermes `refresh-prompts` (continuing sessions adopt updated SOUL.md):
  <https://github.com/NousResearch/hermes-agent/pull/143581>
- SOUL.md convention and examples: <https://github.com/ishrati/soul.md>,
  <https://github.com/madhvantyagi/SOUL.md>

## How it injects

- **prefix** (default): a `systemPrompt.section()` entry placed right after the
  deployment persona, before first-party tool guidance. This is the closest
  equivalent to Hermes' `SOUL.md` identity slot.
- **suffix**: a section placed just before the deployment persona suffix, after
  first-party guidance.
- **context**: a `systemPrompt.context()` entry rendered into the dynamic
  runtime-context snapshot instead of the cached system prompt.

All file content is injected **verbatim** (`interpolate: false`), so braces and
`{{…}}` sequences in a prompt file are never mistaken for prompt variables.

## Getting started: load a SOUL.md

1. Create the default prompt file:

   ```bash
   mkdir -p ~/.dsh/prompts
   cat > ~/.dsh/prompts/SOUL.md <<'EOF'
   # Identity

   You are a meticulous, concise engineer. Prefer showing evidence over
   asserting it. When uncertain, say so and name the next check.
   EOF
   ```

2. With no configuration the plugin already watches `~/.dsh/prompts/SOUL.md`
   and injects it as a prefix. Start (or inject) the plugin.
3. Edit `SOUL.md` at any time. The next model step uses the new text.

Drop additional `*.md`/`*.markdown`/`*.txt` files into `~/.dsh/prompts` and
they are auto-discovered and injected.

## Configuration

There are two layers:

1. **The loader row's `config`** (`cordis.patch.yml` for a persistent install)
   seeds defaults. An empty `config: {}` is fully usable.
2. **A writable sidecar** at `${DSH_HOME:-~/.dsh}/runtime-prompt-injector/config.json`
   is the runtime authority once it exists. The Settings UI writes it atomically;
   edits to it from outside are watched and applied live.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Master switch. When off, no section or context is registered at all, in any session. Per-session switches can only turn injection off further. |
| `sources` | `[{ path: "~/.dsh/prompts/SOUL.md" }]` | Explicit watched files. Each supports `path`, `name`, `placement` (`prefix`/`suffix`/`context`), `disabled`, `frame`, `agentEditable`. |
| `discoverDirs` | `["~/.dsh/prompts"]` | Directories scanned for matching files. |
| `overrides` | `[]` | Per-file settings for auto-discovered files, keyed by absolute `path`; same fields as a source except the path. |
| `discoverPatterns` | `["*.md", "*.markdown", "*.txt"]` | Glob-lite name patterns (`*`, `?`) for auto-discovery. |
| `recursive` | `false` | Recurse into discovery subdirectories. |
| `debounceMs` | `150` | Collapse editor save storms into one reload. |
| `maxBytes` | `32768` | UTF-8 byte cap per file; larger files are head-truncated with a marker. |
| `defaultPlacement` | `"prefix"` | Placement for sources that do not declare one. |
| `registerTools` | `true` | Expose the agent control tools. |
| `serveStatus` | `true` | Serve the JSON status/config API used by the Settings UI. |

Paths may be absolute, relative to the working directory, or `~`-expanded.

## Settings UI

**Settings → Prompt injector** is a full configuration page (registered in the
`settings.section` slot), modeled on the DSH settings design system: platform
primitives (`Button`, `Input`, `Switch`, `Tag`, `StateDot`) and scoped CSS over
the `--dsw-alias-*` tokens.

It provides:

- **Master switch** — `启用注入`: turns injection off everywhere. Saving it
  disposes every prompt registration, so nothing is injected in any session.
- **Per-session switch** — a compact pill at the left of the composer tool row
  (`conversation.input.left`) toggles injection for the current session only.
  Only exceptions are persisted, in
  `${DSH_HOME:-~/.dsh}/runtime-prompt-injector/sessions.json`, so the choice
  survives reloads. When the master switch is off the pill is inert and says so.
- **Injection sources** — add, remove, and edit each source's path, placement
  (`prefix` / `suffix` / `context`), disable switch, provenance frame, and
  whether the agent may edit it.
- **Auto-discovery** — discovery directories, file-name patterns, and recursion,
  plus the list of files discovered so far. Each discovered file is configured
  exactly like a source (placement, disable, frame, agent-editable) except that
  its path is fixed by the discovery rules; those settings are stored as
  per-file `overrides`.
- **Advanced** — default placement, debounce, per-file byte cap, agent tools,
  and the status API toggle.
- **Live state** — each source's current state, injected size, and errors.
- **Save & hot apply** — one save persists the sidecar and reconciles the
  running prompt registrations, so the next model step uses the new config;
  unsaved changes and failures are surfaced inline.

The page talks to one JSON API under `/runtime-prompt-injector/api`:
`GET /config`, `POST /config` (validated save), `GET /status`, `POST /reload`,
and the composer's `GET /session?id=` / `POST /session`.

## Agent tools

When `registerTools` is on, the agent (and you, by steering it) can use:

- `prompt_inject_status` — list every source with placement, existence, size,
  truncation, framing, editability, last read time, errors, and a preview.
- `prompt_inject_read` — read one prompt file with line numbers (`offset`,
  `limit`), plus its placement and editability. This is how the agent identifies
  *which* file a passage came from when framing is off, and gets the exact text
  for an edit.
- `prompt_inject_edit` — replace an exact string in a prompt file (the native
  `edit` contract: `path`, `old_string`, `new_string`, `replace_all`). Refused
  for files whose **agent editable** switch is off, and for paths that are not
  watched prompt sources.
- `prompt_inject_write` — replace a whole file; use `prompt_inject_edit` for a
  targeted change.
- `prompt_inject_reload` — force a re-read of one file or all sources.

Prompt files are injected verbatim (`frame` off) unless you enable framing; the
read tool exists so the agent can still attribute and edit them safely.

## Safety notes

- A prompt file is trusted configuration, exactly like an agent preset's
  persona text. Only point the plugin at files you control; content is followed
  as instructions by the model.
- Missing files are simply skipped (the section renders empty) and surfaced as
  `missing` in the status, rather than failing the plugin.
- Per-file byte budgeting keeps an oversized file from flooding the prompt;
  truncation is reported in the status output.

## Develop

```bash
npm run build       # typecheck (advisory) + self-contained tsdown bundle → lib/
npm run typecheck   # strict tsc; the client uses platform seed types and is excluded
node scripts/verify-store.mjs   # hot-reload engine checks against the built bundle
node scripts/render-check.mjs   # renders the real settings bundle against the live API
```

`src/testing.ts` is an extra tsdown entry (`lib/testing.js`) used only by the
verification script; it is not imported by the plugin entry or the published
manifest.

`scripts/render-check.mjs` loads the built client bundle through its
`window.__ModuleLoader__` wrapper with a minimal hook runtime, renders the
Settings page against the running host API, and exercises the reload and save
flows (restoring the config afterwards) — React itself is a platform seed
module and is not installed in Node.

