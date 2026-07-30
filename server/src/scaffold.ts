import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { env } from './env.js';

/** Never copied out of the template — either regenerated or linked separately. */
const SKIP_AT_ROOT = new Set(['node_modules', 'dist', '.angular', '.git']);

export interface ScaffoldResult {
  dir: string;
  /** False when the project already existed and was left untouched. */
  created: boolean;
  durationMs: number;
}

/**
 * Create <projectsDir>/<projectId> from ./template on first use.
 *
 * node_modules is hardlinked rather than copied: 22k files share inodes with the
 * template instead of duplicating ~207 MB per project. Package managers replace
 * files rather than mutating them in place, so a later `npm install` in one
 * project breaks its links instead of corrupting the template or its siblings.
 */
export async function ensureProjectScaffold(
  projectId: string,
  projectDir: string,
): Promise<ScaffoldResult> {
  const started = Date.now();

  if (fs.existsSync(projectDir)) {
    return { dir: projectDir, created: false, durationMs: 0 };
  }

  if (!fs.existsSync(env.templateDir)) {
    throw new Error(
      `Template not found at ${env.templateDir}. Expected the ./template workspace to exist.`,
    );
  }

  // Build in a staging directory and rename into place, so a failure part-way
  // through never leaves a half-scaffolded folder that later looks complete.
  const staging = path.join(env.projectsDir, `.staging-${projectId}-${process.pid}-${Date.now()}`);

  try {
    await fsp.cp(env.templateDir, staging, {
      recursive: true,
      filter: (src) => {
        const rel = path.relative(env.templateDir, src);
        if (rel === '') return true;
        return !SKIP_AT_ROOT.has(rel.split(path.sep)[0]!);
      },
    });

    await linkTree(path.join(env.templateDir, 'node_modules'), path.join(staging, 'node_modules'));
    await renameProject(staging, projectId);

    await renameWithRetry(staging, projectDir);
  } catch (error) {
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  return { dir: projectDir, created: true, durationMs: Date.now() - started };
}

/**
 * Windows fails a directory rename with EPERM while any process still holds a handle
 * inside the tree — the search indexer or antivirus scanning 22k just-written files is
 * enough to trigger it, and it clears on its own within a moment.
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  const delays = [25, 50, 100, 200, 400, 800, 1200, 1600];

  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const retryable = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';

      if (!retryable || attempt >= delays.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

interface TreeEntry {
  src: string;
  dest: string;
  kind: 'file' | 'symlink';
}

/** Recreate a directory tree with hardlinks, falling back to a copy per file. */
async function linkTree(src: string, dest: string): Promise<void> {
  if (!fs.existsSync(src)) return;

  const dirs: string[] = [dest];
  const entries: TreeEntry[] = [];

  // Collect first so the concurrent phase has a bounded, known work list.
  const walk = async (from: string, to: string): Promise<void> => {
    const found = await fsp.readdir(from, { withFileTypes: true });
    for (const entry of found) {
      const childSrc = path.join(from, entry.name);
      const childDest = path.join(to, entry.name);

      if (entry.isDirectory()) {
        dirs.push(childDest);
        await walk(childSrc, childDest);
      } else if (entry.isSymbolicLink()) {
        entries.push({ src: childSrc, dest: childDest, kind: 'symlink' });
      } else if (entry.isFile()) {
        entries.push({ src: childSrc, dest: childDest, kind: 'file' });
      }
    }
  };

  await walk(src, dest);

  for (const dir of dirs) {
    await fsp.mkdir(dir, { recursive: true });
  }

  await mapLimit(entries, 64, async (entry) => {
    if (entry.kind === 'symlink') {
      const target = await fsp.readlink(entry.src);
      await fsp.symlink(target, entry.dest).catch(() => undefined);
      return;
    }

    try {
      await fsp.link(entry.src, entry.dest);
    } catch {
      // Different volume, or a filesystem without hardlinks — copy instead.
      await fsp.copyFile(entry.src, entry.dest);
    }
  });
}

async function mapLimit<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      await fn(items[cursor++]!);
    }
  });
  await Promise.all(workers);
}

/** Swap the template's identity for the project's in the generated workspace. */
async function renameProject(dir: string, projectId: string): Promise<void> {
  const pkgPath = path.join(dir, 'package.json');
  const pkg = JSON.parse(await fsp.readFile(pkgPath, 'utf8'));
  const previousName: string = pkg.name;
  pkg.name = projectId;
  await fsp.writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

  const angularPath = path.join(dir, 'angular.json');
  const angular = JSON.parse(await fsp.readFile(angularPath, 'utf8'));

  if (angular.projects?.[previousName]) {
    angular.projects[projectId] = angular.projects[previousName];
    if (projectId !== previousName) delete angular.projects[previousName];
  }

  // buildTarget values embed the project name, e.g. "template:build:production".
  const serve = angular.projects?.[projectId]?.architect?.serve?.configurations;
  for (const config of Object.values(serve ?? {}) as Array<{ buildTarget?: string }>) {
    if (typeof config.buildTarget === 'string') {
      config.buildTarget = config.buildTarget.replace(`${previousName}:`, `${projectId}:`);
    }
  }

  await fsp.writeFile(angularPath, `${JSON.stringify(angular, null, 2)}\n`);

  // Otherwise every generated app shows "Template" in the browser tab.
  const indexPath = path.join(dir, 'src', 'index.html');
  const index = await fsp.readFile(indexPath, 'utf8');
  await fsp.writeFile(indexPath, index.replace(/<title>[^<]*<\/title>/, `<title>${projectId}</title>`));
}
