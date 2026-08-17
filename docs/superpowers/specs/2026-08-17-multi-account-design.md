# claude-remote-sync — Multi-account support — Design Spec

Date: 2026-08-17
Status: Approved (pending implementation plan)

## Purpose

The user has registered more than one Claude Pro account. They want
`claude-remote-sync launch` to offer an account-selection step before
starting a session, while keeping every other piece of state — workspace
files, `~/.claude` memory, session history, settings, the `claude-home`
Mutagen sync session — fully shared across accounts, with no per-account
directory split. They also need to run more than one Claude Code window at
once, potentially under **different** accounts simultaneously (e.g. window
A on "work", window B on "personal", both live at the same time). File
conflicts from editing the same files concurrently are explicitly out of
scope — the user directs concurrent windows at different projects in
practice, and the existing `confirmNoConcurrentClaudeSession` caveat in
`launch.ts` already documents this class of risk.

## Why this can't be "just swap `.credentials.json`"

Claude Code's active login identity lives in `~/.claude/.credentials.json`
(`claudeAiOauth.accessToken`/`refreshToken`/etc — confirmed by inspecting a
real file). That path is inside `~/.claude`, which is the *single*,
always-on `claude-home` Mutagen sync session (`setup.ts`), shared by every
workspace and every simultaneously-running window, on both the Mac and the
remote. Overwriting that file to "switch account" is a single shared
mutable value — every live window, regardless of which project it's
running against, reads the same file. Two windows cannot each hold a
different account's identity at once under that scheme; the two stated
requirements (shared `~/.claude`, truly concurrent different-account
windows) are only simultaneously satisfiable if the per-window account
identity lives *outside* that shared, synced file.

## Core mechanism: `CLAUDE_CODE_OAUTH_TOKEN`

The installed Claude Code CLI (confirmed against the real binary,
`claude` 2.1.208) supports two relevant, already-shipped primitives:

- `claude setup-token` — mints a long-lived OAuth token via its own
  independent browser-based login flow (does not touch or require the
  machine's currently-active `claude login` session). This is Anthropic's
  documented mechanism for headless/CI authentication.
- `CLAUDE_CODE_OAUTH_TOKEN` (env var) — when set, Claude Code authenticates
  using this token instead of reading `.credentials.json`. It is read once
  per process from the environment, not written back to any file inside
  `~/.claude` — confirmed present as a literal string in the shipped
  binary.

`launch` exports `CLAUDE_CODE_OAUTH_TOKEN=<selected account's token>` as
part of the same remote shell command that already exports
`CLAUDE_CONFIG_DIR` (`ssh.ts`'s `buildInteractiveLaunchArgs`), scoped to
that one tmux session's process tree. Nothing about `CLAUDE_CONFIG_DIR`
changes — it stays the single shared `<homeMirrorPath>/.claude` regardless
of which account is selected, which is what keeps memory, session history,
settings, and the workspace itself fully shared. Because the token lives in
process environment rather than in a file under `~/.claude`, two
`launch`-created windows using different accounts do not interact: each
authenticates independently, and neither writes anything that the other
reads.

**Session/memory scoping stays keyed by project path, not by account.**
Claude Code's per-project session storage (`~/.claude/projects/<sanitized
path>/`) and the auto-memory system are both inside the shared
`CLAUDE_CONFIG_DIR`. A session started against a given project under
account A and later resumed against the same project path under account B
sees the identical transcript and memory state — the token only changes
which identity authenticates the API calls, not where session/memory data
lives. (Concurrently attaching two *live* processes to the exact same
transcript is the same pre-existing, explicitly-accepted risk
`confirmNoConcurrentClaudeSession` already documents — not a new risk this
feature introduces.)

**Fallback / backward compatibility:** if no accounts are registered (the
feature is simply unused), `launch` behaves exactly as it does today —
`CLAUDE_CODE_OAUTH_TOKEN` is never set, and Claude Code falls back to
whatever's in the synced `.credentials.json`, i.e. today's single
Mac-logged-in identity.

## Account storage: `accounts.yaml`

A new file, `~/.config/claude-remote/accounts.yaml` (same config directory
as `config.yaml`, `chmod 600`), deliberately **separate** from
`config.yaml`:

```yaml
accounts:
  - name: work
    token: sk-ant-oat01-...
  - name: personal
    token: sk-ant-oat01-...
```

Kept separate because it holds long-lived secrets (tokens), unlike
`config.yaml` (remote host/user/paths — not secret in the same sense);
splitting the file means account tokens can be backed up, excluded, or
rotated independently of connection config, without touching or risking
the rest of the setup.

### `accounts` subcommand

- `claude-remote-sync accounts add <name>` — runs `claude setup-token` as
  a genuinely interactive child process (`stdio: 'inherit'`), since it
  opens a browser and waits on an OAuth callback — not something to try to
  scrape from captured stdout. After that flow completes, prompts the user
  to paste the resulting token, then writes it into `accounts.yaml` under
  `<name>`. Errors if `<name>` already exists (message points at
  `accounts remove` first).
- `claude-remote-sync accounts list` — prints registered account names
  only (never prints tokens).
- `claude-remote-sync accounts remove <name>` — deletes an entry.

## `launch` changes

**Account selection**, mirroring the existing folder-picker's
trigger-condition precedence (`resolveLaunchFolder` in `launch.ts`):

- 0 accounts registered: no prompt, no behavior change (see Fallback
  above).
- Exactly 1 account registered: used automatically, no prompt.
- ≥2 accounts registered: interactive picker before launch (same style as
  `promptLaunchFolder`), or `--account <name>` to skip it.
- `--yes` combined with ≥2 accounts and no `--account`: hard error naming
  the registered accounts — same "don't guess" precedent as `--folder`'s
  validation error, not a silent fallback.
- `--account <name>` where `<name>` isn't registered: error listing valid
  names.

**tmux session naming must incorporate the selected account.** Today,
`tmuxSessionName(baseName, folder)` suffixes only by folder. This becomes
`tmuxSessionName(baseName, folder, account)`:

- No account selected (the 0-accounts fallback case): name unchanged from
  today — full backward compatibility, existing sessions keep reattaching
  exactly as before.
- Account selected: append a second suffix, e.g.
  `claude-remote-work` / `claude-remote-personal` (or
  `claude-remote-<folder>-work` when a folder is also picked). This is
  what makes two different-account windows in the *same* folder create two
  *different* tmux sessions rather than one attaching into the other's
  live process — the actual mechanism that satisfies "run different
  accounts at once."

**Command construction** (`ssh.ts`'s `buildInteractiveLaunchArgs`): when an
account is selected, add `export CLAUDE_CODE_OAUTH_TOKEN=<token>` to the
same `exportsAndCd` prefix that already sets `CLAUDE_CONFIG_DIR`, before
`claude` starts.

## Error handling & edge cases

- `accounts add <name>` where `<name>` exists: error, suggests `accounts
  remove <name>` first.
- `launch --account <unknown>`: error listing registered names.
- `--yes` with ≥2 accounts, no `--account`: error listing registered
  names (does not silently pick one or fall back to shared
  `.credentials.json`).
- Expired/revoked token: not pre-validated (no cheap way to check without
  making a real API call before every launch) — surfaces as a normal auth
  error from `claude` itself on the remote. Documented remedy: re-run
  `accounts add <name>` to mint a fresh token and overwrite the entry.
  This remedy only takes effect on a **newly created** tmux session —
  `buildInteractiveLaunchArgs` uses `tmux new-session -A -s <name>`, which
  attaches to an already-live same-named session without re-running any
  of its exports (including `CLAUDE_CODE_OAUTH_TOKEN`). If a session is
  already live under that account's tmux name, it keeps using the stale
  token until it's actually killed and relaunched — kill it first (e.g.
  `tmux kill-session -t <name>` on the remote), then re-run `launch` so
  the fresh token from the re-run `accounts add <name>` is picked up.
- Two windows, different accounts, same project, edited concurrently:
  explicitly out of scope per the user's own framing — same class of risk
  `confirmNoConcurrentClaudeSession` already documents, not newly
  introduced here.

## Testing

This project has no automated test suite by existing convention (matching
`claude-docker`'s precedent — see the 2026-07-13 spec's "Testing"
section). Verified manually against real accounts: register two real
accounts via `accounts add`, launch two windows into the same project
concurrently with different accounts selected, confirm each window
authenticates as its own account (via each session's own output/`/status`)
without disturbing the other, and confirm memory/session history/workspace
state is identical and shared from both windows' point of view.

## Documentation

- README: new "Multiple accounts" section covering `accounts
  add/list/remove` and the `--account` launch flag.
- This spec.
