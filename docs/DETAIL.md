# Runtime prompt injector

Inject the current content of `SOUL.md` and other prompt files into the agent's
prompt on every round, with immediate hot reload.

## What it does

- Watches one or more Markdown/text files and injects their content into the
  prompt assembled before each model step.
- Editing a file (with any editor, `git pull`, a sync client, or the
  `prompt_inject_write` tool) takes effect on the **next model step**, in the
  same continuing session — no restart, no new session.
- Generalizes a SOUL.md loader: configure many sources, auto-discover files in
  a folder, and choose each source's placement.

## Placements

- **prefix** (default): system-prompt section just after the deployment
  persona, matching the identity-slot role of SOUL.md.
- **suffix**: system-prompt section after first-party guidance.
- **context**: dynamic runtime-context snapshot rather than a cached section.

File content is injected verbatim; prompt-variable interpolation is disabled so
ordinary braces in a prompt file cannot break assembly.

## Default behavior

With an empty configuration it watches `~/.dsh/prompts/SOUL.md` and injects it
as a prefix when present, and auto-discovers `*.md`, `*.markdown`, and `*.txt`
files under `~/.dsh/prompts`. A missing default file is ignored.

## Settings page

**Settings → Prompt injector** is the full configuration page. It manages:

- the master **enable** switch (`启用注入`): off means no session injects;
- injection sources: path, placement (`prefix` / `suffix` / `context`), disable
  switch, provenance frame, and add/remove;
- auto-discovery: directories, file-name patterns, recursion;
- advanced: default placement, debounce, per-file byte cap, agent tools, status API;
- live per-source state, sizes, and errors.

Saving writes a sidecar config at
`${DSH_HOME:-~/.dsh}/runtime-prompt-injector/config.json` and hot-applies it:
section/context registrations are reconciled immediately, so the next model step
uses the new configuration. The page also offers a forced re-read of all files.

## Per-session switch

A compact **注入** pill at the left of the composer tool row toggles injection
for the current session only, next to the model controls. It calls
`GET/POST /runtime-prompt-injector/api/session`; the host keeps only the
sessions that are off in `sessions.json` beside the config. The switch is inert
while the master switch is off, because a session cannot re-enable global
injection.

## Runtime control tools

- `prompt_inject_status`: report every source — placement, size, framing,
  editability, errors, preview.
- `prompt_inject_read`: read one prompt file with line numbers and metadata; the
  way to attribute and locate content when framing is off.
- `prompt_inject_edit`: replace an exact string in a prompt file (native `edit`
  contract). Refused when the file's **agent editable** switch is off, or when
  the path is not a watched source.
- `prompt_inject_write`: replace a whole prompt file at runtime.
- `prompt_inject_reload`: force an immediate re-read.

The Settings page talks to `/runtime-prompt-injector/api` (`config` read/write,
`status`, `reload`), and the composer pill to its `session` endpoints.

## Auto-discovered files

Files matched by the discovery rules appear in the Settings page under
Auto-discovery and carry the same per-file options as an explicitly configured
source — placement, disable, provenance frame, agent-editable — with the path
fixed by discovery. Their settings are stored as per-file `overrides` keyed by
absolute path, so changing a discovery directory never loses them.

## Limits

- One file is capped at `maxBytes` (default 32768 UTF-8 bytes); larger files are
  head-truncated with a marker and flagged in the status.
- Files are trusted operator configuration, not untrusted input: point the
  plugin only at files you control.
- A source outside the configured `sources` and discovery directories is not
  injected until it is added to one of them; the write tool reports this.
