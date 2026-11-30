import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { styleText } from 'node:util';
import {
  contentHash,
  readFileHash,
  type InitValidation,
} from '@lat.md/core/init-version';
import { projectWritePath, writeProjectFile } from '@lat.md/core/project-write';
import { agentInvocation, resolveLatInvocation } from './agent-invocation.js';
import { isExperimentEnabled } from './experiments.js';
import {
  readAgentsTemplate,
  readCursorRulesTemplate,
  readPiExtensionTemplate,
  readOpenCodePluginTemplate,
  readSkillTemplate,
} from './gen.js';
import { setupMcp } from './mcp-config.js';
import type { LatCommandStyle } from '@lat.md/core/init-preferences';
import { isGitWorktree } from './git-hook-install.js';

// ── Binary resolution ────────────────────────────────────────────────

/** Format the current invocation for command-string based integrations. */
export function resolveLatBin(): string {
  const { command, args } = resolveLatInvocation();
  return [command, ...args]
    .map((arg) => (arg.includes(' ') ? `"${arg}"` : arg))
    .join(' ');
}

// ── Command style ───────────────────────────────────────────────────

type SetupPermission = (path: string) => boolean;
type AgentSetupOptions = {
  ask: (message: string) => Promise<boolean>;
  style: LatCommandStyle;
  workflow: Workflow;
  permit?: SetupPermission;
};

/** Return the lat binary string for the given command style. */
function latBinString(style: LatCommandStyle): string {
  if (style === 'global') return 'lat';
  if (style === 'npx') return 'npx lat.md@latest';
  return resolveLatBin();
}

// ── Claude Code helpers ──────────────────────────────────────────────

/** Derive the hook command prefix for the given command style. */
function latHookCommand(
  style: LatCommandStyle,
  agent: 'claude' | 'codex' | 'cursor',
  event: string,
): string {
  return `${latBinString(style)} hook ${agent} ${event}`;
}

/** Recognize Lat's lifecycle command, not unrelated commands mentioning Lat. */
function isLatHookCommand(command: unknown): boolean {
  return (
    typeof command === 'string' &&
    /\bhook\s+(?:claude|codex|cursor)\s+(?:UserPromptSubmit|Stop|stop)(?:\s|$)/.test(
      command,
    )
  );
}

/** Existing agent settings alone do not mean Lat was installed for that agent. */
function hasLatHooks(root: string, path: string): boolean {
  projectWritePath(root, path);
  if (!existsSync(path)) return false;
  const settings = JSON.parse(readFileSync(path, 'utf8'));
  return Object.values(settings.hooks ?? {}).some(
    (entries) =>
      Array.isArray(entries) &&
      entries.some(
        (entry) =>
          isLatHookCommand(entry?.command) ||
          (Array.isArray(entry?.hooks) &&
            entry.hooks.some((hook: { command?: unknown }) =>
              isLatHookCommand(hook.command),
            )),
      ),
  );
}

/** Remove only Lat commands, preserving mixed entries and unrelated metadata. */
export function removeLatStopHooks(
  settingsPath: string,
  root: string,
  cursor = false,
): void {
  projectWritePath(root, settingsPath);
  if (!existsSync(settingsPath)) return;
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
  const event = cursor ? 'stop' : 'Stop';
  const entries = settings.hooks?.[event];
  if (!Array.isArray(entries)) return;
  const filtered = cursor
    ? entries.filter(
        (entry: { command?: unknown }) => !isLatHookCommand(entry.command),
      )
    : entries.flatMap((entry: { hooks?: { command?: unknown }[] }) => {
        if (!Array.isArray(entry.hooks)) return [entry];
        const hooks = entry.hooks.filter((h) => !isLatHookCommand(h.command));
        if (hooks.length === entry.hooks.length) return [entry];
        return hooks.length ? [{ ...entry, hooks }] : [];
      });
  if (JSON.stringify(entries) === JSON.stringify(filtered)) return;
  if (filtered.length) settings.hooks[event] = filtered;
  else delete settings.hooks[event];
  writeProjectFile(
    root,
    settingsPath,
    JSON.stringify(settings, null, 2) + '\n',
  );
}

