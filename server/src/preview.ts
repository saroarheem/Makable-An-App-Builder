import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { env } from './env.js';
import { assertSandboxReady, requestSandboxStop, spawnSandboxed } from './sandbox.js';

const IS_WINDOWS = process.platform === 'win32';

/** How long a supervisor gets to tear its sandbox session down before a force-kill. */
const STOP_GRACE_MS = 3_000;

const READY_TIMEOUT_MS = Number(process.env['MAKABLE_PREVIEW_READY_TIMEOUT_MS'] ?? 180_000);
const BUILD_TIMEOUT_MS = Number(process.env['MAKABLE_PREVIEW_BUILD_TIMEOUT_MS'] ?? 300_000);
const IDLE_TIMEOUT_MS = Number(process.env['MAKABLE_PREVIEW_IDLE_MS'] ?? 15 * 60_000);

/** Check often enough to be responsive, but never more than once a minute. */
const SWEEP_INTERVAL_MS = Math.min(60_000, Math.max(2_000, Math.floor(IDLE_TIMEOUT_MS / 4)));

/** Effective timings, surfaced on /api/previews so they can be checked at runtime. */
export const previewConfig = {
  readyTimeoutMs: READY_TIMEOUT_MS,
  buildTimeoutMs: BUILD_TIMEOUT_MS,
  idleTimeoutMs: IDLE_TIMEOUT_MS,
  sweepIntervalMs: SWEEP_INTERVAL_MS,
} as const;

export type PreviewStatus = 'starting' | 'ready' | 'error';

export interface PreviewState {
  projectId: string;
  status: PreviewStatus;
  port: number | null;
  url: string | null;
  /** Short, user-facing reason the preview is unavailable. */
  error?: string;
  /** Compiler / npm output backing `error`, trimmed for display. */
  detail?: string;
  startedAt: number;
  lastUsedAt: number;
}

interface Entry {
  state: PreviewState;
  child: ChildProcess | null;
  /** In-flight start, so concurrent callers await one launch instead of racing. */
  starting: Promise<PreviewState> | null;
}

function publicState(entry: Entry): PreviewState {
  return { ...entry.state };
}

class PreviewManager {
  private readonly entries = new Map<string, Entry>();
  private sweeper: NodeJS.Timeout | null = null;

  /**
   * Return a running dev server for this project, starting one if needed.
   * Reuses a healthy existing server; a previously failed one is retried.
   */
  async ensure(projectId: string, projectDir: string): Promise<PreviewState> {
    const existing = this.entries.get(projectId);

    if (existing) {
      if (existing.starting) return existing.starting;

      if (existing.state.status === 'ready' && existing.child && !existing.child.killed) {
        existing.state.lastUsedAt = Date.now();
        return publicState(existing);
      }

      // Errored or dead — tear it down and start fresh.
      await this.stop(projectId);
    }

    const entry: Entry = {
      state: {
        projectId,
        status: 'starting',
        port: null,
        url: null,
        startedAt: Date.now(),
        lastUsedAt: Date.now(),
      },
      child: null,
      starting: null,
    };
    this.entries.set(projectId, entry);
    this.startSweeper();

    entry.starting = this.launch(entry, projectDir).finally(() => {
      entry.starting = null;
    });

    return entry.starting;
  }

  private async launch(entry: Entry, projectDir: string): Promise<PreviewState> {
    // Fail closed: a generated app must never end up running straight on the host.
    try {
      await assertSandboxReady();
    } catch (error) {
      return this.fail(
        entry,
        'Sandbox unavailable, so the dev server was not started.',
        error instanceof Error ? error.message : String(error),
      );
    }

    const port = await freePort();
    entry.state.port = port;

    // The dev server runs inside the sandbox but still binds a real TCP port on
    // loopback, so the browser reaches it exactly as before. The egress fence is
    // outbound-only and does not touch inbound connections to that listener.
    const child = spawnSandboxed({
      projectDir,
      argv: ['npm', 'start', '--', '--port', String(port)],
    });
    entry.child = child;
    if (child.pid !== undefined) registerProcess(entry.state.projectId, child.pid, port);

    let output = '';
    let compileFailed = false;
    // Taken from ng serve's own "Local:" line rather than assumed. Vite binds
    // `localhost`, which resolves to ::1 before 127.0.0.1 on Windows, so probing
    // a hardcoded 127.0.0.1 reports "not ready" for a server that is already up.
    let servedUrl: string | null = null;
    // Held in an object so the narrowing survives the awaits in the poll loop
    // below — a plain `let` assigned only from the callback narrows to `never`.
    const exit: { code: number | null; done: boolean } = { code: null, done: false };

    const collect = (chunk: Buffer) => {
      output += stripAnsi(chunk.toString());
      if (output.length > 40_000) output = output.slice(-40_000);
      // ng serve stays alive on a compile error and serves an overlay, so the
      // open port alone is not proof the app actually built.
      if (/bundle generation failed|\[ERROR\]/i.test(output)) compileFailed = true;

      const match = output.match(/Local:\s*(https?:\/\/\S+)/i);
      if (match?.[1]) servedUrl = match[1].replace(/\/+$/, '');
    };

    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('exit', (code) => {
      exit.code = code;
      exit.done = true;
    });

    const deadline = Date.now() + READY_TIMEOUT_MS;

    while (Date.now() < deadline) {
      if (exit.done) {
        return this.fail(entry, `ng serve exited with code ${exit.code ?? 'null'}.`, output);
      }

      const candidate: string = servedUrl ?? `http://localhost:${port}`;

      if (await responds(candidate)) {
        if (compileFailed) {
          return this.fail(
            entry,
            'ng serve started but the app failed to compile.',
            output,
            candidate,
          );
        }

        entry.state.status = 'ready';
        entry.state.url = candidate;
        entry.state.lastUsedAt = Date.now();
        delete entry.state.error;
        delete entry.state.detail;
        return publicState(entry);
      }

      if (compileFailed) {
        return this.fail(entry, 'ng serve failed to compile the app.', output);
      }

      await sleep(400);
    }

    await this.stop(entry.state.projectId);
    return this.fail(
      entry,
      `ng serve did not become ready within ${Math.round(READY_TIMEOUT_MS / 1000)}s.`,
      output,
    );
  }

