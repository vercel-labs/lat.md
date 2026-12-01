import { execFile, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { parse } from 'yaml';
import { writeExperiments } from '../src/cli/experiments.js';
import { installWorktreeHook } from '../src/cli/git-hook-install.js';

const cli = join(import.meta.dirname, '..', 'dist', 'src', 'cli', 'index.js');
const globalMcpArgs = process.platform === 'win32' ? [cli, 'mcp'] : ['mcp'];
const offline = pathToFileURL(
  join(import.meta.dirname, 'support', 'disable-network.mjs'),
).href;
const directories: string[] = [];
const exec = promisify(execFile);
const member = 'packages/api [edge]';

function fixture() {
  const parent = mkdtempSync(join(tmpdir(), 'lat worktree '));
  directories.push(parent);
  const root = join(parent, 'primary');
  mkdirSync(root);
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
    ),
    GIT_CONFIG_GLOBAL: join(parent, 'git-config'),
    GIT_CONFIG_NOSYSTEM: '1',
    XDG_CONFIG_HOME: join(parent, 'config'),
    XDG_CACHE_HOME: join(parent, 'cache'),
    LAT_LLM_KEY: '',
    LAT_LLM_KEY_HELPER: '',
    LAT_LLM_KEY_FILE: '',
    AI_AGENT: '',
    NO_COLOR: '1',
  };
  const gitResult = (cwd: string, args: string[], extra?: NodeJS.ProcessEnv) =>
    spawnSync('git', args, {
      cwd,
      env: { ...env, ...extra },
      encoding: 'utf8',
    });
  const git = (cwd: string, ...args: string[]) => success(gitResult(cwd, args));
  const runLat = (cwd: string, ...args: string[]) =>
    spawnSync(process.execPath, ['--import', offline, cli, ...args], {
      cwd,
      env,
      encoding: 'utf8',
    });
  const add = (cwd: string, name: string, ...args: string[]) => {
    const path = join(parent, name);
    git(cwd, 'worktree', 'add', '--quiet', '--detach', ...args, path);
    return path;
  };

  git(root, '-c', 'init.templateDir=', 'init', '--quiet');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'config', 'user.name', 'Lat tests');
  git(root, 'config', 'user.email', 'lat@example.invalid');
  return { root, parent, env, git, gitResult, runLat, add };
}

function success(result: SpawnSyncReturns<string>): string {
  if (result.error) throw result.error;
  expect(result.status, result.stderr + result.stdout).toBe(0);
  return result.stdout;
}

function write(root: string, path: string, content: string) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function writeVault(root: string, title: string) {
  write(
    root,
    'lat.md/lat.md',
    `# ${title}\n\nThis vault documents ${title}.\n`,
  );
}

function writePreferences(root: string, agent: string, command = 'global') {
  write(
    root,
    'lat.md/config.local.yaml',
    `init:\n  agents: [${agent}]\n  command: ${command}\n`,
  );
}

afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

