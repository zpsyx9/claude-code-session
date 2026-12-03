import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs   from 'fs';
import * as os   from 'os';
import * as path from 'path';
import { readLiveSessions, isPidAlive } from '../src/session/liveSessions';

let dir: string;

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-live-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const write = (name: string, body: unknown) =>
  fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));

describe('readLiveSessions', () => {
  it('returns undefined when the folder is missing', () => {
    expect(readLiveSessions(path.join(dir, 'nope'))).toBeUndefined();
  });

  it('keeps only sessions whose pid is alive', () => {
    write('100.json', { pid: 100, sessionId: 'a', cwd: 'C:\\x', status: 'busy' });
    write('200.json', { pid: 200, sessionId: 'b', cwd: 'C:\\y', status: 'idle' });
    const live = readLiveSessions(dir, pid => pid === 100)!;
    expect([...live.keys()]).toEqual(['a']);
    expect(live.get('a')).toEqual({ pid: 100, sessionId: 'a', cwd: 'C:\\x', status: 'busy' });
  });

  it('skips bad JSON, missing fields and other files', () => {
    write('1.json', '{not json');
    write('2.json', { pid: 2 });
    write('3.key', 'x');
    write('4.json', { pid: 4, sessionId: 'd' });
    const live = readLiveSessions(dir, () => true)!;
    expect([...live.keys()]).toEqual(['d']);
    expect(live.get('d')!.status).toBe('');
  });
});

describe('isPidAlive', () => {
  it('is true for this process', () => {
    expect(isPidAlive(process.pid)).toBe(true);
  });
});
