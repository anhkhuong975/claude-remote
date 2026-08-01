# Launch Folder Picker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let `claude-remote launch` prompt for (or accept via `--folder`) which immediate subfolder of the resolved workspace root Claude Code should actually `cd` into and launch from, without changing what Mutagen syncs.

**Architecture:** Four new pure/near-pure functions in `src/launch.ts` (`listSubfolders`, `promptLaunchFolder`, `resolveLaunchFolder`, `tmuxSessionName`) compute a folder choice and a per-folder tmux session name; `runLaunch` wires their output into the existing `buildInteractiveLaunchArgs` call (only the `workspaceRemotePath` and `tmuxSessionName` args change). `src/cli.ts` gains a `-f, --folder <name>` option on the `launch` subcommand that threads through to `runLaunch`.

**Tech Stack:** TypeScript (NodeNext ESM), `node:fs` (`readdirSync`), `node:readline/promises` (already used by `confirmNoConcurrentClaudeSession`), `commander`. No new dependencies.

## Global Constraints

- No new npm dependencies — reuse `node:readline/promises` and `node:fs`, matching this project's existing zero-extra-dependency CLI style (`commander`, `yaml`, `zod` only).
- `workspace.local` / `CLAUDE_REMOTE_WORKSPACE` keeps its exact current meaning (the Mutagen sync boundary in `ensureSession`'s alpha/beta) — a folder pick must never narrow or change what gets synced.
- No folder selection is persisted between invocations — every interactive `launch` re-prompts, defaulting to root.
- `status`/`monitor` (`activeSessionNames` in `src/cli.ts`) are explicitly out of scope — do not modify them.
- This project has no automated test suite (see `docs/superpowers/plans/2026-07-13-claude-remote-implementation.md`) — verification here is manual, via `tsx`-run throwaway scripts for pure functions and real CLI invocations for integration behavior, exactly as the design spec's "Testing" section describes.
- Design spec: `docs/superpowers/specs/2026-08-01-launch-folder-picker-design.md` — consult it for the full rationale behind any decision referenced here.

---

### Task 1: `listSubfolders` and `tmuxSessionName`

**Files:**
- Modify: `src/launch.ts` (add two exported functions; add `readdirSync` import)

**Interfaces:**
- Produces: `listSubfolders(workspaceLocal: string): string[]` — sorted names of non-hidden immediate subdirectories of `workspaceLocal`. Throws `Error` with message starting `Workspace directory not found:` if `workspaceLocal` can't be read.
- Produces: `tmuxSessionName(baseName: string, folder: string | null): string` — returns `baseName` unchanged when `folder` is `null`; otherwise `${baseName}-${sanitized folder}`.

- [ ] **Step 1: Add the `readdirSync` import**

In `src/launch.ts`, change line 1 from:

```ts
import { createInterface } from 'node:readline/promises';
```

to:

```ts
import { createInterface } from 'node:readline/promises';
import { readdirSync } from 'node:fs';
```

- [ ] **Step 2: Add `listSubfolders` and `tmuxSessionName`**

In `src/launch.ts`, immediately after the closing brace of `sessionNameForWorkspace` (currently ending at line 22, right before the `confirmNoConcurrentClaudeSession` docstring), insert:

```ts
/**
 * Immediate (one-level-deep, non-recursive) non-hidden subdirectories of
 * the resolved workspace root, sorted alphabetically. This is the
 * candidate list `resolveLaunchFolder` validates `--folder` against and
 * `promptLaunchFolder` displays — it deliberately doesn't look for git
 * repos or any other marker, since the workspace root here can itself be
 * an org-level folder (e.g. `Deepsel/`) containing many repos, and one
 * level is what was asked for.
 */
export function listSubfolders(workspaceLocal: string): string[] {
  let entries;
  try {
    entries = readdirSync(workspaceLocal, { withFileTypes: true });
  } catch (err) {
    throw new Error(`Workspace directory not found: ${workspaceLocal}\n${(err as Error).message}`);
  }
  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
}

/**
 * tmux session names are otherwise a single fixed value from
 * config.tmux.sessionName, shared by every launch regardless of
 * workspace — `tmux new-session -A` attaches to whatever session already
 * exists under that name, and attaching never re-runs the `cd` baked into
 * the session's first creation. Suffixing the name per picked folder
 * gives each folder its own session, so switching folders across launches
 * always lands in a freshly-`cd`'d session instead of getting stuck in
 * whichever folder was picked first. Root (`folder === null`) keeps the
 * exact configured name unchanged, so anyone not using this feature sees
 * no behavior change.
 */
export function tmuxSessionName(baseName: string, folder: string | null): string {
  if (!folder) return baseName;
  const safe = folder.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `${baseName}-${safe}`;
}
```

- [ ] **Step 3: Verify manually with a throwaway script**

Create a temporary file `verify-tmp.ts` at the repo root (`/Users/pak/Projects/Deepsel/claude-remote/verify-tmp.ts`):

```ts
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listSubfolders, tmuxSessionName } from './src/launch.js';

const dir = mkdtempSync(join(tmpdir(), 'claude-remote-test-'));
mkdirSync(join(dir, 'Deepsel'));
mkdirSync(join(dir, 'Cookie'));
mkdirSync(join(dir, '.hidden'));

const result = listSubfolders(dir);
if (JSON.stringify(result) !== JSON.stringify(['Cookie', 'Deepsel'])) {
  throw new Error(`listSubfolders failed: got ${JSON.stringify(result)}`);
}

if (tmuxSessionName('claude-remote', null) !== 'claude-remote') {
  throw new Error('tmuxSessionName root case failed');
}
if (tmuxSessionName('claude-remote', 'Deepsel') !== 'claude-remote-Deepsel') {
  throw new Error('tmuxSessionName folder case failed');
}

rmSync(dir, { recursive: true });
console.log('OK: listSubfolders and tmuxSessionName behave as expected');
```

Run: `npx tsx verify-tmp.ts`
Expected output: `OK: listSubfolders and tmuxSessionName behave as expected`

Then delete the throwaway file: `rm verify-tmp.ts`

- [ ] **Step 4: Typecheck**

Run: `npm run build`
Expected: exits 0, no TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add src/launch.ts
git commit -m "$(cat <<'EOF'
Add listSubfolders and tmuxSessionName helpers

First building blocks for the launch folder picker (see
docs/superpowers/specs/2026-08-01-launch-folder-picker-design.md):
listSubfolders enumerates candidate folders, tmuxSessionName gives each
picked folder its own tmux session so switching folders across launches
never gets stuck in a stale cwd.
EOF
)"
```

---

### Task 2: `promptLaunchFolder`

**Files:**
- Modify: `src/launch.ts`

**Interfaces:**
- Consumes: nothing new from Task 1's exports directly (takes the already-computed `workspaceLocal: string` and `subfolders: string[]` as parameters).
- Produces: `promptLaunchFolder(workspaceLocal: string, subfolders: string[]): Promise<string | null>` — prints a numbered menu, reads one line via readline, loops on invalid input, returns `null` for root or the chosen entry from `subfolders`.

- [ ] **Step 1: Add `promptLaunchFolder`**

In `src/launch.ts`, insert this function directly after `tmuxSessionName` (added in Task 1) and before the `confirmNoConcurrentClaudeSession` docstring:

```ts
/**
 * Interactive picker shown by resolveLaunchFolder when no --folder flag,
 * no CLAUDE_REMOTE_WORKSPACE override, and no --yes skip apply. Loops on
 * invalid input instead of aborting (unlike confirmNoConcurrentClaudeSession,
 * where a bad answer is a deliberate abort) — a typo here shouldn't cost
 * the user the whole launch attempt.
 */
