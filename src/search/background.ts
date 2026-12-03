import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { acquireSearchLock, SearchBusyError } from './lock.js';

/** Claim file for a detached index build; any successful index write removes it. */
export const BACKGROUND_INDEX_MARKER = 'search-background.pending';

/** A claim younger than this suppresses new builds, including after a failed one. */
export const BACKGROUND_INDEX_COOLDOWN_MS = 10 * 60_000;

export type BackgroundIndexLauncher = (projectRoot: string) => void;

/** Re-run this CLI as a detached `lat search` with no query, which builds or updates the index. */
const launchDetachedIndex: BackgroundIndexLauncher = (projectRoot) => {
  const entry = process.argv[1];
  if (!entry) return;
  const child = spawn(
    process.execPath,
    [...process.execArgv, entry, '--dir', projectRoot, 'search'],
    {
      cwd: projectRoot,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    },
  );
  child.on('error', () => {});
  child.unref();
};

/** Remove a background claim after an index write finished. */
export function clearBackgroundIndexClaim(cacheDir: string): void {
  rmSync(join(cacheDir, BACKGROUND_INDEX_MARKER), { force: true });
}

/** Claim the next background build unless a writer is active or a recent claim exists. */
async function claimBackgroundIndex(
  cacheDir: string,
  now: number,
): Promise<boolean> {
  mkdirSync(cacheDir, { recursive: true });
  try {
    // A held writer lock means a build or update is already running.
    const release = await acquireSearchLock(cacheDir, 0);
    await release();
  } catch (error) {
    if (error instanceof SearchBusyError) return false;
    throw error;
  }
  const marker = join(cacheDir, BACKGROUND_INDEX_MARKER);
  try {
    writeFileSync(marker, String(now), { flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (now - statSync(marker).mtimeMs < BACKGROUND_INDEX_COOLDOWN_MS)
    return false;
  writeFileSync(marker, String(now));
  return true;
}

/**
 * Start one detached index build for a vault without blocking the caller.
 * Returns whether a build was launched. Failures are left to the cooldown.
 */
export async function startBackgroundIndex(
  latDir: string,
  options: {
    cacheDir?: string;
    launch?: BackgroundIndexLauncher;
    now?: number;
  } = {},
): Promise<boolean> {
  const cacheDir = options.cacheDir ?? join(latDir, '.cache');
  if (!(await claimBackgroundIndex(cacheDir, options.now ?? Date.now())))
    return false;
  (options.launch ?? launchDetachedIndex)(dirname(latDir));
  return true;
}