// @lat: [[worktrees#Initializes the checked-out vaults]]
it('applies root and member setup from ordinary Git add and validates the active checkout', () => {
  const { root, git, gitResult, runLat, add } = fixture();
  const primaryMember = join(root, member);
  const gateway = 'services/vdb-gateway';
  writeVault(root, 'Primary vault');
  writeVault(primaryMember, 'Member vault');
  writeVault(join(root, gateway), 'Gateway vault');
  const custom = '# User configuration\n';
  write(root, '.codex/config.toml', custom);
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', 'Initial vaults');

  writePreferences(root, 'codex');
  write(
    primaryMember,
    'lat.md/config.local.yaml',
    'init:\n  agents: [copilot]\n  command: global\nexternal-sources:\n  docs:\n    local-path: ../other\n',
  );
  writePreferences(join(root, gateway), 'codex');
  writeExperiments(root, { 'commit-hooks': true });
  success(runLat(root, 'init'));
  success(runLat(root, 'init', member));
  success(runLat(root, 'init', gateway));

  const linked = add(root, 'linked');
  expect(git(linked, 'status', '--porcelain', '--untracked-files=all')).toBe(
    '',
  );
  expect(readFileSync(join(linked, '.codex', 'config.toml'), 'utf8')).toBe(
    custom,
  );
  expect(readFileSync(join(linked, 'AGENTS.md'), 'utf8')).toContain(
    '%% lat:begin %%',
  );
  const hooks = JSON.parse(
    readFileSync(join(linked, '.codex', 'hooks.json'), 'utf8'),
  );
  expect(hooks.hooks.UserPromptSubmit[0].hooks[0].command).toContain(
    'lat hook codex',
  );
  expect(hooks.hooks.Stop).toBeUndefined();
  const copilot = JSON.parse(
    readFileSync(join(linked, member, '.vscode', 'mcp.json'), 'utf8'),
  );
  expect(copilot.servers.lat.args).toEqual(globalMcpArgs);
  expect(existsSync(join(linked, gateway, '.codex', 'hooks.json'))).toBe(true);
  expect(
    parse(
      readFileSync(join(linked, member, 'lat.md', 'config.local.yaml'), 'utf8'),
    ),
  ).toEqual({
    init: { agents: ['copilot'], command: 'global', embedding: 'local' },
  });
  expect(existsSync(join(linked, 'lat.md', '.cache', 'search.db'))).toBe(false);

  writeVault(linked, 'Linked parchment');
  git(linked, 'add', 'lat.md/lat.md');
  git(linked, 'commit', '--quiet', '-m', 'Change linked vault');
  const nested = add(linked, 'from linked');
  expect(
    success(
      runLat(nested, 'search', 'linked parchment', '--min-similarity', '0'),
    ),
  ).toContain('Linked parchment');
  expect(existsSync(join(nested, 'lat.md', '.cache', 'search.db'))).toBe(true);
  expect(git(nested, 'status', '--porcelain', '--untracked-files=all')).toBe(
    '',
  );
  git(root, 'worktree', 'remove', nested);

  write(linked, 'lat.md/lat.md', '# Broken\n\n[[missing]]\n');
  git(linked, 'add', 'lat.md/lat.md');
  const commit = gitResult(
    linked,
    ['commit', '--quiet', '-m', 'Broken staged vault'],
    { AI_AGENT: 'codex' },
  );
  expect(commit.status).not.toBe(0);
  expect(commit.stderr).toContain('staged validation failed');
});

// @lat: [[worktrees#Recovers existing checkouts and publishes defaults explicitly]]
it('repairs a bare-backed checkout, preserves local preferences, and only publishes explicitly', () => {
  const { root, parent, git, runLat, add } = fixture();
  writeVault(root, 'Project vault');
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', 'Initial vault');
  const bare = join(parent, 'bare.git');
  git(root, 'clone', '--quiet', '--bare', root, bare);
  const source = add(bare, 'source worktree');
  writePreferences(source, 'codex');
  success(runLat(source, 'init', '--publish-worktree-defaults'));

  const linked = add(source, 'no checkout', '--no-checkout');
  git(linked, 'checkout', '--quiet', '-f', 'HEAD');
  expect(existsSync(join(linked, '.codex', 'hooks.json'))).toBe(false);
  success(runLat(linked, 'init', '--from-worktree-defaults'));
  expect(existsSync(join(linked, '.codex', 'hooks.json'))).toBe(true);
  writePreferences(linked, 'cursor', 'npx');
  const custom = '{"local":true}\n';
  write(linked, '.cursor/mcp.json', custom);
  success(runLat(linked, 'init', '--from-worktree-defaults'));
  expect(readFileSync(join(linked, '.cursor', 'mcp.json'), 'utf8')).toBe(
    custom,
  );
  expect(readFileSync(join(linked, '.cursor', 'hooks.json'), 'utf8')).toContain(
    'npx lat.md@latest hook cursor',
  );

  success(runLat(linked, 'init'));
  const next = add(linked, 'before publish');
  expect(existsSync(join(next, '.codex', 'hooks.json'))).toBe(true);

  success(runLat(linked, 'init', '--publish-worktree-defaults'));
  const after = add(linked, 'after publish');
  expect(existsSync(join(after, '.cursor', 'hooks.json'))).toBe(true);
  expect(existsSync(join(after, '.codex', 'hooks.json'))).toBe(false);
});