export async function promptLaunchFolder(workspaceLocal: string, subfolders: string[]): Promise<string | null> {
  console.log('\nWhich folder should Claude Code launch in?');
  console.log(`  0) root (${workspaceLocal})`);
  subfolders.forEach((name, i) => console.log(`  ${i + 1}) ${name}`));

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const answer = (await rl.question('Select [0]: ')).trim();
      if (answer === '') return null;

      const index = Number(answer);
      if (Number.isInteger(index) && index === 0) return null;
      if (Number.isInteger(index) && index >= 1 && index <= subfolders.length) {
        return subfolders[index - 1];
      }

      console.log(`Invalid choice: '${answer}'. Enter a number from 0 to ${subfolders.length}.`);
    }
  } finally {
    rl.close();
  }
}
```

- [ ] **Step 2: Verify manually**

Create a temporary file `verify-tmp.ts` at the repo root:

```ts
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promptLaunchFolder } from './src/launch.js';

const dir = mkdtempSync(join(tmpdir(), 'claude-remote-test-'));
mkdirSync(join(dir, 'Deepsel'));
mkdirSync(join(dir, 'Cookie'));

promptLaunchFolder(dir, ['Cookie', 'Deepsel']).then((result) => {
  console.log(`You picked: ${JSON.stringify(result)}`);
  rmSync(dir, { recursive: true });
});
```

Run: `npx tsx verify-tmp.ts`, then manually try each of these inputs on separate runs and confirm the printed `You picked:` value matches:
- Press Enter with no input → `You picked: null`
- Type `0` → `You picked: null`
- Type `1` → `You picked: "Cookie"`
- Type `2` → `You picked: "Deepsel"`
- Type `9` (out of range), see the "Invalid choice" message, then type `1` → eventually `You picked: "Cookie"`

Then delete the throwaway file: `rm verify-tmp.ts`

- [ ] **Step 3: Typecheck**

Run: `npm run build`
Expected: exits 0, no TypeScript errors.

- [ ] **Step 4: Commit**

```bash
git add src/launch.ts
git commit -m "$(cat <<'EOF'
Add promptLaunchFolder interactive picker