/**
 * The stable workflow validates when an agent finishes. The commit-hooks
 * experiment validates agent commits in Git projects; without Git the user
 * chooses between completion hooks and no enforcement.
 */
export type Workflow = 'stable' | InitValidation;

/** Stop hooks exist wherever validation runs when the agent finishes. */
function usesStopHooks(workflow: Workflow): boolean {
  return workflow === 'stable' || workflow === 'completion';
}

const VALIDATION_NOTE: Record<Workflow, string> = {
  stable: '  Completion hooks validate lat.md/ when the agent finishes.',
  completion: '  Completion hooks validate lat.md/ when the agent finishes.',
  commit: '  Agent commits are validated by the Git pre-commit hook.',
  manual: '  Validation is not enforced; agents are asked to run lat check.',
};

/** Inject the lat command and, for experimental templates, the workflow. */
function fillPluginTemplate(
  template: string,
  style: LatCommandStyle,
  workflow: Workflow,
): string {
  return template
    .replace('__LAT_INVOCATION__', () =>
      JSON.stringify(agentInvocation(style, resolveLatInvocation())),
    )
    .replace('__LAT_VALIDATION__', () => JSON.stringify(workflow));
}

/** Refresh Lat's hooks for the selected workflow, preserving unrelated commands. */
export function syncLatHooks(
  settingsPath: string,
  style: LatCommandStyle,
  agent: 'claude' | 'codex' = 'claude',
  root = dirname(dirname(settingsPath)),
  stop = !isExperimentEnabled('commit-hooks', root),
): void {
  removeLatStopHooks(settingsPath, root);
  projectWritePath(root, settingsPath);
  const settings = existsSync(settingsPath)
    ? JSON.parse(readFileSync(settingsPath, 'utf8'))
    : {};
  settings.hooks ??= {};
  for (const [event, entries] of Object.entries(settings.hooks)) {
    if (!Array.isArray(entries)) continue;
    const filtered = entries.flatMap((entry) => {
      if (!Array.isArray(entry.hooks)) return [entry];
      const hooks = entry.hooks.filter(
        (h: { command?: unknown }) => !isLatHookCommand(h.command),
      );
      if (hooks.length === entry.hooks.length) return [entry];
      return hooks.length ? [{ ...entry, hooks }] : [];
    });
    if (filtered.length) settings.hooks[event] = filtered;
    else delete settings.hooks[event];
  }
  for (const event of stop
    ? ['UserPromptSubmit', 'Stop']
    : ['UserPromptSubmit']) {
    settings.hooks[event] ??= [];
    settings.hooks[event].push({
      hooks: [
        { type: 'command', command: latHookCommand(style, agent, event) },
      ],
    });
  }
  writeProjectFile(
    root,
    settingsPath,
    JSON.stringify(settings, null, 2) + '\n',
  );
}

// ── Gitignore helper ─────────────────────────────────────────────────

