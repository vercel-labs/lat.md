import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { writeMcpServer } from '../src/cli/mcp-config.js';

const invocation = {
  command: 'C:\\Program Files\\nodejs\\node.exe',
  args: ['C:\\Users\\Example\\Lat\\cli.js', 'a "quoted" argument'],
};

vi.mock('../src/cli/agent-invocation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/cli/agent-invocation.js')>()),
  resolveLatInvocation: () => invocation,
}));

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lat-mcp-config-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// @lat: [[tests/init#MCP registration#Merges JSON registrations]]
it('adds a JSON registration with the platform-appropriate command', () => {
  const config = { path: '.mcp.json', key: 'mcpServers' } as const;
  const path = join(root, config.path);
  const other = { command: 'other', args: [] };
  writeFileSync(path, JSON.stringify({ setting: 42, mcpServers: { other } }));

  expect(writeMcpServer(root, config, 'lat', 'global')).toBe(true);
  const written = readFileSync(path, 'utf8');
  const expected =
    process.platform === 'win32'
      ? { command: invocation.command, args: [...invocation.args, 'mcp'] }
      : { command: 'lat', args: ['mcp'] };
  expect(JSON.parse(written)).toEqual({
    setting: 42,
    mcpServers: { other, lat: expected },
  });
  expect(writeMcpServer(root, config, 'lat', 'local')).toBe(false);
  expect(readFileSync(path, 'utf8')).toBe(written);
});

// @lat: [[tests/init#MCP registration#Escapes TOML commands and arguments]]
it('appends a TOML registration with literal paths and arguments', () => {
  const config = { path: 'config.toml' };
  const path = join(root, config.path);
  const original =
    '# Existing settings\n[mcp_servers.other]\ncommand = "other"\n';
  writeFileSync(path, original);

  expect(writeMcpServer(root, config, 'lat', 'local')).toBe(true);
  expect(readFileSync(path, 'utf8')).toBe(
    original +
      '\n[mcp_servers.lat]\n' +
      `command = ${JSON.stringify(invocation.command)}\n` +
      `args = ${JSON.stringify([...invocation.args, 'mcp'])}\n`,
  );
});

// @lat: [[tests/init#MCP registration#Preserves custom TOML registrations]]
it('preserves quoted or nested server tables and leaves inline tables for manual edits', () => {
  const config = { path: 'config.toml' };
  const path = join(root, config.path);
  const nested =
    ' [mcp_servers."lat".env] # provisioned elsewhere\nVAR = "1"\n';
  writeFileSync(path, nested);
  expect(writeMcpServer(root, config, 'lat', 'local')).toBe(false);
  expect(readFileSync(path, 'utf8')).toBe(nested);

  const inline = 'mcp_servers = { other = { command = "other" } }\n';
  writeFileSync(path, inline);
  expect(() => writeMcpServer(root, config, 'lat', 'local')).toThrow(
    'Add lat to the inline MCP table',
  );
  expect(readFileSync(path, 'utf8')).toBe(inline);
});
