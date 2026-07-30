import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import { env } from './env.js';

const IS_WINDOWS = process.platform === 'win32';

/**
 * Registries the toolchain legitimately needs. Everything else is refused at the
 * kernel (Windows WFP) or by the proxy, so a generated app cannot phone home.
 */
const ALLOWED_DOMAINS = (process.env['MAKABLE_SANDBOX_ALLOWED_DOMAINS'] ?? 'registry.npmjs.org')
  .split(',')
  .map((domain) => domain.trim())
  .filter((domain) => domain !== '');

/** Effective settings, surfaced on /api/health so they can be checked at runtime. */
export const sandboxConfig = {
  enabled: true,
  allowedDomains: ALLOWED_DOMAINS,
} as const;

/**
 * Where the supervisor lives. Under `tsx watch` this module is .ts and the
 * supervisor must be launched the same way; after `npm run build` both are .js.
 */
function runnerCommand(): { command: string; args: string[] } {
  const here = fileURLToPath(import.meta.url);
  const extension = path.extname(here);
  const runner = path.join(path.dirname(here), `sandbox-runner${extension}`);

  if (extension === '.ts') {
    // Dev mode: run tsx's JS entry point under this same node binary rather than
    // its .bin shim. The shim is a .cmd on Windows, which cannot be spawned
    // without `shell: true` (CVE-2024-27980) — and going through a shell breaks
    // the moment the install path contains a space, as "D:\vs code" does here.
    const tsx = path.resolve(path.dirname(here), '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
    return { command: process.execPath, args: [tsx, runner] };
  }

  return { command: process.execPath, args: [runner] };
}

/**
 * Sibling projects, so a dev server can be denied access to them explicitly.
 *
 * Every sandboxed process runs as the same `srt-sandbox` account, and the
 * filesystem grants each session adds are additive on that one account. Two
 * projects running at once would therefore both be reachable by either, were it
 * not for these per-exec denies. See SECURITY.md for the residual gap.
 */
function siblingProjectDirs(projectDir: string): string[] {
  try {
    return fs
      .readdirSync(env.projectsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => path.resolve(env.projectsDir, entry.name))
      .filter((dir) => dir !== path.resolve(projectDir));
  } catch {
    return [];
  }
}

export interface SandboxSpawnOptions {
  projectDir: string;
  /** Command tokens, e.g. ['npm', 'run', 'build']. */
  argv: readonly string[];
  stdio?: StdioOptions;
}

/**
 * Launch a command inside a sandbox scoped to one project.
 *
 * The command does not run here — it runs in a supervisor child process
 * (sandbox-runner.ts) that owns its own sandbox session. That indirection is
 * required rather than stylistic: SandboxManager is a process-wide singleton
 * whose filesystem grants are session-level, and Windows rejects per-exec
 * filesystem grants outright. One session per process is the only way to give
 * each project a grant covering just its own folder.
 */
export function spawnSandboxed(options: SandboxSpawnOptions): ChildProcess {
  for (const token of options.argv) {
    // The supervisor rebuilds these into a command line for the sandbox wrapper,
    // so refuse anything that would need quoting rather than mis-quote it.
    if (/[\s"'`$|;&<>]/.test(token)) {
      throw new Error(`Sandboxed command tokens must be plain words, got: ${JSON.stringify(token)}`);
    }
  }

  const { command, args } = runnerCommand();

  // No `shell`: every argument is passed through verbatim, so paths containing
  // spaces survive and nothing here is exposed to shell metacharacters.
  return spawn(command, [...args, ...options.argv], {
    cwd: options.projectDir,
    windowsHide: true,
    detached: !IS_WINDOWS,
    stdio: options.stdio ?? ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      MAKABLE_SANDBOX_PROJECT_DIR: options.projectDir,
      MAKABLE_SANDBOX_ALLOWED_DOMAINS: ALLOWED_DOMAINS.join(','),
      MAKABLE_SANDBOX_DENY: JSON.stringify(siblingProjectDirs(options.projectDir)),
    },
  });
}

/**
 * Ask a supervisor to shut down gracefully so it can tear down its sandbox
 * session — the ACEs it stamped on the project folder are only removed by
 * `SandboxManager.reset()`, which a force-kill skips.
 */
export function requestSandboxStop(child: ChildProcess): void {
  try {
    child.stdin?.write('stop\n');
  } catch {
    // Already gone; the caller force-kills after its grace period.
  }
}

let readiness: Promise<void> | null = null;

/**
 * Verify the sandbox is installed and working before anything is run inside it.
 *
 * Deliberately fails closed: if this rejects, no dev server and no build is
 * started. Running a generated app unsandboxed is the exact thing this feature
 * exists to prevent, so there is no fallback path.
 */
export function assertSandboxReady(): Promise<void> {
  readiness ??= runPreflight().catch((error: unknown) => {
    // Only success is cached. Clearing it here means an operator who runs the
    // installer can retry without restarting the server.
    readiness = null;
    throw error;
  });

  return readiness;
}

function runPreflight(): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const { command, args } = runnerCommand();
    const child = spawn(command, [...args, '--preflight'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let output = '';
    child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));

    child.on('error', (error) => reject(new Error(`Could not run the sandbox preflight: ${error.message}`)));
    child.on('exit', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(output.trim() || `Sandbox preflight failed with code ${code}.`));
    });
  });
}
