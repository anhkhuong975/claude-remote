import { createInterface } from 'node:readline/promises';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { checkConnectivity, buildInteractiveLaunchArgs } from './ssh.js';
import { ensureSession } from './sync.js';
import { resolveWorkspaceLocal, resolveWorkspaceRemote, WORKSPACE_ENV_VAR, type Config } from './config.js';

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
