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
