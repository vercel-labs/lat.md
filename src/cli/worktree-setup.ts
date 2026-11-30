import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  readInitPreferences,
  writeInitPreferences,
} from '@lat.md/core/init-preferences';
import { readInitVersion, writeInitMeta } from '@lat.md/core/init-version';
import { writeProjectFile } from '@lat.md/core/project-write';
import { z } from 'zod';
import { acquireFileLock } from '../file-lock.js';
import { resolveLatInvocation } from './agent-invocation.js';
import { readExperiments, writeExperiments } from './experiments.js';
import { installWorktreeHook } from './git-hook-install.js';

const profileSchema = z.object({
  agents: z.array(z.string()),
  command: z.enum(['local', 'global', 'npx']),
  embedding: z.enum(['local', 'remote']),
  experiments: z.record(z.string(), z.boolean()),
});
const vaultSchema = profileSchema.extend({ path: z.string() });
const profilesSchema = z.object({
  version: z.literal(1),
  vaults: z.array(vaultSchema),
});
type Vault = z.infer<typeof vaultSchema>;

type Checkout = { root: string; gitDir: string; common: string };
const repair = 'Run lat init --from-worktree-defaults to retry.';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function gitPath(cwd: string, ...args: string[]): string {
  return resolve(cwd, git(cwd, ...args).replace(/\r?\n$/, ''));
}

export function findCheckout(cwd: string): Checkout | null {
  try {
    return {
      root: realpathSync.native(gitPath(cwd, 'rev-parse', '--show-toplevel')),
      gitDir: realpathSync.native(
        gitPath(cwd, 'rev-parse', '--absolute-git-dir'),
      ),
      common: realpathSync.native(
        gitPath(cwd, 'rev-parse', '--git-common-dir'),
      ),
    };
  } catch {
    return null;
  }
}

function inside(root: string, path: string): string {
  const rel = relative(root, path);
  if (
    isAbsolute(rel) ||
    rel
      .split(sep)
      .some((part) => part === '..' || part.toLowerCase() === '.git')
  ) {
    throw new Error(`Path is outside the Lat setup scope: ${path}`);
  }
  return rel.split(sep).join('/');
}

