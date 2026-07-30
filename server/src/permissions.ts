import { randomUUID } from 'node:crypto';

/** How long the agent waits for the operator before the request is denied. */
const TIMEOUT_MS = Number(process.env['MAKABLE_PERMISSION_TIMEOUT_MS'] ?? 5 * 60_000);

export const permissionConfig = { timeoutMs: TIMEOUT_MS } as const;

/** What the UI is asked to approve. */
export interface PermissionPrompt {
  id: string;
  projectId: string;
  tool: string;
  summary: string;
  reason: string;
}

export interface PermissionOutcome {
  approved: boolean;
  source: 'operator' | 'timeout' | 'aborted';
  /** Operator-supplied note, or why it resolved without them. */
  note?: string;
}

interface Pending {
  prompt: PermissionPrompt;
  settle: (outcome: PermissionOutcome) => void;
}

/**
 * Holds the requests waiting on an operator.
 *
 * The agent is blocked while one is open, so every path out of `request()`
 * settles: an answer, the timeout, or the run being aborted. Failing to settle
 * would park the tool call indefinitely — the SDK has no deadline of its own.
 */
class PermissionBroker {
  private readonly pending = new Map<string, Pending>();

  /** Open a request and wait. `notify` receives the prompt to send to the UI. */
  request(
    prompt: Omit<PermissionPrompt, 'id'>,
    options: { signal?: AbortSignal; notify: (prompt: PermissionPrompt) => void },
  ): Promise<PermissionOutcome> {
    const full: PermissionPrompt = { id: randomUUID(), ...prompt };

    return new Promise<PermissionOutcome>((resolve) => {
      let done = false;
      const settle = (outcome: PermissionOutcome) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        this.pending.delete(full.id);
        resolve(outcome);
      };

      const timer = setTimeout(
        () => settle({ approved: false, source: 'timeout', note: `No answer within ${Math.round(TIMEOUT_MS / 1000)}s.` }),
        TIMEOUT_MS,
      );
      timer.unref();

      const onAbort = () => settle({ approved: false, source: 'aborted', note: 'The run was stopped.' });
      options.signal?.addEventListener('abort', onAbort, { once: true });

      this.pending.set(full.id, { prompt: full, settle });

      // Notify only once the request can actually be answered.
      options.notify(full);

      if (options.signal?.aborted) onAbort();
    });
  }

  /** Answer an open request. False when it is unknown or already settled. */
  resolve(id: string, approved: boolean, note?: string): boolean {
    const entry = this.pending.get(id);
    if (entry === undefined) return false;

    entry.settle({ approved, source: 'operator', ...(note === undefined ? {} : { note }) });
    return true;
  }

  list(projectId?: string): PermissionPrompt[] {
    return [...this.pending.values()]
      .map((entry) => entry.prompt)
      .filter((prompt) => projectId === undefined || prompt.projectId === projectId);
  }
}

export const permissions = new PermissionBroker();
