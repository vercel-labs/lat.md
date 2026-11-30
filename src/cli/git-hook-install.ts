import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { projectWritePath, writeProjectFile } from '@lat.md/core/project-write';
import type { AgentInvocation } from './agent-invocation.js';

export { isGitWorktree } from '@lat.md/core/init-version';

type GitHook = {
  event: string;
  configName: string;
  manualCommand: string;
  configuredDetail: string;
  unavailable: string;
  guard?: string;
  run: (command: string) => string;
  legacyIntegration: (top: string, hooksPath: string) => string | undefined;
};

const marker = (event: string) => `# lat git-${event} v1 sha256=`;
const digest = (text: string) =>
  createHash('sha256').update(text).digest('hex');
const quote = (text: string) => "'" + text.replace(/'/g, "'\\''") + "'";
const shellPath = (path: string) =>
  process.platform === 'win32' ? path.replace(/\\/g, '/') : path;

export function supportsConfiguredHooks(version: string): boolean {
  const match = /^git version (\d+)\.(\d+)(?:\.|\s|$)/.exec(version);
  return !!match && (+match[1] > 2 || (+match[1] === 2 && +match[2] >= 54));
}

export type GitHookInstallation = {
  status:
    | 'installed'
    | 'already configured'
    | 'integration required'
    | 'skipped';
  detail: string;
};

function hookScript(hook: GitHook, invocation: AgentInvocation): string {
  const { command, args } = invocation;
  const words = [command, ...args].map((arg) =>
    quote(process.platform === 'win32' ? arg.replace(/\\/g, '/') : arg),
  );
  // A removed Node/Lat installation must never strand a Git operation.
  const entry = args.at(-1);
  const body =
    `# Installed by lat init. Re-run lat init to update.\n` +
    (hook.guard ?? '') +
    `if ! command -v ${words[0]} >/dev/null 2>&1; then\n  echo '${hook.unavailable}' >&2\n  exit 0\nfi\n` +
    (entry
      ? `if [ ! -f ${words.at(-1)} ]; then\n  echo '${hook.unavailable}' >&2\n  exit 0\nfi\n`
      : '') +
    hook.run(words.join(' '));
  return `#!/bin/sh\n${marker(hook.event)}${digest(body)}\n${body}`;
}

function isUnmodifiedLatHook(event: string, content: string): boolean {
  const lines = content.split('\n');
  return (
    lines[0] === '#!/bin/sh' &&
    lines[1] === marker(event) + digest(lines.slice(2).join('\n'))
  );
}

const preCommit: GitHook = {
  event: 'pre-commit',
  configName: 'hook.lat-md',
  manualCommand: 'lat hook git-pre-commit',
  configuredDetail:
    'Repository config hook.lat-md (pre-commit). Runs before traditional hook scripts; workflows that stage files must run Lat again after staging.',
  unavailable: 'Lat hook unavailable; run lat init to repair it.',
  run: (command) => `exec ${command} hook git-pre-commit\n`,
  legacyIntegration: preCommitIntegration,
};

const postCheckout: GitHook = {
  event: 'post-checkout',
  configName: 'hook.lat-md-worktree',
  manualCommand: 'lat hook git-post-checkout "$@"',
  configuredDetail: 'Repository config hook.lat-md-worktree (post-checkout).',
  unavailable:
    'Lat hook unavailable; run lat init where defaults were published to repair the hook, then run lat init --from-worktree-defaults here.',
  guard: `case "$1:$3" in\n  ${'0'.repeat(40)}:1|${'0'.repeat(64)}:1) ;;\n  *) exit 0 ;;\nesac\n`,
  run: (command) =>
    `${command} hook git-post-checkout "$@" || echo 'Lat worktree setup failed; run lat init --from-worktree-defaults to retry.' >&2\nexit 0\n`,
  legacyIntegration: (_top, hooksPath) =>
    hooksPath
      ? `core.hooksPath=${hooksPath} preserved. Add \`${postCheckout.manualCommand}\` to your post-checkout workflow.`
      : undefined,
};

/** Preserve custom hooks and configuration on both installation paths. */
export function installGitHook(
  root: string,
  invocation: AgentInvocation,
): GitHookInstallation {
  return installHook(preCommit, root, invocation);
}

export function installWorktreeHook(
  root: string,
  invocation: AgentInvocation,
): GitHookInstallation {
  return installHook(postCheckout, root, invocation);
}

function installHook(
  hook: GitHook,
  root: string,
  invocation: AgentInvocation,
): GitHookInstallation {
  const git = (args: string[]) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  let top: string;
  try {
    top = git(['rev-parse', '--show-toplevel']);
  } catch {
    return {
      status: 'skipped',
      detail: 'No Git worktree. Use lat check manually.',
    };
  }
  // Linked worktrees share hooks/config; the launcher resolves the active tree.
  // Native resolution also canonicalizes casing and Windows short-name aliases.
  // The JS implementation preserves those spellings, breaking command equality.
  const common = realpathSync.native(
    resolve(root, git(['rev-parse', '--git-common-dir'])),
  );
  let configuredHooks = false;
  try {
    configuredHooks = supportsConfiguredHooks(git(['--version']));
  } catch {}
  if (configuredHooks)
    return installConfiguredHook(hook, common, invocation, git);
  let hooksPath = '';
  try {
    hooksPath = git(['config', '--get', 'core.hooksPath']);
  } catch {}
  const detail = hook.legacyIntegration(top, hooksPath);
  if (detail) return { status: 'integration required', detail };
  const path = join(common, 'hooks', hook.event);
  return installLauncher(hook, common, path, hookScript(hook, invocation));
}

function preCommitIntegration(
  top: string,
  hooksPath: string,
): string | undefined {
  const command = preCommit.manualCommand;
  const manager = existsSync(join(top, '.pre-commit-config.yaml'))
    ? 'pre-commit'
    : existsSync(join(top, '.husky'))
      ? 'Husky'
      : [
            'lefthook.yml',
            'lefthook.yaml',
            '.lefthook.yml',
            '.lefthook.yaml',
          ].some((path) => existsSync(join(top, path)))
        ? 'Lefthook'
        : undefined;
  if (hooksPath || manager) {
    const instruction =
      manager === 'Husky'
        ? `Add \`${command}\` after existing commands in .husky/pre-commit (preserving their failure status).`
        : manager === 'pre-commit'
          ? `Add a repo: local hook to .pre-commit-config.yaml with entry: ${command}, language: system, pass_filenames: false, always_run: true, stages: [pre-commit].`
          : manager === 'Lefthook'
            ? `Add a pre-commit command with run: ${command} to your Lefthook configuration, after any staging commands.`
            : `Add \`${command}\` to the existing pre-commit workflow.`;
    return `${manager ?? `core.hooksPath=${hooksPath}`} preserved. ${instruction} Lat has not installed a Git hook.`;
  }
}

function installConfiguredHook(
  hook: GitHook,
  common: string,
  invocation: AgentInvocation,
  git: (args: string[]) => string,
): GitHookInstallation {
  const { event, configName, manualCommand } = hook;
  const path = join(common, 'hooks', `lat-${event}`);
  const command = `sh ${quote(shellPath(path))}`;
  let config = '';
  try {
    config = git([
      'config',
      '--null',
      '--show-scope',
      '--get-regexp',
      `^${configName.replace('.', '\\.')}\\.`,
    ]);
  } catch (error) {
    // Exit 1 means no matching keys. Other errors must not be mistaken for absence.
    if ((error as { status?: number }).status !== 1) throw error;
  }
  const entries = config ? config.split('\0').slice(0, -1) : [];
  const expected = new Set([
    `${configName}.command\n${command}`,
    `${configName}.event\n${event}`,
  ]);
  for (let i = 0; i < entries.length; i += 2) {
    if (entries[i] !== 'local' || !expected.delete(entries[i + 1])) {
      return {
        status: 'integration required',
        detail: `Existing ${configName} configuration preserved (including overrides or disabled hooks). Integrate \`${manualCommand}\` into your existing workflow.`,
      };
    }
  }
  // Do not claim somebody else's partial configuration with just an event.
  if (entries.length && expected.has(`${configName}.command\n${command}`)) {
    return {
      status: 'integration required',
      detail: `Existing ${configName} configuration preserved. Add \`${manualCommand}\` to its workflow.`,
    };
  }
  const legacy = join(common, 'hooks', event);
  let migrate = false;
  try {
    const info = lstatSync(legacy);
    if (info.isFile() && !info.isSymbolicLink()) {
      const content = readFileSync(projectWritePath(common, legacy), 'utf8');
      migrate = isUnmodifiedLatHook(event, content);
      if (!migrate && content.includes(marker(event))) {
        return {
          status: 'integration required',
          detail: `Edited Lat hook ${legacy} preserved. Integrate \`${manualCommand}\` manually to avoid running it twice.`,
        };
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const launcher = installLauncher(
    hook,
    common,
    path,
    hookScript(hook, invocation),
  );
  if (launcher.status === 'integration required') return launcher;
  const configured = entries.length === 4;
  if (!configured) {
    git([
      'config',
      '--local',
      '--replace-all',
      `${configName}.command`,
      command,
    ]);
    git(['config', '--local', '--replace-all', `${configName}.event`, event]);
  }
  // Only remove the old owned launcher once the replacement is configured.
  if (migrate) unlinkSync(projectWritePath(common, legacy));
  return {
    status: configured && !migrate ? launcher.status : 'installed',
    detail: hook.configuredDetail,
  };
}

function installLauncher(
  hook: GitHook,
  common: string,
  path: string,
  content: string,
): GitHookInstallation {
  try {
    const info = lstatSync(path);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      !isUnmodifiedLatHook(
        hook.event,
        readFileSync(projectWritePath(common, path), 'utf8'),
      )
    ) {
      return {
        status: 'integration required',
        detail: `Existing ${path} preserved. Add \`${hook.manualCommand}\` to its workflow; preserve existing exit codes. Lat has not installed a Git hook.`,
      };
    }
    // Windows does not expose Unix executable bits; Git runs the shell hook there.
    const executable =
      process.platform === 'win32' || (info.mode & 0o111) !== 0;
    if (readFileSync(path, 'utf8') === content && executable) {
      return { status: 'already configured', detail: path };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  writeProjectFile(common, path, content);
  chmodSync(projectWritePath(common, path), 0o755);
  return { status: 'installed', detail: path };
}
