# Multi-account Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let `claude-remote-sync launch` select which registered Claude account authenticates a session, so different windows can run under different accounts truly concurrently, while `~/.claude` (memory, session history, settings, workspace) stays exactly as shared as it is today — no per-account directory split.

**Architecture:** A new module `src/accounts.ts` owns a small, separate `accounts.yaml` file (name → long-lived `claude setup-token` token) with plain CRUD functions plus one interactive `runAccountsAdd` that wraps `claude setup-token`. `src/launch.ts` gains account-resolution functions mirroring the existing folder-picker pattern (`resolveLaunchAccount`/`promptLaunchAccount`, alongside the existing `resolveLaunchFolder`/`promptLaunchFolder`), and `tmuxSessionName` grows a third parameter so different accounts get different tmux sessions even in the same folder. `src/ssh.ts`'s `buildInteractiveLaunchArgs` gains one optional field that, when present, exports `CLAUDE_CODE_OAUTH_TOKEN` alongside the existing `CLAUDE_CONFIG_DIR` export — this is the actual mechanism that lets a selected account authenticate without ever touching the synced `.credentials.json`. `src/cli.ts` wires a new `accounts` subcommand group and a `-a, --account <name>` flag on `launch`.

**Tech Stack:** TypeScript (NodeNext ESM), `zod` (accounts.yaml validation, matching `config.ts`'s existing pattern), `yaml` (parse/stringify), `node:child_process` (`spawn`, for `claude setup-token`), `node:readline/promises` (interactive prompts, matching existing `confirmNoConcurrentClaudeSession`/`promptLaunchFolder`). No new npm dependencies.

## Global Constraints

- No new npm dependencies — `zod`, `yaml`, `commander`, and Node builtins only, matching this project's existing zero-extra-dependency style.
- **Manual verification only** — this project has no automated test suite (`docs/superpowers/specs/2026-07-13-claude-remote-design.md`'s "Testing" section, reaffirmed in `docs/superpowers/plans/2026-08-01-launch-folder-picker-implementation.md`'s Global Constraints). Every task below ends with either a throwaway-script check (for pure/near-pure functions) or a real CLI invocation (for integration behavior) — never an automated test file.
- **Every file must carry detailed, WHY-focused comments** — same explicit, repeated user request as the original plan. Comments explain why something exists or what precedent it follows, not what the code visibly does.
- `~/.claude` / `CLAUDE_CONFIG_DIR` is never touched by this feature — it stays the single, always-shared directory it is today, for every account. Nothing in this plan adds a second `CLAUDE_CONFIG_DIR`, a per-account subdirectory, or any new Mutagen sync session.
- `accounts.yaml` lives at `~/.config/claude-remote/accounts.yaml`, deliberately separate from `config.yaml` (design spec's "Account storage" section — different sensitivity, independent lifecycle). No CLI flag to override its path in v1 (YAGNI — `config.yaml`'s `--config` override exists because that file is meant to be pointed at different remotes; `accounts.yaml` has no equivalent multi-target need yet).
- Account selection never persists between invocations and never introduces a new sync session — it only changes which token gets exported into one `launch` invocation's remote shell command.
- `status`/`monitor` (`activeSessionNames` in `src/cli.ts`) are out of scope — do not modify them.
- Design spec: `docs/superpowers/specs/2026-08-17-multi-account-design.md` — consult it for full rationale behind any decision referenced here.

---

### Task 1: `src/accounts.ts` data layer

**Files:**
- Create: `src/accounts.ts`

**Interfaces:**
- Produces: `type Account = { name: string; token: string }`.
- Produces: `DEFAULT_ACCOUNTS_PATH: string` (`~/.config/claude-remote/accounts.yaml`).
- Produces: `loadAccounts(path?: string): Account[]` — `[]` if the file doesn't exist (not an error, unlike `config.ts`'s `loadConfig` which requires the file); throws `Error` with message starting `Invalid accounts file at` on a schema violation.
- Produces: `saveAccounts(accounts: Account[], path?: string): void` — creates the parent directory if missing, writes the file `chmod 600` (both on create and on overwrite).
- Produces: `addAccount(name: string, token: string, path?: string): void` — throws `Error` starting `Account '<name>' already exists.` on a duplicate name.
- Produces: `removeAccount(name: string, path?: string): void` — throws `Error` starting `Account '<name>' not found.` (lists the currently-registered names) when `name` isn't registered.
- Produces: `findAccount(accounts: Account[], name: string): Account | undefined`.

- [ ] **Step 1: Create `src/accounts.ts`**

```ts
import { readFileSync, existsSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';

/**
 * Default location for accounts.yaml. Deliberately a *separate* file from
 * config.yaml (same ~/.config/claude-remote directory) rather than a new
 * top-level key inside config.yaml — see the design spec's "Account
 * storage" section: accounts.yaml holds long-lived secrets (tokens) with
 * a different sensitivity and lifecycle than config.yaml's connection
 * settings, so it can be backed up, excluded, or rotated on its own
 * without touching the rest of the setup.
 */
export const DEFAULT_ACCOUNTS_PATH = join(homedir(), '.config', 'claude-remote', 'accounts.yaml');

const AccountSchema = z.object({
  name: z.string().min(1),
  token: z.string().min(1),
});

const AccountsFileSchema = z.object({
  accounts: z.array(AccountSchema).default([]),
});

export type Account = z.infer<typeof AccountSchema>;

/**
 * Unlike config.ts's loadConfig, a missing file here is a normal, expected
 * state (nobody has registered an account yet) rather than an error —
 * launch.ts's resolveLaunchAccount treats an empty array as "this feature
 * is unused," falling back to today's pre-multi-account behavior. Only a
 * file that exists but fails schema validation is a real error.
 */
export function loadAccounts(path: string = DEFAULT_ACCOUNTS_PATH): Account[] {
  if (!existsSync(path)) {
    return [];
  }

  const raw = parseYaml(readFileSync(path, 'utf-8'));
  const result = AccountsFileSchema.safeParse(raw);

  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid accounts file at ${path}:\n${issues}`);
  }

  return result.data.accounts;
}

