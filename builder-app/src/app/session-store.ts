import { Injectable, computed, signal } from '@angular/core';
import type { Checkpoint } from './agent-api';

/**
 * Identity of the current conversation: which project the agent works in, and
 * which Agent SDK session is being continued.
 *
 * Shared rather than component-local because both panels need it — the chat
 * panel to resume instead of starting over, the preview panel to keep the right
 * dev server alive and to know when an edit has landed.
 */
@Injectable({ providedIn: 'root' })
export class SessionStore {
  private readonly project = signal('demo-app');
  private readonly session = signal<string | null>(null);
  private readonly rev = signal(0);
  private readonly history = signal<Checkpoint[]>([]);

  readonly projectId = this.project.asReadonly();
  readonly sessionId = this.session.asReadonly();

  /** Points this project's files can be restored to, newest first. */
  readonly checkpoints = this.history.asReadonly();

  /** Incremented when a resumed run finishes, so the preview can force a reload. */
  readonly revision = this.rev.asReadonly();

  /** A session exists, so the next prompt edits this app instead of building one. */
  readonly isFollowUp = computed(() => this.session() !== null);

  /**
   * A session id is bound to the cwd it was created in, so resuming it after the
   * operator switches projects would edit the wrong app. Changing the project
   * therefore ends the conversation and the next prompt starts a fresh one.
   */
  setProjectId(projectId: string): void {
    if (projectId === this.project()) return;
    this.project.set(projectId);
    this.session.set(null);
    // History is per-project; the new project's is loaded from the server.
    this.history.set([]);
  }

  setCheckpoints(checkpoints: Checkpoint[]): void {
    this.history.set(checkpoints);
  }

  /** Newest first, and idempotent — the same run must not add two entries. */
  addCheckpoint(checkpoint: Checkpoint): void {
    this.history.update((current) => [
      checkpoint,
      ...current.filter((entry) => entry.uuid !== checkpoint.uuid),
    ]);
  }

  setSessionId(sessionId: string): void {
    this.session.set(sessionId);
  }

  markUpdated(): void {
    this.rev.update((revision) => revision + 1);
  }
}
