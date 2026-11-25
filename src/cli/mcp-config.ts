import { existsSync, readFileSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { contentHash } from '@lat.md/core/init-version';
import { projectWritePath, writeProjectFile } from '@lat.md/core/project-write';
import { agentInvocation, resolveLatInvocation } from './agent-invocation.js';
import type { LatCommandStyle } from './agent-setup.js';

export type McpConfig = {
  path: string;
  key?: 'mcpServers' | 'servers';
};

export function memberMcpName(root: string, member: string): string {
  const path = relative(root, member).split(sep).join('/');
  const label = basename(member)
    .replace(/[^\w-]+/g, '-')
    .slice(0, 26);
  return `lat-${label}-${contentHash(path).slice(0, 8)}`;
}

function selectsMember(args: unknown, root: string, member: string): boolean {
  if (!Array.isArray(args) || args.at(-1) !== 'mcp') return false;
  const index = args.lastIndexOf('--dir');
  const dir = args[index + 1];
  return index >= 0 && typeof dir === 'string' && resolve(root, dir) === member;
}

function parseTomlArgs(section: string): unknown {
  // The inline string arrays produced by Lat are also valid JSON.
  const args = /^[\t ]*args[\t ]*=[\t ]*(\[.*\])[\t ]*(?:#.*)?$/m.exec(section);
  if (!args) return undefined;
  try {
    return JSON.parse(args[1]);
  } catch {
    return undefined;
  }
}

function mcpCommand(style: LatCommandStyle, member?: string) {
  const { command, args } = agentInvocation(style, resolveLatInvocation());
  return {
    command,
    args: [...args, ...(member ? ['--dir', member] : []), 'mcp'],
  };
}

/** Add a stdio registration while retaining existing servers and settings. */
export function writeMcpServer(
  root: string,
  config: McpConfig,
  name: string,
  style: LatCommandStyle,
  member?: string,
): boolean {
  const path = projectWritePath(root, join(root, config.path));
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';

  if (config.key) {
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch (error) {
      throw new Error(`Cannot parse ${path}: ${(error as Error).message}`, {
        cause: error,
      });
    }
    const servers = json?.[config.key] ?? {};
    if (
      !json ||
      typeof json !== 'object' ||
      Array.isArray(json) ||
      typeof servers !== 'object' ||
      Array.isArray(servers)
    ) {
      throw new Error(`Expected an MCP configuration object in ${path}.`);
    }
    if (
      Object.hasOwn(servers, name) ||
      (member &&
        Object.values(servers).some((server) =>
          selectsMember((server as { args?: unknown })?.args, root, member),
        ))
    )
      return false;

    json[config.key] = { ...servers, [name]: mcpCommand(style, member) };
    writeProjectFile(root, path, JSON.stringify(json, null, 2) + '\n');
    return true;
  }

  const sections = text.split(/(?=^[\t ]*\[)/m);
  const table = `[mcp_servers.${name}]`;
  const serverKeys = [name, `"${name}"`, `'${name}'`];
  if (
    sections.some((section) => {
      const header = section
        .split('\n', 1)[0]
        .split('#', 1)[0]
        .replace(/\s/g, '');
      if (
        serverKeys.some(
          (key) =>
            header === `[mcp_servers.${key}]` ||
            header.startsWith(`[mcp_servers.${key}.`),
        )
      )
        return true;
      return (
        member &&
        header.startsWith('[mcp_servers.') &&
        selectsMember(parseTomlArgs(section), root, member)
      );
    })
  )
    return false;
  if (/^[\t ]*mcp_servers[\t ]*=/m.test(sections[0])) {
    throw new Error(`Add ${name} to the inline MCP table in ${path}.`);
  }

  const { command, args } = mcpCommand(style, member);
  const block = `${table}\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`;
  const separator = text ? (text.endsWith('\n') ? '\n' : '\n\n') : '';
  writeProjectFile(root, path, text + separator + block);
  return true;
}
