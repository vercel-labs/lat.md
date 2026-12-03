import { LEXICAL_VERSION } from '../search/lexical.js';
import { hasIndex } from '../search/db.js';
import { embeddingFingerprint } from '../search/chunks.js';
import { writeIndex } from '../search/cache.js';
import { dirname, join } from 'node:path';
import type { CmdContext, CmdResult, Styler } from '@lat.md/core/context';
import {
  openDb,
  ensureMeta,
  getStoredModel,
  setStoredModel,
  ensureSectionsSchema,
  dropSections,
  closeDb,
} from '../search/db.js';
import { getLlmKey } from '@lat.md/core/config';
import {
  embedderForIndex,
  modelKey,
  ReindexRequiredError,
  EmbeddingAuthError,
  type Embedder,
} from '../search/embedder.js';
import {
  indexSections,
  projectFingerprint,
  IndexBudgetExceededError,
  type IndexStats,
} from '../search/index.js';
import { SearchBusyError } from '../search/lock.js';
import { searchSections, prepareSearchQuery } from '../search/search.js';
import type { SectionMatch } from '@lat.md/core/lattice-model';
import type { Section } from '@lat.md/core/lattice-model';
import {
  indexMetadata,
  sameIndexMetadata,
  resolveSearchMatches,
  searchIndexedSections,
} from '../search/query.js';
import {
  analyzeMarkdownProject,
  commandProjectAnalysis,
  type MarkdownProjectAnalysis,
} from '@lat.md/core/project-analysis';
import { formatResultList, formatNavHints } from '@lat.md/core/format';

export type SearchResult = {
  query: string;
  matches: SectionMatch[];
};

/** Bounds for callers that must not wait on a writer or embed a large change. */
export type IndexLimits = {
  /** Fail with `IndexBudgetExceededError` instead of embedding more passages. */
  maxEmbeddings?: number;
  /** Fail with `SearchBusyError` instead of waiting longer for another writer. */
  lockTimeoutMs?: number;
};

export type IndexProgress = {
  /** Called before indexing starts. `isEmpty` is true on first run. */
  beforeIndex?: (isEmpty: boolean) => void;
  /** Called after indexing completes with stats. */
  afterIndex?: (stats: IndexStats, isEmpty: boolean) => void;
};

async function withDb<T>(
  latDir: string,
  progress: IndexProgress | undefined,
  project: MarkdownProjectAnalysis,
  cacheDir: string | undefined,
  fn: (
    db: Awaited<ReturnType<typeof openDb>>,
    embedder: Embedder,
    project: MarkdownProjectAnalysis,
  ) => Promise<T>,
  prepare?: (embedder: Embedder) => Promise<void>,
  limits: IndexLimits = {},
): Promise<T> {
  for (
    let attempt = 0;
    hasIndex(cacheDir ?? join(latDir, '.cache'));
    attempt++
  ) {
    if (attempt >= 3)
      throw new Error('Search index keeps changing; retry shortly.');
    const metadataDb = openDb(latDir, cacheDir, true);
    let metadata: Map<string, string>;
    try {
      metadata = await indexMetadata(metadataDb);
    } finally {
      await closeDb(metadataDb);
    }
    const stored = metadata.get('embedding_model') ?? null;
    const embedder = await embedderForIndex(stored, latDir);
    if (metadata.get('fingerprint') !== embeddingFingerprint(embedder))
      throw new ReindexRequiredError(
        'Search chunking or embedding model changed; run lat reindex.',
      );
    if (
      !stored ||
      metadata.get('lexical_version') !== LEXICAL_VERSION ||
      metadata.get('project_hash') !== projectFingerprint(project)
    )
      break;
    await prepare?.(embedder);
    const db = openDb(latDir, cacheDir, true);
    try {
      if (!sameIndexMetadata(metadata, await indexMetadata(db))) continue;
      progress?.afterIndex?.(
        {
          added: 0,
          updated: 0,
          removed: 0,
          unchanged: project.sections.length,
        },
        false,
      );
      return await fn(db, embedder, project);
    } finally {
      await closeDb(db);
    }
  }
  return writeIndex(
    latDir,
    cacheDir,
    false,
    async (db, stored) => {
      const embedder = await embedderForIndex(stored, latDir);
      await ensureSectionsSchema(db, embedder.dimensions);
      const isEmpty =
        (await db.execute('SELECT COUNT(*) AS n FROM sections')).rows[0].n ===
        0;
      progress?.beforeIndex?.(isEmpty);
      const stats = await indexSections(
        latDir,
        db,
        embedder,
        undefined,
        project,
        { maxEmbeddings: limits.maxEmbeddings },
      );
      await setStoredModel(db, modelKey(embedder));
      progress?.afterIndex?.(stats, isEmpty);
      await prepare?.(embedder);
      return fn(db, embedder, project);
    },
    { lockTimeoutMs: limits.lockTimeoutMs },
  );
}

