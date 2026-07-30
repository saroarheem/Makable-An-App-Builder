import fs from 'node:fs';
import path from 'node:path';
import { env } from './env.js';

export interface Checkpoint {
  /** Replayed user-message uuid — what `rewindFiles()` takes. */
  uuid: string;
  /** Session the checkpoint belongs to; rewinding resumes it. */
  sessionId: string;
  /** The operator's prompt, trimmed for display. */
  description: string;
  createdAt: number;
}

const MAX_PER_PROJECT = 50;
const DESCRIPTION_LIMIT = 120;

/**
 * Kept beside the preview registry at the projects root rather than inside a
 * project. Each project folder is writable by the sandboxed dev server, and a
 * generated app should not be able to edit its own history.
 */
const REGISTRY_PATH = path.join(env.projectsDir, '.checkpoints.json');

type Registry = Record<string, Checkpoint[]>;

function read(): Registry {
  try {
    const parsed = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function write(registry: Registry): void {
  try {
    fs.writeFileSync(REGISTRY_PATH, `${JSON.stringify(registry, null, 2)}\n`);
  } catch {
    // History we cannot persist only costs the operator the rewind list.
  }
}

/** Newest first, so the UI renders the most recent work at the top. */
export function listCheckpoints(projectId: string): Checkpoint[] {
  return read()[projectId] ?? [];
}

export function recordCheckpoint(
  projectId: string,
  checkpoint: Omit<Checkpoint, 'createdAt' | 'description'> & { description: string },
): Checkpoint {
  const entry: Checkpoint = {
    uuid: checkpoint.uuid,
    sessionId: checkpoint.sessionId,
    description: summarize(checkpoint.description),
    createdAt: Date.now(),
  };

  const registry = read();
  const existing = (registry[projectId] ?? []).filter((item) => item.uuid !== entry.uuid);

  registry[projectId] = [entry, ...existing].slice(0, MAX_PER_PROJECT);
  write(registry);

  return entry;
}

export function findCheckpoint(projectId: string, uuid: string): Checkpoint | undefined {
  return listCheckpoints(projectId).find((checkpoint) => checkpoint.uuid === uuid);
}

/** One line, bounded — the prompt can be arbitrarily long. */
function summarize(prompt: string): string {
  const flattened = prompt.trim().replace(/\s+/g, ' ');
  return flattened.length <= DESCRIPTION_LIMIT
    ? flattened
    : `${flattened.slice(0, DESCRIPTION_LIMIT - 1).trimEnd()}…`;
}
