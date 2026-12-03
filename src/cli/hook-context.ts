import { join } from 'node:path';
import type { CmdContext } from '@lat.md/core/context';
import { resolveRef, type Section } from '@lat.md/core/lattice-model';
import {
  DEFAULT_PROMPT_CONTEXT_LIMITS,
  type PromptContextLimits,
} from './prompt-context-settings.js';
import {
  commandProjectAnalysis,
  commandProjectSession,
  type MarkdownProjectAnalysis,
} from '@lat.md/core/project-analysis';

// @lat: [[cli#hook#UserPromptSubmit#Prompt context budget]]

export {
  PROMPT_CONTEXT_MAX_BYTES,
  PROMPT_SECTION_BODY_MAX_BYTES,
  PROMPT_CONTEXT_MAX_LIST_ITEMS,
} from './prompt-context-settings.js';

const OVERVIEW_MAX_LENGTH = 200;

function bytes(text: string): number {
  return Buffer.byteLength(text, 'utf-8');
}

function isDescendant(id: string, ancestor: string): boolean {
  return id.toLowerCase().startsWith(ancestor.toLowerCase() + '#');
}

/**
 * Keep search rank but move sections whose descendants also matched behind
 * every more specific match, so leaves claim the context budget first.
 */
export function preferSpecificMatches(sections: Section[]): Section[] {
  const specific: Section[] = [];
  const broad: Section[] = [];
  for (const section of sections) {
    const hasMatchedDescendant = sections.some((other) =>
      isDescendant(other.id, section.id),
    );
    (hasMatchedDescendant ? broad : specific).push(section);
  }
  return [...specific, ...broad];
}

/** Longest prefix of `line` within `max` bytes, preferring a word boundary. */
function cutLine(line: string, max: number): string {
  let cut = '';
  let used = 0;
  for (const char of line) {
    const size = bytes(char);
    if (used + size > max) break;
    cut += char;
    used += size;
  }
  const space = cut.lastIndexOf(' ');
  return space > cut.length - 40 && space > 0 ? cut.slice(0, space) : cut;
}

/** Smallest remainder worth filling with part of a line that does not fit. */
const MIN_PARTIAL_LINE_BYTES = 80;

/** Cut text to at most `max` bytes, keeping whole lines and then part of the next one. */
function truncateBytes(text: string, max: number): string {
  if (bytes(text) <= max) return text;
  const kept: string[] = [];
  let used = 0;
  for (const line of text.split('\n')) {
    const size = bytes(line) + 1;
    if (used + size > max) {
      const remaining = max - used;
      if (remaining >= MIN_PARTIAL_LINE_BYTES || kept.length === 0) {
        kept.push(cutLine(line, remaining - 4) + ' ...');
      }
      break;
    }
    kept.push(line);
    used += size;
  }
  return kept.join('\n');
}

function overview(section: Section): string {
  const text = section.firstParagraph.replace(/\s+/g, ' ').trim();
  return text.length > OVERVIEW_MAX_LENGTH
    ? text.slice(0, OVERVIEW_MAX_LENGTH) + '...'
    : text;
}

function cappedList(
  title: string,
  items: string[],
  moreHint: string,
  maxItems: number,
): string[] {
  if (items.length === 0) return [];
  const shown = items.slice(0, maxItems);
  const lines = ['', `${title}:`, ...shown.map((item) => `* ${item}`)];
  const rest = items.length - shown.length;
  if (rest > 0) lines.push(`* ... and ${rest} more — ${moreHint}`);
  return lines;
}

type CodeRefIndex = Map<string, string[]>;

async function codeRefsBySection(
  ctx: CmdContext,
  project: MarkdownProjectAnalysis,
  wanted: ReadonlySet<string>,
): Promise<CodeRefIndex> {
  const index: CodeRefIndex = new Map();
  const { refs } = await commandProjectSession(ctx).codeRefs();
  const sectionIds = new Set(project.sectionIds);
  for (const ref of refs) {
    const { resolved } = resolveRef(
      ref.target,
      sectionIds,
      project.fileIndex,
      project.slugIndex,
    );
    const key = resolved.toLowerCase();
    if (!wanted.has(key)) continue;
    const list = index.get(key) ?? [];
    list.push(`${ref.file}:${ref.line}`);
    index.set(key, list);
  }
  return index;
}

/**
 * Render one matched section compactly: its own body up to the first child
 * heading, then capped lists of subsections, outgoing links, and backlinks.
 */
