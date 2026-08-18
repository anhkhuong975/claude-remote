import { createInterface } from 'node:readline/promises';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { checkConnectivity, buildInteractiveLaunchArgs } from './ssh.js';
import { ensureSession } from './sync.js';
import { resolveWorkspaceLocal, resolveWorkspaceRemote, WORKSPACE_ENV_VAR, type Config } from './config.js';
import { loadAccounts, findAccount, type Account } from './accounts.js';

const WORKSPACE_SESSION_PREFIX = 'claude-remote-workspace-';

/**
 * Mutagen session names must be stable and filesystem-path-safe; derives
 * one deterministically from the workspace path so switching back to a
 * previously-used workspace reuses (rather than duplicates) its sync
 * session. Not a cryptographic hash — collisions are acceptable here
 * (this is a friendly local identifier, not a security boundary), so a
 * short, readable transform is preferred over pulling in a hash library
 * for a handful of characters of uniqueness we don't actually need.
 */
export function sessionNameForWorkspace(workspaceLocal: string): string {
  const safe = workspaceLocal.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `${WORKSPACE_SESSION_PREFIX}${safe}`;
}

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

/**
 * Both `~/.claude` (synced continuously by the claude-home session since
 * setup) and the workspace get edited by whichever side is actively
 * running Claude Code. Mutagen's sync latency (seconds, not the
 * near-instant consistency of claude-docker's live bind mount) means
 * running Claude Code on both sides at once risks losing edits under the
 * "remote wins" conflict default — most sharply on singleton files
 * Claude Code rewrites constantly (~/.claude.json, MEMORY.md), which
 * don't merge on conflict, they just get clobbered by whichever side
 * "wins". claude-docker gets away with sharing ~/.claude only because
 * it's a live bind mount (zero latency) *and* the user never runs both
 * sides at once anyway — this confirmation is the only guard against
 * that assumption breaking here. Skippable with --yes for scripting, but
 * on by default since silently losing the Mac-side session/memory state
 * is a bad failure mode to hit by accident.
 */
async function confirmNoConcurrentClaudeSession(skip: boolean): Promise<void> {
  if (skip) return;

  console.log(
    '\n⚠ Before continuing: make sure no Claude Code session is currently running against\n' +
      '  ~/.claude on this Mac. ~/.claude syncs continuously to the remote — running Claude\n' +
      "  Code on both sides at once can clobber the Mac's session/memory state (the remote\n" +
      '  side wins on conflict). Pass --yes to skip this prompt.\n'
  );
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question('Continue? [y/N] ');
  rl.close();
  if (answer.trim().toLowerCase() !== 'y') {
    throw new Error('Aborted.');
  }
}

export async function runLaunch(
  config: Config,
  opts: { skipConfirm: boolean; folder?: string; account?: string }
): Promise<number> {
  const workspaceLocal = resolveWorkspaceLocal(config);
  const workspaceRemote = resolveWorkspaceRemote(workspaceLocal);

  // Resolved before folder resolution and checkConnectivity so a bad
  // --account name, or an ambiguous "which account?" with --yes and no
  // --account, fails fast — before paying for an SSH round-trip *and*
  // before the folder picker (if the workspace has subfolders and no
  // --folder/--yes/env override) ever prompts the user. Ordering this
  // ahead of folder resolution means a typo'd --account never makes
  // someone click through an irrelevant interactive prompt first.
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
