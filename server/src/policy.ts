import fs from 'node:fs';
import path from 'node:path';

/**
 * What may happen without asking, and what the operator has to approve.
 *
 * `deny` is reserved for things that cannot be made safe by approving them —
 * everything else the agent might want is an `ask`, so the operator decides
 * with the full command in front of them rather than the run failing opaquely.
 */
export type Decision = 'allow' | 'ask' | 'deny';

export interface Verdict {
  decision: Decision;
  /** Short label for the prompt and the audit log, e.g. "npm install lodash". */
  summary: string;
  /** Why the policy landed here, shown to the operator. */
  reason: string;
}

export interface PolicyContext {
  projectDir: string;
}

/** Shell commands that need no approval. */
const ALLOWED_COMMANDS = ['npm run build', 'npm start'] as const;

/** `ng generate` schematics that need no approval. */
const ALLOWED_SCHEMATICS = ['component', 'service', 'pipe'] as const;

/** Chaining and redirection: the parts cannot be judged separately. */
const SHELL_METACHARACTERS = /[;&|><`]|\$\(/;

const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'NotebookEdit']);
/** Reach the network directly, so they sit outside the sandbox's egress fence. */
const NETWORK_TOOLS = new Set(['WebFetch', 'WebSearch']);

const INSTALL_COMMANDS: ReadonlyArray<{ prefix: string; packagesFrom: number }> = [
  { prefix: 'npm install', packagesFrom: 2 },
  { prefix: 'npm i', packagesFrom: 2 },
  { prefix: 'npm add', packagesFrom: 2 },
  { prefix: 'yarn add', packagesFrom: 2 },
  { prefix: 'pnpm add', packagesFrom: 2 },
  { prefix: 'pnpm install', packagesFrom: 2 },
  { prefix: 'bun add', packagesFrom: 2 },
];

/** Decide what to do with one tool call. Pure apart from reading package.json. */
export function evaluate(toolName: string, input: unknown, context: PolicyContext): Verdict {
  const fields = (input ?? {}) as Record<string, unknown>;

  if (SHELL_TOOLS.has(toolName)) {
    return evaluateCommand(typeof fields['command'] === 'string' ? fields['command'].trim() : '', context);
  }

  if (READ_TOOLS.has(toolName) || WRITE_TOOLS.has(toolName)) {
    return evaluatePath(toolName, fields, context);
  }

  if (NETWORK_TOOLS.has(toolName)) {
    return {
      decision: 'ask',
      summary: `${toolName} ${String(fields['url'] ?? fields['query'] ?? '')}`.trim(),
      reason: 'Reaches the network directly, outside the sandbox’s egress allowlist.',
    };
  }

  return {
    decision: 'ask',
    summary: toolName,
    reason: `${toolName} is not covered by the generation policy.`,
  };
}

function evaluatePath(
  toolName: string,
  fields: Record<string, unknown>,
  context: PolicyContext,
): Verdict {
  // Read takes file_path; Glob/Grep take an optional path that defaults to cwd.
  const raw = fields['file_path'] ?? fields['path'] ?? fields['notebook_path'];
  const isWrite = WRITE_TOOLS.has(toolName);

  if (typeof raw !== 'string' || raw === '') {
    // No path means the project directory itself.
    return {
      decision: 'allow',
      summary: toolName,
      reason: 'Scoped to the project folder.',
    };
  }

  const target = path.resolve(context.projectDir, raw);
  if (contains(context.projectDir, target)) {
    return {
      decision: 'allow',
      summary: `${toolName} ${relative(context.projectDir, target)}`,
      reason: 'Inside the project folder.',
    };
  }

  return {
    decision: 'ask',
    summary: `${toolName} ${target}`,
    reason: `${isWrite ? 'Writes' : 'Reads'} outside the project folder.`,
  };
}

function evaluateCommand(command: string, context: PolicyContext): Verdict {
  if (command === '') {
    return { decision: 'deny', summary: '(empty command)', reason: 'No command was given.' };
  }

  const summary = command;

  if (SHELL_METACHARACTERS.test(command)) {
    return {
      decision: 'ask',
      summary,
      reason: 'Chains or redirects, so the parts cannot be checked individually.',
    };
  }

  // `ng add` runs a schematic that installs a package and rewrites config, so it
  // always needs approval even when the package is already a dependency.
  if (matches(command, 'npx ng add') || matches(command, 'ng add')) {
    return {
      decision: 'ask',
      summary,
      reason: 'Runs an `ng add` schematic: installs a package and edits workspace config.',
    };
  }

  for (const install of INSTALL_COMMANDS) {
    if (!matches(command, install.prefix)) continue;

    const requested = packageNames(command, install.packagesFrom);
    if (requested.length === 0) {
      return {
        decision: 'allow',
        summary,
        reason: 'Installs the dependencies already listed in package.json.',
      };
    }

    const unlisted = requested.filter((name) => !isListed(name, context.projectDir));
    if (unlisted.length === 0) {
      return {
        decision: 'allow',
        summary,
        reason: 'Every package is already listed in package.json.',
      };
    }

    return {
      decision: 'ask',
      summary,
      reason: `Installs ${unlisted.length === 1 ? 'a package' : 'packages'} not in package.json: ${unlisted.join(', ')}.`,
    };
  }

  if (matches(command, 'npx ng generate') || matches(command, 'ng generate')) {
    const schematic = tokens(command)[matches(command, 'npx ng generate') ? 3 : 2];
    if (schematic !== undefined && (ALLOWED_SCHEMATICS as readonly string[]).includes(schematic)) {
      return { decision: 'allow', summary, reason: `Generates ${schematic} scaffolding.` };
    }
    return {
      decision: 'ask',
      summary,
      reason: `Only ${ALLOWED_SCHEMATICS.join(', ')} schematics run without approval.`,
    };
  }

  for (const allowed of ALLOWED_COMMANDS) {
    if (command === allowed || command.startsWith(`${allowed} `)) {
      return { decision: 'allow', summary, reason: 'On the build/serve allowlist.' };
    }
  }

  return {
    decision: 'ask',
    summary,
    reason: 'Not on the shell allowlist.',
  };
}

/** True when `command` is `prefix` or `prefix` followed by more tokens. */
function matches(command: string, prefix: string): boolean {
  return command === prefix || command.startsWith(`${prefix} `);
}

function tokens(command: string): string[] {
  return command.split(/\s+/).filter((token) => token !== '');
}

/** Package names in an install command — flags and their values are skipped. */
function packageNames(command: string, from: number): string[] {
  return tokens(command)
    .slice(from)
    .filter((token) => !token.startsWith('-'));
}

function isListed(request: string, projectDir: string): boolean {
  // Strip a version range: "lodash@^4" is still the lodash dependency.
  const at = request.lastIndexOf('@');
  const name = at > 0 ? request.slice(0, at) : request;

  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8'));
    return (
      Object.hasOwn(pkg.dependencies ?? {}, name) || Object.hasOwn(pkg.devDependencies ?? {}, name)
    );
  } catch {
    // No readable package.json — treat everything as unlisted and ask.
    return false;
  }
}

function contains(directory: string, target: string): boolean {
  const root = path.resolve(directory);
  return target === root || target.startsWith(root + path.sep);
}

function relative(directory: string, target: string): string {
  return path.relative(directory, target).replace(/\\/g, '/') || '.';
}
