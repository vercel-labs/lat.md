import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { join, delimiter } from 'node:path';
import {
  mkdtempSync,
  cpSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  chmodSync,
  appendFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { rmDirBestEffort } from './util.js';
import { syncLatHooks } from '../src/cli/init.js';
import { writeExperiments } from '../src/cli/experiments.js';
import { analyzeDiff, searchContextForPrompt } from '../src/cli/hook.js';
import { runIndex, runPromptSearch } from '../src/cli/search.js';
import {
  BACKGROUND_INDEX_COOLDOWN_MS,
  BACKGROUND_INDEX_MARKER,
  startBackgroundIndex,
} from '../src/search/background.js';
import { acquireSearchLock } from '../src/search/lock.js';
import { hasIndex } from '../src/search/db.js';
import { analyzeMarkdownProject } from '@lat.md/core/project-analysis';
import { plainStyler, type CmdContext } from '@lat.md/core/context';

const casesDir = join(import.meta.dirname, 'cases');
const cliPath = join(import.meta.dirname, '..', 'src', 'cli', 'index.ts');

/** Build a numstat string from [added, removed, file] tuples. */
function numstat(files: [number, number, string][]): string {
  return files.map(([a, r, f]) => `${a}\t${r}\t${f}`).join('\n');
}

/**
 * Create a temp dir with a fake `git` that dispatches on the subcommand:
 * `git diff …` prints the given numstat, `git ls-files …` prints the untracked
 * list. Cross-platform: payloads live in data files (preserving tab separators),
 * and both a POSIX `git` shell script and a Windows `git.cmd` batch shim serve
 * them — so `git diff --numstat` and `git ls-files` are intercepted on every OS.
 * Callers prepend this dir to PATH.
 */
function makeFakeGitDir(diffOutput: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'lat-hook-'));
  writeFileSync(join(dir, 'diff.txt'), diffOutput);
  writeFileSync(join(dir, 'lsfiles.txt'), '');

  // POSIX: dispatch on the git subcommand ($1).
  const shScript = join(dir, 'git');
  writeFileSync(
    shScript,
    '#!/bin/sh\n' +
      'case "$1" in\n' +
      '  diff) cat "$(dirname "$0")/diff.txt" ;;\n' +
      '  ls-files) cat "$(dirname "$0")/lsfiles.txt" ;;\n' +
      'esac\n',
  );
  chmodSync(shScript, 0o755);

  // Windows: `git.cmd` batch shim (resolved via PATHEXT). `type` preserves tabs.
  const cmdScript = join(dir, 'git.cmd');
  writeFileSync(
    cmdScript,
    '@echo off\r\n' +
      'if "%1"=="diff" type "%~dp0diff.txt"\r\n' +
      'if "%1"=="ls-files" type "%~dp0lsfiles.txt"\r\n',
  );

  return dir;
}

/** Run `lat hook <agent> <event>` against a test case dir. */
function runHook(
  agent: string,
  event: string,
  caseDir: string,
  opts: {
    stopHookActive?: boolean;
    fakeBinDir?: string;
    prompt?: string;
    env?: Record<string, string>;
  } = {},
): { stdout: string; stderr: string; exitCode: number } {
  const stdinJson = JSON.stringify({
    stop_hook_active: opts.stopHookActive ?? false,
    ...(opts.prompt === undefined ? {} : { prompt: opts.prompt }),
  });

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    // Prompt hooks would otherwise build indexes in deleted fixture copies.
    _LAT_DISABLE_BACKGROUND_INDEX: '1',
    ...opts.env,
  };
  if (opts.fakeBinDir) {
    // Prepend using the OS path delimiter (';' on Windows). Windows env vars are
    // case-insensitive, so drop any existing `Path` key before setting `PATH` to
    // avoid the child inheriting the unmodified value under a different casing.
    const orig = env.PATH ?? env.Path ?? '';
    delete env.Path;
    delete env.PATH;
    env.PATH = opts.fakeBinDir + delimiter + orig;
  }

  const result = spawnSync(
    process.execPath,
    [
      '--import',
      pathToFileURL(
        join(import.meta.dirname, '../node_modules/tsx/dist/loader.mjs'),
      ).href,
      cliPath,
      'hook',
      agent,
      event,
    ],
    {
      cwd: caseDir,
      encoding: 'utf-8',
      input: stdinJson,
      env,
    },
  );

  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    exitCode: result.status ?? 1,
  };
}