/**
 * chmodSync after writeFileSync is not redundant with writeFileSync's own
 * `mode` option: that option only applies when the file is being created
 * for the first time — on an overwrite of an already-existing file (the
 * common case here, since every addAccount/removeAccount call re-saves
 * the whole list), Node leaves the existing file's permissions untouched.
 * Calling chmodSync unconditionally afterward is what actually guarantees
 * 0600 (owner read/write only) on every save, not just the first one —
 * this file holds long-lived auth tokens.
 */
export function saveAccounts(accounts: Account[], path: string = DEFAULT_ACCOUNTS_PATH): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, stringifyYaml({ accounts }), { mode: 0o600 });
  chmodSync(path, 0o600);
}

/**
 * Rejects a duplicate name outright rather than silently overwriting —
 * overwriting a token by accident (e.g. a typo'd `accounts add work`
 * meaning to add a *different* account also called "work") would quietly
 * discard a still-valid long-lived token with no undo. `accounts remove
 * <name>` first is the explicit, deliberate path to replace one.
 */
export function addAccount(name: string, token: string, path: string = DEFAULT_ACCOUNTS_PATH): void {
  const accounts = loadAccounts(path);
  if (accounts.some((account) => account.name === name)) {
    throw new Error(
      `Account '${name}' already exists. Run 'accounts remove ${name}' first if you want to replace it.`
    );
  }
  accounts.push({ name, token });
  saveAccounts(accounts, path);
}

/**
 * Lists the currently-registered names in the error when `name` isn't
 * found, matching config.ts/launch.ts's existing convention of naming the
 * valid choices instead of leaving the caller to guess (see
 * resolveLaunchFolder's --folder validation error for the precedent this
 * follows).
 */
export function removeAccount(name: string, path: string = DEFAULT_ACCOUNTS_PATH): void {
  const accounts = loadAccounts(path);
  const remaining = accounts.filter((account) => account.name !== name);

  if (remaining.length === accounts.length) {
    const names = accounts.map((account) => account.name).join(', ') || '(none registered)';
    throw new Error(`Account '${name}' not found. Registered accounts: ${names}`);
  }

  saveAccounts(remaining, path);
}

/**
 * Plain lookup helper — factored out because both launch.ts's runLaunch
 * (resolving the selected account's token) and a future caller would
 * otherwise repeat the same `.find(...)` against an already-loaded list.
 */
export function findAccount(accounts: Account[], name: string): Account | undefined {
  return accounts.find((account) => account.name === name);
}
```

- [ ] **Step 2: Verify manually with a throwaway script**

Create a temporary file `verify-tmp.ts` at the repo root (`/Users/pak/Projects/Deepsel/claude-remote/verify-tmp.ts`):

```ts
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadAccounts, saveAccounts, addAccount, removeAccount, findAccount } from './src/accounts.js';

const dir = mkdtempSync(join(tmpdir(), 'claude-remote-accounts-test-'));
const path = join(dir, 'accounts.yaml');

if (JSON.stringify(loadAccounts(path)) !== '[]') {
  throw new Error('loadAccounts on a missing file should return []');
}

addAccount('work', 'sk-ant-oat01-work-token', path);
addAccount('personal', 'sk-ant-oat01-personal-token', path);

const accounts = loadAccounts(path);
if (accounts.length !== 2 || accounts[0].name !== 'work' || accounts[1].name !== 'personal') {
  throw new Error(`unexpected accounts after two adds: ${JSON.stringify(accounts)}`);
}

const mode = statSync(path).mode & 0o777;
if (mode !== 0o600) {
  throw new Error(`expected file mode 600, got ${mode.toString(8)}`);
}

let duplicateThrew = false;
try {
  addAccount('work', 'a-different-token', path);
} catch {
  duplicateThrew = true;
}
if (!duplicateThrew) {
  throw new Error('addAccount should throw when the name already exists');
}

if (findAccount(accounts, 'personal')?.token !== 'sk-ant-oat01-personal-token') {
  throw new Error('findAccount failed to find the personal account');
}

removeAccount('work', path);
const afterRemove = loadAccounts(path);
if (afterRemove.length !== 1 || afterRemove[0].name !== 'personal') {
  throw new Error(`unexpected accounts after remove: ${JSON.stringify(afterRemove)}`);
}

let notFoundThrew = false;
try {
  removeAccount('does-not-exist', path);
} catch {
  notFoundThrew = true;
}
if (!notFoundThrew) {
  throw new Error('removeAccount should throw when the name is not registered');
}

rmSync(dir, { recursive: true });
console.log('OK: accounts.ts data layer behaves as expected');
```

Run: `npx tsx verify-tmp.ts`
Expected output: `OK: accounts.ts data layer behaves as expected`

Then delete the throwaway file: `rm verify-tmp.ts`

- [ ] **Step 3: Typecheck**

Run: `npm run build`
Expected: exits 0, no TypeScript errors.

- [ ] **Step 4: Commit**

```bash
git add src/accounts.ts
git commit -m "$(cat <<'EOF'
Add accounts.ts data layer for multi-account support

