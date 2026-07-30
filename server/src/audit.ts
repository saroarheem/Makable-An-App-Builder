import fs from 'node:fs';
import path from 'node:path';
import { env } from './env.js';
import type { Decision } from './policy.js';

/** Who made the call. */
export type DecisionSource = 'policy' | 'operator' | 'timeout' | 'aborted';

export interface AuditEntry {
  at: string;
  projectId: string;
  sessionId: string | null;
  tool: string;
  summary: string;
  /** What the policy said. */
  policy: Decision;
  /** What actually happened. */
  outcome: 'allowed' | 'denied' | 'prompted';
  source: DecisionSource;
  reason: string;
}

/**
 * One append-only JSONL file per project, kept outside the project folders.
 *
 * A generated app's dev server can write anywhere inside its own folder, so an
 * audit log stored there would be editable by the very code it is auditing.
 */
const AUDIT_DIR = path.join(env.projectsDir, '.audit');

/**
 * `<audit>/<userId>/<projectId>.jsonl`.
 *
 * The key is the tenant-scoped project key, so one tenant's log can never be
 * the same file as another's even when the project ids match.
 */
function logPath(projectKey: string): string {
  const file = path.resolve(AUDIT_DIR, `${projectKey}.jsonl`);
  if (!file.startsWith(AUDIT_DIR + path.sep)) {
    throw new Error(`Invalid project key for audit log: ${projectKey}`);
  }
  return file;
}

export function recordDecision(entry: Omit<AuditEntry, 'at'>): AuditEntry {
  const full: AuditEntry = { at: new Date().toISOString(), ...entry };

  try {
    const file = logPath(entry.projectId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(full)}\n`);
  } catch (error) {
    // Never let auditing break a run, but make the gap visible.
    console.error(`[audit] could not record decision: ${String(error)}`);
  }

  return full;
}

/** Most recent entries, newest first. */
export function readAudit(projectId: string, limit = 200): AuditEntry[] {
  let contents: string;
  try {
    contents = fs.readFileSync(logPath(projectId), 'utf8');
  } catch {
    return [];
  }

  const entries: AuditEntry[] = [];
  for (const line of contents.split('\n')) {
    if (line.trim() === '') continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // A torn final line is possible if the process died mid-append.
    }
  }

  return entries.reverse().slice(0, limit);
}