function runStopHook(
  agent: 'claude' | 'codex' | 'cursor',
  caseDir: string,
  opts: {
    stopHookActive?: boolean;
    fakeBinDir?: string;
  } = {},
): { stdout: string; stderr: string; exitCode: number } {
  return runHook(agent, agent === 'cursor' ? 'stop' : 'Stop', caseDir, opts);
}

function runGit(projectRoot: string, args: string[]): string {
  const result = spawnSync('git', args, {
    cwd: projectRoot,
    encoding: 'utf-8',
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }
  return result.stdout ?? '';
}

const clean = join(casesDir, 'hook-clean');
const broken = join(casesDir, 'error-broken-links');

describe('hook stop', () => {
  // @lat: [[tests/hook#Exits silently when check passes and no diff]]
  it('exits silently when check passes and no diff', () => {
    const fakeBinDir = makeFakeGitDir('');
    try {
      const { stdout, stderr } = runStopHook('claude', clean, { fakeBinDir });
      expect(stdout).toBe('');
      expect(stderr).toBe('');
    } finally {
      rmDirBestEffort(fakeBinDir);
    }
  });

  // @lat: [[tests/hook#Supports projects outside Git]]
  it('supports projects outside Git while keeping validation active', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lat-no-git-'));
    const cleanProject = join(dir, 'clean');
    const brokenProject = join(dir, 'broken');
    cpSync(clean, cleanProject, { recursive: true });
    cpSync(broken, brokenProject, { recursive: true });

    try {
      const cleanResult = runStopHook('claude', cleanProject);
      expect(cleanResult).toEqual({ stdout: '', stderr: '', exitCode: 0 });

      const brokenResult = runStopHook('claude', brokenProject);
      expect(brokenResult.exitCode).toBe(0);
      expect(brokenResult.stderr).toBe('');
      const parsed = JSON.parse(brokenResult.stdout);
      expect(parsed.decision).toBe('block');
      expect(parsed.reason).toContain('lat check');
    } finally {
      rmDirBestEffort(dir);
    }
  });

  // @lat: [[tests/hook#Blocks when lat check fails]]
  it('blocks when lat check fails', () => {
    const { stdout } = runStopHook('claude', broken);
    const parsed = JSON.parse(stdout);
    expect(parsed.decision).toBe('block');
    expect(parsed.reason).toContain('lat check');
    expect(parsed.reason).toContain('error');
  });

  // @lat: [[tests/hook#Blocks when code diff is large but lat.md/ not updated]]
  it('blocks when code diff is large but lat.md/ not updated', () => {
    const fakeBinDir = makeFakeGitDir(
      numstat([[80, 30, 'src/big-refactor.ts']]),
    );
    try {
      const { stdout } = runStopHook('claude', clean, { fakeBinDir });
      const parsed = JSON.parse(stdout);
      expect(parsed.decision).toBe('block');
      expect(parsed.reason).toContain('110');
      expect(parsed.reason).toContain('lat.md/');
    } finally {
      rmDirBestEffort(fakeBinDir);
    }
  });

  // @lat: [[tests/hook#Exits silently when lat.md/ changes are proportional]]
  it('exits silently when lat.md/ changes are proportional', () => {
    const fakeBinDir = makeFakeGitDir(
      numstat([
        [60, 40, 'src/feature.ts'],
        [8, 2, 'lat.md/feature.md'],
      ]),
    );
    try {
      const { stdout } = runStopHook('claude', clean, { fakeBinDir });
      expect(stdout).toBe('');
    } finally {
      rmDirBestEffort(fakeBinDir);
    }
  });

  // @lat: [[tests/hook#Exits silently when code diff is below threshold]]
  it('exits silently when code diff is below threshold', () => {
    const fakeBinDir = makeFakeGitDir(numstat([[2, 1, 'src/tiny.ts']]));
    try {
      const { stdout } = runStopHook('claude', clean, { fakeBinDir });
      expect(stdout).toBe('');
    } finally {
      rmDirBestEffort(fakeBinDir);
    }
  });

  // @lat: [[tests/hook#Blocks with both messages when check fails and diff needs sync]]
  it('blocks with both messages when check fails and diff needs sync', () => {
    const fakeBinDir = makeFakeGitDir(numstat([[50, 60, 'src/refactor.ts']]));
    try {
      const { stdout } = runStopHook('claude', broken, { fakeBinDir });
      const parsed = JSON.parse(stdout);
      expect(parsed.decision).toBe('block');
      expect(parsed.reason).toContain('Update `lat.md/`');
      expect(parsed.reason).toContain('lat check` until it passes');
    } finally {
      rmDirBestEffort(fakeBinDir);
    }
  });

  // @lat: [[tests/hook#Exits silently on second pass when check passes]]
  it('exits silently on second pass when check passes', () => {
    const { stdout, stderr } = runStopHook('claude', clean, {
      stopHookActive: true,
    });
    expect(stdout).toBe('');
    expect(stderr).toBe('');
  });

  // @lat: [[tests/hook#Prints stderr warning on second pass when check still fails]]
  it('prints stderr warning on second pass when check still fails', () => {
    const { stdout, stderr } = runStopHook('claude', broken, {
      stopHookActive: true,
    });
    expect(stdout).toBe('');
    expect(stderr).toContain('still failing');
  });

  // @lat: [[tests/hook#Ignores non-code files in diff]]
  it('ignores non-code files in diff', () => {
    const fakeBinDir = makeFakeGitDir(numstat([[150, 50, 'README.md']]));
    try {
      const { stdout } = runStopHook('claude', clean, { fakeBinDir });
      expect(stdout).toBe('');
    } finally {
      rmDirBestEffort(fakeBinDir);
    }
  });

  // @lat: [[tests/hook#Cursor stop hook returns follow-up work instead of a Claude block]]
  it('returns a Cursor follow-up message when stop needs more work', () => {
    const fakeBinDir = makeFakeGitDir(
      numstat([[80, 30, 'src/big-refactor.ts']]),
    );
    try {
      const { stdout } = runStopHook('cursor', clean, { fakeBinDir });
      const parsed = JSON.parse(stdout);
      expect(parsed.followup_message).toContain('lat.md/');
      expect(parsed.followup_message).toContain('110');
      expect(parsed.decision).toBeUndefined();
    } finally {
      rmDirBestEffort(fakeBinDir);
    }
  });

  // @lat: [[tests/hook#Codex stop hook returns a block decision]]
  it('returns a Codex block decision when stop needs more work', () => {
    const fakeBinDir = makeFakeGitDir(
      numstat([[80, 30, 'src/big-refactor.ts']]),
    );
    try {
      const { stdout } = runStopHook('codex', clean, { fakeBinDir });
      const parsed = JSON.parse(stdout);
      expect(parsed.decision).toBe('block');
      expect(parsed.reason).toContain('lat.md/');
      expect(parsed.reason).toContain('110');
    } finally {
      rmDirBestEffort(fakeBinDir);
    }
  });
});