// @lat: [[worktrees#Skips absent vaults and serializes concurrent checkout setup]]
it('keeps concurrent new worktrees clean and skips a member absent from the target', async () => {
  const { root, parent, env, git, runLat } = fixture();
  const rootGuide = '# Existing repository instructions\n';
  writeVault(root, 'Root vault');
  write(root, 'AGENTS.md', rootGuide);
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', 'Root only');
  const rootOnly = git(root, 'rev-parse', 'HEAD').trim();
  const memberRoot = join(root, member);
  writeVault(memberRoot, 'Added member');
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', 'Add member');
  writePreferences(root, 'claude');
  writePreferences(memberRoot, 'codex');
  success(runLat(root, 'init'));
  success(runLat(root, 'init', member));

  const full = join(parent, 'full');
  const partial = join(parent, 'partial');
  await Promise.all([
    exec('git', ['worktree', 'add', '--quiet', '--detach', full], {
      cwd: root,
      env,
    }),
    exec('git', ['worktree', 'add', '--quiet', '--detach', partial, rootOnly], {
      cwd: root,
      env,
    }),
  ]);
  expect(existsSync(join(full, member, '.codex', 'hooks.json'))).toBe(true);
  expect(existsSync(join(full, '.codex'))).toBe(false);
  const fullConfig = readFileSync(
    join(full, member, '.codex', 'config.toml'),
    'utf8',
  );
  const fullArgs = fullConfig.match(/^args = (.*)$/m)?.[1];
  expect(JSON.parse(fullArgs ?? 'null')).toEqual(globalMcpArgs);
  expect(existsSync(join(partial, member))).toBe(false);
  for (const worktree of [full, partial]) {
    expect(readFileSync(join(worktree, 'AGENTS.md'), 'utf8')).toBe(rootGuide);
    expect(existsSync(join(worktree, '.claude', 'settings.json'))).toBe(true);
    expect(
      git(worktree, 'status', '--porcelain', '--untracked-files=all'),
    ).toBe('');
    git(root, 'worktree', 'remove', worktree);
  }
});

// @lat: [[worktrees#Preserves Git checkout on setup failure]]
it('allows checkout with an unavailable runtime and reports a recovery path', () => {
  const { root, parent, git, gitResult, runLat } = fixture();
  writeVault(root, 'Vault');
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', 'Initial vault');
  writePreferences(root, 'codex');
  success(runLat(root, 'init'));
  expect(
    installWorktreeHook(root, {
      command: join(parent, 'missing-lat'),
      args: [],
    }).status,
  ).toBe('installed');
  const target = join(parent, 'missing runtime');
  const result = gitResult(root, [
    'worktree',
    'add',
    '--quiet',
    '--detach',
    target,
  ]);
  success(result);
  expect(result.stderr).toContain('Lat hook unavailable');
  success(runLat(target, 'init', '--from-worktree-defaults'));
  expect(existsSync(join(target, '.codex', 'hooks.json'))).toBe(true);
});

// @lat: [[worktrees#Honors checkout ignore rules]]
it('leaves a deliberately visible path absent and reports incomplete setup', () => {
  const { root, parent, git, gitResult, runLat } = fixture();
  writeVault(root, 'Vault');
  write(root, '.gitignore', '!/.codex/config.toml\n');
  git(root, 'add', '.');
  git(root, 'commit', '--quiet', '-m', 'Protect agent configuration');
  writePreferences(root, 'codex');
  success(runLat(root, 'init'));

  const target = join(parent, 'protected checkout');
  const result = gitResult(root, [
    'worktree',
    'add',
    '--quiet',
    '--detach',
    target,
  ]);
  success(result);
  expect(result.stderr).toContain(
    'Git ignore rules keep .codex/config.toml visible',
  );
  expect(existsSync(join(target, '.codex', 'config.toml'))).toBe(false);
  expect(existsSync(join(target, '.codex', 'hooks.json'))).toBe(true);
  expect(git(target, 'status', '--porcelain', '--untracked-files=all')).toBe(
    '',
  );
  expect(runLat(target, 'init', '--from-worktree-defaults').status).toBe(1);
});
