/**
 * Supervisor for one sandboxed command.
 *
 * Runs as its own process so it can own a sandbox session scoped to a single
 * project: `SandboxManager` is a process-wide singleton and its filesystem
 * grants are session-level, so one server process cannot hold a different grant
 * per project. The server spawns one of these per build and per dev server.
 *
 *   node sandbox-runner.js npm run build      # inside MAKABLE_SANDBOX_PROJECT_DIR
 *   node sandbox-runner.js --preflight        # verify the sandbox, run nothing
 *
 * stdout/stderr are inherited from the sandboxed command, so the caller's log
 * scraping is unchanged. Writing "stop" on stdin shuts the command down and
 * tears the session back down; a force-kill skips that, leaving the session's
 * filesystem grants to be reclaimed by the next run's crash-recovery pass.
 */
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  SandboxManager,
  getDefaultWritePaths,
  VENDORED_SRT_WIN_EXE,
  type SandboxRuntimeConfig,
} from '@anthropic-ai/sandbox-runtime';

const IS_WINDOWS = process.platform === 'win32';

const projectDir = process.env['MAKABLE_SANDBOX_PROJECT_DIR'] ?? process.cwd();

const allowedDomains = (process.env['MAKABLE_SANDBOX_ALLOWED_DOMAINS'] ?? 'registry.npmjs.org')
  .split(',')
  .map((domain) => domain.trim())
  .filter((domain) => domain !== '');

function denyList(): string[] {
  try {
    const parsed = JSON.parse(process.env['MAKABLE_SANDBOX_DENY'] ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * node_modules is hardlinked from ./template, so its files share inodes — and
 * therefore their NTFS security descriptors — with the template and with every
 * other project scaffolded from it. Granting write there would hand the sandbox
 * account a way to mutate dependencies every other project resolves through.
 * Builds and dev servers do not need it: Angular caches under .angular/cache and
 * emits to dist/. Lift it only to run a real install.
 */
const allowDependencyWrites = process.env['MAKABLE_SANDBOX_ALLOW_DEPS_WRITE'] === '1';

function buildConfig(): SandboxRuntimeConfig {
  const denied = denyList();

  return {
    network: {
      allowedDomains,
      deniedDomains: [],
      // ng serve binds an ephemeral port and serves Vite's HMR socket on it.
      // Without this the dev server cannot listen at all.
      allowLocalBinding: true,
    },
    filesystem: {
      // The project's own folder, plus the temp/cache paths any toolchain needs.
      allowWrite: [projectDir, ...getDefaultWritePaths()],
      // The Node install itself, so the sandbox account can execute node/npm.
      allowRead: [projectDir, path.dirname(process.execPath)],
      denyRead: denied,
      denyWrite: [
        ...denied,
        ...(allowDependencyWrites ? [] : [path.join(projectDir, 'node_modules')]),
      ],
    },
    // The helper that performs the two-hop launch under the sandbox account.
    // It ships with the package but is not resolved implicitly — initialize()
    // fails with "no srt-win path configured" unless it is named here.
    ...(IS_WINDOWS ? { windows: { srtWin: { path: VENDORED_SRT_WIN_EXE } } } : {}),
  };
}

async function preflight(): Promise<number> {
  try {
    await SandboxManager.initialize(buildConfig());
    await SandboxManager.reset();
    return 0;
  } catch (error) {
    process.stderr.write(
      `${describeSandboxFailure(error)}\n`,
    );
    return 1;
  }
}

/** Turn an initialize() failure into something an operator can act on. */
function describeSandboxFailure(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);

  // The library's own errors usually carry the install command already; only add
  // one when it does not, so the operator is not shown two slightly different
  // instructions.
  const setup = /windows-install|bubblewrap|bwrap/i.test(detail)
    ? ''
    : IS_WINDOWS
      ? '\nInstall it once per machine (one UAC prompt):\n' +
        '  npx @anthropic-ai/sandbox-runtime windows-install\n'
      : '\nOn Linux install bubblewrap (bwrap); on macOS sandbox-exec ships with the OS.\n';

  return (
    'Sandbox unavailable, so no build or dev server was started.\n\n' +
    `${detail}\n${setup}\n` +
    'Previews deliberately fail closed rather than running a generated app ' +
    'directly on the host — see SECURITY.md.'
  );
}

async function run(argv: string[]): Promise<number> {
  try {
    await SandboxManager.initialize(buildConfig());
  } catch (error) {
    process.stderr.write(`${describeSandboxFailure(error)}\n`);
    return 1;
  }

  const wrapped = await SandboxManager.wrapWithSandboxArgv(
    argv.join(' '),
    undefined,
    undefined,
    undefined,
    projectDir,
  );

  const [command, ...args] = wrapped.argv;
  if (command === undefined) {
    process.stderr.write('Sandbox produced an empty command line.\n');
    return 1;
  }

  const child = spawn(command, args, {
    cwd: projectDir,
    windowsHide: true,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: {
      ...wrapped.env,
      // Keep the toolchain off the network for things it does not need, so the
      // allowlist stays as small as it is.
      NG_CLI_ANALYTICS: 'false',
      NO_UPDATE_NOTIFIER: '1',
      npm_config_update_notifier: 'false',
      CI: '1',
    },
  });

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    child.kill(IS_WINDOWS ? 'SIGKILL' : 'SIGTERM');
  };

  // The server asks for a graceful stop this way; a force-kill would skip
  // reset() and strand this session's filesystem grants.
  process.stdin.on('data', (chunk: Buffer) => {
    if (chunk.toString().includes('stop')) stop();
  });
  process.stdin.on('error', () => undefined);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, stop);

  const code = await new Promise<number>((resolve) => {
    child.on('error', (error) => {
      process.stderr.write(`Failed to start sandboxed command: ${error.message}\n`);
      resolve(1);
    });
    child.on('exit', (exitCode) => resolve(exitCode ?? 0));
  });

  await SandboxManager.reset().catch(() => undefined);
  return code;
}

const argv = process.argv.slice(2);

const exitCode = argv[0] === '--preflight' ? await preflight() : await run(argv);
process.exit(exitCode);
