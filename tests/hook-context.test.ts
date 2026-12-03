import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plainStyler, type CmdContext } from '@lat.md/core/context';
import { commandProjectAnalysis } from '@lat.md/core/project-analysis';
import {
  formatPromptSearchContext,
  PROMPT_CONTEXT_MAX_BYTES,
  PROMPT_CONTEXT_MAX_LIST_ITEMS,
} from '../src/cli/hook-context.js';
import {
  DEFAULT_PROMPT_CONTEXT_LIMITS,
  readPromptContextSettings,
} from '../src/cli/prompt-context-settings.js';
import { rmDirBestEffort } from './util.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmDirBestEffort(dir);
});

const filler = (label: string, sentences: number) =>
  Array.from(
    { length: sentences },
    (_, i) => `${label} detail sentence ${i} explains pooling behavior.`,
  ).join(' ');

/**
 * A vault shaped like the reported problem: `plan#Pooling` is a broad parent
 * with many long children, every child is linked from elsewhere and tested
 * by code, and `notes` links to the parent many times.
 */
function makeProject(children = 30, backlinks = 12): CmdContext {
  const root = mkdtempSync(join(tmpdir(), 'lat-hook-context-'));
  dirs.push(root);
  const latDir = join(root, 'lat.md');
  mkdirSync(latDir);
  mkdirSync(join(root, 'tests'));

  const plan = [
    '# Pooling',
    '',
    'Pooling overview paragraph that introduces connection reuse.',
    '',
    'PARENT-OWN-BODY marker paragraph.',
    '',
  ];
  const tests: string[] = [];
  for (let i = 0; i < children; i++) {
    plan.push(
      `## Child ${i}`,
      '',
      `Child ${i} overview sentence for the pool.`,
      '',
      `CHILD-${i}-BODY ${filler(`child ${i}`, 30)}`,
      '',
    );
    tests.push(
      // Assembled so this repository's own code-reference scan skips it.
      `// ${'@'}lat: [[plan#Pooling#Child ${i}]]`,
      `it('child ${i}', () => {});`,
    );
  }
  writeFileSync(join(latDir, 'plan.md'), plan.join('\n'));
  writeFileSync(join(root, 'tests', 'plan.test.ts'), tests.join('\n') + '\n');

  const notes = ['# Notes', '', 'Notes that link to the pooling plan.', ''];
  for (let i = 0; i < backlinks; i++) {
    notes.push(
      `## Note ${i}`,
      '',
      `Note ${i} relies on [[plan#Pooling]] and [[plan#Pooling#Child 0]].`,
      '',
    );
  }
  writeFileSync(join(latDir, 'notes.md'), notes.join('\n'));

  return { latDir, projectRoot: root, styler: plainStyler, mode: 'cli' };
}

async function sections(ctx: CmdContext, ids: string[]) {
  const project = await commandProjectAnalysis(ctx);
  return ids.map((id) => {
    const section = project.sectionById.get(id.toLowerCase());
    if (!section) throw new Error(`missing ${id}`);
    return section;
  });
}

