import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  readdirSync,
  lstatSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import xdg from '@folder/xdg';
import { parse as parseYaml } from 'yaml';
import { checklistMenu } from '../src/cli/checklist-menu.js';
import {
  contentHash,
  INIT_VERSION,
  readInitVersion,
  writeInitMeta,
} from '@lat.md/core/init-version';
import { analyzeMarkdownFile } from '@lat.md/core/markdown-analysis';
import {
  readAgentsTemplate,
  readCursorRulesTemplate,
  readSkillTemplate,
} from '../src/cli/gen.js';

const cliPath = join(
  import.meta.dirname,
  '..',
  'dist',
  'src',
  'cli',
  'index.js',
);
const disableNetworkUrl = pathToFileURL(
  join(import.meta.dirname, 'support', 'disable-network.mjs'),
).href;
const seedDbPath = join(import.meta.dirname, 'support', 'seed-model.mjs');

const {
  closeDb,
  ensureMeta,
  getLlmKey,
  getRepoEmbedding,
  getStoredModel,
  openDb,
  reindexCommand,
  question,
  selectMenu,
  setRepoEmbedding,
} = vi.hoisted(() => ({
  question: vi.fn(async (_message: string) => 'n'),
  closeDb: vi.fn(async () => {}),
  ensureMeta: vi.fn(async () => {}),
  getLlmKey: vi.fn(),
  getRepoEmbedding: vi.fn(),
  getStoredModel: vi.fn(async () => null as string | null),
  openDb: vi.fn(() => ({})),
  reindexCommand: vi.fn(),
  selectMenu: vi.fn(),
  setRepoEmbedding: vi.fn(),
}));

vi.mock('@lat.md/core/config', () => ({
  getLlmKey,
  getRepoEmbedding,
  setRepoEmbedding,
}));
vi.mock('../src/version.js', () => ({
  fetchLatestVersion: vi.fn(async () => null),
  getLocalVersion: vi.fn(() => 'test'),
}));
vi.mock('../src/cli/checklist-menu.js', () => ({
  checklistMenu: vi.fn(async () => []),
}));
vi.mock('@lat.md/core/cli/select-menu', () => ({ selectMenu }));
vi.mock('node:readline/promises', () => ({
  createInterface: vi.fn(() => ({
    question,
    close: vi.fn(),
  })),
}));
vi.mock('../src/cli/reindex.js', () => ({ reindexCommand }));
vi.mock('../src/search/db.js', () => ({
  closeDb,
  ensureMeta,
  getStoredModel,
  openDb,
}));

import { initCmd } from '../src/cli/init.js';
import { readExperiments, writeExperiments } from '../src/cli/experiments.js';

describe('generated Markdown templates', () => {
  // @lat: [[init#Generated instructions#Templates satisfy graph validation]]
  it('satisfies local graph validation in every Markdown template', () => {
    const templates = [
      ['AGENTS.md', readAgentsTemplate()],
      ['cursor-rules.md', readCursorRulesTemplate()],
      ['SKILL.md', readSkillTemplate()],
    ] as const;

    for (const [name, content] of templates) {
      const analysis = analyzeMarkdownFile(
        `/project/lat.md/${name}`,
        content,
        '/project/lat.md',
        '/project',
      );
      expect(analysis.diagnostics, name).toEqual([]);
      expect(content, name).not.toMatch(/lat(?: |_)expand/);
    }
  });
});

type CliResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