loadAccounts/saveAccounts/addAccount/removeAccount/findAccount manage a
new, separate ~/.config/claude-remote/accounts.yaml (name -> long-lived
claude setup-token token), chmod 600, independent of config.yaml. First
piece of docs/superpowers/specs/2026-08-17-multi-account-design.md.
EOF
)"
```

---

### Task 2: `runAccountsAdd` (interactive `claude setup-token` wrapper)

**Files:**
- Modify: `src/accounts.ts`

**Interfaces:**
- Consumes: `loadAccounts(path?: string): Account[]`, `addAccount(name: string, token: string, path?: string): void` (both Task 1).
- Produces: `runAccountsAdd(name: string, path?: string): Promise<void>` — runs `claude setup-token` as a real interactive child process, prompts the user to paste the resulting token, then saves it via `addAccount`. Rejects with the same "already exists" error as `addAccount` if `name` is already registered (checked *before* running `setup-token`, so a duplicate name fails fast without making the user go through a real OAuth login for nothing).

- [ ] **Step 1: Add `runAccountsAdd`**

In `src/accounts.ts`, add two imports at the top (after the existing `zod` import):

```ts
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
```

Then append this function at the end of the file:

```ts
/**
 * `claude setup-token` is Anthropic's own documented mechanism for
 * headless/CI authentication: it opens its own independent browser-based
 * OAuth flow (does not read or disturb whatever account is currently
 * logged into Claude Code via `claude login` on this Mac) and prints a
 * long-lived token tied to whichever account you log into during that
 * flow. stdio: 'inherit' is required, not optional — this is a genuine
 * interactive flow (it opens a browser and waits on a callback), not a
 * command with clean, parseable stdout; trying to capture and scrape its
 * output programmatically would be fragile against any formatting change
 * upstream. Prompting the user to paste the token afterward is the robust
 * choice, matching how this same token is used manually today for CI
 * secrets (e.g. GitHub Actions' CLAUDE_CODE_OAUTH_TOKEN docs).
 *
 * Checks for a duplicate name *before* spawning setup-token so a
 * `accounts add <existing-name>` typo fails immediately instead of
 * making the user complete a real OAuth login only to have the token
 * discarded at the last step.
 */
export async function runAccountsAdd(name: string, path: string = DEFAULT_ACCOUNTS_PATH): Promise<void> {
  const existing = loadAccounts(path);
  if (existing.some((account) => account.name === name)) {
    throw new Error(
      `Account '${name}' already exists. Run 'accounts remove ${name}' first if you want to replace it.`
    );
  }

  console.log(
    `\nRunning 'claude setup-token' — this opens its own browser-based login flow,\n` +
      `separate from whatever account is currently logged into Claude Code on this Mac.\n` +
      `Log in as the account you want to register as '${name}', then copy the token it prints below.\n`
  );

  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn('claude', ['setup-token'], { stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`'claude setup-token' exited with code ${code}`));
        return;
      }
      resolvePromise();
    });
  });

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let token: string;
  try {
    token = (await rl.question('\nPaste the token printed above: ')).trim();
  } finally {
    rl.close();
  }

  if (!token) {
    throw new Error('No token entered — account not saved.');
  }

  addAccount(name, token, path);
  console.log(`Saved account '${name}'.`);
}
```

- [ ] **Step 2: Typecheck**

Run: `npm run build`
Expected: exits 0, no TypeScript errors.

- [ ] **Step 3: Manual verification (real, interactive — requires an actual Claude subscription login)**

This step is inherently unscriptable (it opens a real browser OAuth flow) — run it yourself, using a real account you want registered. It doubles as registering your first real account for actual use, so pick a real name (e.g. `work` or `personal`) rather than a disposable one.

Create a temporary file `verify-tmp.ts` at the repo root:

```ts
import { runAccountsAdd } from './src/accounts.js';

const name = process.argv[2];
if (!name) {
  throw new Error('Usage: npx tsx verify-tmp.ts <account-name>');
}

await runAccountsAdd(name);
```

Run: `npx tsx verify-tmp.ts <a-real-account-name>` and follow the printed instructions (log in via the browser flow `claude setup-token` opens, then paste the token it prints back into this prompt).

Expected: ends with `Saved account '<name>'.` printed to the terminal.

Then verify the file directly (do not print the token in full — this repo's WHY-comment convention doesn't extend to leaking secrets into terminal scrollback you might paste elsewhere):

```bash
ls -la ~/.config/claude-remote/accounts.yaml
```
Expected: `-rw-------` (owner read/write only, i.e. mode 600).

```bash
node -e "console.log(require('fs').readFileSync(process.env.HOME + '/.config/claude-remote/accounts.yaml', 'utf-8').split('\n').map(l => l.startsWith('    token:') ? '    token: [REDACTED]' : l).join('\n'))"
```
Expected: shows `accounts:` with one entry `- name: <the name you chose>` and a redacted token line — confirms the file was written with the right structure without echoing the secret back into your terminal history.

Then delete the throwaway file: `rm verify-tmp.ts`

- [ ] **Step 4: Commit**

```bash
git add src/accounts.ts
git commit -m "$(cat <<'EOF'
Add runAccountsAdd interactive claude setup-token wrapper

Spawns 'claude setup-token' with inherited stdio (a real browser OAuth
flow, not something to scrape from stdout), then prompts for the
printed token and saves it via addAccount. Checks for a duplicate name
before spawning so a typo doesn't waste a real login round-trip.
EOF
)"
```

---

### Task 3: `accounts` CLI subcommand group

**Files:**
- Modify: `src/cli.ts`

**Interfaces:**
- Consumes: `runAccountsAdd(name: string, path?: string): Promise<void>` (Task 2), `loadAccounts(path?: string): Account[]`, `removeAccount(name: string, path?: string): void` (Task 1).
- Produces: `claude-remote-sync accounts add <name>`, `claude-remote-sync accounts list`, `claude-remote-sync accounts remove <name>`.

- [ ] **Step 1: Add the import**

In `src/cli.ts`, change line 14 from:

```ts
import { runMonitor } from './monitor.js';
```

to:

```ts
import { runMonitor } from './monitor.js';
import { loadAccounts, removeAccount, runAccountsAdd } from './accounts.js';
```

- [ ] **Step 2: Add the `accounts` command group**

In `src/cli.ts`, insert this block immediately after the `launch` command's closing `});` (currently line 61, right before the blank line preceding `program.command('status')` at line 63):

```ts

  const accountsCommand = program
    .command('accounts')
    .description('Manage registered Claude accounts used by `launch --account`');

  accountsCommand
    .command('add <name>')
    .description("Register a new account by minting a long-lived token via 'claude setup-token'")
    .action(async (name: string) => {
      await runAccountsAdd(name);
    });

  accountsCommand
    .command('list')
    .description('List registered account names (never prints tokens)')
    .action(() => {
      const accounts = loadAccounts();
      if (accounts.length === 0) {
        console.log("No accounts registered. Use 'claude-remote-sync accounts add <name>' to add one.");
        return;
      }
      accounts.forEach((account) => console.log(account.name));
    });

  accountsCommand
    .command('remove <name>')
    .description('Remove a registered account')
    .action((name: string) => {
      removeAccount(name);
      console.log(`Removed account '${name}'.`);
    });