describe('prompt hook search context', () => {
  // @lat: [[tests/hook#Prompt context prefers specific sections]]
  it('ranks matched descendants ahead of their parent', async () => {
    const ctx = makeProject(3, 1);
    const context = await formatPromptSearchContext(
      ctx,
      await sections(ctx, [
        'lat.md/plan#Pooling',
        'lat.md/plan#Pooling#Child 1',
      ]),
    );
    expect(context).not.toBeNull();
    const child = context!.indexOf('## [[lat.md/plan#Pooling#Child 1]]');
    const parent = context!.indexOf('## [[lat.md/plan#Pooling]]');
    expect(child).toBeGreaterThan(-1);
    expect(parent).toBeGreaterThan(child);
  });

  // @lat: [[tests/hook#Prompt context summarizes subsections]]
  it('shows a parent body and child overviews instead of child text', async () => {
    const ctx = makeProject(3, 1);
    const context = await formatPromptSearchContext(
      ctx,
      await sections(ctx, ['lat.md/plan#Pooling']),
    );
    expect(context).toContain('PARENT-OWN-BODY');
    expect(context).toContain('Subsections (3;');
    expect(context).toContain(
      '* [[lat.md/plan#Pooling#Child 2]] — Child 2 overview sentence for the pool.',
    );
    expect(context).not.toContain('CHILD-0-BODY');
    expect(context).not.toContain('CHILD-2-BODY');
    // Descendants' code references belong to the children, not the parent.
    expect(context).not.toContain('tests/plan.test.ts');
  });

  // @lat: [[tests/hook#Prompt context caps link lists]]
  it('lists a few backlinks without snippets and points to lat refs', async () => {
    const ctx = makeProject(2, 12);
    const context = await formatPromptSearchContext(
      ctx,
      await sections(ctx, ['lat.md/plan#Pooling#Child 0']),
    );
    const backlinks = context!.match(/^\* \[\[lat\.md\/notes#Notes#Note/gm);
    expect(backlinks).toHaveLength(PROMPT_CONTEXT_MAX_LIST_ITEMS);
    // 12 note backlinks plus one code reference, minus the listed ones.
    expect(context).toContain(
      `* ... and ${13 - PROMPT_CONTEXT_MAX_LIST_ITEMS} more — run \`lat refs "lat.md/plan#Pooling#Child 0"\``,
    );
    expect(context).not.toContain("it('child 0'");
  });

  // @lat: [[tests/hook#Prompt context stays within its byte budget]]
  it('keeps a broad parent with many children and backlinks under budget', async () => {
    const ctx = makeProject(30, 12);
    const ids = [
      'lat.md/plan#Pooling',
      'lat.md/plan#Pooling#Child 0',
      'lat.md/plan#Pooling#Child 1',
      'lat.md/plan#Pooling#Child 2',
      'lat.md/plan#Pooling#Child 3',
      'lat.md/plan#Pooling#Child 4',
      'lat.md/plan#Pooling#Child 5',
    ];
    const context = await formatPromptSearchContext(
      ctx,
      await sections(ctx, ids),
    );
    expect(Buffer.byteLength(context!, 'utf-8')).toBeLessThanOrEqual(
      PROMPT_CONTEXT_MAX_BYTES,
    );
    // Long child bodies are truncated with a pointer to the full section.
    expect(context).toContain(
      '(truncated; run `lat section "lat.md/plan#Pooling#Child 0"` for the rest)',
    );
    // Lower-ranked matches that no longer fit are named, not silently lost.
    expect(context).toMatch(/more match(es were| was) omitted/);
    expect(context).toContain('* [[lat.md/plan#Pooling]]');
    expect(context).not.toContain('## [[lat.md/plan#Pooling]]');
    expect(context).toContain('## [[lat.md/plan#Pooling#Child 0]]');
  });
});

describe('prompt hook context settings', () => {
  const withRootSettings = (ctx: CmdContext, settings: string) =>
    writeFileSync(
      join(ctx.latDir, 'lat.md'),
      `---\nlat:\n${settings}---\n\n# Root\n\nRoot overview.\n`,
    );

  // @lat: [[tests/hook#Prompt context settings merge project and local values]]
  it('layers local settings over project settings over defaults', () => {
    const ctx = makeProject(1, 0);
    expect(readPromptContextSettings(ctx.latDir)).toEqual({
      limits: DEFAULT_PROMPT_CONTEXT_LIMITS,
      errors: [],
    });

    withRootSettings(
      ctx,
      '  prompt-context:\n    max-bytes: 3000\n    max-results: 3\n',
    );
    writeFileSync(
      join(ctx.latDir, 'config.local.yaml'),
      'prompt-context:\n  max-bytes: 9000\n  max-list-items: 2\n',
    );
    expect(readPromptContextSettings(ctx.latDir)).toEqual({
      limits: {
        maxResults: 3,
        maxBytes: 9000,
        sectionMaxBytes: DEFAULT_PROMPT_CONTEXT_LIMITS.sectionMaxBytes,
        maxListItems: 2,
      },
      errors: [],
    });
  });

  // @lat: [[tests/hook#Prompt context honors configured limits]]
  it('applies configured byte and list limits', async () => {
    const ctx = makeProject(30, 12);
    const ids = ['lat.md/plan#Pooling#Child 0', 'lat.md/plan#Pooling#Child 1'];
    const limits = {
      ...DEFAULT_PROMPT_CONTEXT_LIMITS,
      maxBytes: 2000,
      sectionMaxBytes: 300,
      maxListItems: 2,
    };
    const context = await formatPromptSearchContext(
      ctx,
      await sections(ctx, ids),
      limits,
    );
    expect(Buffer.byteLength(context!, 'utf-8')).toBeLessThanOrEqual(2000);
    expect(context!.match(/^\* \[\[lat\.md\/notes#Notes#Note/gm)).toHaveLength(
      2,
    );
    expect(
      await formatPromptSearchContext(ctx, await sections(ctx, ids), {
        ...limits,
        maxBytes: 0,
      }),
    ).toBeNull();
    // A budget too small for the header and omission note injects nothing.
    expect(
      await formatPromptSearchContext(ctx, await sections(ctx, ids), {
        ...limits,
        maxBytes: 40,
      }),
    ).toBeNull();
  });

  // @lat: [[tests/hook#Invalid prompt context settings fall back to defaults]]
  it('reports invalid settings and keeps the defaults', () => {
    const ctx = makeProject(1, 0);
    withRootSettings(ctx, '  prompt-context:\n    max-bytes: -1\n');
    writeFileSync(
      join(ctx.latDir, 'config.local.yaml'),
      'prompt-context:\n  max-byte: 100\n',
    );
    const { limits, errors } = readPromptContextSettings(ctx.latDir);
    expect(limits).toEqual(DEFAULT_PROMPT_CONTEXT_LIMITS);
    expect(errors).toHaveLength(2);
    expect(errors[0].message).toMatch(/^lat\.prompt-context: max-bytes:/);
    expect(errors[1].file).toBe(join(ctx.latDir, 'config.local.yaml'));
    expect(errors[1].message).toContain('max-byte');
  });
});
