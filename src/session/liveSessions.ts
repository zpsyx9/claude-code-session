import * as fs   from 'fs';
import * as path from 'path';
import { CLAUDE_DIR } from './claudeEnvironment';

export const CLAUDE_SESSIONS_DIR = path.join(CLAUDE_DIR, 'sessions');

export interface LiveSession {
  pid:       number;
  sessionId: string;
  cwd:       string;
  status:    string;
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Claude Code keeps one `<pid>.json` per running process in ~/.claude/sessions/.
 * This is not a documented API. A crash can leave a stale file, so the pid is
 * checked too. Returns undefined when the folder is missing (older Claude Code),
 * so the caller can fall back to log-file activity alone.
 */
export function readLiveSessions(
  dir = CLAUDE_SESSIONS_DIR,
  alive: (pid: number) => boolean = isPidAlive
): Map<string, LiveSession> | undefined {
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter(f => /^\d+\.json$/.test(f));
  } catch {
    return undefined;
  }

  const out = new Map<string, LiveSession>();
  for (const file of files) {
    try {
      const obj = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as Record<string, unknown>;
      const pid = obj['pid'];
      const sessionId = obj['sessionId'];
      if (typeof pid !== 'number' || typeof sessionId !== 'string' || !sessionId) { continue; }
      if (!alive(pid)) { continue; }
      out.set(sessionId, {
        pid,
        sessionId,
        cwd:    typeof obj['cwd'] === 'string' ? obj['cwd'] : '',
        status: typeof obj['status'] === 'string' ? obj['status'] : '',
      });
    } catch { /* file mid-write or removed */ }
  }
  return out;
}
