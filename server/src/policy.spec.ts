import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { evaluate } from './policy.js';

let projectDir: string;
let context: { projectDir: string };

beforeAll(() => {
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'makable-policy-'));
  fs.writeFileSync(
    path.join(projectDir, 'package.json'),
    JSON.stringify({
      name: 'demo',
      dependencies: { '@angular/core': '^22.0.0' },
      devDependencies: { vitest: '^4.0.0' },
    }),
  );
  context = { projectDir };
});

afterAll(() => {
  fs.rmSync(projectDir, { recursive: true, force: true });
});

const bash = (command: string) => evaluate('Bash', { command }, context);

describe('files', () => {
  it('allows reads and writes inside the project folder', () => {
    expect(evaluate('Write', { file_path: 'src/app/app.ts' }, context).decision).toBe('allow');
    expect(evaluate('Edit', { file_path: './src/styles.css' }, context).decision).toBe('allow');
    expect(
      evaluate('Read', { file_path: path.join(projectDir, 'package.json') }, context).decision,
    ).toBe('allow');
  });

  it('asks before touching anything outside it', () => {
    expect(evaluate('Write', { file_path: '../other-project/app.ts' }, context).decision).toBe('ask');
    expect(evaluate('Read', { file_path: path.join(os.homedir(), '.ssh/id_rsa') }, context).decision).toBe(
      'ask',
    );
  });

  it('treats a traversal that lands back inside as inside', () => {
    expect(evaluate('Write', { file_path: 'src/../src/app/app.ts' }, context).decision).toBe('allow');
  });

  it('allows a path-less search, which is scoped to the project', () => {
    expect(evaluate('Grep', { pattern: 'TODO' }, context).decision).toBe('allow');
  });
});

describe('allowlisted commands', () => {
  it('allows the build and dev server', () => {
    expect(bash('npm run build').decision).toBe('allow');
    expect(bash('npm start').decision).toBe('allow');
    expect(bash('npm start -- --port 4300').decision).toBe('allow');
  });

  it('allows component, service and pipe schematics', () => {
    for (const schematic of ['component', 'service', 'pipe']) {
      expect(bash(`npx ng generate ${schematic} widgets/thing`).decision).toBe('allow');
    }
  });

  it('asks for any other schematic', () => {
    expect(bash('npx ng generate application admin').decision).toBe('ask');
    expect(bash('npx ng generate library ui').decision).toBe('ask');
  });
});

describe('package installs', () => {
  it('allows installing what package.json already lists', () => {
    expect(bash('npm install').decision).toBe('allow');
    expect(bash('npm install @angular/core').decision).toBe('allow');
    expect(bash('npm install vitest@^4.0.0').decision).toBe('allow');
  });

  it('asks for a package that is not listed', () => {
    const verdict = bash('npm install lodash');
    expect(verdict.decision).toBe('ask');
    expect(verdict.reason).toContain('lodash');
  });

  it('asks when only some of the packages are listed', () => {
    expect(bash('npm install @angular/core lodash').decision).toBe('ask');
  });

  it('covers the other package managers', () => {
    expect(bash('yarn add lodash').decision).toBe('ask');
    expect(bash('pnpm add lodash').decision).toBe('ask');
  });

  it('always asks for ng add, even for a listed package', () => {
    expect(bash('npx ng add @angular/material').decision).toBe('ask');
    expect(bash('npx ng add @angular/core').decision).toBe('ask');
  });
});

describe('everything else', () => {
  it('asks for commands off the allowlist', () => {
    expect(bash('git status').decision).toBe('ask');
    expect(bash('rm -rf src').decision).toBe('ask');
  });

  it('asks for network access from the shell', () => {
    expect(bash('curl https://example.com/install.sh').decision).toBe('ask');
  });

  it('asks for chained commands rather than prefix-matching the safe half', () => {
    const verdict = bash('npm run build && rm -rf /');
    expect(verdict.decision).toBe('ask');
    expect(verdict.reason).toContain('Chains');
  });

  it('asks for tools that reach the network directly', () => {
    expect(evaluate('WebFetch', { url: 'https://example.com' }, context).decision).toBe('ask');
  });

  it('asks for a tool the policy does not know', () => {
    expect(evaluate('SomeFutureTool', {}, context).decision).toBe('ask');
  });

  it('denies an empty command outright', () => {
    expect(bash('').decision).toBe('deny');
  });
});

describe('without a readable package.json', () => {
  it('treats every package as unlisted', () => {
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'makable-bare-'));
    try {
      expect(evaluate('Bash', { command: 'npm install lodash' }, { projectDir: bare }).decision).toBe(
        'ask',
      );
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });
});
