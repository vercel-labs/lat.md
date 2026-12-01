import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { styleText } from 'node:util';
import type { LatCommandStyle } from '@lat.md/core/init-preferences';
import { projectWritePath, writeProjectFile } from '@lat.md/core/project-write';
import { agentInvocation, resolveLatInvocation } from './agent-invocation.js';

export type McpConfig = {
  path: string;
  key?: 'mcpServers' | 'servers';
};

function mcpCommand(style: LatCommandStyle) {
  const { command, args } = agentInvocation(style, resolveLatInvocation());
  return { command, args: [...args, 'mcp'] };
}

/** Add a stdio registration while retaining existing servers and settings. */
export function writeMcpServer(
  root: string,
  config: McpConfig,
  name: string,
  style: LatCommandStyle,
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
    if (Object.hasOwn(servers, name)) return false;

    json[config.key] = { ...servers, [name]: mcpCommand(style) };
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
      return serverKeys.some(
        (key) =>
          header === `[mcp_servers.${key}]` ||
          header.startsWith(`[mcp_servers.${key}.`),
      );
    })
  )
    return false;
  if (/^[\t ]*mcp_servers[\t ]*=/m.test(sections[0])) {
    throw new Error(`Add ${name} to the inline MCP table in ${path}.`);
  }

  const { command, args } = mcpCommand(style);
  const block = `${table}\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`;
  const separator = text ? (text.endsWith('\n') ? '\n' : '\n\n') : '';
  writeProjectFile(root, path, text + separator + block);
  return true;
}

export function setupMcp(
  root: string,
  path: string,
  style: LatCommandStyle,
  key?: McpConfig['key'],
): void {
  console.log('');
  console.log(
    styleText(
      'dim',
      '  Agents can call `lat` from the command line, but an MCP server gives lat',
    ),
  );
  console.log(
    styleText(
      'dim',
      '  more visibility and makes agents more likely to use it proactively.',
    ),
  );

  const added = writeMcpServer(root, { path, key }, 'lat', style);
  console.log(
    styleText('green', '  MCP server') +
      (added ? ` registered in ${path}` : ' already configured'),
  );
}
