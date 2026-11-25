import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { projectWritePath, writeProjectFile } from '@lat.md/core/project-write';
import { acquireFileLock } from '../file-lock.js';

const BEGIN = '%% lat:members:begin %%';
const END = '%% lat:members:end %%';
const MEMBER_MARKERS = new RegExp(`^(${BEGIN}|${END})\r?$`, 'gm');

const LEGACY_WORKSPACE_INSTRUCTIONS = `${BEGIN}
# Lat workspace members

For each part of a task, find the nearest directory enclosing the affected files that contains \`lat.md/\`. Read that project's \`AGENTS.md\` if present and follow its Lat workflow for that part of the task.

From the Git root, select the owning member before searching or validating. For example, run \`lat --dir packages/api search "describe the task"\` and \`lat --dir packages/api check\` for work in \`packages/api/\`. For work spanning members, run the commands separately for each affected member. Follow the root vault's instructions for work it owns.
${END}`;

const WORKSPACE_GUIDANCE = `${BEGIN}
## Lat workspace members

For work on a listed member with its own \`lat.md/\`, read its \`AGENTS.md\` if present. From the Git root, run \`lat --dir <member> search "<task>"\` before editing and read the relevant results. Update the vault for meaningful changes and follow the member's Lat validation steps. If it gives none, run \`lat --dir <member> check\` before finishing. Apply this to each affected member vault you find, using the closest member for nested paths.

`;

