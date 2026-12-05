import { installGitHook, isGitWorktree } from './git-hook-install.js';
import {
  EXPERIMENTS,
  isExperimentEnabled,
  readExperiments,
  writeExperiments,
} from './experiments.js';
import { resolveLatInvocation } from './agent-invocation.js';
import {
  agentChoices,
  ensureGitignored,
  refreshUnselectedAgentIntegrations,
  resolveLatBin,
  setupAgentIntegrations,
  type Workflow,
} from './agent-setup.js';
import { projectWritePath, writeProjectFile } from '@lat.md/core/project-write';
import { existsSync, cpSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { styleText } from 'node:util';
import { createEmbedder } from '@lat.md/embed';
import { findTemplatesDir } from './templates.js';
import {
  getLlmKey,
  getRepoEmbedding,
  setRepoEmbedding,
} from '@lat.md/core/config';
import { makeStyler } from '@lat.md/core/cli/context';
import { closeDb, getStoredModel, openDb } from '../search/db.js';
import { modelKey } from '../search/embedder.js';
import { reindexCommand } from './reindex.js';
import {
  INIT_VERSION,
  writeInitMeta,
  readInitVersion,
} from '@lat.md/core/init-version';
import { getLocalVersion, fetchLatestVersion } from '../version.js';
import { selectMenu, type SelectOption } from '@lat.md/core/cli/select-menu';
import { checklistMenu } from './checklist-menu.js';
import {
  isLatCommandStyle,
  readInitPreferences,
  writeInitPreferences,
  type EmbeddingBackend,
  type LatCommandStyle,
} from '@lat.md/core/init-preferences';
import { findCheckout, registerWorktreeSetup } from './worktree-setup.js';

export {
  removeLatStopHooks,
  syncLatHooks,
  type Workflow,
} from './agent-setup.js';

async function confirm(
  rl: ReturnType<typeof createInterface>,
  message: string,
): Promise<boolean> {
  while (true) {
    let answer: string;
    try {
      answer = await rl.question(`${message} ${styleText('dim', '[Y/n]')} `);
    } catch {
      // Ctrl+C or closed stdin — abort
      console.log('');
      process.exit(130);
    }
    const val = answer.trim().toLowerCase();
    if (val === '' || val === 'y' || val === 'yes') return true;
    if (val === 'n' || val === 'no') return false;
    console.log(styleText('yellow', '  Please answer Y or n.'));
  }
}

// ── Embedding setup ─────────────────────────────────────────────────

async function readStoredEmbeddingModel(
  latDir: string,
): Promise<string | null> {
  if (!existsSync(join(latDir, '.cache', 'search.db'))) return null;

  const db = openDb(latDir, undefined, true);
  try {
    return await getStoredModel(db);
  } finally {
    await closeDb(db);
  }
}

async function offerReindex(
  root: string,
  latDir: string,
  backend: EmbeddingBackend,
  remoteModel: string | null,
  storedModel: string | null,
  interactive: boolean,
): Promise<void> {
  if (!storedModel) return;

  const storedBackend: EmbeddingBackend = storedModel.startsWith('local:')
    ? 'local'
    : 'remote';
  const modelMatches =
    backend === 'local'
      ? storedBackend === 'local'
      : remoteModel
        ? storedModel === remoteModel
        : storedBackend === 'remote';
  if (modelMatches) return;

  const command = `lat reindex --${backend}`;
  const configuredModel =
    backend === 'remote' && remoteModel
      ? `'${remoteModel}'`
      : `${backend} embeddings`;
  console.log('');
  console.log(
    styleText('yellow', 'Existing search index') +
      ` — built with '${storedModel}', but this repo is now configured for ${configuredModel}.`,
  );

  if (!interactive) {
    console.log('  Run ' + styleText('cyan', command) + ' to rebuild it.');
    return;
  }

  const action = await selectMenu(
    [
      { label: 'Reindex now', value: 'now' },
      { label: `Later (run ${command})`, value: 'later' },
    ],
    `Rebuild the existing index with ${backend} embeddings?`,
    0,
  );
  if (action !== 'now') return;

  const result = await reindexCommand(
    { latDir, projectRoot: root, styler: makeStyler(), mode: 'cli' },
    backend === 'local' ? { local: true } : { remote: true },
  );
  if (result.isError) console.error(result.output);
  else if (result.output) console.log(result.output);
}

async function setupEmbeddingsForInit(
  root: string,
  latDir: string,
  interactive: boolean,
  configureDefault: boolean,
  configuredBackend?: EmbeddingBackend,
): Promise<EmbeddingBackend | undefined> {
  let key: string | undefined;
  let remoteModel: string | null = null;
  try {
    key = getLlmKey();
    if (key) remoteModel = modelKey(await createEmbedder({ key }));
  } catch (err) {
    key = undefined;
    console.log('');
    console.log(
      styleText('yellow', 'Embedding key unavailable:') +
        ' ' +
        (err as Error).message,
    );
  }

  let storedModel: string | null = null;
  try {
    storedModel = await readStoredEmbeddingModel(latDir);
  } catch (err) {
    console.log('');
    console.log(
      styleText('yellow', 'Could not inspect the existing search index:') +
        ' ' +
        (err as Error).message,
    );
  }

  const repoIsLocal = getRepoEmbedding(latDir) === 'local';
  const storedBackend: EmbeddingBackend | null = storedModel
    ? storedModel.startsWith('local:')
      ? 'local'
      : 'remote'
    : null;
  const existingBackend =
    configuredBackend ?? (repoIsLocal ? 'local' : storedBackend);

  // Fresh/outdated non-interactive setups default local. Current non-interactive
  // setups preserve their backend. Only a TTY presents and applies a key choice.
  //
  // The local-first default deliberately skips a repo with a *working* hosted
  // setup (hosted index + a provider/model-compatible key): `configureDefault`
  // re-fires
  // on every INIT_VERSION bump, so pinning local here would keep undoing a
  // deliberate choice — and without a TTY the user has no way to object. A
  // hosted index with no key is unusable, so that one does fall back to local.
  const workingHosted =
    existingBackend === 'remote' && remoteModel === storedModel;
  let backend: EmbeddingBackend;
  let configuredNow = false;
  if (key && interactive) {
    console.log('');
    console.log(styleText('bold', 'Semantic search'));
    console.log('');
    console.log(
      '  An embedding API key is configured. Choose whether this repo should use',
    );
    console.log('  the bundled offline model or hosted embeddings.');
    console.log('');

    const defaultIndex = existingBackend
      ? existingBackend === 'local'
        ? 0
        : 1
      : configureDefault
        ? 0
        : 1;
    const selected = await selectMenu(
      [
        { label: 'Local — bundled, offline (recommended)', value: 'local' },
        { label: 'Hosted — use LAT_LLM_KEY', value: 'remote' },
      ],
      'Embedding backend',
      defaultIndex,
    );
    if (!selected) return;
    backend = selected as EmbeddingBackend;
    setRepoEmbedding(latDir, backend === 'local' ? 'local' : null);
    configuredNow = true;
  } else if (configureDefault && !workingHosted && !configuredBackend) {
    backend = 'local';
    setRepoEmbedding(latDir, 'local');
    configuredNow = true;

    console.log('');
    console.log(styleText('bold', 'Semantic search'));
    console.log('');
    console.log(
      '  lat.md includes semantic search (' +
        styleText('cyan', 'lat search') +
        ') that lets agents find',
    );
    console.log(
      '  relevant documentation by meaning, not just keywords. This repo is configured',
    );
    console.log(
      '  to use the bundled local model — fully offline, with no API key required.',
    );
  } else {
    backend = existingBackend ?? (key ? 'remote' : 'local');
  }

  if (configuredNow && backend === 'local' && !key) {
    console.log('');
    console.log(
      '  Power users can opt into hosted embeddings by setting ' +
        styleText('cyan', 'LAT_LLM_KEY') +
        ' and running',
    );
    console.log('  ' + styleText('cyan', 'lat reindex --remote') + '.');
  }

  await offerReindex(
    root,
    latDir,
    backend,
    remoteModel,
    storedModel,
    interactive,
  );
  return backend;
}

// ── Post-onboarding guidance ─────────────────────────────────────────

const NEXT_STEP_PROMPT =
  'Read through this codebase and set up lat.md/ to document its architecture, key design decisions, and domain concepts. Run `lat check` when done.';

function printNextSteps(selectedAgents: string[]): void {
  const hasClaudeCode = selectedAgents.includes('claude');
  const ideAgents = selectedAgents.filter((a) => a !== 'claude');

  const ideLabels: Record<string, string> = {
    cursor: 'Cursor',
    copilot: 'VS Code Copilot',
    pi: 'Pi',
    opencode: 'OpenCode',
    codex: 'Codex',
  };

  if (!hasClaudeCode && ideAgents.length === 0) return;

  console.log('');
  console.log(
    styleText('bold', 'Next step') +
      ' — have your agent document this codebase:',
  );

  if (hasClaudeCode) {
    console.log('');
    console.log('  ' + styleText('bold', 'Claude Code:'));
    console.log('    ' + styleText('cyan', `claude "${NEXT_STEP_PROMPT}"`));
  }

  if (ideAgents.length > 0) {
    const names = ideAgents.map((a) => ideLabels[a] || a).join(' / ');
    console.log('');
    console.log(
      '  ' + styleText('bold', `${names}`) + ' — paste into agent chat:',
    );
    console.log('    ' + styleText('cyan', NEXT_STEP_PROMPT));
  }
}

// ── Main init flow ───────────────────────────────────────────────────

export function readLogo(): string {
  return readFileSync(join(findTemplatesDir(), 'logo.txt'), 'utf-8');
}

export function ensureLatLocalConfigIgnored(latDir: string): void {
  const root = dirname(latDir);
  const path = projectWritePath(root, join(latDir, '.gitignore'));
  const entry = 'config.local.yaml';
  const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
  if (current.split(/\r?\n/).includes(entry)) return;
  const prefix = current && !current.endsWith('\n') ? `${current}\n` : current;
  writeProjectFile(root, path, `${prefix}${entry}\n`);
}

export type InitOptions = {
  experimental?: boolean;
  publishWorktreeDefaults?: boolean;
  fromWorktreeDefaults?: boolean;
  /** Comma-separated agent IDs, or `none`, answering the agent checklist. */
  agents?: string;
  /** Answers the command-style menu: `local`, `global`, or `npx`. */
  command?: string;
};

/**
 * Parses `--agents`: comma-separated agent IDs, or `none` for no agents.
 * Throws before init changes anything when an ID is unknown.
 */
export function parseAgentsOption(value: string): string[] {
  const ids = value
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (ids.length === 1 && ids[0] === 'none') return [];
  const known = agentChoices.map(({ value: id }) => id);
  const unknown = ids.filter((id) => !known.includes(id));
  if (ids.length === 0 || unknown.length > 0) {
    throw new Error(
      `--agents takes a comma-separated list of ${known.join(', ')}, or none` +
        (unknown.length > 0 ? `; unknown: ${unknown.join(', ')}` : '') +
        '. Nothing was changed.',
    );
  }
  return [...new Set(ids)];
}

/** Agent IDs for the coding agents `@vercel/detect-agent` recognizes. */
const DETECTED_AGENT_IDS: Partial<Record<string, string>> = {
  claude: 'claude',
  codex: 'codex',
  cursor: 'cursor',
  'cursor-cli': 'cursor',
  opencode: 'opencode',
};

/**
 * The agent ID for an agent name `@vercel/detect-agent` reports. It passes
 * `AI_AGENT` through as the name, and Claude Code sets that to a versioned
 * value such as `claude-code_2-1-325_agent`, so a known prefix also counts.
 */
export function agentIdForDetectedName(name: string): string | undefined {
  return (
    DETECTED_AGENT_IDS[name] ??
    /^(claude|codex|cursor|opencode)(?:[-_]|$)/.exec(name)?.[1]
  );
}

/** The agent ID of the coding agent running init, when it can be told. */
export async function detectedAgentId(): Promise<string | undefined> {
  const { determineAgent } = await import('@vercel/detect-agent');
  const result = await determineAgent();
  return result.isAgent ? agentIdForDetectedName(result.agent.name) : undefined;
}

export async function initCmd(
  targetDir?: string,
  options: InitOptions = {},
): Promise<void> {
  const root = resolve(targetDir ?? process.cwd());
  if (options.fromWorktreeDefaults) {
    if (
      options.experimental ||
      options.publishWorktreeDefaults ||
      options.agents !== undefined ||
      options.command !== undefined
    ) {
      throw new Error(
        '--from-worktree-defaults applies an existing setup. Run the other init options separately.',
      );
    }
    const { applyWorktreeDefaults } = await import('./worktree-setup.js');
    process.exitCode = await applyWorktreeDefaults(root);
    return;
  }
  // Check the answers given as options before init changes anything.
  const requestedAgents =
    options.agents === undefined
      ? undefined
      : parseAgentsOption(options.agents);
  if (options.command !== undefined && !isLatCommandStyle(options.command)) {
    throw new Error(
      '--command takes local, global, or npx. Nothing was changed.',
    );
  }
  const requestedCommand = options.command as LatCommandStyle | undefined;
  console.log(styleText('cyan', readLogo()));
  // Upfront version check — let the user upgrade before proceeding
  process.stdout.write(styleText('dim', 'Checking latest version...'));
  const latest = await fetchLatestVersion();
  const local = getLocalVersion();
  if (latest && latest !== local) {
    console.log(
      ' ' +
        styleText('yellow', 'update available:') +
        ' ' +
        local +
        ' → ' +
        styleText('green', latest) +
        ' — run ' +
        styleText('cyan', 'npm install -g lat.md') +
        ' to update.',
    );
    console.log('');
  } else {
    console.log(' ' + styleText('green', `latest version is used (${local})`));
  }

  const latDir = join(root, 'lat.md');
  projectWritePath(root, latDir);
  const storedInitVersion = readInitVersion(latDir);

  const interactive = process.stdin.isTTY ?? false;
  if (options.experimental && !interactive) {
    throw new Error(
      'lat init --experimental requires an interactive terminal to choose experiments. Existing choices were not changed.',
    );
  }
  const previousExperiments = readExperiments(root);
  const experiments = { ...previousExperiments };

  // Readline is created AFTER the selectMenu loop below.
  // selectMenu puts stdin into raw mode with its own 'data' listener;
  // if readline is already attached it receives those raw keypresses,
  // corrupting its internal state and causing rl.question() to hang/exit.
  let rl: ReturnType<typeof createInterface> | null = null;

  // Without a terminal nobody can confirm replacing a generated file the
  // user edited, so the edit stays.
  const ask = async (message: string): Promise<boolean> => {
    if (!rl) return false;
    return confirm(rl, message);
  };

  try {
    // Step 1: lat.md/ directory
    if (existsSync(latDir)) {
      console.log(styleText('green', 'lat.md/') + ' already exists');
    } else {
      // No rl yet — selectMenu hasn't run, so use a one-off confirm
      if (interactive) {
        const tmpRl = createInterface({
          input: process.stdin,
          output: process.stdout,
        });
        try {
          if (!(await confirm(tmpRl, 'Create lat.md/ directory?'))) {
            console.log('Aborted.');
            return;
          }
        } finally {
          tmpRl.close();
        }
      }
      const templateDir = join(findTemplatesDir(), 'init');
      mkdirSync(latDir, { recursive: true });
      cpSync(templateDir, latDir, { recursive: true });
      console.log(styleText('green', 'Created lat.md/'));
    }

    ensureLatLocalConfigIgnored(latDir);
    ensureGitignored(root, '.lat-build');

    const preferences = readInitPreferences(latDir);
    // Step 2: Configure fresh/outdated setups, ask interactive users about an
    // available key, and offer to rebuild an index whose backend differs. This
    // happens before agent selection so "no agents" still completes it.
    const embedding = await setupEmbeddingsForInit(
      root,
      latDir,
      interactive,
      storedInitVersion === null || storedInitVersion < INIT_VERSION,
      preferences.embedding,
    );

    if (options.experimental) {
      console.log('');
      for (const experiment of EXPERIMENTS) {
        console.log(`${experiment.label}: ${experiment.description}`);
      }
      const selected = await checklistMenu(
        EXPERIMENTS.map(({ id, label }) => ({ value: id, label })),
        'Which experiments would you like to enable?',
        EXPERIMENTS.filter(({ id }) => experiments[id]).map(({ id }) => id),
      );
      for (const { id } of EXPERIMENTS) experiments[id] = selected.includes(id);
    }

    // The experiment needs a commit to hook into. Without Git, noninteractive
    // runs keep going and fall back to agent completion hooks.
    let workflow: Workflow = experiments['commit-hooks'] ? 'commit' : 'stable';
    if (workflow === 'commit' && !isGitWorktree(root)) {
      workflow = 'completion';
      const code = (text: string) => styleText('cyan', '`' + text + '`');
      console.log('');
      console.log(
        styleText('yellow', 'Warning:') +
          ' this directory is not inside a Git repository.',
      );
      console.log(
        `lat works best in projects that use Git, where ${code('lat check')} is enforced as a`,
      );
      console.log(
        `pre-commit hook. Consider running ${code('git init')} first and then ${code('lat init')} again.`,
      );
      if (interactive) {
        const tmpRl = createInterface({
          input: process.stdin,
          output: process.stdout,
        });
        try {
          if (!(await confirm(tmpRl, 'Continue without Git?'))) {
            console.log('Aborted.');
            return;
          }
          if (
            !(await confirm(
              tmpRl,
              'Enforce `lat check` through coding agent hooks instead (it runs whenever an agent finishes)?',
            ))
          ) {
            workflow = 'manual';
            console.log(
              styleText(
                'dim',
                'Validation will not be enforced; run `lat check` yourself.',
              ),
            );
          }
        } finally {
          tmpRl.close();
        }
      }
    }

    // Step 3: Which coding agents do you use? (interactive select menu)
    console.log('');

    let selectedAgents: string[];
    if (requestedAgents) {
      selectedAgents = requestedAgents;
      const labels = agentChoices
        .filter(({ value }) => selectedAgents.includes(value))
        .map(({ label }) => label);
      console.log(
        'Agents from --agents: ' +
          (labels.length > 0 ? labels.join(', ') : styleText('dim', 'none')),
      );
    } else {
      selectedAgents = await checklistMenu(
        agentChoices,
        'Which coding agents do you use?',
        preferences.agents ?? [],
      );
    }

    const anySelected = selectedAgents.length > 0;

    // Step 4: How should agents run lat?
    let commandStyle: LatCommandStyle =
      requestedCommand ?? preferences.command ?? 'local';
    if (anySelected && interactive && !requestedCommand) {
      console.log('');
      const localBin = resolveLatBin();
      const styleOptions: SelectOption[] = [
        { label: 'lat', value: 'global' },
        { label: localBin, value: 'local' },
        { label: 'npx lat.md@latest', value: 'npx' },
      ];
      const styleChoice = await selectMenu(
        styleOptions,
        'How should agents run lat?',
        preferences.command
          ? styleOptions.findIndex(({ value }) => value === preferences.command)
          : 0,
      );
      if (!styleChoice) {
        console.log('Aborted.');
        return;
      }
      commandStyle = styleChoice as LatCommandStyle;
    }

    // Now that selectMenu is done, it's safe to create the readline interface.
    // selectMenu has restored stdin to its original state (paused, non-raw).
    if (interactive) {
      rl = createInterface({
        input: process.stdin,
        output: process.stdout,
      });
    }

    if (options.experimental) {
      writeExperiments(root, experiments);
    }
    const commitHooks = isExperimentEnabled('commit-hooks', root);
    const workflowChanged =
      Boolean(previousExperiments['commit-hooks']) !== commitHooks;
    if (workflow === 'commit') {
      console.log(
        'Experimental commit hooks enabled: validation runs on staged agent commits instead of at the end of each turn.',
      );
    } else if (workflowChanged) {
      console.log(
        'Commit-hook experiment disabled: restoring end-of-turn validation.',
      );
    }

    const fileHashes: Record<string, string> = {};
    if (commitHooks || workflowChanged) {
      await refreshUnselectedAgentIntegrations(
        root,
        latDir,
        selectedAgents,
        fileHashes,
        { ask, style: commandStyle, workflow },
      );
    }

    if (workflow === 'commit') {
      const gitHook = installGitHook(root, resolveLatInvocation());
      console.log(`\nGit pre-commit: ${gitHook.status}. ${gitHook.detail}`);
    }

    await setupAgentIntegrations(root, latDir, selectedAgents, fileHashes, {
      ask,
      style: commandStyle,
      workflow,
    });

    // Stamp the version even when setup completed without selecting an agent.
    writeInitMeta(
      latDir,
      fileHashes,
      workflow === 'stable' ? undefined : workflow,
    );
    if (interactive) {
      writeInitPreferences(latDir, {
        agents: selectedAgents,
        command: anySelected ? commandStyle : undefined,
      });
    }

    const checkout = findCheckout(root);
    if (!checkout && options.publishWorktreeDefaults) {
      throw new Error('--publish-worktree-defaults requires a Git worktree.');
    }
    if (checkout) {
      try {
        await registerWorktreeSetup(
          checkout,
          root,
          {
            agents: interactive ? selectedAgents : (preferences.agents ?? []),
            command: commandStyle,
            experiments: readExperiments(root),
            embedding: embedding ?? preferences.embedding ?? 'local',
          },
          options.publishWorktreeDefaults ?? false,
        );
      } catch (error) {
        if (options.publishWorktreeDefaults) throw error;
        console.error(
          `Warning: could not register Lat worktree setup. Run lat init to retry. ${(error as Error).message}`,
        );
      }
    }

    if (!anySelected) {
      console.log('');
      if (!interactive && !requestedAgents) {
        const detected = await detectedAgentId();
        const label = agentChoices.find(
          ({ value }) => value === detected,
        )?.label;
        console.log(
          styleText(
            'dim',
            'No terminal to choose coding agents, so none were set up. Run',
          ) +
            ` lat init --agents ${detected ?? '<ids>'} ` +
            styleText(
              'dim',
              label
                ? `to set up ${label}.`
                : `with any of ${agentChoices.map(({ value }) => value).join(', ')}.`,
            ),
        );
        return;
      }
      console.log(
        styleText('dim', 'No agents selected. You can re-run') +
          ' lat init ' +
          styleText('dim', 'later.'),
      );
      return;
    }

    console.log('');
    console.log(
      styleText('green', 'Done!') +
        ' Run ' +
        styleText('cyan', 'lat check') +
        (root === process.cwd() ? '' : ` from ${root}`) +
        ' to validate your setup.',
    );

    // Suggest ripgrep if not available
    const { hasRipgrep } = await import('@lat.md/core/code-refs');
    if (!(await hasRipgrep())) {
      console.log('');
      console.log(
        styleText('yellow', 'Tip:') +
          ' Install ' +
          styleText('cyan', 'ripgrep') +
          ' (rg) for faster code scanning.' +
          ' See ' +
          styleText(
            'underline',
            'https://github.com/BurntSushi/ripgrep#installation',
          ),
      );
    }

    // Post-onboarding: suggest having the agent document the codebase
    printNextSteps(selectedAgents);
  } finally {
    rl?.close();
  }
}