/** Automatic setup must also avoid aliases to other files inside the checkout. */
function plainPath(root: string, path: string, directory = false): boolean {
  const parts = inside(root, path).split('/').filter(Boolean);
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      const isDirectory = directory || index < parts.length - 1;
      if (!(isDirectory ? stat.isDirectory() : stat.isFile())) {
        throw new Error(`Unsafe Lat setup path: ${current}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  return true;
}

function withCheckoutLock(checkout: Checkout) {
  const path = join(checkout.common, 'lat-worktrees.lock');
  plainPath(checkout.common, path);
  return acquireFileLock(
    path,
    'exclusive',
    performance.now() + 30_000,
    'Another Lat process is updating worktree setup. Retry shortly.',
  );
}

function readProfiles(common: string): Vault[] {
  const path = join(common, 'lat-worktrees.json');
  if (!plainPath(common, path)) return [];
  const parsed = profilesSchema.safeParse(
    JSON.parse(readFileSync(path, 'utf8')),
  );
  if (!parsed.success) throw new Error(`Invalid worktree defaults in ${path}`);
  return parsed.data.vaults;
}

/** Publish the completed init choices and register the repository's checkout hook. */
export async function registerWorktreeSetup(
  checkout: Checkout,
  project: string,
  profile: z.infer<typeof profileSchema>,
  publish: boolean,
): Promise<void> {
  const release = await withCheckoutLock(checkout);
  try {
    if (publish || checkout.gitDir === checkout.common) {
      const path = inside(checkout.root, realpathSync.native(project));
      const vaults = readProfiles(checkout.common).filter(
        (vault) => vault.path !== path,
      );
      vaults.push({ path, ...profile });
      writeProjectFile(
        checkout.common,
        join(checkout.common, 'lat-worktrees.json'),
        JSON.stringify({ version: 1, vaults }, null, 2) + '\n',
      );
    }
    const hook = installWorktreeHook(checkout.root, resolveLatInvocation());
    console.log(`Git post-checkout: ${hook.status}. ${hook.detail}`);
  } finally {
    await release();
  }
}

function isIgnored(root: string, path: string): boolean {
  try {
    git(root, 'check-ignore', '--quiet', '--', './' + path);
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

function excludePath(checkout: Checkout, path: string): void {
  if (/[\r\n]/.test(path)) {
    throw new Error(
      `Cannot add a Git ignore rule for ${JSON.stringify(path)}.`,
    );
  }
  const exclude = gitPath(
    checkout.root,
    'rev-parse',
    '--git-path',
    'info/exclude',
  );
  const original = plainPath(checkout.common, exclude)
    ? readFileSync(exclude, 'utf8')
    : '';
  // Use a root-anchored literal pattern, including paths with Git wildcards.
  const rule = '/' + path.replace(/[\\*?\[\] ]/g, '\\$&');
  const text =
    original && !original.endsWith('\n') ? original + '\n' : original;
  writeProjectFile(checkout.common, exclude, text + rule + '\n');
  if (isIgnored(checkout.root, path)) return;
  writeProjectFile(checkout.common, exclude, original);
  throw new Error(
    `Git ignore rules keep ${path} visible. Adjust them before retrying.`,
  );
}

function protection(checkout: Checkout, paths: string[]) {
  let ignoreCase = false;
  try {
    ignoreCase =
      git(checkout.root, 'config', '--bool', 'core.ignoreCase').trim() ===
      'true';
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw error;
  }
  const key = (path: string) => (ignoreCase ? path.toLowerCase() : path);
  const tracked = new Set(paths.map(key));
  const allowed = new Set<string>();
  return (
    path: string,
    { existing = false, directory = false } = {},
  ): boolean => {
    const rel = inside(checkout.root, path);
    const parts = rel.split('/');
    if (
      parts.some((_, index) =>
        tracked.has(key(parts.slice(0, index + 1).join('/'))),
      )
    ) {
      return false;
    }
    const exists = plainPath(checkout.root, path, directory);
    if (allowed.has(rel)) return true;
    const ignorePath = directory ? rel + '/' : rel;
    if (exists) {
      return existing && isIgnored(checkout.root, ignorePath);
    }
    if (!isIgnored(checkout.root, ignorePath))
      excludePath(checkout, ignorePath);
    allowed.add(rel);
    return true;
  };
}

function vaultRoot(
  checkout: Checkout,
  path: string,
  tracked: string[],
): string | undefined {
  const root = join(checkout.root, ...path.split('/'));
  if (inside(checkout.root, root) !== path)
    throw new Error(`Invalid vault path: ${path}`);
  const prefix = (path ? path + '/' : '') + 'lat.md/';
  if (!tracked.some((file) => file.startsWith(prefix))) return undefined;
  if (!plainPath(checkout.root, join(root, 'lat.md'), true)) return undefined;
  if (
    !tracked.some(
      (file) =>
        file.startsWith(prefix) && existsSync(join(checkout.root, file)),
    )
  ) {
    return undefined;
  }
  return root;
}

async function applyVault(
  checkout: Checkout,
  root: string,
  vault: Vault,
  permit: ReturnType<typeof protection>,
): Promise<void> {
  const latDir = join(root, 'lat.md');
  const cache = join(latDir, '.cache');
  // The same disposable cache directory will hold the index on first search.
  if (!plainPath(checkout.root, cache, true))
    permit(cache, { directory: true });
  const localConfig = join(latDir, 'config.local.yaml');
  const metadata = join(cache, 'lat_init.json');
  const experimentsPath = join(cache, 'experiments.json');
  for (const file of [localConfig, metadata, experimentsPath]) {
    if (!permit(file, { existing: true })) {
      throw new Error(
        `Preserved existing ${file}. Use lat init to configure this vault.`,
      );
    }
  }
  const preferences = readInitPreferences(latDir);
  const initialized = readInitVersion(latDir) !== null;
  const agents = preferences.agents ?? vault.agents;
  const command = preferences.command ?? vault.command;
  writeInitPreferences(latDir, {
    agents: preferences.agents === undefined ? agents : undefined,
    command: preferences.command === undefined ? command : undefined,
    embedding:
      initialized || preferences.embedding ? undefined : vault.embedding,
  });
  if (!initialized && !existsSync(experimentsPath)) {
    writeExperiments(root, vault.experiments);
  }
  const commitChecks = readExperiments(root)['commit-hooks'] === true;
  const { setupWorktreeAgents } = await import('./agent-setup.js');
  const failures = new Set<string>();
  const hashes = await setupWorktreeAgents(
    root,
    agents,
    command,
    commitChecks,
    (path) => {
      try {
        return permit(path);
      } catch (error) {
        failures.add((error as Error).message);
        return false;
      }
    },
  );
  writeInitMeta(latDir, hashes, commitChecks ? 'commit' : undefined);
  if (failures.size) throw new Error([...failures].join('\n'));
}

/** Apply the matching defaults in an existing checkout or on its first checkout. */
export async function applyWorktreeDefaults(
  dir?: string,
  fromHook = false,
): Promise<number> {
  const checkout = findCheckout(dir ?? process.cwd());
  if (!checkout || checkout.gitDir === checkout.common) {
    if (fromHook) return 0;
    console.error('Select a linked Git worktree to apply worktree defaults.');
    return 1;
  }
  try {
    const release = await withCheckoutLock(checkout);
    try {
      const vaults = readProfiles(checkout.common);
      const tracked = git(checkout.root, 'ls-files', '-z')
        .split('\0')
        .filter(Boolean);
      const permit = protection(checkout, tracked);
      let matched = false;
      let failed = false;
      for (const vault of vaults) {
        try {
          const root = vaultRoot(checkout, vault.path, tracked);
          if (!root) continue;
          matched = true;
          await applyVault(checkout, root, vault, permit);
        } catch (error) {
          console.error(
            `Lat worktree setup failed for ${vault.path || '.'}. ${(error as Error).message}`,
          );
          failed = true;
        }
      }
      if (failed) {
        if (fromHook) console.error(repair);
        return 1;
      }
      if (!matched && !fromHook) {
        console.error(
          'No saved Lat defaults match the checked-out vaults in this worktree.',
        );
        return 1;
      }
      return 0;
    } finally {
      await release();
    }
  } catch (error) {
    console.error(`Lat worktree setup failed. ${(error as Error).message}`);
    if (fromHook) console.error(repair);
    return 1;
  }
}

export async function gitPostCheckout(
  args: string[],
  dir?: string,
): Promise<void> {
  const [previous, head, flag] = args;
  if (
    args.length !== 3 ||
    flag !== '1' ||
    !/^(?:0{40}|0{64})$/.test(previous) ||
    head.length !== previous.length ||
    !/^[0-9a-f]+$/.test(head) ||
    /^0+$/.test(head)
  )
    return;
  await applyWorktreeDefaults(dir, true);
}
