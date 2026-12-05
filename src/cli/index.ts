#!/usr/bin/env node
import { Command, InvalidArgumentError, Option } from 'commander';
import { createCli, handleResult, packageVersion } from '@lat.md/core/cli';
import { resolveContext } from '@lat.md/core/cli/context';
import {
  DEFAULT_SEARCH_LIMIT,
  DEFAULT_MIN_SIMILARITY,
} from '../search/search.js';
function parsePort(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new InvalidArgumentError('port must be an integer from 1 to 65535');
  }
  const port = Number(value);
  if (port < 1 || port > 65_535) {
    throw new InvalidArgumentError('port must be an integer from 1 to 65535');
  }
  return port;
}

type UiRunOptions = {
  git: boolean;
  gitDiff?: string;
  host?: string;
  logoText?: string;
  port?: number;
};

type UiServerBuildTarget = 'node' | 'vercel';

function parseUiServerBuildTarget(value: string): UiServerBuildTarget {
  if (value !== 'node' && value !== 'vercel') {
    throw new InvalidArgumentError('target must be node or vercel');
  }
  return value;
}

function configureUiRun(command: Command): Command {
  return command
    .option('--logo-text <text>', 'top-left logo text')
    .option('--no-git', 'disable Git working-tree integration')
    .option(
      '--git-diff <ref>',
      'show Git changes since the merge base of <ref> and HEAD instead of only uncommitted edits',
    )
    .option('--host <address>', 'server listen address (default: 127.0.0.1)')
    .option(
      '--port <number>',
      'server port (default: 4242; explicit ports are strict)',
      parsePort,
    );
}

function parseSimilarityThreshold(value: string): number {
  const threshold = Number(value);
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new InvalidArgumentError(
      'min-similarity must be a number from 0 to 1',
    );
  }
  return threshold;
}

const { program, args } = createCli({
  name: 'lat',
  search: true,
  version: packageVersion(import.meta.url),
});
async function runUi(opts: UiRunOptions): Promise<void> {
  const ctx = resolveContext(program.opts());
  const parent = ui.opts<UiRunOptions>();
  const git = opts.git && parent.git;
  const gitBase = opts.gitDiff ?? parent.gitDiff;
  if (gitBase !== undefined && !git) {
    handleResult({
      isError: true,
      output: '--git-diff cannot be combined with --no-git',
    });
    return;
  }
  const { uiCommand } = await import('./ui.js');
  handleResult(
    await uiCommand(ctx, {
      git,
      gitBase,
      host: opts.host ?? parent.host,
      logoText: opts.logoText ?? parent.logoText,
      port: opts.port ?? parent.port,
    }),
  );
}

const ui = configureUiRun(
  program.command('ui').description('Run or build the Lat UI'),
).action(runUi);

configureUiRun(
  ui.command('run').description('Run the local Lat UI server'),
).action(async (opts: UiRunOptions) => {
  await runUi(opts);
});

const uiBuild = ui.command('build').description('Build a deployable Lat UI');

uiBuild
  .command('static')
  .description('Build a fully static, read-only Lat UI')
  .argument(
    '[output]',
    'output directory relative to the project (default: .lat-build/static)',
    '.lat-build/static',
  )
  .option('--base <path>', 'deployment base path', '/')
  .option('--force', 'replace an existing output path')
  .option('--logo-text <text>', 'top-left logo text')
  .option(
    '--git-diff <ref>',
    'render Git changes since the merge base of <ref> and HEAD (use HEAD for uncommitted edits only)',
  )
  .action(
    async (
      output: string,
      opts: {
        base: string;
        force?: boolean;
        gitDiff?: string;
        logoText?: string;
      },
    ) => {
      const ctx = resolveContext(program.opts());
      const { uiBuildCommand } = await import('./ui-build.js');
      handleResult(
        await uiBuildCommand(ctx, output, {
          basePath: opts.base,
          force: opts.force,
          gitBase: opts.gitDiff ?? ui.opts<UiRunOptions>().gitDiff,
          logoText:
            opts.logoText ?? (ui.opts() as { logoText?: string }).logoText,
        }),
      );
    },
  );

uiBuild
  .command('server')
  .description('Build a static Lat UI with a portable search server')
  .argument(
    '[output]',
    'output directory (default: .lat-build/server for node, .vercel/output for vercel)',
  )
  .option('--base <path>', 'deployment base path', '/')
  .option('--force', 'replace an existing output path')
  .option('--logo-text <text>', 'top-left logo text')
  .option(
    '--git-diff <ref>',
    'render Git changes since the merge base of <ref> and HEAD (use HEAD for uncommitted edits only)',
  )
  .option(
    '--target <target>',
    'deployment target: node or vercel',
    parseUiServerBuildTarget,
    'node',
  )
  .action(
    async (
      output: string | undefined,
      opts: {
        base: string;
        force?: boolean;
        gitDiff?: string;
        logoText?: string;
        target: UiServerBuildTarget;
      },
    ) => {
      const ctx = resolveContext(program.opts());
      const { uiBuildServerCommand } = await import('./ui-build-server.js');
      handleResult(
        await uiBuildServerCommand(ctx, output, {
          basePath: opts.base,
          force: opts.force,
          gitBase: opts.gitDiff ?? ui.opts<UiRunOptions>().gitDiff,
          logoText:
            opts.logoText ?? (ui.opts() as { logoText?: string }).logoText,
          target: opts.target,
        }),
      );
    },
  );

