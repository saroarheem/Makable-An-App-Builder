import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { env } from './env.js';

/**
 * Forces plain static files with no server bundle, so the result can be dropped
 * on any static host. The template has no SSR configured, so this is what a
 * build produces anyway — passing it explicitly makes it guaranteed rather than
 * incidental, and it fails loudly if a project ever adds hybrid rendering.
 */
export const STATIC_BUILD_ARGS = ['--output-mode=static'] as const;

const NETLIFY_API = 'https://api.netlify.com/api/v1';

/**
 * The directory a static build actually emits, e.g. dist/<name>/browser.
 *
 * The name comes from angular.json rather than the project id: a project can be
 * renamed in the workspace, and the output path follows the workspace name.
 */
export function resolveBrowserDir(projectDir: string): string {
  const candidates: string[] = [];

  try {
    const angular = JSON.parse(fs.readFileSync(path.join(projectDir, 'angular.json'), 'utf8'));
    for (const [name, project] of Object.entries<any>(angular.projects ?? {})) {
      const configured = project?.architect?.build?.options?.outputPath;
      candidates.push(path.resolve(projectDir, configured ?? path.join('dist', name), 'browser'));
    }
  } catch {
    // Fall through to scanning.
  }

  // Whatever angular.json says, only an existing directory is usable.
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'index.html'))) return candidate;
  }

  const dist = path.join(projectDir, 'dist');
  for (const entry of safeReaddir(dist)) {
    const browser = path.join(dist, entry, 'browser');
    if (fs.existsSync(path.join(browser, 'index.html'))) return browser;
  }

  throw new Error(
    'The build produced no static output. Expected dist/<project>/browser/index.html — ' +
      'check that the build succeeded and that the project is not configured for SSR.',
  );
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

export interface Bundle {
  zip: Buffer;
  /** Paths inside the zip, relative to its root. */
  files: string[];
}

/**
 * Zip a directory with its contents at the archive root.
 *
 * Netlify unpacks the archive as the site itself, so index.html has to be at the
 * top level — not nested under a directory name.
 */
export async function zipDirectory(directory: string): Promise<Bundle> {
  const zip = new JSZip();
  const files: string[] = [];

  const walk = async (current: string): Promise<void> => {
    for (const entry of await fsp.readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.isFile()) continue;

      const relative = path.relative(directory, full).split(path.sep).join('/');
      zip.file(relative, await fsp.readFile(full));
      files.push(relative);
    }
  };

  await walk(directory);

  if (files.length === 0) {
    throw new Error(`Nothing to package: ${directory} is empty.`);
  }

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
  });

  return { zip: buffer, files: files.sort() };
}

export interface NetlifyDeployment {
  siteId: string;
  /** The site's stable URL. */
  url: string;
  /** This specific deploy's permalink. */
  deployUrl: string;
  state: string;
}

function netlifyToken(): string {
  const token = process.env['NETLIFY_AUTH_TOKEN']?.trim();
  if (!token) {
    throw new Error(
      'NETLIFY_AUTH_TOKEN is not set, so there is nowhere to deploy to. Create a personal ' +
        'access token at https://app.netlify.com/user/applications and put it in server/.env. ' +
        'The zip download works without it.',
    );
  }
  return token;
}

async function netlify(pathname: string, init: RequestInit = {}): Promise<any> {
  const response = await fetch(`${NETLIFY_API}${pathname}`, {
    ...init,
    headers: { Authorization: `Bearer ${netlifyToken()}`, ...(init.headers ?? {}) },
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Netlify ${init.method ?? 'GET'} ${pathname} failed (${response.status}): ${detail.slice(0, 400)}`);
  }

  return response.json();
}

/**
 * Push a built site to Netlify, reusing the project's site on later deploys so
 * its URL stays stable.
 */
export async function deployToNetlify(projectId: string, bundle: Bundle): Promise<NetlifyDeployment> {
  let siteId = readSites()[projectId];

  if (siteId !== undefined) {
    // The site may have been deleted in Netlify's UI since we recorded it.
    try {
      await netlify(`/sites/${siteId}`);
    } catch {
      siteId = undefined;
    }
  }

  if (siteId === undefined) {
    // No name: Netlify assigns a free one, so a taken subdomain can't fail the
    // very first deploy.
    const site = await netlify('/sites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    siteId = String(site.id);
    rememberSite(projectId, siteId);
  }

  const deploy = await netlify(`/sites/${siteId}/deploys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: new Uint8Array(bundle.zip),
  });

  const settled = await waitForDeploy(String(deploy.id), String(deploy.state ?? 'uploading'));

  return {
    siteId,
    url: String(settled.ssl_url ?? settled.url ?? ''),
    deployUrl: String(settled.deploy_ssl_url ?? settled.deploy_url ?? ''),
    state: String(settled.state ?? 'unknown'),
  };
}

/** Netlify processes the upload asynchronously; the URL is live once ready. */
async function waitForDeploy(deployId: string, initialState: string): Promise<any> {
  const deadline = Date.now() + 120_000;
  let latest: any = { id: deployId, state: initialState };

  while (Date.now() < deadline) {
    latest = await netlify(`/deploys/${deployId}`);
    const state = String(latest.state);

    if (state === 'ready') return latest;
    if (state === 'error') {
      throw new Error(`Netlify rejected the deploy: ${latest.error_message ?? 'unknown error'}`);
    }

    await new Promise((resolve) => setTimeout(resolve, 1500));
  }

  // Still building — hand back what we have rather than failing the request.
  return latest;
}

// ---------------------------------------------------------------------------
// Which Netlify site belongs to which project. Kept beside the other registries
// at the projects root, out of reach of the sandboxed dev servers.
// ---------------------------------------------------------------------------

const SITES_PATH = path.join(env.projectsDir, '.netlify-sites.json');

function readSites(): Record<string, string> {
  try {
    const parsed = JSON.parse(fs.readFileSync(SITES_PATH, 'utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function rememberSite(projectId: string, siteId: string): void {
  try {
    fs.writeFileSync(SITES_PATH, `${JSON.stringify({ ...readSites(), [projectId]: siteId }, null, 2)}\n`);
  } catch {
    // Only costs a new site on the next deploy.
  }
}