```

- [ ] **Step 3: Typecheck**

Run: `npm run build`
Expected: exits 0, no TypeScript errors.

- [ ] **Step 4: Manual integration verification**

Uses the real account registered in Task 2's verification step, plus the real `~/.config/claude-remote/accounts.yaml` it created.

1. `npx tsx bin/claude-remote.ts accounts --help` — expected: lists `add <name>`, `list`, `remove <name>` subcommands.
2. `npx tsx bin/claude-remote.ts accounts list` — expected: prints the account name you registered in Task 2.
3. `npx tsx bin/claude-remote.ts accounts add <the-same-name>` — expected: fails immediately with `Account '<name>' already exists. Run 'accounts remove <name>' first if you want to replace it.` (and, confirming Task 2's "checks before spawning" behavior, this must return near-instantly — no browser opens).
4. `npx tsx bin/claude-remote.ts accounts remove <the-name>` — expected: prints `Removed account '<name>'.`
5. `npx tsx bin/claude-remote.ts accounts list` — expected: prints `No accounts registered. Use 'claude-remote-sync accounts add <name>' to add one.`
6. `npx tsx bin/claude-remote.ts accounts remove <the-name>` again — expected: fails with `Account '<name>' not found. Registered accounts: (none registered)`.
7. Re-run `npx tsx verify-tmp.ts <the-name>` from Task 2's Step 3 (recreate that throwaway file temporarily) to re-register the same real account for use in later tasks' verification steps, then delete the throwaway file again.

- [ ] **Step 5: Commit**

```bash
git add src/cli.ts
git commit -m "$(cat <<'EOF'
Wire the accounts subcommand group into the CLI

Adds `claude-remote-sync accounts add|list|remove`, backed by
Task 1/2's accounts.ts data layer and runAccountsAdd.
EOF
)"
```

---

### Task 4: `CLAUDE_CODE_OAUTH_TOKEN` export in `buildInteractiveLaunchArgs`

**Files:**
- Modify: `src/ssh.ts:140-161`

**Interfaces:**
- Produces: `buildInteractiveLaunchArgs(remote, opts)`'s `opts` type gains an optional `claudeCodeOauthToken?: string` field. When present, the returned argv's inner shell command additionally exports `CLAUDE_CODE_OAUTH_TOKEN` before starting `claude`. When absent, the returned argv is byte-for-byte identical to today's output (regression safety — this must not change behavior for the 0-registered-accounts fallback case).

- [ ] **Step 1: Update `buildInteractiveLaunchArgs`**

In `src/ssh.ts`, replace the full function (currently lines 140-161):

```ts
export function buildInteractiveLaunchArgs(
  remote: Config['remote'],
  opts: {
    workspaceRemotePath: string;
    claudeConfigDir: string;
    tmuxSessionName: string;
    autoStartClaude: boolean;
    claudeArgs: string[];
  }
): string[] {
  const exportsAndCd =
    `cd ${shellQuote(opts.workspaceRemotePath)} && ` +
    `export CLAUDE_CONFIG_DIR=${shellQuote(opts.claudeConfigDir)}`;

  const innerCommand = opts.autoStartClaude
    ? withNvmInit(`${exportsAndCd} && claude ${opts.claudeArgs.map(shellQuote).join(' ')}`)
    : `${exportsAndCd} && exec $SHELL`;

  const tmuxCommand = `tmux new-session -A -s ${shellQuote(opts.tmuxSessionName)} ${shellQuote(innerCommand)}`;

  return ['-t', ...buildSshBaseArgs(remote), tmuxCommand];
}
```

with:

```ts
export function buildInteractiveLaunchArgs(
  remote: Config['remote'],
  opts: {
    workspaceRemotePath: string;
    claudeConfigDir: string;
    tmuxSessionName: string;
    autoStartClaude: boolean;
    claudeArgs: string[];
    // When set, launch.ts's runLaunch passes the selected account's
    // long-lived token here (see accounts.ts / the design spec's "Core
    // mechanism" section). Exporting CLAUDE_CODE_OAUTH_TOKEN makes Claude
    // Code authenticate with this token instead of reading the synced
    // ~/.claude/.credentials.json — deliberately: that file is shared by
    // every window via the always-on claude-home Mutagen session, so two
    // windows selecting different accounts must never write to it.
    // Undefined (the 0-registered-accounts fallback) reproduces today's
    // exact behavior: no export, Claude Code falls back to whatever's in
    // the synced .credentials.json.
    claudeCodeOauthToken?: string;
  }
): string[] {
  // Appended (not a separate `export` statement chained differently) so
  // it lands inside the same `&&`-joined prefix as CLAUDE_CONFIG_DIR,
  // ahead of `claude` starting — order matters only in that it must
  // happen before `claude` runs, same requirement CLAUDE_CONFIG_DIR
  // already has.
  const oauthTokenExport = opts.claudeCodeOauthToken
    ? ` && export CLAUDE_CODE_OAUTH_TOKEN=${shellQuote(opts.claudeCodeOauthToken)}`
    : '';

  const exportsAndCd =
    `cd ${shellQuote(opts.workspaceRemotePath)} && ` +
    `export CLAUDE_CONFIG_DIR=${shellQuote(opts.claudeConfigDir)}${oauthTokenExport}`;

  const innerCommand = opts.autoStartClaude
    ? withNvmInit(`${exportsAndCd} && claude ${opts.claudeArgs.map(shellQuote).join(' ')}`)
    : `${exportsAndCd} && exec $SHELL`;

  const tmuxCommand = `tmux new-session -A -s ${shellQuote(opts.tmuxSessionName)} ${shellQuote(innerCommand)}`;

  return ['-t', ...buildSshBaseArgs(remote), tmuxCommand];
}
```

- [ ] **Step 2: Verify manually with a throwaway script**

Create a temporary file `verify-tmp.ts` at the repo root:

```ts
import { buildInteractiveLaunchArgs } from './src/ssh.js';

