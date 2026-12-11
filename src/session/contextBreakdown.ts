import * as os from 'os';
import { ContextParts, MemoryFileSize } from './types';

// Chars per token, calibrated against /context output for the same logged requests.
// Dense markdown (CLAUDE.md files) packs fewer chars into a token than prose or JSON schemas.
const CHARS_PER_TOKEN_TEXT   = 3.1;
const CHARS_PER_TOKEN_TOOLS  = 3.4;
const CHARS_PER_TOKEN_MEMORY = 2.6;

// Claude Code reserves this much of the window before it auto-compacts (shown by /context).
export const AUTOCOMPACT_BUFFER_TOKENS = 33_000;

const ENV_HEADING      = '# Environment';
const MCP_HEADING      = '# MCP Server Instructions';
const SKILLS_HEADING   = 'The following skills are available';
const MEMORY_REMINDER  = '<system-reminder>\nCodebase and user instructions';
const MEMORY_FILE_LINE = /^Contents of (.+?) \([^()\n]*\):$/gm;

export function emptyContextParts(): ContextParts {
  return {
    systemPrompt: 0, environment: 0, systemTools: 0, mcpTools: 0,
    mcpInstructions: 0, skills: 0, memoryFiles: 0, memory: [],
  };
}

const tokens = (chars: number, perToken: number) => Math.round(chars / perToken);

function textOf(block: unknown): string {
  if (typeof block === 'string') { return block; }
  if (block && typeof block === 'object') {
    const t = (block as Record<string, unknown>)['text'];
    if (typeof t === 'string') { return t; }
  }
  return '';
}

/** `api-request-shape` record: the system prompt blocks and tool definitions sent with each request. */
export function applyRequestShape(parts: ContextParts, shape: unknown): boolean {
  if (!shape || typeof shape !== 'object') { return false; }
  const sh = shape as Record<string, unknown>;
  const system = Array.isArray(sh['system']) ? sh['system'] : [];
  const tools  = Array.isArray(sh['tools'])  ? sh['tools']  : [];
  if (system.length === 0 && tools.length === 0) { return false; }

  parts.systemPrompt = tokens(system.reduce((n: number, b) => n + textOf(b).length, 0), CHARS_PER_TOKEN_TEXT);
  let mcpChars = 0;
  let toolChars = 0;
  for (const t of tools) {
    const name = (t as Record<string, unknown>)?.['name'];
    const len = JSON.stringify(t).length;
    if (typeof name === 'string' && name.startsWith('mcp__')) { mcpChars += len; } else { toolChars += len; }
  }
  parts.systemTools = tokens(toolChars, CHARS_PER_TOKEN_TOOLS);
  parts.mcpTools    = tokens(mcpChars,  CHARS_PER_TOKEN_TOOLS);
  return true;
}

/** Length of the section that starts at `start`, ending at the nearest later heading or the text end. */
function sectionLength(text: string, start: number, headings: number[]): number {
  const end = Math.min(...headings.filter(h => h > start), text.length);
  return end - start;
}

function shortenHome(p: string): string {
  const home = os.homedir();
  return home && p.toLowerCase().startsWith(home.toLowerCase()) ? '~' + p.slice(home.length) : p;
}

function parseMemoryFiles(text: string): MemoryFileSize[] {
  const heads = [...text.matchAll(MEMORY_FILE_LINE)];
  const reminderEnd = text.lastIndexOf('</system-reminder>');
  const textEnd = reminderEnd > 0 ? reminderEnd : text.length;
  return heads.map((m, i) => {
    const start = m.index ?? 0;
    const end = i + 1 < heads.length ? (heads[i + 1].index ?? textEnd) : textEnd;
    return { path: shortenHome(m[1]), tokens: tokens(end - start, CHARS_PER_TOKEN_MEMORY) };
  });
}

/**
 * `api-request-blob` record: large message content stored once by hash. Two of them describe
 * fixed context: the system-role environment text (with MCP instructions and the skills list),
 * and the first user message's reminder with the memory (CLAUDE.md) files.
 */
export function applyRequestBlob(parts: ContextParts, message: unknown): boolean {
  if (!message || typeof message !== 'object') { return false; }
  const msg = message as Record<string, unknown>;
  const content = msg['content'];
  const texts = Array.isArray(content) ? content.map(textOf) : [textOf(content)];

  if (msg['role'] === 'system') {
    const text = texts.join('\n');
    const skillsAt = text.indexOf(SKILLS_HEADING);
    if (!text.startsWith(ENV_HEADING) && skillsAt === -1) { return false; }
    const mcpAt = text.indexOf(MCP_HEADING);
    const headings = [mcpAt, skillsAt].filter(h => h >= 0);
    const mcpLen    = mcpAt    >= 0 ? sectionLength(text, mcpAt, headings)    : 0;
    const skillsLen = skillsAt >= 0 ? sectionLength(text, skillsAt, headings) : 0;
    parts.mcpInstructions = tokens(mcpLen, CHARS_PER_TOKEN_TEXT);
    parts.skills          = tokens(skillsLen, CHARS_PER_TOKEN_TEXT);
    parts.environment     = tokens(text.length - mcpLen - skillsLen, CHARS_PER_TOKEN_TEXT);
    return true;
  }

  if (msg['role'] === 'user') {
    const memText = texts.find(t => t.startsWith(MEMORY_REMINDER));
    if (!memText) { return false; }
    parts.memoryFiles = tokens(memText.length, CHARS_PER_TOKEN_MEMORY);
    parts.memory = parseMemoryFiles(memText);
    return true;
  }

  return false;
}

/** Apply shape/blob record lines only, so old timestamps in them do not move `lastSeen` back. */
export function applyRequestRecordLines(parts: ContextParts, lines: string[]): boolean {
  let applied = false;
  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      applied = (obj['type'] === 'api-request-shape'
        ? applyRequestShape(parts, obj['shape'])
        : applyRequestBlob(parts, obj['message'])) || applied;
    } catch { /* partial or bad line */ }
  }
  return applied;
}

const RECORD_PREFIXES = ['{"type":"api-request-shape"', '{"type":"api-request-blob"'];

/**
 * Find every shape/blob record in a whole log. Seeding reads only the head and tail,
 * and these lines (tens of KB each) are written near the start of a session.
 */
export function findRequestRecordLines(content: string): string[] {
  const lines: string[] = [];
  for (const prefix of RECORD_PREFIXES) {
    let at = content.startsWith(prefix) ? 0 : content.indexOf('\n' + prefix);
    while (at !== -1) {
      const start = content[at] === '\n' ? at + 1 : at;
      const end = content.indexOf('\n', start);
      lines.push(content.slice(start, end === -1 ? undefined : end));
      at = end === -1 ? -1 : content.indexOf('\n' + prefix, end);
    }
  }
  return lines;
}