Numbered-list prompt via node:readline/promises, matching the existing
confirmNoConcurrentClaudeSession pattern — no new dependency. Loops on
invalid input rather than aborting.
EOF
)"
```

---

### Task 3: `resolveLaunchFolder`

**Files:**
- Modify: `src/launch.ts` (add function; extend the `config.js` import)

**Interfaces:**
- Consumes: `listSubfolders(workspaceLocal: string): string[]` (Task 1), `promptLaunchFolder(workspaceLocal: string, subfolders: string[]): Promise<string | null>` (Task 2), `WORKSPACE_ENV_VAR: string` (exported from `src/config.ts:28`, value `'CLAUDE_REMOTE_WORKSPACE'`).
- Produces: `resolveLaunchFolder(workspaceLocal: string, opts: { folderFlag?: string; skipConfirm: boolean }): Promise<string | null>` — applies the full trigger-condition precedence from the design spec and returns the chosen folder name or `null` for root. Throws `Error` if `opts.folderFlag` doesn't match `"root"` or an actual subfolder.

- [ ] **Step 1: Extend the config.js import**

In `src/launch.ts`, change:

```ts
import { resolveWorkspaceLocal, resolveWorkspaceRemote, type Config } from './config.js';
```

to:

```ts
import { resolveWorkspaceLocal, resolveWorkspaceRemote, WORKSPACE_ENV_VAR, type Config } from './config.js';
```

- [ ] **Step 2: Add `resolveLaunchFolder`**

Insert this function directly after `promptLaunchFolder` (added in Task 2) and before the `confirmNoConcurrentClaudeSession` docstring:

```ts
/**
 * Applies the launch folder picker's trigger-condition precedence (see
 * "Trigger conditions" in docs/superpowers/specs/2026-08-01-launch-folder-picker-design.md):
 * an explicit --folder always wins; otherwise an active CLAUDE_REMOTE_WORKSPACE
 * override or --yes both mean "don't prompt, use root" (scripted/non-interactive
 * intent); with nothing to choose from, there's nothing to prompt either;
 * only the remaining interactive case actually shows promptLaunchFolder.
 */