const remote = { host: 'example.com', user: 'pak', os: 'linux' as const, homeMirrorPath: '/Users/pak' };

const withoutToken = buildInteractiveLaunchArgs(remote, {
  workspaceRemotePath: '/Users/pak/project',
  claudeConfigDir: '/Users/pak/.claude',
  tmuxSessionName: 'claude-remote',
  autoStartClaude: true,
  claudeArgs: ['--dangerously-skip-permissions'],
});
const withoutTokenCommand = withoutToken[withoutToken.length - 1];
if (withoutTokenCommand.includes('CLAUDE_CODE_OAUTH_TOKEN')) {
  throw new Error('omitting claudeCodeOauthToken must not add a CLAUDE_CODE_OAUTH_TOKEN export');
}

const withToken = buildInteractiveLaunchArgs(remote, {
  workspaceRemotePath: '/Users/pak/project',
  claudeConfigDir: '/Users/pak/.claude',
  tmuxSessionName: 'claude-remote-work',
  autoStartClaude: true,
  claudeArgs: ['--dangerously-skip-permissions'],
  claudeCodeOauthToken: 'sk-ant-oat01-fake-token-for-verification',
});
const withTokenCommand = withToken[withToken.length - 1];
if (!withTokenCommand.includes("export CLAUDE_CODE_OAUTH_TOKEN='sk-ant-oat01-fake-token-for-verification'")) {
  throw new Error(`expected CLAUDE_CODE_OAUTH_TOKEN export not found in: ${withTokenCommand}`);
}
if (withTokenCommand.indexOf('CLAUDE_CODE_OAUTH_TOKEN') < withTokenCommand.indexOf('CLAUDE_CONFIG_DIR')) {
  throw new Error('CLAUDE_CODE_OAUTH_TOKEN export must come after CLAUDE_CONFIG_DIR export');
}

console.log('OK: buildInteractiveLaunchArgs behaves as expected with and without a token');
```

Run: `npx tsx verify-tmp.ts`
Expected output: `OK: buildInteractiveLaunchArgs behaves as expected with and without a token`

Then delete the throwaway file: `rm verify-tmp.ts`

- [ ] **Step 3: Typecheck**

Run: `npm run build`
Expected: exits 0, no TypeScript errors.

- [ ] **Step 4: Commit**

```bash
git add src/ssh.ts
git commit -m "$(cat <<'EOF'
Add optional CLAUDE_CODE_OAUTH_TOKEN export to buildInteractiveLaunchArgs

When a token is passed, it's exported alongside the existing
CLAUDE_CONFIG_DIR before claude starts, so a selected account can
authenticate a session without ever writing to the shared, synced
~/.claude/.credentials.json. Omitting it reproduces today's exact
behavior byte-for-byte.
EOF
)"
```

---

### Task 5: `tmuxSessionName` account suffix + `resolveLaunchAccount`/`promptLaunchAccount`

**Files:**
- Modify: `src/launch.ts`

**Interfaces:**
- Consumes: `type Account` (Task 1, from `./accounts.js`).
- Produces: `tmuxSessionName(baseName: string, folder: string | null, account: string | null): string` — signature grows a third parameter; `null` for both `folder` and `account` reproduces today's output exactly.
- Produces: `promptLaunchAccount(accounts: Account[]): Promise<string>` — numbered picker, loops on invalid input, always returns one of `accounts`' names (no "none" choice).
- Produces: `resolveLaunchAccount(accounts: Account[], opts: { accountFlag?: string; skipConfirm: boolean }): Promise<string | null>` — full precedence from the design spec's "Account selection" section (see Step 2's comment for the exact rules).

- [ ] **Step 1: Add the `accounts.js` import and the `sanitizeSegment` helper**

In `src/launch.ts`, change line 7 from:

```ts
import { resolveWorkspaceLocal, resolveWorkspaceRemote, WORKSPACE_ENV_VAR, type Config } from './config.js';
```

to:

```ts
import { resolveWorkspaceLocal, resolveWorkspaceRemote, WORKSPACE_ENV_VAR, type Config } from './config.js';
import type { Account } from './accounts.js';
```

- [ ] **Step 2: Replace `tmuxSessionName` with the 3-argument version**

In `src/launch.ts`, replace the existing `tmuxSessionName` function and its docstring (currently lines 47-63):

```ts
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

with:

```ts
/**
 * Shared by both the folder and account suffixes below — both need the
 * same tmux/filesystem-safe transform (collapse runs of non-alphanumeric
 * characters to a single hyphen, trim leading/trailing hyphens), so this
 * factors out what used to be one inline regex pair, now needed twice.
 */
function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * tmux session names are otherwise a single fixed value from
 * config.tmux.sessionName, shared by every launch regardless of
 * workspace — `tmux new-session -A` attaches to whatever session already
 * exists under that name, and attaching never re-runs the `cd`/`export`
 * baked into the session's first creation. Suffixing the name per picked
 * folder gives each folder its own session, so switching folders across
 * launches always lands in a freshly-`cd`'d session instead of getting
 * stuck in whichever folder was picked first.
 *
 * The account suffix works the same way and for the same underlying
 * reason, extended to accounts: without it, launching a *different*
 * account into a folder that already has a live tmux session would just
 * attach to that existing session (which re-runs nothing, including the
 * CLAUDE_CODE_OAUTH_TOKEN export) instead of starting a genuinely new,
 * separately-authenticated one — silently defeating the whole point of
 * per-window account selection. See
 * docs/superpowers/specs/2026-08-17-multi-account-design.md's "tmux
 * session naming must incorporate the selected account" section.
 *
 * `folder === null && account === null` reproduces today's exact name —
 * full backward compatibility for anyone not using either feature.
 */
export function tmuxSessionName(baseName: string, folder: string | null, account: string | null): string {
  let name = baseName;
  if (folder) name += `-${sanitizeSegment(folder)}`;
  if (account) name += `-${sanitizeSegment(account)}`;
  return name;
}
```