  private fail(entry: Entry, message: string, output: string, url?: string): PreviewState {
    entry.state.status = 'error';
    entry.state.error = message;
    entry.state.detail = lastErrorLines(output);
    entry.state.url = url ?? null;
    return publicState(entry);
  }

  get(projectId: string): PreviewState | undefined {
    const entry = this.entries.get(projectId);
    return entry ? publicState(entry) : undefined;
  }

  list(): PreviewState[] {
    return [...this.entries.values()].map(publicState);
  }

  /** Mark a project as in use so the idle sweeper leaves it alone. */
  touch(projectId: string): void {
    const entry = this.entries.get(projectId);
    if (entry) entry.state.lastUsedAt = Date.now();
  }

  async stop(projectId: string): Promise<boolean> {
    const entry = this.entries.get(projectId);
    if (!entry) return false;

    this.entries.delete(projectId);
    if (entry.child) await stopSandboxChild(entry.child);
    unregisterProcess(projectId);
    return true;
  }

  stopAll(): void {
    for (const entry of this.entries.values()) {
      if (entry.child) killTree(entry.child);
    }
    this.entries.clear();
    writeRegistry([]);
  }

  private startSweeper(): void {
    if (this.sweeper) return;

    this.sweeper = setInterval(() => {
      const cutoff = Date.now() - IDLE_TIMEOUT_MS;
      for (const [projectId, entry] of this.entries) {
        if (entry.starting) continue;
        if (entry.state.lastUsedAt < cutoff) {
          console.log(`[preview] stopping idle dev server for "${projectId}"`);
          void this.stop(projectId);
        }
      }
      if (this.entries.size === 0 && this.sweeper) {
        clearInterval(this.sweeper);
        this.sweeper = null;
      }
    }, SWEEP_INTERVAL_MS);

    // Never hold the process open just to run the sweeper.
    this.sweeper.unref();
  }
}

export const previews = new PreviewManager();

// ---------------------------------------------------------------------------
// Crash-safe registry
//
// Signal handlers are not enough. `tsx watch` force-kills the server on reload
// and a crash skips them entirely, either of which strands an ng serve holding a
// port forever. Recording pid+port on disk lets the next startup reap whatever
// the previous process left behind.
// ---------------------------------------------------------------------------

const REGISTRY_PATH = path.join(env.projectsDir, '.preview-registry.json');

interface RegistryEntry {
  projectId: string;
  pid: number;
  port: number;
  startedAt: number;
}