describe('lat init embedding setup', () => {
  let root: string;
  let stdinIsTTY: PropertyDescriptor | undefined;

  function latDir(): string {
    return join(root, 'lat.md');
  }

  function configPath(): string {
    const env = {
      ...process.env,
      XDG_CONFIG_HOME: join(root, '.config'),
    };
    return join(xdg({ env }).config, 'lat', 'config.json');
  }

  function createLatDir(): void {
    mkdirSync(latDir(), { recursive: true });
  }

  /** Stamp a setup one version behind, so init treats it as outdated. */
  function writeOutdatedInitMeta(): void {
    createLatDir();
    writeInitMeta(latDir(), {});
    const path = join(latDir(), '.cache', 'lat_init.json');
    const meta = JSON.parse(readFileSync(path, 'utf-8')) as {
      init_version: number;
    };
    meta.init_version = INIT_VERSION - 1;
    writeFileSync(path, JSON.stringify(meta, null, 2) + '\n');
  }

  function writeRepoEmbedding(embedding: 'local'): void {
    const path = configPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify(
        { repos: { [resolve(latDir())]: { embedding } } },
        null,
        2,
      ) + '\n',
    );
  }

  function readRepoEmbedding(): 'local' | undefined {
    if (!existsSync(configPath())) return undefined;
    const config = JSON.parse(readFileSync(configPath(), 'utf-8')) as {
      repos?: Record<string, { embedding?: 'local' }>;
    };
    return config.repos?.[resolve(latDir())]?.embedding;
  }

  function seedStoredModel(model: string): void {
    createLatDir();
    const result = spawnSync(process.execPath, [seedDbPath, latDir(), model], {
      encoding: 'utf-8',
    });
    if (result.error) throw result.error;
    expect(result.status, result.stderr).toBe(0);
  }

  function mockStoredModel(model: string): void {
    mkdirSync(join(latDir(), '.cache'), { recursive: true });
    writeFileSync(join(latDir(), '.cache', 'search.db'), 'mock index');
    getStoredModel.mockResolvedValue(model);
  }

  function runInit(key?: string): CliResult {
    const result = spawnSync(
      process.execPath,
      ['--import', disableNetworkUrl, cliPath, '--no-color', 'init', root],
      {
        cwd: root,
        encoding: 'utf-8',
        env: {
          ...process.env,
          XDG_CONFIG_HOME: join(root, '.config'),
          LAT_LLM_KEY: key ?? '',
          LAT_LLM_KEY_FILE: '',
          LAT_LLM_KEY_HELPER: '',
          NO_COLOR: '1',
        },
      },
    );
    if (result.error) throw result.error;
    return {
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      exitCode: result.status ?? 1,
    };
  }

  function expectSuccess(result: CliResult): void {
    expect(result.exitCode, result.stderr).toBe(0);
  }

  function setInteractive(interactive: boolean): void {
    Object.defineProperty(process.stdin, 'isTTY', {
      configurable: true,
      value: interactive,
    });
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'lat-init-'));
    question.mockReset();
    question.mockImplementation(async () => 'n');
    stdinIsTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    setInteractive(false);
    closeDb.mockClear();
    ensureMeta.mockClear();
    getLlmKey.mockReset();
    getRepoEmbedding.mockReset();
    getStoredModel.mockReset();
    getStoredModel.mockResolvedValue(null);
    openDb.mockClear();
    reindexCommand.mockReset();
    reindexCommand.mockResolvedValue({ output: 'Reindexed.' });
    selectMenu.mockReset();
    vi.mocked(checklistMenu).mockReset();
    vi.mocked(checklistMenu).mockResolvedValue([]);
    setRepoEmbedding.mockClear();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (stdinIsTTY) {
      Object.defineProperty(process.stdin, 'isTTY', stdinIsTTY);
    } else {
      delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
    rmSync(root, { recursive: true, force: true });
  });

  // @lat: [[init#Agent preferences#Remembers completed selections]]
  it('persists selected agents locally and restores them on the next init', async () => {
    createLatDir();
    setInteractive(true);
    const path = join(latDir(), 'config.local.yaml');
    writeFileSync(
      path,
      '# My checkout\nexternal-sources:\n  docs:\n    local-path: ../docs\n',
    );
    vi.mocked(checklistMenu).mockResolvedValueOnce(['codex', 'cursor']);
    selectMenu.mockResolvedValue('global');

    await initCmd(root);

    const saved = readFileSync(path, 'utf8');
    expect(saved).toContain('# My checkout');
    expect(parseYaml(saved)).toEqual({
      'external-sources': { docs: { 'local-path': '../docs' } },
      init: { agents: ['codex', 'cursor'] },
    });
    expect(readFileSync(join(latDir(), '.gitignore'), 'utf8')).toContain(
      'config.local.yaml',
    );
    expect(existsSync(join(root, '.codex', 'hooks.json'))).toBe(true);

    await initCmd(root);

    expect(checklistMenu).toHaveBeenLastCalledWith(
      expect.any(Array),
      'Which coding agents do you use?',
      ['codex', 'cursor'],
    );
    expect(parseYaml(readFileSync(path, 'utf8')).init.agents).toEqual([]);
  });

  // @lat: [[init#Agent preferences#Non-interactive runs preserve preferences]]
  it('does not create or erase agent preferences without a TTY', async () => {
    createLatDir();
    const path = join(latDir(), 'config.local.yaml');
    await initCmd(root);
    expect(existsSync(path)).toBe(false);
    const original = 'init:\n  agents: [codex]\n';
    writeFileSync(path, original);

    expectSuccess(runInit());

    expect(readFileSync(path, 'utf8')).toBe(original);
    expect(existsSync(join(root, '.codex'))).toBe(false);
  });

  // @lat: [[init#Agent preferences#Aborted setup preserves preferences]]
  it('does not save a selection when the command-style prompt is canceled', async () => {
    createLatDir();
    setInteractive(true);
    const path = join(latDir(), 'config.local.yaml');
    const original = 'init:\n  agents: [cursor]\n';
    writeFileSync(path, original);
    vi.mocked(checklistMenu).mockResolvedValue(['codex']);
    selectMenu.mockResolvedValue(null);

    await initCmd(root);

    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  // @lat: [[init#Agent preferences#Rejects invalid local preferences]]
  it('reports invalid YAML or preference shapes without overwriting them', async () => {
    createLatDir();
    setInteractive(true);
    const path = join(latDir(), 'config.local.yaml');
    for (const original of [
      'init: [',
      '- codex\n',
      'init: false\n',
      'init:\n  agents: codex\n',
    ]) {
      writeFileSync(path, original);
      await expect(initCmd(root)).rejects.toThrow('config.local.yaml');
      expect(readFileSync(path, 'utf8')).toBe(original);
    }
    expect(checklistMenu).not.toHaveBeenCalled();
  });

  // @lat: [[init#Generated instructions#Claude Code shares AGENTS.md]]
  it('sets up Claude-only projects through AGENTS.md and preserves existing CLAUDE.md', async () => {
    createLatDir();
    setInteractive(true);
    vi.mocked(checklistMenu).mockResolvedValue(['claude']);
    selectMenu.mockResolvedValue('global');
    await initCmd(root);

    const agents = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    expect(agents).toContain(readAgentsTemplate(root).trim());
    expect(existsSync(join(root, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(root, '.claude/skills/lat-md/SKILL.md'))).toBe(true);
    const settings = JSON.parse(
      readFileSync(join(root, '.claude/settings.json'), 'utf8'),
    );
    expect(settings.hooks.UserPromptSubmit).toHaveLength(1);
    expect(settings.hooks.Stop).toHaveLength(1);

    const legacy =
      'User instructions\n\n%% lat:begin %%\nLegacy guidance\n%% lat:end %%\n';
    writeFileSync(join(root, 'CLAUDE.md'), legacy);
    await initCmd(root);
    expect(readFileSync(join(root, 'CLAUDE.md'), 'utf8')).toBe(legacy);
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toBe(agents);
    const meta = JSON.parse(
      readFileSync(join(latDir(), '.cache/lat_init.json'), 'utf8'),
    );
    expect(meta.file_hashes['AGENTS.md']).toBeTruthy();
    expect(meta.file_hashes['CLAUDE.md']).toBeUndefined();
  });

  // @lat: [[tests/init#Experiment choices persist and remain editable]]
  it('prompts for experiments, preserves choices on normal init, and restores disabled integrations', async () => {
    createLatDir();
    writeFileSync(join(latDir(), '.gitignore'), '.cache\n');
    setInteractive(true);
    const agents = ['claude', 'codex', 'cursor', 'pi', 'opencode'];
    vi.mocked(checklistMenu).mockResolvedValue(agents);
    selectMenu.mockResolvedValue('global');
    expect(
      spawnSync('git', ['-c', 'init.templateDir=', 'init', '-q'], { cwd: root })
        .status,
    ).toBe(0);
    await initCmd(root);
    expect(existsSync(join(root, '.git/hooks/pre-commit'))).toBe(false);
    expect(existsSync(join(root, '.git/hooks/lat-pre-commit'))).toBe(false);
    expect(readFileSync(join(root, '.pi/extensions/lat.ts'), 'utf8')).toContain(
      'agent_end',
    );
    expect(
      JSON.parse(readFileSync(join(root, '.codex/hooks.json'), 'utf8')).hooks
        .Stop,
    ).toHaveLength(1);
    writeExperiments(root, { 'future-experiment': true });
    const gitignoreBefore = readFileSync(join(root, '.gitignore'), 'utf8');
    vi.mocked(checklistMenu)
      .mockResolvedValueOnce(['commit-hooks'])
      .mockResolvedValueOnce(agents);
    await initCmd(root, { experimental: true });
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(
      gitignoreBefore,
    );
    const ignored = spawnSync(
      'git',
      ['check-ignore', '-v', 'lat.md/.cache/experiments.json'],
      {
        cwd: root,
        encoding: 'utf8',
      },
    );
    expect(ignored.status, ignored.stderr).toBe(0);
    expect(ignored.stdout).toContain('lat.md/.gitignore:1:.cache');
    expect(readExperiments(root)).toEqual({
      'future-experiment': true,
      'commit-hooks': true,
    });
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain(
      'Validate documentation when an agent commits',
    );
    expect(
      existsSync(join(root, '.git/hooks/pre-commit')) ||
        existsSync(join(root, '.git/hooks/lat-pre-commit')),
    ).toBe(true);
    expect(
      JSON.parse(readFileSync(join(root, '.codex/hooks.json'), 'utf8')).hooks
        .Stop,
    ).toBeUndefined();
    expect(readFileSync(join(root, '.pi/extensions/lat.ts'), 'utf8')).toContain(
      '= "commit"',
    );
    await initCmd(root);
    expect(readExperiments(root)['commit-hooks']).toBe(true);
    expect(
      JSON.parse(readFileSync(join(root, '.codex/hooks.json'), 'utf8')).hooks
        .Stop,
    ).toBeUndefined();
    // Disabling also restores integrations not reselected in the agent checklist.
    vi.mocked(checklistMenu)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    await initCmd(root, { experimental: true });
    expect(readExperiments(root)).toEqual({
      'future-experiment': true,
      'commit-hooks': false,
    });
    expect(checklistMenu).toHaveBeenCalledWith(
      expect.any(Array),
      'Which experiments would you like to enable?',
      ['commit-hooks'],
    );
    for (const file of ['.claude/settings.json', '.codex/hooks.json']) {
      expect(
        JSON.parse(readFileSync(join(root, file), 'utf8')).hooks.Stop,
      ).toHaveLength(1);
    }
    expect(
      JSON.parse(readFileSync(join(root, '.cursor/hooks.json'), 'utf8')).hooks
        .stop,
    ).toHaveLength(1);
    expect(readFileSync(join(root, '.pi/extensions/lat.ts'), 'utf8')).toContain(
      'agent_end',
    );
    expect(
      readFileSync(join(root, '.opencode/plugins/lat.ts'), 'utf8'),
    ).toContain('session.idle');
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toContain(
      'After EVERY task',
    );
  });

  // @lat: [[tests/init#Experiment selection requires confirmation]]
  it('preserves choices when noninteractive or canceled before setup', async () => {
    createLatDir();
    writeExperiments(root, { 'commit-hooks': true });
    await expect(initCmd(root, { experimental: true })).rejects.toThrow(
      'interactive terminal',
    );
    expect(readExperiments(root)).toEqual({ 'commit-hooks': true });
    setInteractive(true);
    vi.mocked(checklistMenu)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(['codex']);
    selectMenu.mockResolvedValue(null);
    await initCmd(root, { experimental: true });
    expect(readExperiments(root)).toEqual({ 'commit-hooks': true });
  });

  const hookAgents = ['claude', 'codex', 'cursor', 'pi', 'opencode'];

  /** Answer init's confirmations by matching the question text. */
  function answer(answers: Record<string, string>): void {
    question.mockImplementation(async (message: string) => {
      const key = Object.keys(answers).find((text) => message.includes(text));
      return key ? answers[key] : 'y';
    });
  }

  // @lat: [[tests/init#Experiment warns and can stop outside Git]]
  it('warns outside Git and keeps choices unsaved when the user declines', async () => {
    createLatDir();
    setInteractive(true);
    vi.mocked(checklistMenu).mockResolvedValueOnce(['commit-hooks']);
    answer({ 'Continue without Git': 'n' });
    await initCmd(root, { experimental: true });
    const output = vi.mocked(console.log).mock.calls.flat().join('\n');
    expect(output).toContain('not inside a Git repository');
    expect(output).toContain('`git init`');
    expect(checklistMenu).toHaveBeenCalledTimes(1);
    expect(readExperiments(root)).toEqual({});
    expect(existsSync(join(root, 'AGENTS.md'))).toBe(false);
  });

  // @lat: [[tests/init#Stable setup ignores missing Git]]
  it('does not warn about Git without the experiment', async () => {
    createLatDir();
    setInteractive(true);
    vi.mocked(checklistMenu).mockResolvedValue(['codex']);
    selectMenu.mockResolvedValue('global');
    answer({});
    await initCmd(root);
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).not.toContain(
      'not inside a Git repository',
    );
    expect(
      JSON.parse(readFileSync(join(root, '.codex/hooks.json'), 'utf8')).hooks
        .Stop,
    ).toHaveLength(1);
    expect(
      JSON.parse(readFileSync(join(latDir(), '.cache/lat_init.json'), 'utf8'))
        .validation,
    ).toBeUndefined();
  });

  // @lat: [[tests/init#Completion hooks replace commit checks outside Git]]
  it.each([
    ['interactive consent', true],
    ['noninteractive setup', false],
  ])('installs completion hooks outside Git with %s', async (_, tty) => {
    createLatDir();
    writeExperiments(root, { 'commit-hooks': true });
    setInteractive(tty);
    vi.mocked(checklistMenu).mockResolvedValue(hookAgents);
    selectMenu.mockResolvedValue('global');
    answer({});
    await initCmd(root);
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain(
      'not inside a Git repository',
    );
    expect(question).toHaveBeenCalledTimes(tty ? 2 : 0);
    for (const file of ['.claude/settings.json', '.codex/hooks.json']) {
      const { hooks } = JSON.parse(readFileSync(join(root, file), 'utf8'));
      expect(hooks.UserPromptSubmit).toHaveLength(1);
      expect(hooks.Stop).toHaveLength(1);
    }
    expect(
      JSON.parse(readFileSync(join(root, '.cursor/hooks.json'), 'utf8')).hooks
        .stop,
    ).toHaveLength(1);
    expect(readFileSync(join(root, '.pi/extensions/lat.ts'), 'utf8')).toContain(
      'VALIDATION: "commit" | "completion" | "manual" = "completion"',
    );
    expect(
      readFileSync(join(root, '.opencode/plugins/lat.ts'), 'utf8'),
    ).toContain('= "completion"');
    const agents = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('After EVERY task');
    expect(agents).not.toContain('git-pre-commit');
    expect(existsSync(join(root, '.git'))).toBe(false);
  });

  // @lat: [[tests/init#Declining agent hooks leaves validation manual]]
  it('installs no completion hooks when the user declines them', async () => {
    createLatDir();
    writeExperiments(root, { 'commit-hooks': true });
    setInteractive(true);
    vi.mocked(checklistMenu).mockResolvedValue(hookAgents);
    selectMenu.mockResolvedValue('global');
    answer({ 'coding agent hooks': 'n' });
    await initCmd(root);
    for (const file of ['.claude/settings.json', '.codex/hooks.json']) {
      const { hooks } = JSON.parse(readFileSync(join(root, file), 'utf8'));
      expect(hooks.UserPromptSubmit).toHaveLength(1);
      expect(hooks.Stop).toBeUndefined();
    }
    expect(existsSync(join(root, '.cursor/hooks.json'))).toBe(false);
    expect(readFileSync(join(root, '.pi/extensions/lat.ts'), 'utf8')).toContain(
      '= "manual"',
    );
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toContain(
      'After EVERY task',
    );
  });

  // @lat: [[tests/init#Check suggests commit checks once Git exists]]
  it('warns from lat check when a project set up without Git gains a repository', () => {
    const check = () =>
      spawnSync(process.execPath, [cliPath, '--no-color', 'check'], {
        cwd: root,
        encoding: 'utf-8',
        env: { ...process.env, NO_COLOR: '1' },
      }).stdout;
    const meta = () =>
      JSON.parse(readFileSync(join(latDir(), '.cache/lat_init.json'), 'utf8'));
    expect(runInit().exitCode).toBe(0);
    expect(meta().validation).toBeUndefined();
    writeExperiments(root, { 'commit-hooks': true });
    expect(runInit().exitCode).toBe(0);
    expect(meta().validation).toBe('completion');
    expect(check()).not.toContain('set up without Git');

    expect(
      spawnSync('git', ['-c', 'init.templateDir=', 'init', '-q'], { cwd: root })
        .status,
    ).toBe(0);
    const warned = check();
    expect(warned).toContain('set up without Git');
    expect(warned).toContain('`lat init`');

    expect(runInit().exitCode).toBe(0);
    expect(meta().validation).toBe('commit');
    expect(check()).not.toContain('set up without Git');
  });

  // @lat: [[tests/init#Experiments preserve unrelated agent settings]]
  it('does not install Lat into unselected agents with unrelated settings', async () => {
    createLatDir();
    // A repository keeps init on the commit workflow instead of prompting.
    expect(
      spawnSync('git', ['-c', 'init.templateDir=', 'init', '-q'], { cwd: root })
        .status,
    ).toBe(0);
    setInteractive(true);
    vi.mocked(checklistMenu)
      .mockResolvedValueOnce(['commit-hooks'])
      .mockResolvedValueOnce([]);
    const files = [
      '.claude/settings.json',
      '.codex/hooks.json',
      '.cursor/hooks.json',
    ];
    const content = JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ command: 'custom-handler' }] }],
        stop: [{ command: 'custom-handler' }],
      },
    });
    for (const file of files) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), content);
    }
    await initCmd(root, { experimental: true });
    vi.mocked(checklistMenu)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    await initCmd(root, { experimental: true });
    for (const file of files)
      expect(readFileSync(join(root, file), 'utf8')).toBe(content);
  });

  // @lat: [[tests/init#Migrates installed completion integrations]]
  it('installs Git validation and migrates previously installed agents', async () => {
    createLatDir();
    writeExperiments(root, { 'commit-hooks': true });
    setInteractive(true);
    vi.mocked(checklistMenu).mockResolvedValue(['codex']);
    selectMenu.mockResolvedValue('global');
    expect(
      spawnSync('git', ['-c', 'init.templateDir=', 'init', '-q'], { cwd: root })
        .status,
    ).toBe(0);
    const legacy = 'legacy completion callback\n';
    const hashes: Record<string, string> = {};
    for (const file of ['.pi/extensions/lat.ts', '.opencode/plugins/lat.ts']) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), legacy);
      hashes[file] = contentHash(legacy);
    }
    writeInitMeta(latDir(), hashes);
    for (const [file, event, command] of [
      ['.claude/settings.json', 'Stop', 'lat hook claude Stop'],
      ['.codex/hooks.json', 'Stop', 'lat hook codex Stop'],
    ]) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(
        join(root, file),
        JSON.stringify({
          hooks: { [event]: [{ hooks: [{ type: 'command', command }] }] },
        }),
      );
    }
    await initCmd(root);
    const hookPath = existsSync(join(root, '.git/hooks/lat-pre-commit'))
      ? '.git/hooks/lat-pre-commit'
      : '.git/hooks/pre-commit';
    expect(readFileSync(join(root, hookPath), 'utf8')).toContain(
      'hook git-pre-commit',
    );
    expect(
      JSON.parse(readFileSync(join(root, '.claude/settings.json'), 'utf8'))
        .hooks.Stop,
    ).toBeUndefined();
    expect(
      JSON.parse(readFileSync(join(root, '.codex/hooks.json'), 'utf8')).hooks
        .UserPromptSubmit,
    ).toHaveLength(1);
    const pi = readFileSync(join(root, '.pi/extensions/lat.ts'), 'utf8');
    const opencode = readFileSync(
      join(root, '.opencode/plugins/lat.ts'),
      'utf8',
    );
    expect(pi).toContain('before_agent_start');
    expect(pi).toContain('= "commit"');
    expect(opencode).toContain('= "commit"');
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).not.toContain(
      'After EVERY task',
    );
  });

  // @lat: [[tests/init#Initialization confines every write]]
  it.each([
    'AGENTS.md',
    '.github/copilot-instructions.md',
    '.cursor/rules/lat.md',
    '.cursor/hooks.json',
    '.mcp.json',
    '.cursor/mcp.json',
    '.vscode/mcp.json',
    '.codex/config.toml',
    '.claude/settings.json',
    '.codex/hooks.json',
    '.pi/extensions/lat.ts',
    '.opencode/plugins/lat.ts',
    '.agents/skills/lat-md/SKILL.md',
    'lat.md/config.local.yaml',
    'lat.md/.cache/experiments.json',
    'lat.md/.cache/lat_init.json',
    '.gitignore',
    'lat.md/.gitignore',
  ])('rejects existing and dangling external symlinks at %s', async (path) => {
    createLatDir();
    setInteractive(true);
    vi.mocked(checklistMenu).mockResolvedValue([
      'claude',
      'codex',
      'cursor',
      'copilot',
      'pi',
      'opencode',
    ]);
    selectMenu.mockResolvedValue('global');
    const outside = mkdtempSync(join(tmpdir(), 'lat-init-victim-'));
    const victim = join(outside, 'victim');
    const destination = join(root, path);
    mkdirSync(dirname(destination), { recursive: true });
    try {
      for (const existing of [true, false]) {
        if (existing) writeFileSync(victim, 'unchanged');
        else rmSync(victim, { force: true });
        rmSync(destination, { force: true });
        symlinkSync(victim, destination);
        await expect(initCmd(root)).rejects.toThrow(join(...path.split('/')));
        if (existing) expect(readFileSync(victim, 'utf8')).toBe('unchanged');
        else expect(existsSync(victim)).toBe(false);
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it.each([
    'lat.md',
    'lat.md/.cache',
    '.claude',
    '.codex',
    '.cursor',
    '.vscode',
    '.pi',
    '.opencode',
    '.github',
    '.agents',
  ])('rejects external directory symlinks at %s', async (path) => {
    createLatDir();
    setInteractive(true);
    vi.mocked(checklistMenu).mockResolvedValue([
      'claude',
      'codex',
      'cursor',
      'copilot',
      'pi',
      'opencode',
    ]);
    selectMenu.mockResolvedValue('global');
    const outside = mkdtempSync(join(tmpdir(), 'lat-init-victim-'));
    const destination = join(root, path);
    rmSync(destination, { recursive: true, force: true });
    mkdirSync(dirname(destination), { recursive: true });
    symlinkSync(
      outside,
      destination,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    try {
      await expect(initCmd(root)).rejects.toThrow(join(...path.split('/')));
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('preserves in-project instruction symlinks and unrelated user text', async () => {
    createLatDir();
    setInteractive(true);
    vi.mocked(checklistMenu).mockResolvedValue(['codex']);
    selectMenu.mockResolvedValue('global');
    const target = join(root, 'instructions.md');
    writeFileSync(target, '# My instructions\n\nKeep this text.\n');
    symlinkSync(target, join(root, 'AGENTS.md'));
    await initCmd(root);
    expect(lstatSync(join(root, 'AGENTS.md')).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf8')).toContain('Keep this text.');
    expect(readFileSync(target, 'utf8')).toContain('%% lat:begin %%');
  });

  // @lat: [[tests/init#Workspace members#Installs shared member guidance once]]
  it('adds shared guidance and distinct root MCP servers across concurrent member setups', async () => {
    const git = (args: string[]) => {
      const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
    };
    git(['-c', 'init.templateDir=', 'init', '--quiet']);
    const api = join(root, 'packages', 'api');
    const web = join(root, 'packages', 'web');
    for (const member of [api, web]) {
      mkdirSync(join(member, 'lat.md'), { recursive: true });
    }
    mkdirSync(join(web, '.codex'));
    writeFileSync(join(web, '.codex', 'README.md'), 'Tracked content\n');
    git(['add', '-f', '--', 'packages/web/.codex/README.md']);

    const instructions = join(root, 'AGENTS.md');
    const original = '# Existing instructions\n\nKeep this text.\n';
    writeFileSync(instructions, original);
    await initCmd(api);
    expect(readFileSync(instructions, 'utf8')).toBe(original);
    expect(readFileSync(join(api, '.gitignore'), 'utf8')).toContain(
      '.lat-build',
    );

    setInteractive(true);
    vi.mocked(checklistMenu).mockResolvedValue(['claude', 'codex']);
    selectMenu.mockResolvedValue('global');
    await Promise.all([initCmd(api), initCmd(web)]);
    const shared = readFileSync(instructions, 'utf8');
    expect(shared.startsWith(original)).toBe(true);
    expect(shared.match(/%% lat:members:begin %%/g)).toHaveLength(1);
    expect(shared).toContain('- `packages/api/`\n- `packages/web/`\n');
    expect(shared).toContain('lat --dir <member> search');
    expect(shared).toContain('lat --dir <member> check');
    expect(shared).not.toContain('%% lat:begin %%');
    const rootMcp = join(root, '.mcp.json');
    const mcp = readFileSync(rootMcp, 'utf8');
    const codexConfig = readFileSync(
      join(root, '.codex', 'config.toml'),
      'utf8',
    );
    const servers = JSON.parse(mcp).mcpServers;
    expect(Object.keys(servers)).toHaveLength(2);
    expect(
      Object.values<{ args: string[] }>(servers).map(({ args }) =>
        args.slice(-3),
      ),
    ).toEqual(
      expect.arrayContaining(
        [api, web].map((member) => [
          '--dir',
          realpathSync.native(member),
          'mcp',
        ]),
      ),
    );
    for (const [name, server] of Object.entries<{ args: string[] }>(servers)) {
      expect(codexConfig).toContain(`[mcp_servers.${name}]`);
      expect(codexConfig).toContain(`args = ${JSON.stringify(server.args)}`);
    }
    git(['check-ignore', '--quiet', '--', '.mcp.json']);
    git(['check-ignore', '--quiet', '--', '.codex/config.toml']);
    expect(existsSync(join(root, '.codex', 'hooks.json'))).toBe(false);
    expect(existsSync(join(root, '.claude'))).toBe(false);
    expect(existsSync(join(root, 'lat.md'))).toBe(false);
    expect(existsSync(join(root, '.gitignore'))).toBe(false);
    for (const member of [api, web]) {
      expect(readFileSync(join(member, 'AGENTS.md'), 'utf8')).toContain(
        '%% lat:begin %%',
      );
      expect(existsSync(join(member, '.codex', 'hooks.json'))).toBe(true);
    }
    expect(readFileSync(join(api, '.gitignore'), 'utf8')).toContain('.codex');
    expect(readFileSync(join(web, '.gitignore'), 'utf8')).not.toContain(
      '.codex',
    );

    await initCmd(api);
    expect(readFileSync(instructions, 'utf8')).toBe(shared);
    expect(readFileSync(rootMcp, 'utf8')).toBe(mcp);
    expect(readFileSync(join(root, '.codex', 'config.toml'), 'utf8')).toBe(
      codexConfig,
    );

    const edited = shared.replace('Git root', 'repository root');
    writeFileSync(instructions, edited);
    const worker = join(root, 'packages', 'worker');
    mkdirSync(join(worker, 'lat.md'), { recursive: true });
    await initCmd(worker);
    expect(readFileSync(instructions, 'utf8')).toBe(edited);

    createLatDir();
    await initCmd(root);
    const withRootVault = readFileSync(instructions, 'utf8');
    expect(withRootVault.startsWith(edited)).toBe(true);
    expect(withRootVault).toContain('%% lat:begin %%');
    expect(
      JSON.parse(readFileSync(rootMcp, 'utf8')).mcpServers.lat.args.at(-1),
    ).toBe('mcp');
    await initCmd(web);
    expect(readFileSync(instructions, 'utf8')).toBe(withRootVault);
  });

  // @lat: [[tests/init#Workspace members#Preserves root MCP configuration]]
  it('preserves tracked and equivalent registrations while merging other root settings', async () => {
    const git = (args: string[]) => {
      const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
    };
    git(['-c', 'init.templateDir=', 'init', '--quiet']);
    const memberPath = 'services/vdb gateway';
    const member = join(root, memberPath);
    mkdirSync(join(member, 'lat.md'), { recursive: true });
    const existing = { command: 'lat', args: ['--dir', memberPath, 'mcp'] };
    const helper = { command: 'helper', args: [] };
    const claude = JSON.stringify({ mcpServers: { lat: existing, helper } });
    const codex = `# Existing settings\r\n[mcp_servers.lat] # Gateway\r\ncommand = "lat"\r\nargs = ${JSON.stringify(existing.args)}\r\n`;
    const copilot = JSON.stringify({ servers: { helper } });
    for (const directory of ['.cursor', '.vscode', '.codex'])
      mkdirSync(join(root, directory));
    writeFileSync(join(root, '.mcp.json'), claude);
    writeFileSync(join(root, '.codex', 'config.toml'), codex);
    writeFileSync(
      join(root, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { helper } }),
    );
    writeFileSync(join(root, '.vscode', 'mcp.json'), copilot);
    git(['add', '-f', '--', '.vscode/mcp.json']);

    setInteractive(true);
    vi.mocked(checklistMenu).mockResolvedValue([
      'claude',
      'codex',
      'cursor',
      'copilot',
    ]);
    selectMenu.mockResolvedValue('global');
    await initCmd(member);

    expect(readFileSync(join(root, '.mcp.json'), 'utf8')).toBe(claude);
    expect(readFileSync(join(root, '.codex', 'config.toml'), 'utf8')).toBe(
      codex,
    );
    expect(readFileSync(join(root, '.vscode', 'mcp.json'), 'utf8')).toBe(
      copilot,
    );
    const cursor = JSON.parse(
      readFileSync(join(root, '.cursor', 'mcp.json'), 'utf8'),
    );
    expect(cursor.mcpServers.helper).toEqual(helper);
    expect(
      Object.values<{ args: string[] }>(cursor.mcpServers).map(({ args }) =>
        args.slice(-3),
      ),
    ).toContainEqual(['--dir', realpathSync.native(member), 'mcp']);
    git(['check-ignore', '--quiet', '--', '.cursor/mcp.json']);
    expect(existsSync(join(root, '.cursor', 'hooks.json'))).toBe(false);
    expect(existsSync(join(root, '.github'))).toBe(false);
  });

  // @lat: [[tests/init#Workspace members#Migrates stock workspace guidance]]
  it('upgrades the stock generic block in place while preserving custom guidance', async () => {
    const git = spawnSync(
      'git',
      ['-c', 'init.templateDir=', 'init', '--quiet'],
      { cwd: root, encoding: 'utf8' },
    );
    expect(git.status, git.stderr).toBe(0);
    const member = join(root, 'services', 'vdb-gateway');
    mkdirSync(join(member, 'lat.md'), { recursive: true });
    const legacy = `%% lat:members:begin %%
# Lat workspace members

For each part of a task, find the nearest directory enclosing the affected files that contains \`lat.md/\`. Read that project's \`AGENTS.md\` if present and follow its Lat workflow for that part of the task.

From the Git root, select the owning member before searching or validating. For example, run \`lat --dir packages/api search "describe the task"\` and \`lat --dir packages/api check\` for work in \`packages/api/\`. For work spanning members, run the commands separately for each affected member. Follow the root vault's instructions for work it owns.
%% lat:members:end %%`.replaceAll('\n', '\r\n');
    const prefix = '# Existing instructions\r\n\r\n';
    const suffix = '\r\n\r\nSome more repository guidance.\r\n';
    const instructions = join(root, 'AGENTS.md');
    const edited =
      prefix + legacy.replace('Git root', 'repository root') + suffix;
    writeFileSync(instructions, edited);
    setInteractive(true);
    vi.mocked(checklistMenu).mockResolvedValue(['codex']);
    selectMenu.mockResolvedValue('global');
    await initCmd(member);
    expect(readFileSync(instructions, 'utf8')).toBe(edited);

    writeFileSync(instructions, prefix + legacy + suffix);
    await initCmd(member);
    const migrated = readFileSync(instructions, 'utf8');
    expect(migrated.startsWith(prefix)).toBe(true);
    expect(migrated.endsWith(suffix)).toBe(true);
    expect(migrated).toContain(
      '\r\n- `services/vdb-gateway/`\r\n%% lat:members:end %%',
    );
    expect(migrated.match(/%% lat:members:begin %%/g)).toHaveLength(1);
    expect(migrated).not.toContain('packages/api');
  });

  // @lat: [[tests/init#Workspace members#Skips unsafe root instruction destinations]]
  it('finishes member setup when the root instructions escape the worktree', async () => {
    const git = spawnSync(
      'git',
      ['-c', 'init.templateDir=', 'init', '--quiet'],
      {
        cwd: root,
        encoding: 'utf8',
      },
    );
    expect(git.status, git.stderr).toBe(0);
    const member = join(root, 'packages', 'api');
    mkdirSync(join(member, 'lat.md'), { recursive: true });
    const outside = mkdtempSync(join(tmpdir(), 'lat-workspace-instructions-'));
    try {
      const target = join(outside, 'instructions.md');
      writeFileSync(target, 'Outside the worktree.\n');
      symlinkSync(target, join(root, 'AGENTS.md'));
      setInteractive(true);
      vi.mocked(checklistMenu).mockResolvedValue(['codex']);
      selectMenu.mockResolvedValue('global');
      await initCmd(member);

      expect(readFileSync(target, 'utf8')).toBe('Outside the worktree.\n');
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Could not update Git-root instructions'),
      );
      expect(readInitVersion(join(member, 'lat.md'))).toBe(INIT_VERSION);
      expect(existsSync(join(member, 'AGENTS.md'))).toBe(true);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  // @lat: [[init#Embedding setup#Fresh init pins local embeddings]]
  it('pins local embeddings before agent selection on a fresh init', () => {
    const result = runInit('sk-test');

    expectSuccess(result);
    expect(readRepoEmbedding()).toBe('local');
    expect(readInitVersion(latDir())).toBe(INIT_VERSION);
  });

  // @lat: [[tests/init#Lat-owned build output ignore]]
  it('gitignores the Lat-owned UI build output', async () => {
    const git = spawnSync('git', ['init', '--quiet'], { cwd: root });
    expect(git.status, git.stderr?.toString()).toBe(0);

    await initCmd(root);

    const ignored = readFileSync(join(root, '.gitignore'), 'utf8').split(
      /\r?\n/,
    );
    expect(ignored).toContain('.lat-build');
    expect(ignored).not.toContain('.vercel');
  });

  // @lat: [[init#Embedding setup#Configured key asks for a backend]]
  it('allows a configured key to opt the repo into hosted embeddings', async () => {
    createLatDir();
    getLlmKey.mockReturnValue('sk-test');
    selectMenu.mockResolvedValue('remote');
    setInteractive(true);

    await initCmd(root);

    expect(selectMenu).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ value: 'local' }),
        expect.objectContaining({ value: 'remote' }),
      ]),
      'Embedding backend',
      0,
    );
    expect(setRepoEmbedding).toHaveBeenCalledWith(latDir(), null);
  });

  // @lat: [[init#Embedding setup#Backend mismatch offers reindexing]]
  it('offers and runs a local reindex for an existing remote index', async () => {
    createLatDir();
    mockStoredModel('openai:1536');
    selectMenu.mockResolvedValue('now');
    setInteractive(true);

    await initCmd(root);

    expect(selectMenu).toHaveBeenCalledWith(
      expect.any(Array),
      'Rebuild the existing index with local embeddings?',
      0,
    );
    expect(reindexCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        latDir: latDir(),
        projectRoot: root,
        mode: 'cli',
      }),
      { local: true },
    );
  });

  // @lat: [[init#Embedding setup#Current setup preserves explicit backend choice]]
  it('does not overwrite the backend choice on a current re-run', () => {
    createLatDir();
    writeInitMeta(latDir(), {});
    writeRepoEmbedding('local');

    const result = runInit();

    expectSuccess(result);
    expect(readRepoEmbedding()).toBe('local');
  });

  // @lat: [[init#Embedding setup#Hosted re-run defaults to hosted]]
  it('defaults an interactive hosted re-run to its existing backend', async () => {
    createLatDir();
    writeInitMeta(latDir(), {});
    mockStoredModel('openai:1536');
    getLlmKey.mockReturnValue('sk-test');
    selectMenu.mockResolvedValue('remote');
    setInteractive(true);

    await initCmd(root);

    expect(selectMenu).toHaveBeenCalledWith(
      expect.any(Array),
      'Embedding backend',
      1,
    );
    expect(setRepoEmbedding).toHaveBeenCalledWith(latDir(), null);
    expect(reindexCommand).not.toHaveBeenCalled();
  });

  // @lat: [[init#Embedding setup#Non-interactive re-run does not choose]]
  it('does not prompt or mutate a current hosted repo without a TTY', () => {
    createLatDir();
    writeInitMeta(latDir(), {});
    seedStoredModel('openai:1536');

    const result = runInit('sk-test');

    expectSuccess(result);
    expect(result.stdout).not.toContain('Embedding backend');
    expect(readRepoEmbedding()).toBeUndefined();
  });

  // @lat: [[init#Embedding setup#Outdated re-run keeps a working hosted index]]
  it('leaves an outdated hosted repo on its existing backend', () => {
    writeOutdatedInitMeta();
    seedStoredModel('openai:1536');

    const result = runInit('sk-test');

    expectSuccess(result);
    expect(readRepoEmbedding()).toBeUndefined();
    expect(result.stdout).not.toContain('lat reindex --local');
  });

  // @lat: [[init#Embedding setup#Outdated hosted provider mismatch defaults local]]
  it('defaults an outdated hosted repo to local when its key provider changed', () => {
    writeOutdatedInitMeta();
    seedStoredModel('openai:1536');

    const result = runInit('vck_test');

    expectSuccess(result);
    expect(readRepoEmbedding()).toBe('local');
    expect(result.stdout).toContain('lat reindex --local');
  });

  // @lat: [[init#Embedding setup#Hosted provider mismatch offers reindexing]]
  it('prints a remote reindex command when the hosted provider changed', () => {
    createLatDir();
    writeInitMeta(latDir(), {});
    seedStoredModel('openai:1536');

    const result = runInit('vck_test');

    expectSuccess(result);
    expect(result.stdout).toContain('lat reindex --remote');
    expect(readRepoEmbedding()).toBeUndefined();
  });

  // @lat: [[init#Embedding setup#Non-interactive mismatch prints command]]
  it('prints the reindex command for a non-interactive mismatch', () => {
    createLatDir();
    writeInitMeta(latDir(), {});
    seedStoredModel('openai:1536');
    writeRepoEmbedding('local');

    const result = runInit();

    expectSuccess(result);
    expect(result.stdout).toContain('lat reindex --local');
    expect(readRepoEmbedding()).toBe('local');
  });
});
