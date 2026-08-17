import { Command } from 'commander';
import { join } from 'node:path';
import {
  loadConfig,
  DEFAULT_CONFIG_PATH,
  resolveWorkspaceLocal,
  resolveWorkspaceRemote,
  type Config,
} from './config.js';
import { runSetup, CLAUDE_HOME_SESSION_NAME } from './setup.js';
import { runLaunch, sessionNameForWorkspace } from './launch.js';
import { checkConnectivity } from './ssh.js';
import { getSessionStatusText } from './sync.js';
import { runMonitor } from './monitor.js';
import { loadAccounts, removeAccount, runAccountsAdd } from './accounts.js';

/**
 * Factored out from bin/claude-remote.ts so the CLI's wiring can be
 * exercised without going through a real process invocation — not used
 * by an automated test today (this project has none, see Global
 * Constraints), but keeps the entrypoint file itself a one-liner that
 * only handles process-level concerns (argv, exit code).
 */
/**
 * Shared by `status` and `monitor` so both always watch the exact same
 * two sessions (the persistent claude-home one plus whichever workspace
 * session corresponds to the currently-active workspace) — a single
 * source of truth instead of two copies that could drift apart.
 */
function activeSessionNames(config: Config): string[] {
  const workspaceLocal = resolveWorkspaceLocal(config);
  return [CLAUDE_HOME_SESSION_NAME, sessionNameForWorkspace(workspaceLocal)];
}

export function buildCli(): Command {
  const program = new Command();
  program
    .name('claude-remote-sync')
    .description('Run Claude Code on a trusted remote machine, kept in sync with your control machine via Mutagen.')
    .option('--config <path>', 'path to config.yaml', DEFAULT_CONFIG_PATH);

  program
    .command('setup')
    .description('One-time: verify SSH access, install remote dependencies, start the ~/.claude sync session')
    .action(async () => {
      const config = loadConfig(program.opts().config);
      await runSetup(config);
    });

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

  program
    .command('status')
    .description("Show SSH connectivity and both sync sessions' state")
    .action(async () => {
      const config = loadConfig(program.opts().config);

      console.log(`Remote: ${config.remote.user}@${config.remote.host}`);
      try {
        await checkConnectivity(config.remote);
        console.log('  SSH: reachable');
      } catch (err) {
        console.log(`  SSH: unreachable\n  ${(err as Error).message}`);
      }

      // Checks both sync sessions: the persistent claude-home one from
      // setup, and whichever workspace session corresponds to the
      // currently-active workspace (env override or config default) —
      // there may be other, older workspace sessions from previously
      // used projects that this deliberately doesn't enumerate (v1 has
      // no session-listing/cleanup command; see spec's YAGNI framing).
      for (const name of activeSessionNames(config)) {
        console.log(`\n${name}:`);
        try {
          console.log(await getSessionStatusText(name));
        } catch (err) {
          console.log(`  ${(err as Error).message}`);
        }
      }
    });

  program
    .command('monitor')
    .description(
      'Live-stream sync status and CPU/RAM/disk performance for both machines (Ctrl+C stops watching, not the sync itself)'
    )
    .option('--interval <seconds>', 'refresh interval in seconds', '3')
    .action(async (cmdOpts) => {
      const config = loadConfig(program.opts().config);
      const intervalSeconds = parseInt(cmdOpts.interval, 10);
      if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
        throw new Error(`--interval must be a positive number of seconds, got: ${cmdOpts.interval}`);
      }
      const code = await runMonitor(config, activeSessionNames(config), { intervalSeconds });
      process.exitCode = code;
    });

  program
    .command('config')
    .description('Print the resolved config (after CLAUDE_REMOTE_WORKSPACE override) as JSON')
    .action(() => {
      const config = loadConfig(program.opts().config);
      const workspaceLocal = resolveWorkspaceLocal(config);
      console.log(
        JSON.stringify(
          {
            config,
            resolvedWorkspaceLocal: workspaceLocal,
            resolvedWorkspaceRemote: resolveWorkspaceRemote(workspaceLocal),
            resolvedClaudeConfigDirRemote: join(config.remote.homeMirrorPath, '.claude'),
          },
          null,
          2
        )
      );
    });

  return program;
}