describe('Codex hook integration', () => {
  // @lat: [[tests/hook#Prompt hooks do not expand references]]
  it.each(['claude', 'codex'])(
    '%s prompt hooks retain search guidance without expanding references',
    (agent) => {
      const dir = mkdtempSync(join(tmpdir(), 'lat-codex-prompt-'));
      const projectDir = join(dir, 'project');
      cpSync(clean, projectDir, { recursive: true });
      try {
        const { stdout } = runHook(agent, 'UserPromptSubmit', projectDir, {
          [agent === 'codex' ? 'prompt' : 'user_prompt']:
            'Update [[feature]] and [[missing]]',
        });
        const parsed = JSON.parse(stdout);
        const context = parsed.hookSpecificOutput.additionalContext;
        expect(context).toContain('lat search');
        expect(context).not.toContain('Expanded user prompt');
        expect(context).not.toContain('<lat-context>');
        expect(context).not.toContain('lat expand');
        expect(context).not.toContain('Ask the user to correct');
      } finally {
        rmDirBestEffort(dir);
      }
    },
  );

  // @lat: [[tests/hook#Codex hook setup preserves non-lat hooks]]
  it('syncs Codex hooks while preserving non-lat hooks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lat-codex-hooks-'));
    const hooksPath = join(dir, 'hooks.json');
    writeFileSync(
      hooksPath,
      JSON.stringify({
        description: 'Workspace hooks',
        hooks: {
          UserPromptSubmit: [
            {
              hooks: [{ type: 'command', command: 'custom prompt hook' }],
            },
            {
              hooks: [
                {
                  type: 'command',
                  command: 'lat hook claude UserPromptSubmit',
                },
              ],
            },
          ],
          Stop: [
            {
              hooks: [{ type: 'command', command: 'lat hook codex Stop' }],
            },
          ],
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [{ type: 'command', command: 'custom tool hook' }],
            },
          ],
        },
      }),
    );

    try {
      syncLatHooks(hooksPath, 'global', 'codex');
      const config = JSON.parse(readFileSync(hooksPath, 'utf-8'));
      expect(config.description).toBe('Workspace hooks');
      expect(config.hooks.PreToolUse).toHaveLength(1);
      expect(config.hooks.UserPromptSubmit).toHaveLength(2);
      expect(config.hooks.UserPromptSubmit[0].hooks[0].command).toBe(
        'custom prompt hook',
      );
      expect(config.hooks.UserPromptSubmit[1].hooks[0].command).toBe(
        'lat hook codex UserPromptSubmit',
      );
      expect(config.hooks.Stop).toHaveLength(1);
      expect(config.hooks.Stop[0].hooks[0].command).toBe('lat hook codex Stop');
    } finally {
      rmDirBestEffort(dir);
    }
  });

  // @lat: [[tests/hook#Local JavaScript hook commands retain Node]]
  it('runs a local JavaScript CLI through Node', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lat-codex-local-hooks-'));
    const hooksPath = join(dir, 'hooks.json');
    const cliPath = join(dir, 'index.js');
    const originalScript = process.argv[1];

    try {
      writeFileSync(
        cliPath,
        'process.stdout.write(process.argv.slice(2).join(" "));\n',
      );
      process.argv[1] = cliPath;
      syncLatHooks(hooksPath, 'local', 'codex');

      const config = JSON.parse(readFileSync(hooksPath, 'utf-8'));
      const quote = (arg: string) => (arg.includes(' ') ? `"${arg}"` : arg);
      const command = config.hooks.Stop[0].hooks[0].command;
      expect(command).toBe(
        `${quote(process.execPath)} ${quote(cliPath)} hook codex Stop`,
      );

      const result = spawnSync(command, { shell: true, encoding: 'utf-8' });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('hook codex Stop');
    } finally {
      process.argv[1] = originalScript;
      rmDirBestEffort(dir);
    }
  });
});