export async function resolveLaunchFolder(
  workspaceLocal: string,
  opts: { folderFlag?: string; skipConfirm: boolean }
): Promise<string | null> {
  const subfolders = listSubfolders(workspaceLocal);

  if (opts.folderFlag !== undefined) {
    if (opts.folderFlag === 'root') return null;
    if (subfolders.includes(opts.folderFlag)) return opts.folderFlag;
    const choices = ['root', ...subfolders].join(', ');
    throw new Error(`--folder '${opts.folderFlag}' not found under ${workspaceLocal}. Valid choices: ${choices}`);
  }

  const workspaceEnvOverrideSet = Boolean(process.env[WORKSPACE_ENV_VAR]?.trim());
  if (workspaceEnvOverrideSet || opts.skipConfirm || subfolders.length === 0) {
    return null;
  }

  return promptLaunchFolder(workspaceLocal, subfolders);
}
```

- [ ] **Step 3: Verify manually**

Create a temporary file `verify-tmp.ts` at the repo root:

```ts
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveLaunchFolder } from './src/launch.js';

const dir = mkdtempSync(join(tmpdir(), 'claude-remote-test-'));
mkdirSync(join(dir, 'Deepsel'));

async function main() {
  // --folder wins outright
  const a = await resolveLaunchFolder(dir, { folderFlag: 'Deepsel', skipConfirm: false });
  if (a !== 'Deepsel') throw new Error(`case A failed: ${a}`);

  const b = await resolveLaunchFolder(dir, { folderFlag: 'root', skipConfirm: false });
  if (b !== null) throw new Error(`case B failed: ${b}`);

  // --yes skips prompting, defaults to root
  const c = await resolveLaunchFolder(dir, { skipConfirm: true });
  if (c !== null) throw new Error(`case C failed: ${c}`);

  // unknown --folder throws
  try {
    await resolveLaunchFolder(dir, { folderFlag: 'DoesNotExist', skipConfirm: false });
    throw new Error('case D failed: expected a throw');
  } catch (err) {
    if (!(err as Error).message.includes('not found under')) throw err;
  }

  // no eligible subfolders at all skips the prompt too, defaulting to root
  const emptyDir = mkdtempSync(join(tmpdir(), 'claude-remote-test-empty-'));
  const e = await resolveLaunchFolder(emptyDir, { skipConfirm: false });
  if (e !== null) throw new Error(`case E failed: ${e}`);
  rmSync(emptyDir, { recursive: true });

  rmSync(dir, { recursive: true });
  console.log('OK: resolveLaunchFolder precedence behaves as expected');
}

main();
```

Run: `npx tsx verify-tmp.ts`
Expected output: `OK: resolveLaunchFolder precedence behaves as expected`

Then delete the throwaway file: `rm verify-tmp.ts`

Separately, confirm the `CLAUDE_REMOTE_WORKSPACE` branch by hand: `CLAUDE_REMOTE_WORKSPACE=/tmp npx tsx -e "import('./src/launch.js').then(m => m.resolveLaunchFolder('$(pwd)', { skipConfirm: false }).then(r => console.log('result:', r)))"` — expected `result: null` with **no interactive prompt printed** (the env var alone should skip it).

- [ ] **Step 4: Typecheck**

Run: `npm run build`
Expected: exits 0, no TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add src/launch.ts
git commit -m "$(cat <<'EOF'
Add resolveLaunchFolder trigger-condition precedence

Wires listSubfolders + promptLaunchFolder together: --folder always
wins, CLAUDE_REMOTE_WORKSPACE or --yes skip the prompt in favor of root,
no eligible subfolders also skips it, otherwise the interactive picker
runs.
EOF
)"
```

---

### Task 4: Wire into `runLaunch` and add `--folder` to the CLI

**Files:**
- Modify: `src/launch.ts:57-108` (`runLaunch`)
- Modify: `src/cli.ts:49-57` (the `launch` subcommand definition)

