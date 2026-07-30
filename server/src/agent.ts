import fs from 'node:fs';
import path from 'node:path';
import { query, type Options, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { env } from './env.js';

/** Project ids become directory names under makable-projects, so keep them boring. */
const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function isValidProjectId(id: string): boolean {
  return PROJECT_ID.test(id);
}

/** User ids come from the database, but the check keeps them safe as path segments. */
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A project, scoped to the tenant that owns it.
 *
 * `key` exists so registries, in-memory maps and log filenames are keyed by
 * something that already includes the owner. Two tenants may both have a project
 * called `todo-app`; keying anything by the bare project id would silently merge
 * them, and every such map is a cross-tenant leak waiting to happen.
 */
export interface ProjectRef {
  userId: string;
  projectId: string;
  key: string;
  dir: string;
}

/** Every tenant's projects live under their own directory. */
export function userProjectsDir(userId: string, options: { create?: boolean } = {}): string {
  if (!USER_ID.test(userId)) {
    throw new Error('Invalid user id.');
  }

  const dir = path.resolve(env.projectsDir, userId);
  if (!dir.startsWith(env.projectsDir + path.sep)) {
    throw new Error('Invalid user id: resolves outside makable-projects.');
  }

  if (options.create ?? false) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Resolve a project for one tenant. Rejects anything that escapes that tenant's
 * folder — including another tenant's, which is just a sibling directory.
 */
export function resolveProject(
  userId: string,
  projectId: string,
  options: { create?: boolean } = {},
): ProjectRef {
  if (!isValidProjectId(projectId)) {
    throw new Error(
      `Invalid project id "${projectId}": use lowercase letters, digits and hyphens.`,
    );
  }

  const root = userProjectsDir(userId, { create: options.create ?? true });
  const dir = path.resolve(root, projectId);
  if (!dir.startsWith(root + path.sep)) {
    throw new Error(`Invalid project id "${projectId}": resolves outside the project folder.`);
  }

  if (options.create ?? true) {
    fs.mkdirSync(dir, { recursive: true });
  }

  return { userId, projectId, key: `${userId}/${projectId}`, dir };
}

export interface RunAgentParams {
  prompt: string;
  userId: string;
  projectId: string;
  /** Session id from a previous run, to continue that conversation. */
  resume?: string | undefined;
  signal?: AbortSignal | undefined;
}

/**
 * The single entry point for Agent SDK calls. Everything the operator UI asks for
 * funnels through here so the agent is always scoped to one project directory.
 */
export function runAgent(params: RunAgentParams): AsyncIterable<SDKMessage> {
  const cwd = resolveProject(params.userId, params.projectId).dir;

  const abortController = new AbortController();
  params.signal?.addEventListener('abort', () => abortController.abort(), { once: true });

  const options: Options = {
    cwd,
    abortController,
    // Generated apps live in their own sandboxed folder; the agent needs to write freely
    // there without a human approving every edit.
    permissionMode: 'acceptEdits',
    // The subprocess inherits process.env by default, which already carries the token
    // loaded by env.ts. Set it explicitly so the dependency is visible here.
    env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: env.claudeCodeOauthToken },
    ...(params.resume ? { resume: params.resume } : {}),
  };

  return query({ prompt: params.prompt, options });
}