- [ ] **Step 3: Add `promptLaunchAccount` and `resolveLaunchAccount`**

In `src/launch.ts`, insert this block immediately after `resolveLaunchFolder`'s closing `}` (currently line 123) and before the `confirmNoConcurrentClaudeSession` docstring (currently starting at line 125):

```ts

/**
 * Interactive picker for account selection. Only ever called by
 * resolveLaunchAccount when >= 2 accounts are registered (0 accounts
 * skips this step entirely for backward compatibility; exactly 1 account
 * auto-selects without prompting — see resolveLaunchAccount below).
 * Unlike promptLaunchFolder there is no "none of these" choice: once >= 2
 * accounts exist and neither --account nor auto-select applies, launch
 * must pick one of them, so an empty answer defaults to the first entry
 * rather than to "no selection."
 */
export async function promptLaunchAccount(accounts: Account[]): Promise<string> {
  console.log('\nWhich account should Claude Code use?');
  accounts.forEach((account, i) => console.log(`  ${i + 1}) ${account.name}`));

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const answer = (await rl.question('Select [1]: ')).trim();
      const index = answer === '' ? 1 : Number(answer);
      if (Number.isInteger(index) && index >= 1 && index <= accounts.length) {
        return accounts[index - 1].name;
      }
      console.log(`Invalid choice: '${answer}'. Enter a number from 1 to ${accounts.length}.`);
    }
  } finally {
    rl.close();
  }
}

/**
 * Applies the account-selection precedence from
 * docs/superpowers/specs/2026-08-17-multi-account-design.md's "Account
 * selection" section:
 *   - --account always wins, but must name a registered account (errors
 *     listing the valid names otherwise) — same "don't guess" precedent
 *     as --folder's own validation.
 *   - 0 registered accounts: this feature is unused, resolve to null and
 *     change nothing about today's behavior (falls back to whatever's in
 *     the synced .credentials.json).
 *   - Exactly 1 registered account: used automatically, no prompt.
 *   - >= 2 registered accounts with no --account: --yes (skipConfirm)
 *     with no account specified is a hard error naming the registered
 *     accounts, not a silent guess; otherwise shows the interactive
 *     picker.
 */
export async function resolveLaunchAccount(
  accounts: Account[],
  opts: { accountFlag?: string; skipConfirm: boolean }
): Promise<string | null> {
  if (opts.accountFlag !== undefined) {
    if (accounts.some((account) => account.name === opts.accountFlag)) {
      return opts.accountFlag;
    }
    const names = accounts.map((account) => account.name).join(', ') || '(none registered)';
    throw new Error(`--account '${opts.accountFlag}' not found. Registered accounts: ${names}`);
  }

  if (accounts.length === 0) {
    return null;
  }
  if (accounts.length === 1) {
    return accounts[0].name;
  }

  if (opts.skipConfirm) {
    const names = accounts.map((account) => account.name).join(', ');
    throw new Error(`Multiple accounts registered (${names}) — pass --account <name> when using --yes.`);
  }

  return promptLaunchAccount(accounts);
}
```

- [ ] **Step 4: Verify manually with a throwaway script (non-interactive parts)**

Create a temporary file `verify-tmp.ts` at the repo root:

```ts
import { tmuxSessionName, resolveLaunchAccount } from './src/launch.js';

if (tmuxSessionName('claude-remote', null, null) !== 'claude-remote') {
  throw new Error('tmuxSessionName: no folder, no account should be unchanged');
}
if (tmuxSessionName('claude-remote', 'Deepsel', null) !== 'claude-remote-Deepsel') {
  throw new Error('tmuxSessionName: folder-only case failed');
}
if (tmuxSessionName('claude-remote', null, 'work') !== 'claude-remote-work') {
  throw new Error('tmuxSessionName: account-only case failed');
}
if (tmuxSessionName('claude-remote', 'Deepsel', 'work') !== 'claude-remote-Deepsel-work') {
  throw new Error('tmuxSessionName: folder+account case failed');
}

const accounts = [
  { name: 'work', token: 'work-token' },
  { name: 'personal', token: 'personal-token' },
];

const zeroAccounts = await resolveLaunchAccount([], { skipConfirm: false });
if (zeroAccounts !== null) throw new Error('0 accounts should resolve to null');

const oneAccount = await resolveLaunchAccount([accounts[0]], { skipConfirm: false });
if (oneAccount !== 'work') throw new Error('1 account should auto-select without prompting');

const viaFlag = await resolveLaunchAccount(accounts, { accountFlag: 'personal', skipConfirm: false });
if (viaFlag !== 'personal') throw new Error('--account flag should win and be returned as-is');

let badFlagThrew = false;
try {
  await resolveLaunchAccount(accounts, { accountFlag: 'nonexistent', skipConfirm: false });
} catch {
  badFlagThrew = true;
}
if (!badFlagThrew) throw new Error('--account with an unregistered name should throw');

let yesWithoutFlagThrew = false;
try {
  await resolveLaunchAccount(accounts, { skipConfirm: true });
} catch {
  yesWithoutFlagThrew = true;
}
if (!yesWithoutFlagThrew) throw new Error('--yes with >=2 accounts and no --account should throw');

console.log('OK: tmuxSessionName and resolveLaunchAccount non-interactive paths behave as expected');
```