function readRegistry(): RegistryEntry[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeRegistry(entries: RegistryEntry[]): void {
  try {
    fs.writeFileSync(REGISTRY_PATH, `${JSON.stringify(entries, null, 2)}\n`);
  } catch {
    // A registry we cannot persist only costs us reaping on the next boot.
  }
}

function registerProcess(projectId: string, pid: number, port: number): void {
  const entries = readRegistry().filter((entry) => entry.projectId !== projectId);
  entries.push({ projectId, pid, port, startedAt: Date.now() });
  writeRegistry(entries);
}

function unregisterProcess(projectId: string): void {
  writeRegistry(readRegistry().filter((entry) => entry.projectId !== projectId));
}

/**
 * Find whatever is currently listening on a port.
 *
 * Reaping cannot go by the recorded pid: `shell: true` (required to spawn npm.cmd
 * on Windows) makes `child.pid` the cmd.exe wrapper, and a crash kills the wrapper
 * while its ng serve grandchild survives holding the port. The port is the stable
 * identifier, so resolve the live listener and kill that instead.
 */
function findListenerPid(port: number): number | null {
  try {
    if (IS_WINDOWS) {
      // No `-p tcp`: that filters to IPv4, and Vite binds `localhost` which
      // resolves to ::1 first on Windows, so the listener is IPv6-only and the
      // filtered output is empty.
      const out = execFileSync('netstat', ['-ano'], {
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
      });
      const pattern = new RegExp(`^\\s*TCP\\s+\\S+:${port}\\s+\\S+\\s+LISTENING\\s+(\\d+)`, 'm');
      const match = out.match(pattern);
      return match?.[1] ? Number(match[1]) : null;
    }

    const out = execFileSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    const first = out.trim().split('\n')[0];
    return first ? Number(first) : null;
  } catch {
    return null;
  }
}

/**
 * Only reap something that still looks like our dev server. PIDs get recycled, so
 * existence alone is not enough to justify killing a process we do not own.
 */
function isLiveNodeProcess(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;

  try {
    if (IS_WINDOWS) {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      });
      return /^"node\.exe"/i.test(out.trim());
    }
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function reapStalePreviews(): void {
  const entries = readRegistry();
  if (entries.length === 0) return;

  for (const entry of entries) {
    // Prefer the live listener over the recorded pid — see findListenerPid.
    const pid = findListenerPid(entry.port) ?? entry.pid;
    if (!isLiveNodeProcess(pid)) continue;

    console.log(
      `[preview] reaping orphaned dev server for "${entry.projectId}" ` +
        `(pid ${pid}, port ${entry.port}) left by a previous run`,
    );
    try {
      if (IS_WINDOWS) {
        execFileSync('taskkill', ['/pid', String(pid), '/t', '/f'], {
          timeout: 10_000,
          windowsHide: true,
          stdio: 'ignore',
        });
      } else {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          process.kill(pid, 'SIGKILL');
        }
      }
    } catch {
      // Already gone, or not ours to kill.
    }
  }

  writeRegistry([]);
}

reapStalePreviews();

export interface BuildResult {
  ok: boolean;
  output: string;
}

/**
 * Production build check. The agent is told to leave the build green; running it
 * here means a broken project surfaces as a clear error instead of a dev server
 * that boots and then shows a compile overlay.
 */
export async function runBuild(
  projectDir: string,
  extraArgs: readonly string[] = [],
): Promise<BuildResult> {
  try {
    await assertSandboxReady();
  } catch (error) {
    return { ok: false, output: error instanceof Error ? error.message : String(error) };
  }

  return new Promise((resolve) => {
    // `--` so npm forwards the flags to ng rather than consuming them itself.
    const argv = ['npm', 'run', 'build', ...(extraArgs.length > 0 ? ['--', ...extraArgs] : [])];
    const child = spawnSandboxed({ projectDir, argv });

    let output = '';
    const collect = (chunk: Buffer) => {
      output += stripAnsi(chunk.toString());
      if (output.length > 40_000) output = output.slice(-40_000);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);

    const timer = setTimeout(() => {
      killTree(child);
      resolve({ ok: false, output: `${output}\n\nTimed out after ${BUILD_TIMEOUT_MS}ms.` });
    }, BUILD_TIMEOUT_MS);
    timer.unref();

    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, output: `${output}\n\n${error.message}` });
    });

    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, output });
    });
  });
}

/**
 * Ask the supervisor to stop, then make sure it did.
 *
 * Graceful first because only the supervisor can run `SandboxManager.reset()`,
 * which removes the filesystem grants that session stamped on the project
 * folder. A force-kill skips that and leaves them for the next run's
 * crash-recovery pass to reclaim.
 */
function stopSandboxChild(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.killed || child.exitCode !== null) {
    return Promise.resolve();
  }

  requestSandboxStop(child);

  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      killTree(child);
      resolve();
    }, STOP_GRACE_MS);
    timer.unref();

    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * The supervisor spawns the sandbox broker, which spawns npm, which spawns ng —
 * so signalling the top of the chain alone orphans the dev server, exactly the
 * failure mode that left a stray process squatting on port 4200.
 */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.killed) return;

  try {
    if (IS_WINDOWS) {
      spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } else {
      process.kill(-child.pid, 'SIGTERM');
    }
  } catch {
    // Already gone.
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close(() => reject(new Error('Could not determine a free port.')));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

async function responds(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/`, { signal: AbortSignal.timeout(2000) });
    return response.status < 500;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\[[0-9;]*[A-Za-z]/g, '');
}

/** Keep the tail of the output — the useful part of a compiler failure. */
function lastErrorLines(output: string, limit = 40): string {
  return output.trim().split('\n').slice(-limit).join('\n').trim();
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    previews.stopAll();
    process.exit(0);
  });
}
process.on('exit', () => previews.stopAll());