/**
 * Run a semantic search across lat.md sections.
 * Handles indexing (with optional progress callback). Returns matched sections.
 *
 * `opts.buildIndex: false` is read-only mode for callers that index separately
 * (the UI search service): search an existing index but never build or update
 * it. With nothing indexed yet, returns no matches without even loading the
 * embedder to embed the query. Prompt hooks use {@link runPromptSearch}.
 */
export async function runSearch(
  latDir: string,
  query: string,
  limit: number,
  progress?: IndexProgress,
  opts?: {
    buildIndex?: boolean;
    project?: MarkdownProjectAnalysis;
    sectionById?: ReadonlyMap<string, Section>;
    minSimilarity?: number;
    cacheDir?: string;
  },
): Promise<SearchResult> {
  if (opts?.buildIndex === false) {
    const sectionById =
      opts.sectionById ??
      opts.project?.sectionById ??
      (
        await analyzeMarkdownProject(latDir, dirname(latDir), {
          executor: 'auto',
        })
      ).sectionById;
    return searchIndexedSections(latDir, query, limit, sectionById, {
      cacheDir: opts.cacheDir,
      minSimilarity: opts.minSimilarity,
    });
  }

  const project =
    opts?.project ??
    (await analyzeMarkdownProject(latDir, dirname(latDir), {
      executor: 'auto',
    }));
  let vector: number[];
  return withDb(
    latDir,
    progress,
    project,
    opts?.cacheDir,
    async (db, embedder, analyzed) => {
      const results = await searchSections(
        db,
        query,
        embedder,
        limit,
        opts?.minSimilarity,
        vector,
      );
      return {
        query,
        matches: resolveSearchMatches(results, analyzed.sectionById),
      };
    },
    async (embedder) => {
      vector = await prepareSearchQuery(
        query,
        embedder,
        limit,
        opts?.minSimilarity,
      );
    },
  );
}

/**
 * How a prompt search left the index: `current` and `updated` searched a fresh
 * index; `deferred` (change over budget) and `busy` (another writer) searched
 * the previous index; `missing` searched nothing because no index exists yet.
 */
export type PromptIndexState =
  | 'current'
  | 'updated'
  | 'deferred'
  | 'busy'
  | 'missing';

/** Passages a prompt search may embed inline before deferring to a background update. */
export const PROMPT_INDEX_MAX_EMBEDDINGS = 32;

/**
 * Search for a prompt hook without ever blocking on a full build. An existing
 * index is first brought up to date incrementally, within `limits`; a change
 * over budget or a concurrent writer falls back to the published index. With no
 * index at all, returns no matches without loading an embedder. The caller
 * decides whether to start a background build from the returned state.
 */
