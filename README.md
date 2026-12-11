# pi-sidebar

A right-hand sidebar for [Pi](https://pi.dev), in the spirit of
the Codex sidebar and the omp file tree. In fullscreen mode it
splits the layout (chat reflows narrower beside it); elsewhere
it docks as a non-capturing overlay. Toggle with `/sidebar`;
four tabs:

- **Files** — project tree with git status and live agent-touched
  markers (read = accent, edited = warning), syntax-highlighted
  preview with horizontal scrolling, `/` find (`n`/`N` to cycle),
  and inline image preview on graphics-capable terminals.
  `a` sends a file/range reference to the side chat,
  `m` appends it to the main editor.
- **Sub-agents** — live list of workers launched through a
  subagents extension that emits `subagent:changed` events
  (status, model, elapsed, prompt, final output).
- **Side chat** — a fresh agent on the main session's model with
  read-only tools, grounded in the main transcript as context.
  Ask it about the main run without disturbing it; `ctrl+r`
  refreshes its context with the latest transcript delta.
- **Resume** — sessions for this folder; Enter switches the main
  session in place.

## Install

```bash
pi install /path/to/pi-sidebar
# or, once published:
pi install npm:pi-sidebar
```

## Usage

```
/sidebar        open/close the sidebar
Tab / Shift-Tab (or `[` / `]`) cycle tabs · Ctrl+` / Cmd+` toggles
sidebar focus (the main editor keeps focus while the sidebar is
visible) · Esc unfocuses / stops a side-chat reply
```

## Notes

- Sub-agents tab is empty until a subagents extension emits
  `subagent:changed` snapshots (and answers
  `subagent:request-state`); the companion patch for a
  `launch_subagent`-style extension is ~15 lines.
- Side chat spawns lazily on first message, on the main session's
  model, thinking level `low`, tools limited to
  read/grep/find/ls.
- Width: 42% of the terminal (min 42, max 76 cols); hidden below
  100 columns. Clicking the sidebar focuses it; clicking the
  main area returns focus to the editor.

Part of a_z setup bundle (Zentui fork + pi-sidebar + companions).