program
  .command('search')
  .description('Hybrid search across lat.md sections')
  .argument('[query]', 'search query in plain English')
  .option(
    '--limit <n>',
    `max results (default: ${DEFAULT_SEARCH_LIMIT})`,
    String(DEFAULT_SEARCH_LIMIT),
  )
  .option(
    '--preview <variant>',
    'preview passage, intro, or both',
    (value: string) => {
      if (!['passage', 'intro', 'both'].includes(value))
        throw new InvalidArgumentError(
          'preview must be passage, intro, or both',
        );
      return value;
    },
    'passage',
  )
  .option('--debug', 'show retrieval scores and candidate diagnostics')
  .option(
    '--min-similarity <score>',
    `minimum cosine similarity score (default: ${DEFAULT_MIN_SIMILARITY})`,
    parseSimilarityThreshold,
  )
  .action(
    async (
      query: string | undefined,
      opts: {
        limit: string;
        debug?: boolean;
        minSimilarity?: number;
        preview?: 'passage' | 'intro' | 'both';
      },
    ) => {
      const ctx = resolveContext(program.opts());
      const { searchCommand, cliProgress } = await import('./search.js');
      const progress = cliProgress(ctx.styler);
      const result = await searchCommand(
        ctx,
        query,
        {
          limit: parseInt(opts.limit),
          debug: opts.debug,
          minSimilarity: opts.minSimilarity,
          preview: opts.preview,
        },
        progress,
      );
      handleResult(result);
    },
  );

program
  .command('reindex')
  .description('Rebuild the embedding index; switch backends if needed')
  .option('--local', 'use the local offline model (ignore LAT_LLM_KEY)')
  .option(
    '--remote',
    'use the hosted API from LAT_LLM_KEY (override a local pin)',
  )
  .option('--yes', 'assume yes to prompts (non-interactive)')
  .action(
    async (opts: { local?: boolean; remote?: boolean; yes?: boolean }) => {
      const ctx = resolveContext(program.opts());
      const { reindexCommand } = await import('./reindex.js');
      handleResult(await reindexCommand(ctx, opts));
    },
  );

program
  .command('gen')
  .description(
    'Generate a file to stdout (agents.md, claude.md, cursor-rules.md)',
  )
  .argument(
    '<target>',
    'file to generate: agents.md, claude.md, cursor-rules.md',
  )
  .action(async (target: string) => {
    const { genCmd } = await import('./gen.js');
    await genCmd(target, program.opts().dir);
  });

program
  .command('init')
  .description('Initialize a lat.md directory')
  .argument('[dir]', 'target directory (default: cwd)')
  .option('--experimental', 'choose experimental features for this project')
  .option(
    '--publish-worktree-defaults',
    'save this vault’s setup for future worktrees',
  )
  .option(
    '--from-worktree-defaults',
    'apply saved setup to an existing linked worktree',
  )
  .option(
    '--agents <ids>',
    'set up these coding agents without the checklist: comma-separated IDs (claude, codex, cursor, copilot, opencode, pi), or none',
  )
  .addOption(
    new Option(
      '--command <style>',
      'how agents run lat, without the menu',
    ).choices(['global', 'local', 'npx']),
  )
  .action(
    async (
      dir: string | undefined,
      options: import('./init.js').InitOptions,
    ) => {
      const { initCmd, parseAgentsOption } = await import('./init.js');
      if (options.agents !== undefined) {
        try {
          parseAgentsOption(options.agents);
        } catch (error) {
          program.error((error as Error).message);
        }
      }
      await initCmd(dir, options);
    },
  );

program
  .command('hook')
  .description('Handle Git and agent hooks')
  .argument('<hook>', 'git-pre-commit, git-post-checkout, or an agent name')
  .argument('[args...]', 'Git hook arguments or agent event')
  .action(async (agent: string, args: string[]) => {
    if (agent === 'git-post-checkout') {
      const { gitPostCheckout } = await import('./worktree-setup.js');
      await gitPostCheckout(args, program.opts().dir);
      return;
    }
    if (args.length > 1) program.error('Too many arguments for this hook.');
    const { hookCmd } = await import('./hook.js');
    await hookCmd(agent, args[0]);
  });

program
  .command('mcp')
  .description('Start the MCP server (stdio transport)')
  .action(async () => {
    const { startMcpServer } = await import('../mcp/server.js');
    await startMcpServer();
  });

await program.parseAsync(args, { from: 'user' });