describe('analyzeDiff', () => {
  // @lat: [[tests/hook#Counts tracked and untracked files together]]
  it('scopes tracked and untracked files to a nested project', () => {
    const worktree = mkdtempSync(join(tmpdir(), 'lat-untracked-'));
    const proj = join(worktree, 'packages', 'app');
    const sibling = join(worktree, 'packages', 'sibling');
    try {
      mkdirSync(join(proj, 'lat.md'), { recursive: true });
      mkdirSync(join(proj, 'lat.md', '.cache'), { recursive: true });
      mkdirSync(join(proj, 'src'), { recursive: true });
      mkdirSync(join(proj, 'src', 'generated'), { recursive: true });
      mkdirSync(sibling, { recursive: true });
      writeFileSync(join(proj, 'lat.md', '.gitignore'), '.cache/\n');
      writeFileSync(join(proj, 'src', '.gitignore'), 'generated/\n');
      writeFileSync(join(proj, 'lat.md', 'tracked.md'), 'before\n');
      writeFileSync(join(proj, 'src', 'tracked.ts'), 'before\n');
      writeFileSync(join(sibling, 'tracked.ts'), 'before\n');

      runGit(worktree, ['init', '--quiet']);
      runGit(worktree, ['config', 'user.email', 'lat@example.com']);
      runGit(worktree, ['config', 'user.name', 'Lat Tests']);
      runGit(worktree, ['add', '.']);
      runGit(worktree, ['commit', '--quiet', '-m', 'initial']);

      writeFileSync(join(proj, 'src', 'tracked.ts'), 'changed\n'.repeat(110));
      writeFileSync(join(proj, 'lat.md', 'tracked.md'), 'doc\n'.repeat(10));
      writeFileSync(join(proj, 'lat.md', 'feature.md'), 'x\n'.repeat(60));
      writeFileSync(join(proj, 'src', 'brand-new.ts'), 'y\n'.repeat(20));
      writeFileSync(join(proj, 'src', 'with space.ts'), 's\n'.repeat(3));
      writeFileSync(join(proj, 'src', 'café.ts'), 'u\n'.repeat(7));
      writeFileSync(join(sibling, 'tracked.ts'), 'outside\n'.repeat(500));
      writeFileSync(join(sibling, 'new.ts'), 'outside\n'.repeat(500));
      writeFileSync(
        join(proj, 'lat.md', '.cache', 'ignored.md'),
        'ignored\n'.repeat(500),
      );
      writeFileSync(
        join(proj, 'src', 'generated', 'ignored.ts'),
        'ignored\n'.repeat(500),
      );
      writeFileSync(join(proj, 'archive.tgz'), 'unrelated\n'.repeat(500));

      expect(analyzeDiff(proj)).toEqual({
        codeLines: 141,
        latMdLines: 71,
      });
    } finally {
      rmDirBestEffort(worktree);
    }
  });

  // @lat: [[tests/hook#Counts untracked files before the first commit]]
  it('counts untracked files in a repository without HEAD', () => {
    const proj = mkdtempSync(join(tmpdir(), 'lat-unborn-'));
    try {
      runGit(proj, ['init', '--quiet']);
      mkdirSync(join(proj, 'lat.md'), { recursive: true });
      mkdirSync(join(proj, 'src'), { recursive: true });
      writeFileSync(join(proj, 'lat.md', 'feature.md'), 'x\n'.repeat(12));
      writeFileSync(join(proj, 'src', 'feature.ts'), 'y\n'.repeat(8));

      expect(analyzeDiff(proj)).toEqual({ codeLines: 8, latMdLines: 12 });
    } finally {
      rmDirBestEffort(proj);
    }
  });
});