Run: `npx tsx verify-tmp.ts`
Expected output: `OK: tmuxSessionName and resolveLaunchAccount non-interactive paths behave as expected`

Then delete the throwaway file: `rm verify-tmp.ts`

- [ ] **Step 5: Verify `promptLaunchAccount` manually (interactive path)**

Create a temporary file `verify-tmp.ts` at the repo root:

```ts
import { promptLaunchAccount } from './src/launch.js';

const accounts = [
  { name: 'work', token: 'work-token' },
  { name: 'personal', token: 'personal-token' },
];

promptLaunchAccount(accounts).then((result) => {
  console.log(`You picked: ${JSON.stringify(result)}`);
});
```

Run: `npx tsx verify-tmp.ts`, then try each of these on separate runs and confirm the printed `You picked:` value matches:
- Press Enter with no input → `You picked: "work"` (defaults to entry 1)
- Type `1` → `You picked: "work"`
- Type `2` → `You picked: "personal"`
- Type `9` (out of range), see the "Invalid choice" message, then type `2` → eventually `You picked: "personal"`

Then delete the throwaway file: `rm verify-tmp.ts`

- [ ] **Step 6: Typecheck**

Run: `npm run build`
Expected: exits 0, no TypeScript errors.

- [ ] **Step 7: Commit**

```bash
git add src/launch.ts
git commit -m "$(cat <<'EOF'
Add tmuxSessionName account suffix and account selection resolvers

tmuxSessionName now takes a third (account) parameter so two windows
selecting different accounts in the same folder get distinct tmux
sessions instead of one attaching into the other's live process.
resolveLaunchAccount/promptLaunchAccount mirror the existing
resolveLaunchFolder/promptLaunchFolder pattern for account selection.
EOF
)"
```

---

### Task 6: Wire account selection into `runLaunch` and the CLI

**Files:**
- Modify: `src/launch.ts:158-226` (`runLaunch`)
- Modify: `src/cli.ts` (the `launch` subcommand definition)

**Interfaces:**
- Consumes: `loadAccounts(path?: string): Account[]`, `findAccount(accounts: Account[], name: string): Account | undefined` (Task 1); `resolveLaunchAccount(accounts: Account[], opts: { accountFlag?: string; skipConfirm: boolean }): Promise<string | null>` (Task 5); `tmuxSessionName(baseName: string, folder: string | null, account: string | null): string` (Task 5); `buildInteractiveLaunchArgs(remote, opts)`'s `claudeCodeOauthToken?: string` field (Task 4).
- Produces: `runLaunch(config: Config, opts: { skipConfirm: boolean; folder?: string; account?: string }): Promise<number>` (signature gains the optional `account` field; return type unchanged). CLI: `claude-remote-sync launch -a <name>` / `claude-remote-sync launch --account <name>`.

- [ ] **Step 1: Update `runLaunch`'s imports and body**

In `src/launch.ts`, change line 8 (the `accounts.js` type-only import added in Task 5) from:

```ts
import type { Account } from './accounts.js';
```

to:

```ts
import { loadAccounts, findAccount, type Account } from './accounts.js';
```

Then replace the full `runLaunch` function (currently lines 158-226):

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

with:

```ts
export async function runLaunch(
  config: Config,
  opts: { skipConfirm: boolean; folder?: string; account?: string }
): Promise<number> {
  const workspaceLocal = resolveWorkspaceLocal(config);
  const workspaceRemote = resolveWorkspaceRemote(workspaceLocal);
  const folder = await resolveLaunchFolder(workspaceLocal, {
    folderFlag: opts.folder,
    skipConfirm: opts.skipConfirm,
  });

  // Resolved before checkConnectivity (like the folder above) so a bad
  // --account name, or an ambiguous "which account?" with --yes and no
  // --account, fails fast — before paying for an SSH round-trip — exactly
  // matching how a bad --folder already short-circuits before any
  // network call.
  const accounts = loadAccounts();
  const accountName = await resolveLaunchAccount(accounts, {
    accountFlag: opts.account,
    skipConfirm: opts.skipConfirm,
  });
  // accountName, when non-null, always names an entry in `accounts` —
  // resolveLaunchAccount only ever returns a validated --account value,
  // an auto-selected single account, or a name chosen from `accounts`
  // itself via promptLaunchAccount. findAccount below cannot miss; there
  // is no accounts.length === 0 path that produces a non-null name.
  const account = accountName ? findAccount(accounts, accountName) : undefined;

  await checkConnectivity(config.remote);

  const claudeConfigDirRemote = join(config.remote.homeMirrorPath, '.claude');
  const launchCwdRemote = folder ? join(workspaceRemote, folder) : workspaceRemote;

  console.log(`Workspace: ${workspaceLocal}`);
  console.log(`Remote:    ${config.remote.user}@${config.remote.host}:${workspaceRemote}`);
  if (folder) {
    console.log(`Folder:    ${folder}`);
  }
  if (accountName) {
    console.log(`Account:   ${accountName}`);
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
  // override" section. Also unaffected by account selection — the
  // workspace session has nothing to do with which account authenticates
  // Claude Code, only with which files are synced.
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
    tmuxSessionName: tmuxSessionName(config.tmux.sessionName, folder, accountName),
    autoStartClaude: config.launch.autoStartClaude,
    claudeArgs: config.launch.claudeArgs,
    claudeCodeOauthToken: account?.token,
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

- [ ] **Step 2: Add `--account` to the CLI**

In `src/cli.ts`, replace the `launch` command block (now at lines 49-61 after Task 3's insertion shifted nothing above it — Task 3 inserted *after* this block):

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
    .option(
      '-a, --account <name>',
      'use this registered account (see `accounts list`), skipping the interactive picker'
    )
    .action(async (cmdOpts) => {
      const config = loadConfig(program.opts().config);
      const code = await runLaunch(config, {
        skipConfirm: cmdOpts.yes,
        folder: cmdOpts.folder,
        account: cmdOpts.account,
      });
      process.exitCode = code;
    });
```