export async function runPromptSearch(
  latDir: string,
  query: string,
  limit: number,
  opts: {
    project: MarkdownProjectAnalysis;
    cacheDir?: string;
    limits?: IndexLimits;
  },
): Promise<SearchResult & { index: PromptIndexState }> {
  if (!hasIndex(opts.cacheDir ?? join(latDir, '.cache')))
    return { query, matches: [], index: 'missing' };
  let index: PromptIndexState = 'current';
  const progress: IndexProgress = {
    afterIndex(stats) {
      if (stats.added + stats.updated + stats.removed > 0) index = 'updated';
    },
  };
  let vector: number[];
  try {
    const result = await withDb(
      latDir,
      progress,
      opts.project,
      opts.cacheDir,
      async (db, embedder, analyzed) => ({
        query,
        matches: resolveSearchMatches(
          await searchSections(db, query, embedder, limit, undefined, vector),
          analyzed.sectionById,
        ),
      }),
      async (embedder) => {
        vector = await prepareSearchQuery(query, embedder, limit);
      },
      {
        maxEmbeddings: PROMPT_INDEX_MAX_EMBEDDINGS,
        lockTimeoutMs: 0,
        ...opts.limits,
      },
    );
    return { ...result, index };
  } catch (error) {
    if (error instanceof IndexBudgetExceededError) index = 'deferred';
    else if (error instanceof SearchBusyError) index = 'busy';
    else throw error;
  }
  try {
    const stale = await searchIndexedSections(
      latDir,
      query,
      limit,
      opts.project.sectionById,
      { cacheDir: opts.cacheDir },
    );
    return { ...stale, index };
  } catch {
    // An outdated generation (e.g. old lexical tables) awaits the full update.
    return { query, matches: [], index };
  }
}

/**
 * Index-only mode (no query) — builds the index on first use. Rebuilding is
 * `lat reindex`, not a flag here.
 */
export async function runIndex(
  latDir: string,
  progress?: IndexProgress,
  analyzedProject?: MarkdownProjectAnalysis,
  options: { cacheDir?: string } = {},
): Promise<void> {
  const project =
    analyzedProject ??
    (await analyzeMarkdownProject(latDir, dirname(latDir), {
      executor: 'auto',
    }));
  await withDb(latDir, progress, project, options.cacheDir, async () => {});
}

export function cliProgress(s: Styler): IndexProgress {
  return {
    beforeIndex(isEmpty) {
      if (isEmpty) {
        process.stderr.write(s.dim('Building index...'));
      }
    },
    afterIndex(stats, isEmpty) {
      if (isEmpty) {
        process.stderr.write(
          s.dim(
            ` done (${stats.added} added, ${stats.updated} updated, ${stats.removed} removed)\n`,
          ),
        );
      } else if (stats.added + stats.updated + stats.removed > 0) {
        process.stderr.write(
          s.dim(
            `Index updated: ${stats.added} added, ${stats.updated} updated, ${stats.removed} removed\n`,
          ),
        );
      }
    },
  };
}

export async function searchCommand(
  ctx: CmdContext,
  query: string | undefined,
  opts: {
    limit: number;
    debug?: boolean;
    minSimilarity?: number;
    preview?: 'passage' | 'intro' | 'both';
  },
  progress?: IndexProgress,
): Promise<CmdResult> {
  const s = ctx.styler;
  try {
    if (!query) {
      await runIndex(ctx.latDir, progress, await commandProjectAnalysis(ctx));
      return { output: '' };
    }

    const project = await commandProjectAnalysis(ctx);
    const result = await runSearch(ctx.latDir, query, opts.limit, progress, {
      project,
      minSimilarity: opts.minSimilarity,
    });

    if (result.matches.length === 0) {
      return { output: 'No results found.' };
    }

    return {
      output:
        formatResultList(
          ctx,
          `Search results for "${query}":`,
          result.matches,
          { showScores: opts.debug, preview: opts.preview ?? 'passage' },
        ) + formatNavHints(ctx),
    };
  } catch (err) {
    // The stored index can't be served in the current environment — never
    // switch backends silently; direct the user to `lat reindex`.
    if (err instanceof ReindexRequiredError) {
      return { output: s.red(err.message), isError: true };
    }
    if (err instanceof EmbeddingAuthError) {
      return {
        output:
          s.red(`LAT_LLM_KEY was rejected by the provider (${err.status}).`) +
          ' Run ' +
          s.cyan('lat reindex') +
          ' to fix the key or switch to the local model.',
        isError: true,
      };
    }
    // Config/key resolution errors (e.g. empty LAT_LLM_KEY_FILE) or other
    // failures — surface the message rather than crashing.
    return { output: (err as Error).message, isError: true };
  }
}
