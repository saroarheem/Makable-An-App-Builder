import { Injectable } from '@angular/core';

/** Distinguishes "server answered with an error" from "server unreachable". */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/** One Server-Sent Event from POST /api/generate. */
export interface AgentEvent {
  event: 'scaffold' | 'session' | 'progress' | 'preview' | 'checkpoint' | 'permission' | 'done' | 'error';
  data: any;
}

export interface DeployResult {
  ok: boolean;
  fileCount: number;
  sizeBytes: number;
  /** Relative URL the zip can be downloaded from. */
  download: string;
  netlify?: { url: string; deployUrl: string; state: string };
  error?: string;
}

/** Carries the partial result: the zip usually survives a failed push. */
export class DeployError extends Error {
  constructor(
    message: string,
    readonly partial: Partial<DeployResult>,
  ) {
    super(message);
    this.name = 'DeployError';
  }
}

/** Something the agent wants to do that the policy holds for a human. */
export interface PermissionPrompt {
  id: string;
  projectId: string;
  tool: string;
  summary: string;
  reason: string;
}

/** One entry in a project's history — a point its files can be restored to. */
export interface Checkpoint {
  uuid: string;
  sessionId: string;
  description: string;
  createdAt: number;
}

export interface RewindOutcome {
  checkpoint: Checkpoint;
  rewind: { canRewind: boolean; filesChanged?: string[]; insertions?: number; deletions?: number };
  build: { ok: boolean; detail?: string };
}

export interface GenerateRequest {
  prompt: string;
  projectId: string;
  resume?: string;
}

/**
 * Talks to ./server. All requests go to /api/*, which the dev server proxies
 * (see proxy.conf.json) so there is no cross-origin traffic in development.
 */
@Injectable({ providedIn: 'root' })
export class AgentApi {
  async health(): Promise<{ ok: boolean; projectsDir: string }> {
    const response = await fetch('/api/health');
    if (!response.ok) {
      throw new Error(`Health check failed: ${response.status}`);
    }
    return response.json();
  }

  /** Keeps a project's dev server off the idle sweeper while it is on screen. */
  async keepPreviewAlive(projectId: string): Promise<void> {
    await fetch(`/api/preview/${encodeURIComponent(projectId)}`).catch(() => undefined);
  }

  /**
   * Build the project as static files and package them; `target: 'netlify'`
   * also pushes it live. Slow — it runs a full production build.
   */
  async deploy(projectId: string, target: 'zip' | 'netlify'): Promise<DeployResult> {
    const response = await fetch(`/api/deploy/${encodeURIComponent(projectId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target }),
    });

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      // A failed Netlify push still returns a usable zip, so keep the payload.
      throw new DeployError(payload.error ?? `Deploy failed: ${response.status}`, payload);
    }
    return payload;
  }

  /** Answer an approval request. The agent is blocked until this lands. */
  async decidePermission(id: string, approved: boolean): Promise<void> {
    const response = await fetch(`/api/permissions/${encodeURIComponent(id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved }),
    });

    if (!response.ok) {
      throw new HttpError(response.status, await readError(response));
    }
  }

  /** A project's history, newest first. */
  async checkpoints(projectId: string): Promise<Checkpoint[]> {
    const response = await fetch(`/api/checkpoints/${encodeURIComponent(projectId)}`);
    if (!response.ok) {
      throw new HttpError(response.status, `Could not load history: ${response.status}`);
    }
    return (await response.json()).checkpoints ?? [];
  }

  /** Restore the project's files to a checkpoint. Costs no model tokens. */
  async rewind(projectId: string, uuid: string): Promise<RewindOutcome> {
    const response = await fetch(
      `/api/checkpoints/${encodeURIComponent(projectId)}/${encodeURIComponent(uuid)}/rewind`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    );

    if (!response.ok) {
      throw new HttpError(response.status, await readError(response));
    }
    return response.json();
  }

  /** Runs a generation, streaming scaffold/progress/preview events as they arrive. */
  async *generate(body: GenerateRequest, signal?: AbortSignal): AsyncGenerator<AgentEvent> {
    const response = await fetch('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });

    if (!response.ok || !response.body) {
      throw new HttpError(response.status, await readError(response));
    }

    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += value;

        // SSE frames are separated by a blank line.
        let split: number;
        while ((split = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);

          const parsed = parseFrame(frame);
          if (parsed) yield parsed;
        }
      }
    } finally {
      reader.cancel().catch(() => undefined);
    }
  }
}

/** The server sends {error} as JSON for failures; fall back to the raw body. */
async function readError(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  try {
    return JSON.parse(text).error ?? text;
  } catch {
    return text || `Request failed: ${response.status}`;
  }
}

function parseFrame(frame: string): AgentEvent | null {
  let event = 'message';
  const dataLines: string[] = [];

  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
  }

  if (dataLines.length === 0) return null;

  try {
    return { event: event as AgentEvent['event'], data: JSON.parse(dataLines.join('\n')) };
  } catch {
    return null;
  }
}
