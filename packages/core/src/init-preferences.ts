import { projectWritePath, writeProjectFile } from './project-write.js';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isMap, parseDocument } from 'yaml';

export type LatCommandStyle = 'local' | 'global' | 'npx';
export type EmbeddingBackend = 'local' | 'remote';

export function isLatCommandStyle(value: unknown): value is LatCommandStyle {
  return value === 'local' || value === 'global' || value === 'npx';
}

export type InitPreferences = {
  agents?: string[];
  command?: LatCommandStyle;
  embedding?: EmbeddingBackend;
};

function readPreferences(latDir: string) {
  const path = projectWritePath(
    dirname(latDir),
    join(latDir, 'config.local.yaml'),
  );
  const document = parseDocument(
    existsSync(path) ? readFileSync(path, 'utf8') : '',
  );
  if (document.errors.length > 0) {
    throw new Error(`Cannot parse ${path}: ${document.errors[0].message}`);
  }
  if (document.contents !== null && !isMap(document.contents)) {
    throw new Error(`${path} must be a mapping`);
  }
  if (document.has('init') && !isMap(document.get('init', true))) {
    throw new Error(`${path}: init must be a mapping`);
  }
  return { path, document };
}

/** Read machine-local checklist defaults without inferring installed agents. */
export function readInitPreferences(latDir: string): InitPreferences {
  const { path, document } = readPreferences(latDir);
  const agents: unknown = document.toJS()?.init?.agents;
  if (
    agents !== undefined &&
    (!Array.isArray(agents) ||
      agents.some((agent) => typeof agent !== 'string'))
  ) {
    throw new Error(`${path}: init.agents must be a list of strings`);
  }
  const command: unknown = document.getIn(['init', 'command']);
  if (command !== undefined && !isLatCommandStyle(command)) {
    throw new Error(`${path}: init.command must be local, global, or npx`);
  }
  const embedding: unknown = document.getIn(['init', 'embedding']);
  if (
    embedding !== undefined &&
    embedding !== 'local' &&
    embedding !== 'remote'
  ) {
    throw new Error(`${path}: init.embedding must be local or remote`);
  }
  return {
    agents,
    command,
    embedding,
  };
}

/** Search can still use its legacy preference when local init settings are invalid. */
export function readInitEmbedding(
  latDir: string,
): EmbeddingBackend | undefined {
  try {
    const { document } = readPreferences(latDir);
    const embedding = document.getIn(['init', 'embedding']);
    if (embedding === 'local' || embedding === 'remote') return embedding;
  } catch {}
}

/** Update only the given preferences, preserving other YAML and comments. */
export function writeInitPreferences(
  latDir: string,
  preferences: InitPreferences,
): void {
  const { path, document } = readPreferences(latDir);
  let changed = false;
  for (const [key, value] of Object.entries(preferences)) {
    if (value === undefined) continue;
    document.setIn(['init', key], value);
    changed = true;
  }
  if (changed) writeProjectFile(dirname(latDir), path, document.toString());
}