/** Copy a fixture outside this repository as an opted-in project. */
function optedIn(fixture: string, git: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'lat-opted-hook-'));
  cpSync(fixture, dir, { recursive: true });
  writeExperiments(dir, { 'commit-hooks': true });
  if (git) runGit(dir, ['-c', 'init.templateDir=', 'init', '--quiet']);
  return dir;
}

// @lat: [[tests/hook#Legacy stop hooks are silent]]
it.each([
  ['claude', 'Stop'],
  ['codex', 'Stop'],
  ['cursor', 'stop'],
])('silences %s %s for an opted-in Git project', (agent, event) => {
  const dir = optedIn(broken, true);
  try {
    const result = runHook(agent, event, dir);
    expect(result.exitCode).toBe(0);
    expect(result.stdout + result.stderr).toBe('');
  } finally {
    rmDirBestEffort(dir);
  }
});

// @lat: [[tests/hook#Opted-in projects without Git keep stop validation]]
it('validates at stop for an opted-in project outside Git', () => {
  const dir = optedIn(broken, false);
  try {
    const claude = JSON.parse(runHook('claude', 'Stop', dir).stdout);
    expect(claude.decision).toBe('block');
    expect(claude.reason).toContain('lat check');
    const cursor = JSON.parse(runHook('cursor', 'stop', dir).stdout);
    expect(cursor.followup_message).toContain('lat check');
    const context = JSON.parse(runHook('codex', 'UserPromptSubmit', dir).stdout)
      .hookSpecificOutput.additionalContext;
    expect(context).toContain('before finishing');
    expect(context).not.toContain('git-pre-commit');
  } finally {
    rmDirBestEffort(dir);
  }
});

