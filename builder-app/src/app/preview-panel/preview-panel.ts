import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { DomSanitizer, type SafeResourceUrl } from '@angular/platform-browser';
import { AgentApi, DeployError, type DeployResult } from '../agent-api';
import { PreviewStore } from '../preview-store';
import { SessionStore } from '../session-store';

/** How often to tell the server this preview is still on screen. */
const KEEPALIVE_MS = 60_000;

@Component({
  selector: 'app-preview-panel',
  templateUrl: './preview-panel.html',
  styleUrl: './preview-panel.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PreviewPanel {
  private readonly sanitizer = inject(DomSanitizer);
  private readonly api = inject(AgentApi);
  private readonly session = inject(SessionStore);

  protected readonly preview = inject(PreviewStore).current;
  protected readonly showDetail = signal(false);

  protected readonly deploying = signal<'zip' | 'netlify' | null>(null);
  protected readonly deployed = signal<DeployResult | null>(null);
  protected readonly deployError = signal<string | null>(null);

  /**
   * Build the project as static files and package them, optionally pushing to
   * Netlify. A full production build, so it takes a while.
   */
  protected async deploy(target: 'zip' | 'netlify'): Promise<void> {
    if (this.deploying() !== null) return;

    this.deploying.set(target);
    this.deployError.set(null);

    try {
      this.deployed.set(await this.api.deploy(this.session.projectId(), target));
    } catch (error) {
      this.deployError.set(error instanceof Error ? error.message : String(error));
      // A failed push still leaves a downloadable zip — keep offering it.
      if (error instanceof DeployError && error.partial.download) {
        this.deployed.set({ ...(error.partial as DeployResult), ok: false });
      }
    } finally {
      this.deploying.set(null);
    }
  }

  protected sizeLabel(bytes: number): string {
    return bytes < 1024 * 1024
      ? `${Math.max(1, Math.round(bytes / 1024))} kB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  /**
   * Angular sanitizes iframe src as a resource URL, so a raw string is rejected.
   * The generated app is served by its own `ng serve` on another localhost port,
   * so only loopback origins are trusted here.
   */
  protected readonly safeUrl = computed<SafeResourceUrl | null>(() => {
    const url = this.preview().url;
    if (!url) return null;

    let resolved: URL;
    try {
      resolved = new URL(url, window.location.origin);
    } catch {
      return null;
    }

    const isLoopback = resolved.hostname === 'localhost' || resolved.hostname === '127.0.0.1';
    if (!isLoopback || (resolved.protocol !== 'http:' && resolved.protocol !== 'https:')) {
      console.warn(`Refusing to preview non-loopback URL: ${url}`);
      return null;
    }

    // Belt and braces over ng serve's own live reload. The frame is cross-origin
    // (its own dev-server port), so its location cannot be reloaded from here —
    // varying the src is the one way to force a re-fetch from this side. Left
    // off the first load so the URL stays clean until an edit actually lands.
    const revision = this.session.revision();
    if (revision > 0) resolved.searchParams.set('r', String(revision));

    return this.sanitizer.bypassSecurityTrustResourceUrl(resolved.href);
  });

  constructor() {
    const destroyRef = inject(DestroyRef);
    let timer: ReturnType<typeof setInterval> | null = null;

    effect(() => {
      const status = this.preview().status;
      // From the session store, not the preview event: this is the project the
      // operator is working in now, which is what should be kept alive.
      const projectId = this.session.projectId();

      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }

      if (status === 'ready' && projectId !== '') {
        timer = setInterval(() => void this.api.keepPreviewAlive(projectId), KEEPALIVE_MS);
      }
    });

    destroyRef.onDestroy(() => {
      if (timer !== null) clearInterval(timer);
    });
  }

  protected toggleDetail(): void {
    this.showDetail.update((shown) => !shown);
  }
}