function formatPromptSection(
  ctx: CmdContext,
  project: MarkdownProjectAnalysis,
  section: Section,
  codeRefs: CodeRefIndex,
  limits: PromptContextLimits,
): string {
  const key = section.id.toLowerCase();
  const quotedId = JSON.stringify(section.id);
  const file = project.filesByAbsolutePath.get(
    join(ctx.projectRoot, section.filePath),
  );
  const ownBody = (file?.content ?? '')
    .split('\n')
    .slice(section.startLine - 1, section.endLine)
    .join('\n')
    .trimEnd();
  const body = truncateBytes(ownBody, limits.sectionMaxBytes);

  const parts: string[] = [
    `## [[${section.id}]] (${section.filePath}:${section.startLine}-${section.endLine})`,
    '',
    body
      .split('\n')
      .map((line) => (line ? `> ${line}` : '>'))
      .join('\n'),
  ];
  if (body.length < ownBody.length) {
    parts.push(
      `> ... (truncated; run \`lat section ${quotedId}\` for the rest)`,
    );
  }

  parts.push(
    ...cappedList(
      `Subsections (${section.children.length}; read one with \`lat section\`)`,
      section.children.map((child) => {
        const summary = overview(child);
        return summary ? `[[${child.id}]] — ${summary}` : `[[${child.id}]]`;
      }),
      `run \`lat section ${quotedId}\``,
      limits.maxListItems,
    ),
  );

  const outgoing = [
    ...new Set(
      (project.outgoingRefsBySection.get(key) ?? []).map((ref) => ref.target),
    ),
  ];
  parts.push(
    ...cappedList(
      'References',
      outgoing.map((target) => `[[${target}]]`),
      `run \`lat section ${quotedId}\``,
      limits.maxListItems,
    ),
  );

  const incoming: string[] = [];
  const seen = new Set<string>();
  for (const ref of project.incomingRefsBySection.get(key) ?? []) {
    const from = ref.fromSection.toLowerCase();
    if (from === key || seen.has(from)) continue;
    seen.add(from);
    incoming.push(
      `[[${project.sectionById.get(from)?.id ?? ref.fromSection}]]`,
    );
  }
  incoming.push(...(codeRefs.get(key) ?? []));
  parts.push(
    ...cappedList(
      'Referenced by',
      incoming,
      `run \`lat refs ${quotedId}\``,
      limits.maxListItems,
    ),
  );

  return parts.join('\n');
}

function omittedNote(sections: Section[]): string {
  if (sections.length === 0) return '';
  return [
    `${sections.length} more ${sections.length === 1 ? 'match was' : 'matches were'} omitted to keep this context small; run \`lat section <id>\` to read:`,
    ...sections.map((section) => `* [[${section.id}]]`),
  ].join('\n');
}

/**
 * Build the prompt hook's search context from ranked matches. Specific
 * sections come first; each section is rendered compactly; whole sections are
 * dropped (and named in a closing note) so the result never exceeds
 * `limits.maxBytes` (default {@link PROMPT_CONTEXT_MAX_BYTES}).
 */
export async function formatPromptSearchContext(
  ctx: CmdContext,
  matches: Section[],
  limits: PromptContextLimits = DEFAULT_PROMPT_CONTEXT_LIMITS,
): Promise<string | null> {
  if (matches.length === 0 || limits.maxBytes === 0) return null;
  const project = await commandProjectAnalysis(ctx);
  const ordered = preferSpecificMatches(matches);
  const codeRefs = await codeRefsBySection(
    ctx,
    project,
    new Set(ordered.map((section) => section.id.toLowerCase())),
  );

  const header = [
    `Search results for the user prompt (${matches.length} matches, most specific first):`,
    'Each match shows its own text, subsection overviews, and capped link lists. Run `lat section "<id>"` for full content and code snippets.',
  ].join('\n');
  const joinBlocks = (blocks: string[]) => blocks.filter(Boolean).join('\n\n');

  const included: string[] = [];
  const omitted: Section[] = [];
  for (const [index, section] of ordered.entries()) {
    const block = formatPromptSection(ctx, project, section, codeRefs, limits);
    // Reserve room for a note naming this and every later match, so the
    // final note can never push the context past the budget.
    const worstNote = omittedNote([...omitted, ...ordered.slice(index + 1)]);
    const candidate = joinBlocks([header, ...included, block, worstNote]);
    if (bytes(candidate) <= limits.maxBytes) {
      included.push(block);
    } else {
      omitted.push(section);
    }
  }

  const context = joinBlocks([header, ...included, omittedNote(omitted)]);
  // A budget too small for even the header and omission note injects nothing.
  return bytes(context) <= limits.maxBytes ? context : null;
}