**Interfaces:**
- Consumes: `resolveLaunchFolder(workspaceLocal: string, opts: { folderFlag?: string; skipConfirm: boolean }): Promise<string | null>` (Task 3), `tmuxSessionName(baseName: string, folder: string | null): string` (Task 1). Existing `buildInteractiveLaunchArgs` from `src/ssh.ts` is unchanged — only the values passed to its `workspaceRemotePath` and `tmuxSessionName` options change.
- Produces: `runLaunch(config: Config, opts: { skipConfirm: boolean; folder?: string }): Promise<number>` (signature gains the optional `folder` field; return type unchanged). CLI: `claude-remote launch -f <name>` / `claude-remote launch --folder <name>`.

- [ ] **Step 1: Update `runLaunch`'s signature and body**

In `src/launch.ts`, replace the full `runLaunch` function (currently lines 57–108) with:

```ts
export async function runLaunch(
  config: Config,
  opts: { skipConfirm: boolean; folder?: string }
): Promise<number> {
  const workspaceLocal = resolveWorkspaceLocal(config);
  const workspaceRemote = resolveWorkspaceRemote(workspaceLocal);
  const folder = await resolveLaunchFolder(workspaceLocal, {
    folderFlag: opts.folder,
    skipConfirm: opts.skipConfirm,
  });

  await checkConnectivity(config.remote);

  const claudeConfigDirRemote = join(config.remote.homeMirrorPath, '.claude');
  const launchCwdRemote = folder ? join(workspaceRemote, folder) : workspaceRemote;

  console.log(`Workspace: ${workspaceLocal}`);
  console.log(`Remote:    ${config.remote.user}@${config.remote.host}:${workspaceRemote}`);
  if (folder) {
    console.log(`Folder:    ${folder}`);
  }

  // Note: unlike setup.ts's `ensureRemoteDirectories`, launch never
  // explicitly creates `workspaceRemote`'s parent directory before
  // pointing Mutagen at it. That's fine for `config.workspace.local`
  // (setup already created it), but if CLAUDE_REMOTE_WORKSPACE points at
  // a local directory that's never been synced before, nothing here
  // ensures its remote parent exists first. Mutagen is expected to
  // create the sync root itself on first sync, so this asymmetry likely
  // isn't a functional break — but it's unverified (no live Mutagen
  // available during implementation) and worth confirming on a real run.
  //
  // alpha/beta are the *remote* and *local* paths respectively, not the
  // other way around — see createSession's docstring (sync.ts): Mutagen's
  // `two-way-resolved` mode always makes alpha win conflicts, with no
  // flag to reverse it, so "remote wins" (this project's documented
  // safety property) requires the remote to be alpha.
  //
  // This sync always covers the full workspace root — never just the
  // picked folder — so switching folders between launches never requires
  // a re-sync; see the design spec's "Non-goal: this is not a workspace
  // override" section.
  await ensureSession({
    name: sessionNameForWorkspace(workspaceLocal),
    alpha: `${config.remote.user}@${config.remote.host}:${workspaceRemote}`,
    beta: workspaceLocal,
    ignore: config.sync.ignore,
  });

  await confirmNoConcurrentClaudeSession(opts.skipConfirm);

  const args = buildInteractiveLaunchArgs(config.remote, {
    workspaceRemotePath: launchCwdRemote,
    claudeConfigDir: claudeConfigDirRemote,
    tmuxSessionName: tmuxSessionName(config.tmux.sessionName, folder),
    autoStartClaude: config.launch.autoStartClaude,
    claudeArgs: config.launch.claudeArgs,
  });

  // stdio: 'inherit' hands the real terminal to ssh/tmux/claude directly
  // — this needs to be a genuine interactive session (tmux, then Claude
  // Code's own REPL), not something this process reads/writes through
  // line by line.
  return new Promise((resolvePromise, reject) => {
    const child = spawn('ssh', args, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code) => resolvePromise(code ?? 1));
  });
}
```

- [ ] **Step 2: Add `--folder` to the CLI**

In `src/cli.ts`, replace the `launch` command block (currently lines 49–57):

```ts
  program
    .command('launch')
    .description('Sync the active workspace and drop into a live Claude Code session on the remote')
    .option('-y, --yes', 'skip the concurrent-session confirmation prompt', false)
    .action(async (cmdOpts) => {
      const config = loadConfig(program.opts().config);
      const code = await runLaunch(config, { skipConfirm: cmdOpts.yes });
      process.exitCode = code;
    });
```

