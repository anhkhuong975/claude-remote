# claude-remote — Launch Folder Picker — Design Spec

## Purpose

`workspace.local` (or its per-invocation override, `CLAUDE_REMOTE_WORKSPACE`) is a single root path — for example `/Users/pak/Projects`, which contains several unrelated project groups (`Deepsel/`, `Cookie/`, ...), each with its own `CLAUDE.md` and `.claude/` config. Today, `launch` always `cd`s into that root before starting Claude Code, so every session's cwd is the same root regardless of which project the user actually intends to work on. Two consequences: Claude Code's own session history (`~/.claude/projects/<sanitized-cwd>/`) never distinguishes between projects, and the wrong (or no) project-level `CLAUDE.md`/`.claude/` config gets picked up.

This feature adds an interactive prompt to `launch` that lets the user pick, for that one invocation, which immediate subdirectory of the resolved workspace root Claude Code should actually start in — without changing what gets synced.

## Non-goal: this is not a workspace override

`workspace.local` / `CLAUDE_REMOTE_WORKSPACE` keeps its existing meaning unchanged: it is the Mutagen sync boundary (`ensureSession`'s alpha/beta paths in `launch.ts`), and stays scoped to the full root regardless of which folder is picked. Picking a folder only changes:

1. The directory Claude Code is launched in on the remote (the `cd` baked into the tmux command).
2. The tmux session name used for that launch (see "Tmux session naming" below).

It does not narrow the Mutagen sync, does not touch `config.workspace.local`, and does not affect `status`/`monitor` (out of scope — see below).

## Trigger conditions

`launch` evaluates these in order; the first match decides the folder without asking further:

1. `--folder <name>` was passed — use it directly (validated against actual subfolders, see "Error handling").
2. `CLAUDE_REMOTE_WORKSPACE` is set (non-empty) for this invocation — skip the prompt, use the root unchanged. Treated as an explicit, scripted choice of workspace; the interactive picker would just get in the way.
3. `--yes`/`-y` was passed — skip the prompt, use the root. Consistent with `--yes` already meaning "skip interactive prompts, this is non-interactive/scripted usage" (see `confirmNoConcurrentClaudeSession`).
4. The resolved workspace root has no eligible subdirectories — skip the prompt (nothing to choose), use the root.
5. Otherwise — show the interactive picker.

No selection is remembered between invocations; every interactive `launch` re-asks, defaulting to root on Enter.

## Components (`src/launch.ts`)

- **`listSubfolders(workspaceLocal: string): string[]`** — `readdirSync(workspaceLocal, { withFileTypes: true })`, filtered to directories not starting with `.`, sorted alphabetically. One level deep only — it does not recurse into subfolders looking for repos.
- **`promptLaunchFolder(workspaceLocal: string, subfolders: string[]): Promise<string | null>`** — prints a numbered list (`0) root (<path>)`, `1) <subfolder>`, ...) and reads a line via `node:readline/promises`, the same mechanism `confirmNoConcurrentClaudeSession` already uses. Empty input (Enter) selects root (`null`). An out-of-range or non-numeric answer prints "Invalid choice" and re-prompts, rather than aborting.
- **`resolveLaunchFolder(workspaceLocal: string, opts: { folderFlag?: string; skipPrompt: boolean }): Promise<string | null>`** — applies the trigger-condition ordering above and returns the chosen subfolder name, or `null` for root. Validates `--folder` against `listSubfolders()` plus the literal `"root"`; an unmatched value throws before any connectivity or sync work happens.
- **`tmuxSessionName(baseName: string, folder: string | null): string`** — returns `baseName` unchanged when `folder` is `null` (root — identical to today's behavior), otherwise `${baseName}-${safe(folder)}`, sanitizing with the same `[^a-zA-Z0-9]+` collapsing `sessionNameForWorkspace` already uses.

## Data flow in `runLaunch`

```
workspaceLocal  = resolveWorkspaceLocal(config)          // unchanged — still the sync root
workspaceRemote = resolveWorkspaceRemote(workspaceLocal) // unchanged

folder = await resolveLaunchFolder(workspaceLocal, { folderFlag: opts.folder, skipPrompt: opts.yes })

launchCwdLocal  = folder ? join(workspaceLocal, folder)  : workspaceLocal
launchCwdRemote = folder ? join(workspaceRemote, folder) : workspaceRemote

ensureSession({
  name: sessionNameForWorkspace(workspaceLocal),   // unchanged — sync always covers the full root
  alpha: `${user}@${host}:${workspaceRemote}`,
  beta: workspaceLocal,
  ignore: config.sync.ignore,
})

buildInteractiveLaunchArgs(config.remote, {
  workspaceRemotePath: launchCwdRemote,                                 // changed: cd target
  claudeConfigDir: claudeConfigDirRemote,                               // unchanged
  tmuxSessionName: tmuxSessionName(config.tmux.sessionName, folder),    // changed: per-folder session
  autoStartClaude: config.launch.autoStartClaude,
  claudeArgs: config.launch.claudeArgs,
})
```

## Tmux session naming

`config.tmux.sessionName` is currently a single fixed name shared by every `launch`, regardless of workspace (`tmux new-session -A -s <name>` attaches to whatever session already exists under that name). Because attaching to an existing tmux session does not re-run the `cd` baked into its first creation, keeping one shared name across different folder picks would leave the session stuck at whichever folder was chosen first.

To fix this, the tmux session name becomes `tmuxSessionName(config.tmux.sessionName, folder)`: root keeps the exact configured name (no behavior change for anyone not using this feature), and each picked subfolder gets its own suffixed session (e.g. `claude-remote-Deepsel`, `claude-remote-Cookie`), so switching folders across launches always lands in a fresh, correctly-`cd`'d session.

## CLI (`src/cli.ts`)

Add `-f, --folder <name>` to the `launch` subcommand, threaded through to `runLaunch(config, { skipConfirm: cmdOpts.yes, folder: cmdOpts.folder })`.

## Explicitly out of scope

`status` and `monitor` (`activeSessionNames` in `cli.ts`) continue to report exactly the two sessions they do today — the claude-home sync session and the single root-derived workspace sync session — regardless of which folder-specific tmux sessions exist on the remote. They are not extended to scan for or enumerate per-folder tmux sessions in this iteration.

## Error handling

- `workspaceLocal` missing or unreadable: `listSubfolders` failure is caught and re-thrown as `Workspace directory not found: <path>`, matching `loadConfig`'s human-readable-error style rather than a raw `fs` stack trace.
- `--folder <name>` matching neither `"root"` nor an actual subfolder: throws before `checkConnectivity` runs, listing the valid choices (`root`, plus every name `listSubfolders` found).
- Invalid input at the interactive prompt: re-prompts with "Invalid choice" instead of aborting (distinct from `confirmNoConcurrentClaudeSession`, where a non-`y` answer intentionally aborts).

## Testing

This project has no automated test suite (see the implementation note in `docs/superpowers/plans/2026-07-13-claude-remote-implementation.md`). Verification is manual:

- `launch` with no `CLAUDE_REMOTE_WORKSPACE`, no `--folder`, no `--yes`: picker appears; choosing root behaves identically to pre-feature `launch` (regression check).
- Choosing a subfolder: remote `cd` lands in the right path, and Claude Code's `~/.claude/projects/<sanitized-path>/` on the remote matches that subfolder, not the root.
- `CLAUDE_REMOTE_WORKSPACE=<path> launch`: no prompt, behavior identical to today.
- `launch --yes`: no folder prompt (root used) and the existing concurrent-session confirmation is also skipped, as before.
- `launch --folder Deepsel`: no prompt, cds directly into `Deepsel`. `launch --folder DoesNotExist`: clear error, no SSH/sync attempted.
- Launching into two different subfolders in sequence creates two distinct tmux sessions (`tmux ls` on the remote shows both), each `cd`'d correctly.
- `status` and `monitor` output is unchanged by any of the above.
