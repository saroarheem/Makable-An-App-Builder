import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveBrowserDir, zipDirectory } from './deploy.js';

const temporary: string[] = [];

function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'makable-deploy-'));
  temporary.push(dir);
  return dir;
}

/** A project whose static build has already run. */
function builtProject(workspaceName = 'demo'): string {
  const dir = scratch();
  fs.writeFileSync(
    path.join(dir, 'angular.json'),
    JSON.stringify({ projects: { [workspaceName]: { architect: { build: { options: {} } } } } }),
  );

  const browser = path.join(dir, 'dist', workspaceName, 'browser');
  fs.mkdirSync(path.join(browser, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(browser, 'index.html'), '<!doctype html><title>demo</title>');
  fs.writeFileSync(path.join(browser, 'main-ABC123.js'), 'console.log(1)');
  fs.writeFileSync(path.join(browser, 'assets', 'logo.svg'), '<svg/>');
  return dir;
}

afterEach(() => {
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('resolveBrowserDir', () => {
  it('finds dist/<workspace-name>/browser', () => {
    const projectDir = builtProject('palette');
    expect(resolveBrowserDir(projectDir)).toBe(path.join(projectDir, 'dist', 'palette', 'browser'));
  });

  it('finds the output even when the workspace name differs from the folder', () => {
    // A project scaffolded as one id and renamed in angular.json still resolves.
    const projectDir = builtProject('renamed-workspace');
    expect(resolveBrowserDir(projectDir)).toContain(path.join('dist', 'renamed-workspace', 'browser'));
  });

  it('falls back to scanning dist when angular.json is unreadable', () => {
    const projectDir = builtProject('scanned');
    fs.writeFileSync(path.join(projectDir, 'angular.json'), 'not json');
    expect(resolveBrowserDir(projectDir)).toContain(path.join('dist', 'scanned', 'browser'));
  });

  it('explains itself when nothing was built', () => {
    const projectDir = scratch();
    expect(() => resolveBrowserDir(projectDir)).toThrow(/no static output/i);
  });

  it('rejects a dist without an index.html rather than shipping an empty site', () => {
    const projectDir = scratch();
    fs.mkdirSync(path.join(projectDir, 'dist', 'demo', 'browser'), { recursive: true });
    expect(() => resolveBrowserDir(projectDir)).toThrow(/no static output/i);
  });
});

describe('zipDirectory', () => {
  it('puts the site at the archive root, which is what a static host expects', async () => {
    const browser = resolveBrowserDir(builtProject());
    const bundle = await zipDirectory(browser);

    // Read it back rather than trusting the writer.
    const reopened = await JSZip.loadAsync(bundle.zip);
    const names = Object.keys(reopened.files).filter((name) => !reopened.files[name]!.dir).sort();

    expect(names).toEqual(['assets/logo.svg', 'index.html', 'main-ABC123.js']);
    expect(await reopened.file('index.html')!.async('string')).toContain('<title>demo</title>');
  });

  it('reports the files it packaged', async () => {
    const bundle = await zipDirectory(resolveBrowserDir(builtProject()));
    expect(bundle.files).toEqual(['assets/logo.svg', 'index.html', 'main-ABC123.js']);
    expect(bundle.zip.byteLength).toBeGreaterThan(0);
  });

  it('uses forward slashes so the archive is portable off Windows', async () => {
    const bundle = await zipDirectory(resolveBrowserDir(builtProject()));
    expect(bundle.files.every((name) => !name.includes('\\'))).toBe(true);
  });

  it('refuses to package an empty directory', async () => {
    await expect(zipDirectory(scratch())).rejects.toThrow(/nothing to package/i);
  });
});
