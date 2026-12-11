import { describe, it, expect } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import {
  applyRequestBlob,
  applyRequestShape,
  applyRequestRecordLines,
  emptyContextParts,
  findRequestRecordLines,
} from '../src/session/contextBreakdown';

describe('applyRequestShape', () => {
  it('splits tools into MCP and built-in, and sizes the system blocks', () => {
    const parts = emptyContextParts();
    const ok = applyRequestShape(parts, {
      system: [{ type: 'text', text: 'x'.repeat(310) }],
      tools: [
        { name: 'Bash', description: 'y'.repeat(300) },
        { name: 'mcp__srv__tool', description: 'z'.repeat(300) },
      ],
    });
    expect(ok).toBe(true);
    expect(parts.systemPrompt).toBe(100);
    expect(parts.systemTools).toBeGreaterThan(80);
    expect(parts.mcpTools).toBeGreaterThan(80);
  });

  it('ignores a missing shape', () => {
    expect(applyRequestShape(emptyContextParts(), undefined)).toBe(false);
  });
});

describe('applyRequestBlob', () => {
  it('splits the environment text into environment, MCP instructions and skills', () => {
    const env = '# Environment\n' + 'e'.repeat(296);
    const mcp = '\n# MCP Server Instructions\n' + 'm'.repeat(284);
    const skills = 'The following skills are available' + 's'.repeat(276);
    const parts = emptyContextParts();
    expect(applyRequestBlob(parts, { role: 'system', content: [{ type: 'text', text: env + mcp + skills }] })).toBe(true);
    expect(parts.environment).toBe(100);
    expect(parts.mcpInstructions).toBe(100);
    expect(parts.skills).toBe(100);
  });

  it('skips small mid-conversation system messages', () => {
    const parts = emptyContextParts();
    expect(applyRequestBlob(parts, { role: 'system', content: [{ type: 'text', text: 'The user has not heard from you.' }] })).toBe(false);
    expect(parts.environment).toBe(0);
  });

  it('lists memory files from the first user reminder, with home shortened to ~', () => {
    const home = os.homedir();
    const a = path.join(home, '.claude', 'CLAUDE.md');
    const text = '<system-reminder>\nCodebase and user instructions are shown below.\n\n'
      + `Contents of ${a} (user's private global instructions for all projects):\n\n` + 'a'.repeat(200) + '\n\n'
      + 'Contents of /repo/CLAUDE.md (project instructions, checked into the codebase):\n\n' + 'b'.repeat(400)
      + '\n</system-reminder>';
    const parts = emptyContextParts();
    expect(applyRequestBlob(parts, { role: 'user', content: [{ type: 'text', text }, { type: 'text', text: 'hi' }] })).toBe(true);
    expect(parts.memory.map(m => m.path)).toEqual(['~' + a.slice(home.length), '/repo/CLAUDE.md']);
    expect(parts.memory[1].tokens).toBeGreaterThan(parts.memory[0].tokens);
    expect(parts.memoryFiles).toBe(Math.round(text.length / 2.6));
  });
});

describe('findRequestRecordLines', () => {
  it('finds shape and blob lines anywhere in the log, including the first line', () => {
    const shape = JSON.stringify({ type: 'api-request-shape', shape: { system: [{ text: 'abc' }], tools: [] } });
    const blob = JSON.stringify({ type: 'api-request-blob', message: { role: 'system', content: '# Environment\nx' } });
    const log = [shape, '{"type":"user"}', blob, '{"type":"assistant"}', ''].join('\n');
    const lines = findRequestRecordLines(log);
    expect(lines).toEqual([shape, blob]);

    const parts = emptyContextParts();
    expect(applyRequestRecordLines(parts, lines)).toBe(true);
    expect(parts.systemPrompt).toBe(1);
    expect(parts.environment).toBe(5);
  });
});
