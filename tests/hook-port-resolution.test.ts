/**
 * Regression tests for hook worker-port resolution
 *
 * The hook commands in plugin/hooks/hooks.json previously hardcoded a port
 * formula (37700 + uid % 100) that drifted out of sync with the worker's
 * actual bind port when CLAUDE_MEM_WORKER_PORT was persisted to
 * ~/.claude-mem/settings.json with a different value (e.g. "37777" from an
 * older default). This caused silent UserPromptSubmit hook failures
 * surfaced to the user as "non-blocking status code: No stderr output".
 *
 * These tests verify the shell resolver inside hooks.json:
 * 1. reads CLAUDE_MEM_WORKER_PORT from settings.json when present,
 * 2. falls back to the formula when settings.json is missing/invalid/lacks
 *    the key, preserving backward compatibility.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

describe('hook worker-port resolution (hooks.json)', () => {
  const fixturesRoot = join(tmpdir(), `clawmem-port-test-${process.pid}`);
  const hooksJsonPath = resolve(__dirname, '..', 'plugin', 'hooks', 'hooks.json');
  const hooksJson = JSON.parse(readFileSync(hooksJsonPath, 'utf8'));
  const upsCommand: string = hooksJson.hooks.UserPromptSubmit[0].hooks[0].command;

  const resolverStart = upsCommand.indexOf('_PORT=$(grep -oE');
  const resolverEndMarker = '% 100))};';
  const resolverEnd = resolverStart === -1 ? -1 : upsCommand.indexOf(resolverEndMarker, resolverStart);
  if (resolverStart === -1 || resolverEnd === -1) {
    throw new Error('Could not locate _PORT resolver in UserPromptSubmit hook command');
  }
  const resolver = upsCommand.slice(resolverStart, resolverEnd + resolverEndMarker.length);

  const currentFormulaPort = (): string => {
    const uid = process.getuid?.() ?? 77;
    return String(37700 + (uid % 100));
  };

  const resolvePort = (homeDir: string): string => {
    const script = `${resolver} echo $_PORT`;
    return execFileSync('bash', ['-c', script], {
      env: { ...process.env, HOME: homeDir },
    }).toString().trim();
  };

  beforeAll(() => { mkdirSync(fixturesRoot, { recursive: true }); });
  afterAll(() => { rmSync(fixturesRoot, { recursive: true, force: true }); });

  it('honors CLAUDE_MEM_WORKER_PORT when present in settings.json', () => {
    const home = join(fixturesRoot, 'has-port');
    mkdirSync(join(home, '.claude-mem'), { recursive: true });
    writeFileSync(
      join(home, '.claude-mem', 'settings.json'),
      JSON.stringify({ CLAUDE_MEM_WORKER_PORT: '37777', CLAUDE_MEM_WORKER_HOST: '127.0.0.1' })
    );
    expect(resolvePort(home)).toBe('37777');
  });

  it('honors a non-default port value from settings.json', () => {
    const home = join(fixturesRoot, 'custom-port');
    mkdirSync(join(home, '.claude-mem'), { recursive: true });
    writeFileSync(
      join(home, '.claude-mem', 'settings.json'),
      JSON.stringify({ CLAUDE_MEM_WORKER_PORT: '54321' })
    );
    expect(resolvePort(home)).toBe('54321');
  });

  it('falls back to per-user formula when settings.json is absent', () => {
    const home = join(fixturesRoot, 'no-settings');
    mkdirSync(home, { recursive: true });
    expect(resolvePort(home)).toBe(currentFormulaPort());
  });

  it('falls back when settings.json lacks the port key', () => {
    const home = join(fixturesRoot, 'missing-key');
    mkdirSync(join(home, '.claude-mem'), { recursive: true });
    writeFileSync(join(home, '.claude-mem', 'settings.json'), '{}');
    expect(resolvePort(home)).toBe(currentFormulaPort());
  });

  it('falls back when settings.json is malformed', () => {
    const home = join(fixturesRoot, 'malformed');
    mkdirSync(join(home, '.claude-mem'), { recursive: true });
    writeFileSync(join(home, '.claude-mem', 'settings.json'), 'not-json{');
    expect(resolvePort(home)).toBe(currentFormulaPort());
  });

  it('SessionStart commands use $_PORT in their curl health checks', () => {
    const sessionCommands: string[] = hooksJson.hooks.SessionStart[0].hooks
      .map((h: { command: string }) => h.command)
      .filter((c: string) => c.includes('/health'));
    expect(sessionCommands.length).toBe(2);
    for (const cmd of sessionCommands) {
      expect(cmd).toContain('_PORT=$(grep -oE');
      expect(cmd).toContain('http://localhost:$_PORT/health');
    }
  });

  it('UserPromptSubmit command uses $_PORT and guards node call with an if-block', () => {
    expect(upsCommand).toContain('_PORT=$(grep -oE');
    expect(upsCommand).toContain('http://localhost:$_PORT/health');
    expect(upsCommand).toContain('if [ "$_HEALTH" = "1" ]; then');
    expect(upsCommand).toContain('fi');
  });
});