- [ ] **Step 3: Typecheck**

Run: `npm run build`
Expected: exits 0, no TypeScript errors.

- [ ] **Step 4: Manual verification — non-remote-dependent paths**

These don't require a real configured remote:

1. `npx tsx bin/claude-remote.ts launch --help` — expected: help output includes the new `-a, --account <name>` line.
2. Register a second real account if you only have one from Task 2 (`accounts add <second-name>`, going through the real OAuth flow again for a genuinely different account), so `accounts list` shows 2 accounts. Then: `npx tsx bin/claude-remote.ts launch --account does-not-exist` (with a real `config.yaml` present) — expected: fails with `--account 'does-not-exist' not found. Registered accounts: <name1>, <name2>`, and this must happen **before** any `Workspace:`/`Remote:` line prints (confirming it's resolved before `checkConnectivity`, same precedent as `--folder`'s validation).
3. `npx tsx bin/claude-remote.ts launch --yes` with 2 accounts registered and no `--account` — expected: fails with `Multiple accounts registered (<name1>, <name2>) — pass --account <name> when using --yes.`, before any connectivity output.

- [ ] **Step 5: Manual verification — real remote required**

With a real, reachable remote configured (2 accounts registered from Step 4):

1. `npx tsx bin/claude-remote.ts launch --account <name1>` — expected: connects, prints `Account:   <name1>`, drops into a tmux session named `<config.tmux.sessionName>-<name1>` (or with a folder suffix too if you also picked one). Inside that Claude Code session, confirm it's authenticated as `<name1>` (whatever in-session indicator Claude Code shows for the logged-in account — e.g. its own startup banner or `/status`).
2. Detach (Ctrl-b d) without killing that session. Then, in a fresh terminal, `npx tsx bin/claude-remote.ts launch --account <name2>` targeting the same workspace/folder — expected: a **second, separate** tmux session named `...-<name2>` is created (confirm via `tmux ls` over SSH on the remote — both sessions should be listed simultaneously), authenticated as `<name2>`, and reattaching to `<name1>`'s original session (`tmux attach -t <session-name-1>` over SSH) still shows it live and unaffected.
3. In both sessions, confirm memory/session history is shared as expected: any project-level state either session writes (e.g. asking Claude Code to remember something, or checking `~/.claude/projects/<key>/` on the remote) is visible from the other session's point of view once Mutagen has had a moment to sync, despite the two different accounts.
4. Plain `npx tsx bin/claude-remote.ts launch` (no `--account`, 2 accounts registered, no `--yes`) — expected: the interactive numbered account picker appears (after the folder picker, if that also triggers); picking one behaves identically to passing `--account` directly.
5. `npx tsx bin/claude-remote.ts status` and `npx tsx bin/claude-remote.ts monitor` (Ctrl+C to stop) — expected: output unchanged from before this feature (neither references the per-account tmux sessions from steps 1-2, matching the existing `activeSessionNames` scope, which this plan deliberately doesn't touch).

- [ ] **Step 6: Commit**

```bash
git add src/launch.ts src/cli.ts
git commit -m "$(cat <<'EOF'
Wire account selection into runLaunch and add --account to the CLI

runLaunch now resolves an account before connecting (failing fast on a
bad --account or an ambiguous --yes), threads its token into
buildInteractiveLaunchArgs, and gives it its own tmux session suffix so
two different accounts launched into the same folder run as genuinely
separate, concurrently-live sessions. ~/.claude / CLAUDE_CONFIG_DIR is
untouched either way — memory, session history, and the workspace stay
fully shared regardless of which account is selected.

Closes out docs/superpowers/specs/2026-08-17-multi-account-design.md.
EOF
)"
```

---

### Task 7: README — "Multiple accounts" section

**Files:**
- Modify: `README.md`

**Interfaces:** None — documentation only.

- [ ] **Step 1: Add the section**

In `README.md`, find the `## Setup` section (or the section immediately preceding wherever `## Prerequisites`/`## Components` currently sits — insert this as its own `##`-level section placed after `## Setup` and before whatever section follows it). Add:

```markdown
## Multiple accounts

If you have more than one Claude subscription, register each one once on
the control machine:

```bash
claude-remote-sync accounts add work
claude-remote-sync accounts add personal
```

`accounts add <name>` runs `claude setup-token` (Anthropic's own headless-auth
flow — opens its own browser login, independent of whatever account is
currently logged into Claude Code on this Mac) and saves the resulting
long-lived token to `~/.config/claude-remote/accounts.yaml` (`chmod 600`,
separate from `config.yaml`).

`claude-remote-sync accounts list` and `claude-remote-sync accounts remove <name>`
manage the registered set.

With 2+ accounts registered, `launch` prompts you to pick one each time
(or pass `-a, --account <name>` to skip the prompt). With exactly 1
account registered, it's used automatically. With none registered, nothing
changes — `launch` falls back to whatever's logged into Claude Code
normally.

Every account shares the exact same `~/.claude` (memory, session history,
settings) and workspace — there is no per-account directory split. What
differs per account is only which identity authenticates the Claude Code
process for that one `launch`, via `CLAUDE_CODE_OAUTH_TOKEN` set for that
session alone — never written into the synced `~/.claude`. This is also
what makes concurrent windows under different accounts safe: launching a
different account into a folder that already has a live session starts a
*new* tmux session rather than attaching into the existing one, so two
accounts can be live at once without either clobbering the other's
identity.
```

- [ ] **Step 2: Commit**

```bash
git add README.md
git commit -m "$(cat <<'EOF'
Document multi-account support in the README

Covers accounts add/list/remove and launch --account, and the
shared-~/.claude / concurrent-different-accounts guarantee.
EOF
)"
```
