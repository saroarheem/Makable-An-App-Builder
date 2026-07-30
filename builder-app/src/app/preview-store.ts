import { Injectable, computed, signal } from '@angular/core';

export type PreviewStatus = 'idle' | 'building' | 'starting' | 'ready' | 'error';

export interface PreviewInfo {
  projectId: string;
  status: PreviewStatus;
  url?: string | null;
  error?: string;
  detail?: string;
  reused?: boolean;
}

/**
 * Shared preview state. The chat panel writes it from the generate stream; the
 * preview panel renders it.
 */
@Injectable({ providedIn: 'root' })
export class PreviewStore {
  private readonly state = signal<PreviewInfo>({ projectId: '', status: 'idle' });

  readonly current = this.state.asReadonly();
  readonly status = computed(() => this.state().status);
  readonly url = computed(() => this.state().url ?? null);

  set(info: PreviewInfo): void {
    this.state.set(info);
  }

  reset(projectId: string): void {
    this.state.set({ projectId, status: 'idle' });
  }
}