// @lat: [[tests/hook#Prompt guidance follows the selected workflow]]
it.each([false, true])(
  'uses saved prompt guidance (commit-hooks=%s)',
  (enabled) => {
    const dir = mkdtempSync(join(tmpdir(), 'lat-prompt-mode-'));
    try {
      cpSync(clean, dir, { recursive: true });
      runGit(dir, ['-c', 'init.templateDir=', 'init', '--quiet']);
      writeExperiments(dir, { 'commit-hooks': enabled });
      const result = runHook('codex', 'UserPromptSubmit', dir);
      expect(result.exitCode).toBe(0);
      const context = JSON.parse(result.stdout).hookSpecificOutput
        .additionalContext;
      expect(context.includes('before finishing')).toBe(!enabled);
      expect(context.includes('git-pre-commit')).toBe(enabled);
    } finally {
      rmDirBestEffort(dir);
    }
  },
);

describe('prompt hook search index', () => {
  const envKeys = [
    'LAT_LLM_KEY',
    'LAT_LLM_KEY_FILE',
    'LAT_LLM_KEY_HELPER',
    'XDG_CONFIG_HOME',
    '_LAT_DISABLE_BACKGROUND_INDEX',
  ] as const;
  let saved: Record<string, string | undefined>;
  const dirs: string[] = [];

  // Local embeddings only, with an isolated per-repo backend preference store.
  function isolatedEnv(): Record<string, string> {
    const config = mkdtempSync(join(tmpdir(), 'lat-prompt-cfg-'));
    dirs.push(config);
    return {
      LAT_LLM_KEY: '',
      LAT_LLM_KEY_FILE: '',
      LAT_LLM_KEY_HELPER: '',
      XDG_CONFIG_HOME: config,
    };
  }

  beforeEach(() => {
    saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    Object.assign(process.env, isolatedEnv());
    delete process.env._LAT_DISABLE_BACKGROUND_INDEX;
  });

  afterEach(() => {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    for (const dir of dirs.splice(0)) rmDirBestEffort(dir);
  });

  function vault(): { root: string; latDir: string; ctx: CmdContext } {
    const root = mkdtempSync(join(tmpdir(), 'lat-prompt-index-'));
    dirs.push(root);
    const latDir = join(root, 'lat.md');
    mkdirSync(latDir);
    writeFileSync(
      join(latDir, 'guide.md'),
      '# Guide\n\nOverview of the project guide.\n\n## Deployment\n\nShipping releases to production servers.\n',
    );
    return {
      root,
      latDir,
      ctx: { latDir, projectRoot: root, styler: plainStyler, mode: 'cli' },
    };
  }

  const zebra =
    '\n## Zebra migration\n\nQuokka zebra migration procedures for the aviary.\n';

  // @lat: [[tests/hook#Prompt search refreshes an existing index]]
  it('refreshes an existing index before searching', async () => {
    const { latDir, ctx } = vault();
    await runIndex(latDir);
    appendFileSync(join(latDir, 'guide.md'), zebra);

    const start = vi.fn(async () => true);
    const context = await searchContextForPrompt(
      ctx,
      'quokka zebra migration',
      { startBackgroundIndex: start },
    );
    expect(context).toContain('Zebra migration');
    expect(start).not.toHaveBeenCalled();

    const project = await analyzeMarkdownProject(latDir, ctx.projectRoot);
    const again = await runPromptSearch(latDir, 'quokka zebra', 5, {
      project,
    });
    expect(again.index).toBe('current');
  });

  // @lat: [[tests/hook#Prompt search builds a missing index in the background]]
  it('starts one background build when no index exists', async () => {
    const { root, latDir, ctx } = vault();
    const cacheDir = join(latDir, '.cache');
    const launch = vi.fn();
    const start = (dir: string) => startBackgroundIndex(dir, { launch });

    expect(
      await searchContextForPrompt(ctx, 'deployment', {
        startBackgroundIndex: start,
      }),
    ).toBeNull();
    expect(hasIndex(cacheDir)).toBe(false);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledWith(root);

    // A recent claim, even one whose build failed, suppresses repeat launches.
    await searchContextForPrompt(ctx, 'deployment', {
      startBackgroundIndex: start,
    });
    expect(launch).toHaveBeenCalledTimes(1);
    expect(
      await startBackgroundIndex(latDir, {
        launch,
        now: Date.now() + BACKGROUND_INDEX_COOLDOWN_MS + 1000,
      }),
    ).toBe(true);
    expect(launch).toHaveBeenCalledTimes(2);

    // A finished index write releases the claim.
    await runIndex(latDir);
    expect(existsSync(join(cacheDir, BACKGROUND_INDEX_MARKER))).toBe(false);

    // An active writer is already building, so no claim is taken.
    const release = await acquireSearchLock(cacheDir);
    try {
      expect(await startBackgroundIndex(latDir, { launch })).toBe(false);
    } finally {
      await release();
    }
    expect(launch).toHaveBeenCalledTimes(2);
  });

  // @lat: [[tests/hook#Prompt search defers large or contended updates]]
  it('serves the previous index for large or contended updates', async () => {
    const { latDir, ctx } = vault();
    const cacheDir = join(latDir, '.cache');
    await runIndex(latDir);
    const before = readFileSync(join(cacheDir, 'search.db'));
    appendFileSync(join(latDir, 'guide.md'), zebra);
    writeFileSync(
      join(latDir, 'bulk.md'),
      '# Bulk\n\nGenerated bulk topics.\n' +
        Array.from(
          { length: 40 },
          (_, i) => `\n## Topic ${i}\n\nDistinct bulk topic number ${i}.\n`,
        ).join(''),
    );

    const start = vi.fn(async () => true);
    const context = await searchContextForPrompt(ctx, 'deployment servers', {
      startBackgroundIndex: start,
    });
    expect(context).toContain('Deployment');
    expect(start).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(cacheDir, 'search.db')).equals(before)).toBe(true);

    const project = await analyzeMarkdownProject(latDir, ctx.projectRoot);
    const deferred = await runPromptSearch(latDir, 'quokka zebra', 5, {
      project,
    });
    expect(deferred.index).toBe('deferred');
    expect(
      deferred.matches.some((m) => m.section.heading === 'Zebra migration'),
    ).toBe(false);

    const release = await acquireSearchLock(cacheDir);
    try {
      const busy = await runPromptSearch(latDir, 'quokka zebra', 5, {
        project,
        limits: { maxEmbeddings: 1000 },
      });
      expect(busy.index).toBe('busy');
    } finally {
      await release();
    }
  });

  // @lat: [[tests/hook#Prompt hook builds the index through the CLI]]
  it('builds the index detached from a fresh worktree prompt', async () => {
    const { root, latDir } = vault();
    const cacheDir = join(latDir, '.cache');
    const env = { ...isolatedEnv(), _LAT_DISABLE_BACKGROUND_INDEX: '' };
    const first = runHook('claude', 'UserPromptSubmit', root, {
      prompt: 'shipping releases to production servers',
      env,
    });
    expect(first.exitCode).toBe(0);
    expect(
      JSON.parse(first.stdout).hookSpecificOutput.additionalContext,
    ).not.toContain('Search results for the user prompt');

    // The detached build removes its claim once the index is published.
    await vi.waitFor(
      () => {
        expect(hasIndex(cacheDir)).toBe(true);
        expect(existsSync(join(cacheDir, BACKGROUND_INDEX_MARKER))).toBe(false);
      },
      { timeout: 90_000, interval: 250 },
    );

    const second = runHook('claude', 'UserPromptSubmit', root, {
      prompt: 'shipping releases to production servers',
      env,
    });
    expect(
      JSON.parse(second.stdout).hookSpecificOutput.additionalContext,
    ).toContain('Deployment');
  }, 120_000);
});
