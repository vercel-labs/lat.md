import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { DEFAULT_SEARCH_LIMIT } from '../search/search.js';

// @lat: [[cli#hook#UserPromptSubmit#Prompt context settings]]

/**
 * Upper bound, in UTF-8 bytes, on the search context a prompt hook injects.
 * Five default results at roughly 1.2 KB each fit, so the whole hook payload
 * (about 1 KB of guidance plus this context) stays near 7 KB, roughly 2,000
 * tokens added to every prompt.
 */
export const PROMPT_CONTEXT_MAX_BYTES = 6 * 1024;

/** Upper bound, in UTF-8 bytes, on one section's own body text in a prompt hook. */
export const PROMPT_SECTION_BODY_MAX_BYTES = 1200;

/** Subsections, references, and backlinks listed per kind before summarizing the rest. */
export const PROMPT_CONTEXT_MAX_LIST_ITEMS = 5;

/** Effective limits for one prompt hook run. */
export type PromptContextLimits = {
  /** Search results requested; 0 disables prompt search entirely. */
  maxResults: number;
  /** Byte budget for the whole injected search context. */
  maxBytes: number;
  /** Byte budget for one section's own body. */
  sectionMaxBytes: number;
  /** Items listed per subsection/reference/backlink list. */
  maxListItems: number;
};

export const DEFAULT_PROMPT_CONTEXT_LIMITS: PromptContextLimits = {
  maxResults: DEFAULT_SEARCH_LIMIT,
  maxBytes: PROMPT_CONTEXT_MAX_BYTES,
  sectionMaxBytes: PROMPT_SECTION_BODY_MAX_BYTES,
  maxListItems: PROMPT_CONTEXT_MAX_LIST_ITEMS,
};

const settingsSchema = z
  .object({
    'max-results': z.number().int().min(0).max(50),
    'max-bytes': z.number().int().min(0),
    'section-max-bytes': z.number().int().min(1),
    'max-list-items': z.number().int().min(0),
  })
  .partial()
  .strict();

type PromptContextSettings = z.infer<typeof settingsSchema>;

export type PromptContextSettingsResult = {
  limits: PromptContextLimits;
  /** Files whose `prompt-context` setting was rejected, with the reason. */
  errors: { file: string; message: string }[];
};

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function frontmatter(content: string): string | null {
  return /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1] ?? null;
}

function describe(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues
      .map((issue) =>
        issue.path.length > 0
          ? `${issue.path.join('.')}: ${issue.message}`
          : issue.message,
      )
      .join('; ');
  }
  return (error as Error).message;
}

/**
 * Read `prompt-context` from one file. `nested` selects where it lives:
 * under the `lat` key of `lat.md/lat.md` frontmatter, or at the top level of
 * the machine-local `config.local.yaml`.
 */
function readSettings(
  file: string,
  nested: boolean,
  errors: PromptContextSettingsResult['errors'],
): PromptContextSettings {
  if (!existsSync(file)) return {};
  try {
    const content = readFileSync(file, 'utf8');
    const yaml = nested ? frontmatter(content) : content;
    const parsed: unknown = yaml ? parseYaml(yaml) : {};
    const scope = nested
      ? record(parsed) && record(parsed.lat)
        ? parsed.lat
        : {}
      : parsed;
    const raw = record(scope) ? scope['prompt-context'] : undefined;
    if (raw === undefined || raw === null) return {};
    return settingsSchema.parse(raw);
  } catch (error) {
    const label = nested ? 'lat.prompt-context' : 'prompt-context';
    errors.push({ file, message: `${label}: ${describe(error)}` });
    return {};
  }
}

/**
 * Resolve prompt hook limits: defaults, then the project's
 * `lat.prompt-context` in `lat.md/lat.md`, then the machine-local
 * `prompt-context` in `lat.md/config.local.yaml`, key by key. An invalid file
 * contributes nothing and is reported, so a typo never blocks a prompt.
 */
export function readPromptContextSettings(
  latDir: string,
): PromptContextSettingsResult {
  const errors: PromptContextSettingsResult['errors'] = [];
  const merged: PromptContextSettings = {
    ...readSettings(join(latDir, 'lat.md'), true, errors),
    ...readSettings(join(latDir, 'config.local.yaml'), false, errors),
  };
  const d = DEFAULT_PROMPT_CONTEXT_LIMITS;
  return {
    limits: {
      maxResults: merged['max-results'] ?? d.maxResults,
      maxBytes: merged['max-bytes'] ?? d.maxBytes,
      sectionMaxBytes: merged['section-max-bytes'] ?? d.sectionMaxBytes,
      maxListItems: merged['max-list-items'] ?? d.maxListItems,
    },
    errors,
  };
}