with:

```ts
  program
    .command('launch')
    .description('Sync the active workspace and drop into a live Claude Code session on the remote')
    .option('-y, --yes', 'skip the concurrent-session confirmation prompt', false)
    .option(
      '-f, --folder <name>',
      'launch in this immediate subfolder of the workspace root (or "root"), skipping the interactive picker'
    )
    .action(async (cmdOpts) => {
      const config = loadConfig(program.opts().config);
      const code = await runLaunch(config, { skipConfirm: cmdOpts.yes, folder: cmdOpts.folder });
      process.exitCode = code;
    });
```

- [ ] **Step 3: Typecheck**

Run: `npm run build`
Expected: exits 0, no TypeScript errors.

- [ ] **Step 4: Manual integration verification**

These exercise the parts that don't require a real configured remote (folder resolution, error messages, help text). Run from the repo root:

1. `npx tsx bin/claude-remote.ts launch --help` — expected: help output includes the new `-f, --folder <name>` line with its description.
2. `npx tsx bin/claude-remote.ts launch --folder DoesNotExist` (with a real `config.yaml` present at `~/.config/claude-remote/config.yaml`, or point `--config` at one) — expected: the process exits with the `--folder 'DoesNotExist' not found under <path>. Valid choices: root, ...` error, and it fails **before** any `Workspace:`/`Remote:` lines print (confirming it happens before `checkConnectivity`).
3. With a real, reachable remote configured: `npx tsx bin/claude-remote.ts launch --folder <a real subfolder name>` — expected: connects, prints `Folder:    <name>`, and after `tmux ls` on the remote (in a second SSH session) you should see a session named `<config.tmux.sessionName>-<name>` with its cwd (via `tmux display-message -p -t <name> '#{pane_current_path}'` or just looking at the shell prompt) inside that subfolder. Inside that Claude Code session, confirm it picked up that subfolder's own `CLAUDE.md`/`.claude/` config, and on the remote, `ls ~/.claude/projects/` should show a project-key directory ending in `-<name>`, not just the root's.
4. Same remote, plain `npx tsx bin/claude-remote.ts launch` (no `--folder`, no `CLAUDE_REMOTE_WORKSPACE` set, no `-y`): expected the interactive numbered picker appears; choosing `0`/Enter behaves exactly like `launch` did before this feature (root, original tmux session name, no `Folder:` line).
5. `CLAUDE_REMOTE_WORKSPACE=<some path> npx tsx bin/claude-remote.ts launch`: expected no picker prompt at all, identical to pre-feature behavior.
6. `npx tsx bin/claude-remote.ts launch --yes`: expected no picker prompt, root used, and the existing concurrent-session confirmation is also skipped (unchanged behavior of `--yes`/`-y`).
7. Launch into one subfolder (step 3), detach (Ctrl-b d) without killing it, then launch into a *different* subfolder. Run `tmux ls` on the remote again — expected **two** sessions present (`<sessionName>-<folderA>` and `<sessionName>-<folderB>`), each still `cd`'d into its own folder.
8. `npx tsx bin/claude-remote.ts status` and `npx tsx bin/claude-remote.ts monitor` (Ctrl+C to stop it): expected output unchanged from before this feature — both still only ever reference the claude-home session and the single root-derived workspace session, never the per-folder tmux sessions from steps 3 or 7.

- [ ] **Step 5: Commit**

```bash
git add src/launch.ts src/cli.ts
git commit -m "$(cat <<'EOF'
Wire the launch folder picker into runLaunch and the CLI

runLaunch now resolves a folder via resolveLaunchFolder before
connecting, cds into it on the remote, and gives it its own tmux
session via tmuxSessionName — Mutagen sync still always covers the
full workspace root. Adds `-f, --folder <name>` to `claude-remote
launch` for the non-interactive case.

Closes out docs/superpowers/specs/2026-08-01-launch-folder-picker-design.md.
EOF
)"
```
