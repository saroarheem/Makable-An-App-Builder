import { ChangeDetectionStrategy, Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AgentApi, HttpError, type Checkpoint, type PermissionPrompt } from '../agent-api';
import { PreviewStore } from '../preview-store';
import { SessionStore } from '../session-store';

export interface ChatMessage {
  role: 'operator' | 'agent' | 'system' | 'tool';
  text: string;
}

@Component({
  selector: 'app-chat-panel',
  imports: [FormsModule],
  templateUrl: './chat-panel.html',
  styleUrl: './chat-panel.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ChatPanel {
  private readonly api = inject(AgentApi);
  private readonly preview = inject(PreviewStore);
  private readonly session = inject(SessionStore);

  protected readonly projectId = this.session.projectId;
  protected readonly isFollowUp = this.session.isFollowUp;
  protected readonly draft = signal('');
  protected readonly messages = signal<ChatMessage[]>([]);
  protected readonly busy = signal(false);

  protected readonly checkpoints = this.session.checkpoints;
  protected readonly showHistory = signal(false);
  protected readonly restoring = signal<string | null>(null);

  /** Approvals the agent is currently blocked on. */
  protected readonly pending = signal<PermissionPrompt[]>([]);
  protected readonly deciding = signal<string | null>(null);

  protected readonly canSend = computed(
    () => this.draft().trim() !== '' && this.projectId() !== '',
  );

  private abort: AbortController | null = null;

  constructor() {
    // History belongs to the project, so it reloads whenever that changes.
    effect(() => {
      const projectId = this.projectId();
      if (projectId === '') return;

      void this.api
        .checkpoints(projectId)
        .then((checkpoints) => this.session.setCheckpoints(checkpoints))
        .catch(() => undefined);
    });
  }

  protected async send(): Promise<void> {
    const prompt = this.draft().trim();
    // Normalize before sending rather than letting the server reject the id:
    // the prompt has already been typed by then, so a 400 costs the operator
    // their message.
    const projectId = this.commitProjectId();
    if (prompt === '' || projectId === '' || this.busy()) return;

    // Sending the session id from the previous run is what makes this an edit:
    // the server passes it to the SDK as `resume`, so the agent continues the
    // same conversation against the same cwd instead of building a new app.
    const resume = this.session.sessionId();

    this.draft.set('');
    this.append({ role: 'operator', text: prompt });
    this.busy.set(true);
    this.abort = new AbortController();

    try {
      for await (const event of this.api.generate(
        { prompt, projectId, ...(resume ? { resume } : {}) },
        this.abort.signal,
      )) {
        this.handle(event, resume !== null);
      }
    } catch (error) {
      if (!this.abort.signal.aborted) {
        // A status means the server refused the request outright, so nothing
        // ran — take the send back instead of stranding the prompt in the
        // transcript and making the operator retype it.
        if (error instanceof HttpError) this.retract(prompt);
        this.append({ role: 'system', text: describe(error) });
      }
    } finally {
      this.busy.set(false);
      this.abort = null;
      // Anything still open belongs to a run that is over; the server has
      // already settled those requests as aborted.
      this.pending.set([]);
    }
  }

  /** Answer an approval request. The agent resumes as soon as this lands. */
  protected async decide(prompt: PermissionPrompt, approved: boolean): Promise<void> {
    if (this.deciding() !== null) return;

    this.deciding.set(prompt.id);
    try {
      await this.api.decidePermission(prompt.id, approved);
      this.append({
        role: 'system',
        text: `${approved ? 'Approved' : 'Declined'}: ${prompt.summary}`,
      });
    } catch (error) {
      this.append({ role: 'system', text: describe(error) });
    } finally {
      this.pending.update((current) => current.filter((entry) => entry.id !== prompt.id));
      this.deciding.set(null);
    }
  }

  private handle(event: { event: string; data: any }, wasEdit: boolean): void {
    const data = event.data;

    switch (event.event) {
      case 'scaffold':
        if (data.created) {
          this.append({
            role: 'system',
            text: `Created project from template (${Math.round(data.durationMs / 1000)}s).`,
          });
        }
        break;

      case 'session':
        this.session.setSessionId(data.sessionId);
        break;

      case 'progress':
        this.append({ role: data.kind === 'text' ? 'agent' : 'tool', text: data.text });
        break;

      case 'preview':
        this.preview.set({
          projectId: data.projectId,
          status: data.status,
          url: data.url,
          error: data.error,
          detail: data.detail,
          reused: data.reused,
        });
        if (data.status === 'error') {
          this.append({ role: 'system', text: data.error ?? 'Preview failed to start.' });
        }
        break;

      case 'checkpoint':
        this.session.addCheckpoint(data);
        break;

      case 'permission':
        this.pending.update((current) => [...current, data]);
        break;

      case 'error':
        this.append({ role: 'system', text: data.message });
        break;

      case 'done':
        if (!data.ok) {
          this.append({ role: 'system', text: `Run ended: ${data.subtype}` });
        } else if (wasEdit) {
          // ng serve live-reloads on its own, but an edit reuses the preview at
          // the same URL, so nothing forces the iframe to re-fetch. Only after
          // an edit: a first build gets a fresh URL and loads once already.
          this.session.markUpdated();
        }
        break;
    }
  }

  protected stop(): void {
    this.abort?.abort();
  }

  protected toggleHistory(): void {
    this.showHistory.update((shown) => !shown);
  }

  protected clockTime(checkpoint: Checkpoint): string {
    return new Date(checkpoint.createdAt).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  /**
   * Put the project's files back to how they were at this point in its history.
   *
   * Only files are restored — the agent's conversation still contains the turns
   * that came after, so a follow-up prompt continues from the same context.
   */
  protected async restore(checkpoint: Checkpoint): Promise<void> {
    if (this.busy() || this.restoring() !== null) return;

    this.restoring.set(checkpoint.uuid);
    try {
      const outcome = await this.api.rewind(this.projectId(), checkpoint.uuid);

      const changed = outcome.rewind.filesChanged?.length ?? 0;
      this.append({
        role: 'system',
        text:
          `Restored to "${checkpoint.description}"` +
          (changed > 0 ? ` — ${changed} file${changed === 1 ? '' : 's'} changed.` : '.') +
          (outcome.build.ok ? '' : ' The build fails at this point.'),
      });

      // ng serve rebuilds from the restored files on its own, but the preview
      // keeps its URL, so nothing would make the iframe re-fetch.
      this.session.markUpdated();
    } catch (error) {
      this.append({ role: 'system', text: describe(error) });
    } finally {
      this.restoring.set(null);
    }
  }

  /**
   * Rewrites what the operator types into an id the server will accept. The
   * element is written back directly: normalizing "-" to "" leaves the signal
   * unchanged, so the `[value]` binding alone would let the input drift out of
   * sync with the state actually being sent.
   */
  protected onProjectInput(event: Event): void {
    const input = event.target as HTMLInputElement;
    const normalized = toProjectId(input.value);

    if (input.value !== normalized) {
      const caret = input.selectionStart ?? input.value.length;
      const adjusted = Math.max(0, caret + normalized.length - input.value.length);
      input.value = normalized;
      input.setSelectionRange(adjusted, adjusted);
    }

    this.session.setProjectId(normalized);
  }

  /** Settle the field — drops a hyphen left dangling mid-word while typing. */
  protected commitProjectId(): string {
    const id = finalizeProjectId(this.projectId());
    this.session.setProjectId(id);
    return id;
  }

  /** Undo a send nothing came of: give the prompt back and drop its bubble. */
  private retract(prompt: string): void {
    this.messages.update((current) => {
      const last = current.at(-1);
      return last?.role === 'operator' && last.text === prompt ? current.slice(0, -1) : current;
    });
    if (this.draft() === '') this.draft.set(prompt);
  }

  /** Enter sends, Shift+Enter inserts a newline. */
  protected onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void this.send();
    }
  }

  private append(message: ChatMessage): void {
    this.messages.update((current) => [...current, message]);
  }
}

/**
 * The server accepts /^[a-z0-9][a-z0-9-]{0,63}$/ and nothing else, since the id
 * becomes a directory name and the generated package.json name. Converting as
 * the operator types keeps "Blog-Site" and "todo_app" from ever reaching it.
 */
export function toProjectId(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+/, '') // must open with a letter or digit
    .replace(/-{2,}/g, '-')
    .slice(0, 64);
}

/** As above, plus the trailing hyphen that `toProjectId` leaves typable. */
export function finalizeProjectId(raw: string): string {
  return toProjectId(raw).replace(/-+$/, '');
}

function describe(error: unknown): string {
  // A response with a status means the server answered — don't send the operator
  // looking for a process that is already running.
  if (error instanceof HttpError) {
    return `Server returned ${error.status}: ${error.message}`;
  }
  const detail = error instanceof Error ? error.message : String(error);
  return `Could not reach the server (${detail}). Is ./server running on port 3000?`;
}