function memberEntry(member: string): string {
  // Keep the path on one line and fence any literal backticks in it.
  const label =
    member.replace(/[\\\t\r\n]/g, (char) => JSON.stringify(char).slice(1, -1)) +
    '/';
  const backticks = (label.match(/`+/g) ?? []).map((run) => run.length);
  const fence = '`'.repeat(Math.max(0, ...backticks) + 1);
  const code = /^[ `]/.test(label) ? ` ${label} ` : label;
  return `- ${fence}${code}${fence}`;
}

function renderWorkspaceInstructions(entries: string[]): string {
  return WORKSPACE_GUIDANCE + entries.join('\n') + '\n' + END;
}

function updateWorkspaceInstructions(content: string, entry: string): string {
  const markers = [...content.matchAll(MEMBER_MARKERS)];
  if (!markers.length) {
    const newline = content.includes('\r\n') ? '\r\n' : '\n';
    if (content && !content.endsWith('\n')) content += newline;
    if (content && !content.endsWith(newline.repeat(2))) content += newline;
    return (
      content +
      renderWorkspaceInstructions([entry]).replaceAll('\n', newline) +
      newline
    );
  }

  const [begin, end] = markers;
  if (markers.length !== 2 || begin[1] !== BEGIN || end[1] !== END)
    return content;

  const endIndex = end.index + END.length;
  const original = content.slice(begin.index, endIndex);
  const block = original.replaceAll('\r\n', '\n');
  let entries: string[] = [];
  if (block !== LEGACY_WORKSPACE_INSTRUCTIONS) {
    if (!block.startsWith(WORKSPACE_GUIDANCE)) return content;
    entries = block
      .slice(WORKSPACE_GUIDANCE.length, -(END.length + 1))
      .split('\n');
    if (!entries.every((line) => /^- (`+)([^`].*\/ ?)\1$/.test(line)))
      return content;
    if (entries.includes(entry)) return content;
  }

  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const updated = renderWorkspaceInstructions([...entries, entry].sort());
  return (
    content.slice(0, begin.index) +
    updated.replaceAll('\n', newline) +
    content.slice(endIndex)
  );
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function gitPath(cwd: string, ...args: string[]): string {
  return resolve(cwd, git(cwd, 'rev-parse', ...args).replace(/\r?\n$/, ''));
}

export function findInitWorktree(
  projectRoot: string,
): { root: string; isMember: boolean } | null {
  try {
    const root = realpathSync.native(gitPath(projectRoot, '--show-toplevel'));
    const path = relative(root, realpathSync.native(projectRoot));
    if (isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`))
      return null;
    return { root, isMember: path !== '' };
  } catch {
    return null;
  }
}

export async function withWorktreeAgentsLock<T>(
  root: string,
  edit: () => T | Promise<T>,
  { allowReadOnlyGitDir = false } = {},
): Promise<T> {
  // A linked worktree has its own agent files and its own Git directory.
  const gitDir = realpathSync.native(gitPath(root, '--absolute-git-dir'));
  const release = await acquireFileLock(
    projectWritePath(gitDir, join(gitDir, 'lat-agents.lock')),
    'exclusive',
    performance.now() + 120_000,
    'Another lat init is updating Git-root agent files. Retry shortly.',
  ).catch((error: NodeJS.ErrnoException) => {
    // Member init needs the lock to edit the shared file. Ordinary root setup
    // can still write its own instructions when Git metadata is read-only.
    if (
      allowReadOnlyGitDir &&
      ['EACCES', 'EPERM', 'EROFS'].includes(error.code ?? '')
    )
      return undefined;
    throw error;
  });
  try {
    return await edit();
  } finally {
    await release?.();
  }
}

function localPath(root: string, path: string): string {
  if (projectWritePath(root, path) !== path)
    throw new Error(`Unsafe Lat setup path: ${path}`);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && !info.isFile()) throw new Error(`Unsafe Lat setup path: ${path}`);
  return path;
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

/** Merge untracked integration files under exact, repository-local excludes. */
export async function withLocalWorktreeConfig<T>(
  root: string,
  edit: (permit: (path: string) => boolean) => Promise<T>,
): Promise<T> {
  const common = realpathSync.native(gitPath(root, '--git-common-dir'));
  const release = await acquireFileLock(
    localPath(common, join(common, 'lat-worktrees.lock')),
    'exclusive',
    performance.now() + 30_000,
    'Another Lat process is updating worktree setup. Retry shortly.',
  );
  try {
    const ignoreCase =
      git(
        root,
        'config',
        '--type=bool',
        '--default=false',
        'core.ignoreCase',
      ).trim() === 'true';
    const key = (path: string) => (ignoreCase ? path.toLowerCase() : path);
    const tracked = new Set(git(root, 'ls-files', '-z').split('\0').map(key));
    return await edit((path) => {
      const rel = relative(root, localPath(root, path)).split(sep).join('/');
      const parts = rel.split('/');
      if (
        parts.some((_, index) =>
          tracked.has(key(parts.slice(0, index + 1).join('/'))),
        )
      )
        return false;
      if (isIgnored(root, rel)) return true;

      const exclude = localPath(
        common,
        gitPath(root, '--git-path', 'info/exclude'),
      );
      const original = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
      const prefix =
        original && !original.endsWith('\n') ? original + '\n' : original;
      const rule = '/' + rel.replace(/[\\*?\[\] ]/g, '\\$&');
      writeProjectFile(common, exclude, prefix + rule + '\n');
      if (isIgnored(root, rel)) return true;
      writeProjectFile(common, exclude, original);
      throw new Error(
        `Git ignore rules keep ${rel} visible. Adjust them before retrying.`,
      );
    });
  } finally {
    await release();
  }
}

/** Register a member while preserving existing instructions. */
export function writeWorkspaceInstructions(
  root: string,
  projectRoot: string,
): Promise<boolean> {
  const member = relative(root, realpathSync.native(projectRoot))
    .split(sep)
    .join('/');
  return withWorktreeAgentsLock(root, () => {
    const path = join(root, 'AGENTS.md');
    const target = projectWritePath(root, path);
    const content = existsSync(target) ? readFileSync(target, 'utf8') : '';
    const updated = updateWorkspaceInstructions(content, memberEntry(member));
    if (content === updated) return false;
    writeProjectFile(root, path, updated);
    return true;
  });
}
