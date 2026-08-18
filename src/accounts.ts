import { readFileSync, existsSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';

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
  // Same reasoning as the file's own chmod below, one level up: this
  // directory holds a secrets file (accounts.yaml), so it's tightened to
  // owner-only regardless of the process umask, not just the file inside it.
  chmodSync(dirname(path), 0o700);
  writeFileSync(path, stringifyYaml({ accounts }), { mode: 0o600 });
  chmodSync(path, 0o600);
}

/**
 * Shared duplicate-name check for both addAccount and runAccountsAdd —
 * rejects a duplicate name outright rather than silently overwriting —
 * overwriting a token by accident (e.g. a typo'd `accounts add work`
 * meaning to add a *different* account also called "work") would quietly
 * discard a still-valid long-lived token with no undo. `accounts remove
 * <name>` first is the explicit, deliberate path to replace one.
 */
function assertNameAvailable(accounts: Account[], name: string): void {
  if (accounts.some((account) => account.name === name)) {
    throw new Error(
      `Account '${name}' already exists. Run 'accounts remove ${name}' first if you want to replace it.`
    );
  }
}

export function addAccount(name: string, token: string, path: string = DEFAULT_ACCOUNTS_PATH): void {
  const accounts = loadAccounts(path);
  assertNameAvailable(accounts, name);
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
  assertNameAvailable(existing, name);

  console.log(
    `\nRunning 'claude setup-token' — this opens its own browser-based login flow,\n` +
      `separate from whatever account is currently logged into Claude Code on this Mac.\n` +
      `Log in as the account you want to register as '${name}', then copy the token it prints below.\n`
  );

  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn('claude', ['setup-token'], { stdio: 'inherit' });
    // 'claude' being on PATH here is a genuinely separate prerequisite
    // from the remote's own Claude Code install (which `setup` handles) —
    // the README's own Prerequisites section only requires the CLI on the
    // remote, not on the control machine. A missing local `claude` binary
    // is a normal, expected configuration, not a bug, so it deserves the
    // same actionable-hint treatment sync.ts's runMutagen gives a missing
    // `mutagen` binary rather than surfacing a raw ENOENT stack trace.
    child.on('error', (err) => {
      const nodeErr = err as NodeJS.ErrnoException;
      if (nodeErr.code === 'ENOENT') {
        reject(
          new Error(
            "'claude' was not found on PATH on this machine. 'accounts add' needs the Claude Code CLI " +
              "installed locally to run 'claude setup-token' — install it with " +
              "'npm install -g @anthropic-ai/claude-code', then try again."
          )
        );
        return;
      }
      reject(err);
    });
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
