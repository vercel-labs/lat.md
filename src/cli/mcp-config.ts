import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { styleText } from 'node:util';
import { projectWritePath, writeProjectFile } from '@lat.md/core/project-write';
import { resolveLatInvocation } from './agent-invocation.js';
import type { LatCommandStyle } from './agent-setup.js';

/** Return the MCP server command descriptor for the given command style. */
function styledMcpCommand(style: LatCommandStyle): {
  command: string;
  args: string[];
} {
  if (style === 'global') return { command: 'lat', args: ['mcp'] };
  if (style === 'npx')
    return { command: 'npx', args: ['lat.md@latest', 'mcp'] };
  return mcpCommand();
}

// ── MCP command detection ────────────────────────────────────────────

/**
 * Derive the MCP server command from the currently running binary.
 * If `lat init` was invoked as `/path/to/lat`, we emit
 * `{ command: "/path/to/lat", args: ["mcp"] }` so the MCP client
 * starts the same binary. Node scripts retain their Node executable; TypeScript
 * scripts also retain loader arguments such as tsx's `--import` flag.
 */
function mcpCommand(): { command: string; args: string[] } {
  const { command, args } = resolveLatInvocation();

  return {
    command,
    args: [...args, 'mcp'],
  };
}

// ── MCP config helpers ───────────────────────────────────────────────

type McpConfig = Record<
  string,
  Record<string, { command: string; args: string[] }>
>;

function hasMcpServer(root: string, configPath: string, key: string): boolean {
  projectWritePath(root, configPath);
  if (!existsSync(configPath)) return false;
  try {
    const cfg = JSON.parse(readFileSync(configPath, 'utf-8'));
    return !!cfg?.[key]?.lat;
  } catch (err) {
    process.stderr.write(
      `Warning: failed to parse ${configPath}: ${(err as Error).message}\n`,
    );
    return false;
  }
}

function addMcpServer(
  root: string,
  configPath: string,
  key: string,
  style: LatCommandStyle,
): void {
  projectWritePath(root, configPath);
  let cfg: McpConfig = { [key]: {} };
  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, 'utf-8');
    try {
      cfg = JSON.parse(raw);
      if (!cfg[key]) cfg[key] = {};
    } catch (e) {
      throw new Error(`Cannot parse ${configPath}: ${(e as Error).message}`);
    }
  }

  cfg[key].lat = styledMcpCommand(style);

  mkdirSync(join(configPath, '..'), { recursive: true });
  writeProjectFile(root, configPath, JSON.stringify(cfg, null, 2) + '\n');
}

// ── Codex TOML MCP helpers ────────────────────────────────────────────

/**
 * Check whether `.codex/config.toml` already contains an `[mcp_servers.lat]`
 * table.  We use a simple regex match — no TOML parser needed.
 */
function hasCodexMcpServer(root: string, configPath: string): boolean {
  projectWritePath(root, configPath);
  if (!existsSync(configPath)) return false;
  try {
    const content = readFileSync(configPath, 'utf-8');
    return /^\[mcp_servers\.lat\]/m.test(content);
  } catch {
    return false;
  }
}

/**
 * Append an `[mcp_servers.lat]` table to `.codex/config.toml`.
 *
 * If the file exists, the block is appended (preserving existing content).
 * If the file doesn't exist, it is created with just the MCP block.
 *
 * The TOML format is intentionally simple — Codex expects:
 *
 * ```toml
 * [mcp_servers.lat]
 * command = "lat"
 * args = ["mcp"]
 * ```
 */
function addCodexMcpServer(
  root: string,
  configPath: string,
  style: LatCommandStyle,
): void {
  projectWritePath(root, configPath);
  const cmd = styledMcpCommand(style);

  // Format args as a TOML inline array of quoted strings
  const argsToml = '[' + cmd.args.map((a) => `"${a}"`).join(', ') + ']';
  const block = `[mcp_servers.lat]\ncommand = "${cmd.command}"\nargs = ${argsToml}\n`;

  mkdirSync(join(configPath, '..'), { recursive: true });

  if (existsSync(configPath)) {
    let content = readFileSync(configPath, 'utf-8');
    if (!content.endsWith('\n')) content += '\n';
    content += '\n' + block;
    writeProjectFile(root, configPath, content);
  } else {
    writeProjectFile(root, configPath, block);
  }
}

export function setupMcp(
  root: string,
  path: string,
  style: LatCommandStyle,
  key?: 'mcpServers' | 'servers',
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

  const configPath = join(root, path);
  const configured = key
    ? hasMcpServer(root, configPath, key)
    : hasCodexMcpServer(root, configPath);
  if (configured) {
    console.log(styleText('green', '  MCP server') + ' already configured');
    return;
  }
  if (key) addMcpServer(root, configPath, key, style);
  else addCodexMcpServer(root, configPath, style);
  console.log(styleText('green', '  MCP server') + ` registered in ${path}`);
}