export function ensureGitignored(root: string, entry: string): void {
  const gitignorePath = projectWritePath(root, join(root, '.gitignore'));

  // Check if already ignored
  if (existsSync(gitignorePath)) {
    const content = readFileSync(gitignorePath, 'utf-8');
    const lines = content.split('\n').map((l) => l.trim());
    if (lines.includes(entry)) {
      console.log(styleText('green', `  ${entry}`) + ' already in .gitignore');
      return;
    }
  }

  // Skip if the entry is already tracked in git — adding it to .gitignore
  // would have no effect and confuse the user.
  const inWorktree = isGitWorktree(root);
  if (inWorktree) {
    try {
      const result = execFileSync('git', ['ls-files', '--', entry], {
        cwd: root,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      if (result.trim().length > 0) {
        console.log(
          styleText('yellow', `  ${entry}`) +
            ' is already checked in to git — skipping .gitignore',
        );
        return;
      }
    } catch {
      console.log(
        styleText('yellow', `  Warning:`) +
          ' git ls-files failed — skipping check',
      );
    }
  }

  if (existsSync(gitignorePath)) {
    // Append to existing .gitignore
    let content = readFileSync(gitignorePath, 'utf-8');
    if (!content.endsWith('\n')) content += '\n';
    writeProjectFile(root, gitignorePath, content + entry + '\n');
    console.log(styleText('green', `  Added ${entry}`) + ' to .gitignore');
  } else if (inWorktree) {
    // Create .gitignore with the entry
    writeProjectFile(root, gitignorePath, entry + '\n');
    console.log(styleText('green', `  Created .gitignore`) + ` with ${entry}`);
  } else {
    console.log(
      styleText('yellow', `  Warning:`) +
        ` could not add ${entry} to .gitignore (not a git repository)`,
    );
  }
}

// ── Template file helpers ─────────────────────────────────────────────

/**
 * Write a template-generated file, using stored hashes to decide whether
 * to overwrite or prompt the user about local modifications.
 *
 * Returns the hash of the written content, or null if the file was skipped.
 */
async function writeTemplateFile(
  root: string,
  latDir: string,
  relPath: string,
  template: string,
  genTarget: string | null,
  label: string,
  indent: string,
  ask: (message: string) => Promise<boolean>,
  permit?: SetupPermission,
): Promise<string | null> {
  if (permit && !permit(join(root, relPath))) return null;
  const absPath = projectWritePath(root, join(root, relPath));
  const templateHash = contentHash(template);

  if (!existsSync(absPath)) {
    mkdirSync(join(absPath, '..'), { recursive: true });
    writeProjectFile(root, absPath, template);
    console.log(styleText('green', `${indent}Created ${label}`));
    return templateHash;
  }

  // File exists — check if user has modified it
  const currentContent = readFileSync(absPath, 'utf-8');
  const currentHash = contentHash(currentContent);
  const storedHash = readFileHash(latDir, relPath);

  if (currentHash === templateHash) {
    // Already matches the latest template
    console.log(
      styleText('green', `${indent}${label}`) + ' already up to date',
    );
    return templateHash;
  }

  if (storedHash && currentHash === storedHash) {
    // Unmodified by user — safe to overwrite with new template
    writeProjectFile(root, absPath, template);
    console.log(styleText('green', `${indent}Updated ${label}`));
    return templateHash;
  }

  // User has modified the file — ask whether to overwrite
  console.log(
    styleText('yellow', `${indent}${label}`) +
      ' exists and may contain your own content.',
  );
  if (await ask(`${indent}Overwrite with latest lat template?`)) {
    writeProjectFile(root, absPath, template);
    console.log(styleText('green', `${indent}Updated ${label}`));
    return templateHash;
  }

  console.log(
    genTarget
      ? styleText('dim', `${indent}Kept existing file.`) +
          ' Run ' +
          styleText('cyan', `lat gen ${genTarget}`) +
          ' to see the latest template.'
      : styleText('dim', `${indent}Kept existing file.`) +
          ' Re-run ' +
          styleText('cyan', 'lat init') +
          ' to regenerate this file.',
  );
  return null;
}

// ── Marker-based append for shared files ─────────────────────────────

const MARKER_BEGIN = '%% lat:begin %%';
const MARKER_END = '%% lat:end %%';

/**
 * Extract the content between lat markers in a file's text.
 * Returns null if markers are not found.
 */
function extractMarkerSection(content: string): string | null {
  const beginIdx = content.indexOf(MARKER_BEGIN);
  const endIdx = content.indexOf(MARKER_END);
  if (beginIdx === -1 || endIdx === -1 || endIdx <= beginIdx) return null;
  return content.slice(beginIdx + MARKER_BEGIN.length + 1, endIdx);
}

/**
 * Wrap template content with lat markers.
 */
function wrapWithMarkers(template: string): string {
  return `${MARKER_BEGIN}\n${template}${template.endsWith('\n') ? '' : '\n'}${MARKER_END}\n`;
}

/**
 * Write a template into a marker-fenced section of a file, preserving
 * any user content outside the markers.
 *
 * Returns the hash of the written template content, or null if skipped.
 */
async function appendTemplateSection(
  root: string,
  latDir: string,
  relPath: string,
  template: string,
  label: string,
  indent: string,
  ask: (message: string) => Promise<boolean>,
  permit?: SetupPermission,
): Promise<string | null> {
  if (permit && !permit(join(root, relPath))) return null;
  const absPath = projectWritePath(root, join(root, relPath));
  const templateHash = contentHash(template);
  const wrapped = wrapWithMarkers(template);

  if (!existsSync(absPath)) {
    mkdirSync(join(absPath, '..'), { recursive: true });
    writeProjectFile(root, absPath, wrapped);
    console.log(styleText('green', `${indent}Created ${label}`));
    return templateHash;
  }

  const currentContent = readFileSync(absPath, 'utf-8');
  const existingSection = extractMarkerSection(currentContent);

  if (existingSection !== null) {
    // File has markers — compare the section content
    const existingSectionHash = contentHash(existingSection);

    if (existingSectionHash === templateHash) {
      console.log(
        styleText('green', `${indent}${label}`) + ' already up to date',
      );
      return templateHash;
    }

    // Check if section matches stored hash (unmodified by user)
    const storedHash = readFileHash(latDir, relPath);
    if (storedHash && existingSectionHash === storedHash) {
      // User hasn't edited the section — safe to replace
      const beginIdx = currentContent.indexOf(MARKER_BEGIN);
      const endIdx = currentContent.indexOf(MARKER_END) + MARKER_END.length;
      // Include trailing newline if present
      const endWithNl = currentContent[endIdx] === '\n' ? endIdx + 1 : endIdx;
      const updated =
        currentContent.slice(0, beginIdx) +
        wrapped +
        currentContent.slice(endWithNl);
      writeProjectFile(root, absPath, updated);
      console.log(styleText('green', `${indent}Updated ${label}`));
      return templateHash;
    }

    // User edited the section — ask before replacing
    console.log(
      styleText('yellow', `${indent}${label}`) +
        ' lat section has been modified.',
    );
    if (await ask(`${indent}Replace lat section with latest template?`)) {
      const beginIdx = currentContent.indexOf(MARKER_BEGIN);
      const endIdx = currentContent.indexOf(MARKER_END) + MARKER_END.length;
      const endWithNl = currentContent[endIdx] === '\n' ? endIdx + 1 : endIdx;
      const updated =
        currentContent.slice(0, beginIdx) +
        wrapped +
        currentContent.slice(endWithNl);
      writeProjectFile(root, absPath, updated);
      console.log(styleText('green', `${indent}Updated ${label}`));
      return templateHash;
    }

    console.log(styleText('dim', `${indent}Kept existing section.`));
    return null;
  }

  // No markers — file exists from old init or user-created
  // Check if full file matches stored hash (old full-overwrite init, unedited)
  const currentHash = contentHash(currentContent);
  const storedHash = readFileHash(latDir, relPath);

  if (storedHash && currentHash === storedHash) {
    // Unmodified old-style file — migrate: wrap existing content with markers
    writeProjectFile(root, absPath, wrapWithMarkers(currentContent));
    console.log(
      styleText('green', `${indent}Migrated ${label}`) + ' to marker format',
    );
    // Return hash of what's now in the section (the old content)
    return currentHash;
  }

  // File has user content and no markers — append section
  let content = currentContent;
  if (!content.endsWith('\n')) content += '\n';
  content += '\n' + wrapped;
  writeProjectFile(root, absPath, content);
  console.log(styleText('green', `${indent}Appended lat section to ${label}`));
  return templateHash;
}

// ── Shared skill setup ───────────────────────────────────────────────

async function writeAgentsSkill(
  root: string,
  latDir: string,
  hashes: Record<string, string>,
  ask: (message: string) => Promise<boolean>,
  permit?: SetupPermission,
): Promise<void> {
  console.log('');
  console.log(
    styleText(
      'dim',
      '  The lat-md skill teaches the agent how to write and maintain lat.md/ files.',
    ),
  );

  const skillTemplate = readSkillTemplate();
  const skillHash = await writeTemplateFile(
    root,
    latDir,
    '.agents/skills/lat-md/SKILL.md',
    skillTemplate,
    'skill.md',
    'Skill (.agents/skills/lat-md/SKILL.md)',
    '  ',
    ask,
    permit,
  );
  if (skillHash) hashes['.agents/skills/lat-md/SKILL.md'] = skillHash;
}

// ── Per-agent setup ──────────────────────────────────────────────────

async function setupAgentsMd(
  root: string,
  latDir: string,
  template: string,
  hashes: Record<string, string>,
  ask: (message: string) => Promise<boolean>,
  permit?: SetupPermission,
): Promise<void> {
  const hash = await appendTemplateSection(
    root,
    latDir,
    'AGENTS.md',
    template,
    'AGENTS.md',
    '',
    ask,
    permit,
  );
  if (hash) hashes['AGENTS.md'] = hash;
}

async function setupClaudeCode(
  root: string,
  latDir: string,
  hashes: Record<string, string>,
  { ask, style, workflow, permit }: AgentSetupOptions,
): Promise<void> {
  // Prompt and completion hooks follow the saved experiment choices.
  console.log('');
  console.log(
    styleText(
      'dim',
      '  Prompt hooks inject lat.md workflow reminders and relevant context.',
    ),
  );
  console.log(styleText('dim', VALIDATION_NOTE[workflow]));

  const settingsPath = join(root, '.claude', 'settings.json');
  if (!permit || permit(settingsPath)) {
    syncLatHooks(settingsPath, style, 'claude', root, usesStopHooks(workflow));
    console.log(
      styleText('green', '  Hooks') +
        (usesStopHooks(workflow)
          ? ' synced (UserPromptSubmit + Stop)'
          : ' synced (UserPromptSubmit; legacy Stop removed)'),
    );
  }

  // .claude/skills/lat-md/SKILL.md — skill for authoring lat.md files
  console.log('');
  console.log(
    styleText(
      'dim',
      '  The lat-md skill teaches the agent how to write and maintain lat.md/ files.',
    ),
  );

  const skillTemplate = readSkillTemplate();
  const skillHash = await writeTemplateFile(
    root,
    latDir,
    '.claude/skills/lat-md/SKILL.md',
    skillTemplate,
    'skill.md',
    'Skill (.claude/skills/lat-md/SKILL.md)',
    '  ',
    ask,
    permit,
  );
  if (skillHash) hashes['.claude/skills/lat-md/SKILL.md'] = skillHash;

  // Ensure .claude is gitignored (settings contain local absolute paths)
  if (!permit) ensureGitignored(root, '.claude');

  if (!permit || permit(join(root, '.mcp.json')))
    setupMcp(root, '.mcp.json', style, 'mcpServers');
  if (!permit) ensureGitignored(root, '.mcp.json');
}

function syncCursorHooks(
  root: string,
  style: LatCommandStyle,
  workflow: Workflow,
): void {
  if (!usesStopHooks(workflow)) {
    removeLatStopHooks(join(root, '.cursor', 'hooks.json'), root, true);
  } else {
    const path = projectWritePath(root, join(root, '.cursor', 'hooks.json'));
    removeLatStopHooks(path, root, true);
    const settings = existsSync(path)
      ? JSON.parse(readFileSync(path, 'utf8'))
      : { version: 1 };
    settings.hooks ??= {};
    settings.hooks.stop ??= [];
    settings.hooks.stop.push({
      command: latHookCommand(style, 'cursor', 'stop'),
    });
    writeProjectFile(root, path, JSON.stringify(settings, null, 2) + '\n');
  }
}

async function setupCursor(
  root: string,
  latDir: string,
  hashes: Record<string, string>,
  { ask, style, workflow, permit }: AgentSetupOptions,
): Promise<void> {
  // .cursor/rules/lat.md
  const hash = await writeTemplateFile(
    root,
    latDir,
    '.cursor/rules/lat.md',
    readCursorRulesTemplate(root),
    'cursor-rules.md',
    'Rules (.cursor/rules/lat.md)',
    '  ',
    ask,
    permit,
  );
  if (hash) hashes['.cursor/rules/lat.md'] = hash;

  if (
    !permit ||
    (usesStopHooks(workflow) && permit(join(root, '.cursor', 'hooks.json')))
  ) {
    syncCursorHooks(root, style, workflow);
  }

  if (!permit || permit(join(root, '.cursor/mcp.json')))
    setupMcp(root, '.cursor/mcp.json', style, 'mcpServers');

  // Ensure .cursor is gitignored (hooks and MCP config may contain local paths)
  if (!permit) ensureGitignored(root, '.cursor');

  // .agents/skills/lat-md/SKILL.md — skill for authoring lat.md files
  await writeAgentsSkill(root, latDir, hashes, ask, permit);

  console.log('');
  console.log(
    styleText('yellow', '  Note:') +
      ' Enable MCP in Cursor: Settings → Features → MCP → check "Enable MCP"',
  );
}

async function setupCopilot(
  root: string,
  latDir: string,
  hashes: Record<string, string>,
  { ask, style, permit }: AgentSetupOptions,
): Promise<void> {
  // .github/copilot-instructions.md — append-mode with markers
  const hash = await appendTemplateSection(
    root,
    latDir,
    '.github/copilot-instructions.md',
    readAgentsTemplate(root),
    'Instructions (.github/copilot-instructions.md)',
    '  ',
    ask,
    permit,
  );
  if (hash) hashes['.github/copilot-instructions.md'] = hash;

  if (!permit || permit(join(root, '.vscode/mcp.json')))
    setupMcp(root, '.vscode/mcp.json', style, 'servers');

  // .agents/skills/lat-md/SKILL.md — skill for authoring lat.md files
  await writeAgentsSkill(root, latDir, hashes, ask, permit);
}

async function setupPi(
  root: string,
  latDir: string,
  hashes: Record<string, string>,
  { ask, style, workflow, permit }: AgentSetupOptions,
): Promise<void> {
  // AGENTS.md — Pi reads this natively
  // (already created in the shared step if any non-Claude agent is selected)

  // .pi/extensions/lat.ts — extension that registers tools + lifecycle hooks
  console.log('');
  console.log(
    styleText(
      'dim',
      '  The Pi extension registers lat tools and hooks into the agent lifecycle',
    ),
  );
  console.log(
    styleText(
      'dim',
      usesStopHooks(workflow)
        ? '  to inject search context and validate lat.md/ before finishing.'
        : workflow === 'commit'
          ? '  to inject search context. Validation runs at commit time.'
          : '  to inject search context. Validation is not enforced.',
    ),
  );

  const template = fillPluginTemplate(
    readPiExtensionTemplate(root),
    style,
    workflow,
  );

  const hash = await writeTemplateFile(
    root,
    latDir,
    '.pi/extensions/lat.ts',
    template,
    'pi-extension.ts',
    'Extension (.pi/extensions/lat.ts)',
    '  ',
    ask,
    permit,
  );
  if (hash) hashes['.pi/extensions/lat.ts'] = hash;

  // .pi/skills/lat-md/SKILL.md — skill for authoring lat.md files
  console.log('');
  console.log(
    styleText(
      'dim',
      '  The lat-md skill teaches the agent how to write and maintain lat.md/ files.',
    ),
  );

  const skillTemplate = readSkillTemplate();
  const skillHash = await writeTemplateFile(
    root,
    latDir,
    '.pi/skills/lat-md/SKILL.md',
    skillTemplate,
    'skill.md',
    'Skill (.pi/skills/lat-md/SKILL.md)',
    '  ',
    ask,
    permit,
  );
  if (skillHash) hashes['.pi/skills/lat-md/SKILL.md'] = skillHash;

  // Ensure .pi is gitignored (extension contains local absolute paths)
  if (!permit) ensureGitignored(root, '.pi');
}

async function setupOpenCode(
  root: string,
  latDir: string,
  hashes: Record<string, string>,
  { ask, style, workflow, permit }: AgentSetupOptions,
): Promise<void> {
  // AGENTS.md — OpenCode reads this natively
  // (already created in the shared step if any non-Claude agent is selected)

  // .opencode/plugins/lat.ts — plugin that registers tools + lifecycle hooks
  console.log('');
  console.log(
    styleText('dim', '  The OpenCode plugin registers native lat tools.'),
  );
  console.log(styleText('dim', VALIDATION_NOTE[workflow]));

  const template = fillPluginTemplate(
    readOpenCodePluginTemplate(root),
    style,
    workflow,
  );

  const hash = await writeTemplateFile(
    root,
    latDir,
    '.opencode/plugins/lat.ts',
    template,
    'opencode-plugin.ts',
    'Plugin (.opencode/plugins/lat.ts)',
    '  ',
    ask,
    permit,
  );
  if (hash) hashes['.opencode/plugins/lat.ts'] = hash;

  // .agents/skills/lat-md/SKILL.md — skill for authoring lat.md files
  await writeAgentsSkill(root, latDir, hashes, ask, permit);

  // Ensure .opencode is gitignored (plugin contains local absolute paths)
  if (!permit) ensureGitignored(root, '.opencode');
}

async function setupCodex(
  root: string,
  latDir: string,
  hashes: Record<string, string>,
  { ask, style, workflow, permit }: AgentSetupOptions,
): Promise<void> {
  // AGENTS.md — Codex reads this natively
  // (already created in the shared step if any non-Claude agent is selected)

  // Prompt and completion hooks follow the saved experiment choices.
  console.log('');
  console.log(
    styleText(
      'dim',
      '  Prompt hooks inject lat.md workflow reminders and relevant context.',
    ),
  );
  console.log(styleText('dim', VALIDATION_NOTE[workflow]));

  const hooksPath = join(root, '.codex', 'hooks.json');
  if (!permit || permit(hooksPath)) {
    syncLatHooks(hooksPath, style, 'codex', root, usesStopHooks(workflow));
    console.log(
      styleText('green', '  Hooks') +
        (usesStopHooks(workflow)
          ? ' synced (UserPromptSubmit + Stop)'
          : ' synced (UserPromptSubmit; legacy Stop removed)'),
    );
  }

  if (!permit || permit(join(root, '.codex/config.toml')))
    setupMcp(root, '.codex/config.toml', style);

  // Ensure .codex is gitignored (config contains local absolute paths)
  if (!permit) ensureGitignored(root, '.codex');

  // .agents/skills/lat-md/SKILL.md — skill for authoring lat.md files
  await writeAgentsSkill(root, latDir, hashes, ask, permit);

  // .codex/skills/lat-md/SKILL.md — Codex-specific skills directory
  console.log('');
  console.log(
    styleText(
      'dim',
      '  The lat-md skill teaches the agent how to write and maintain lat.md/ files.',
    ),
  );

  const skillTemplate = readSkillTemplate();
  const skillHash = await writeTemplateFile(
    root,
    latDir,
    '.codex/skills/lat-md/SKILL.md',
    skillTemplate,
    'skill.md',
    'Skill (.codex/skills/lat-md/SKILL.md)',
    '  ',
    ask,
    permit,
  );
  if (skillHash) hashes['.codex/skills/lat-md/SKILL.md'] = skillHash;

  console.log('');
  console.log(
    styleText('yellow', '  Note:') +
      ' Run /hooks in Codex to review and trust the project hooks.',
  );
}

const agents = [
  { label: 'Claude Code', value: 'claude', setup: setupClaudeCode },
  { label: 'Pi', value: 'pi', setup: setupPi },
  { label: 'Cursor', value: 'cursor', setup: setupCursor },
  { label: 'VS Code Copilot', value: 'copilot', setup: setupCopilot },
  { label: 'OpenCode', value: 'opencode', setup: setupOpenCode },
  { label: 'Codex', value: 'codex', setup: setupCodex },
];

export const agentChoices = agents.map(({ label, value }) => ({
  label,
  value,
}));

export async function setupAgentIntegrations(
  root: string,
  latDir: string,
  selected: string[],
  hashes: Record<string, string>,
  options: AgentSetupOptions,
): Promise<void> {
  if (!selected.length) return;
  console.log('');
  await setupAgentsMd(
    root,
    latDir,
    readAgentsTemplate(root),
    hashes,
    options.ask,
    options.permit,
  );
  for (const { label, value, setup } of agents) {
    if (!selected.includes(value)) continue;
    console.log('');
    console.log(styleText('bold', `Setting up ${label}...`));
    await setup(root, latDir, hashes, options);
  }
}

export async function setupWorktreeAgents(
  root: string,
  selected: string[],
  style: LatCommandStyle,
  commitChecks: boolean,
  permit: SetupPermission,
): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  await setupAgentIntegrations(root, join(root, 'lat.md'), selected, hashes, {
    ask: async () => false,
    style,
    workflow: commitChecks ? 'commit' : 'stable',
    permit,
  });
  return hashes;
}

export async function refreshUnselectedAgentIntegrations(
  root: string,
  latDir: string,
  selectedAgents: string[],
  hashes: Record<string, string>,
  { ask, style, workflow }: AgentSetupOptions,
): Promise<void> {
  for (const [selected, agent, path] of [
    [selectedAgents.includes('claude'), 'claude', '.claude/settings.json'],
    [selectedAgents.includes('codex'), 'codex', '.codex/hooks.json'],
  ] as const) {
    projectWritePath(root, join(root, path));
    if (!selected && hasLatHooks(root, join(root, path)))
      syncLatHooks(
        join(root, path),
        style,
        agent,
        root,
        usesStopHooks(workflow),
      );
  }
  if (
    !selectedAgents.includes('cursor') &&
    (hasLatHooks(root, join(root, '.cursor/hooks.json')) ||
      readFileHash(latDir, '.cursor/rules/lat.md') !== null)
  ) {
    syncCursorHooks(root, style, workflow);
  }
  if (
    !selectedAgents.includes('cursor') &&
    existsSync(projectWritePath(root, join(root, '.cursor/rules/lat.md')))
  ) {
    const hash = await writeTemplateFile(
      root,
      latDir,
      '.cursor/rules/lat.md',
      readCursorRulesTemplate(root),
      'cursor-rules.md',
      'Cursor rules',
      '  ',
      ask,
    );
    if (hash) hashes['.cursor/rules/lat.md'] = hash;
  }
  if (
    !selectedAgents.includes('copilot') &&
    existsSync(
      projectWritePath(root, join(root, '.github/copilot-instructions.md')),
    )
  ) {
    const hash = await appendTemplateSection(
      root,
      latDir,
      '.github/copilot-instructions.md',
      readAgentsTemplate(root),
      'Copilot instructions',
      '  ',
      ask,
    );
    if (hash) hashes['.github/copilot-instructions.md'] = hash;
  }
  if (
    selectedAgents.length === 0 &&
    existsSync(projectWritePath(root, join(root, 'AGENTS.md')))
  ) {
    await setupAgentsMd(root, latDir, readAgentsTemplate(root), hashes, ask);
  }

  for (const [selected, path, read, templateName] of [
    [
      selectedAgents.includes('pi'),
      '.pi/extensions/lat.ts',
      readPiExtensionTemplate,
      'pi-extension.ts',
    ],
    [
      selectedAgents.includes('opencode'),
      '.opencode/plugins/lat.ts',
      readOpenCodePluginTemplate,
      'opencode-plugin.ts',
    ],
  ] as const) {
    projectWritePath(root, join(root, path));
    if (selected || !existsSync(join(root, path))) continue;
    const template = fillPluginTemplate(read(root), style, workflow);
    const hash = await writeTemplateFile(
      root,
      latDir,
      path,
      template,
      templateName,
      path,
      '  ',
      ask,
    );
    if (hash) hashes[path] = hash;
  }
}
