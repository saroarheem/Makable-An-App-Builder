import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import dotenv from 'dotenv';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

dotenv.config({ path: path.join(serverDir, '.env'), quiet: true });

/**
 * The Agent SDK resolves credentials in precedence order and ANTHROPIC_API_KEY wins
 * over the OAuth token. If both are set the run silently bills the API key instead of
 * the Claude subscription, so treat a present ANTHROPIC_API_KEY as a hard config error
 * rather than letting it through.
 */
function readAuth(): { token: string } {
  const token = process.env['CLAUDE_CODE_OAUTH_TOKEN']?.trim();
  const apiKey = process.env['ANTHROPIC_API_KEY']?.trim();

  if (apiKey) {
    throw new Error(
      'ANTHROPIC_API_KEY is set. The Agent SDK prefers it over CLAUDE_CODE_OAUTH_TOKEN, ' +
        'so runs would bill the API key instead of the Claude subscription. ' +
        'Unset it (remove it from server/.env and from your shell) and restart.',
    );
  }

  if (!token) {
    throw new Error(
      'CLAUDE_CODE_OAUTH_TOKEN is not set. Generate one with `claude setup-token` ' +
        'and put it in server/.env (see server/.env.example).',
    );
  }

  return { token };
}

const { token } = readAuth();

const projectsDir = path.resolve(
  process.env['MAKABLE_PROJECTS_DIR'] ?? path.join(serverDir, '..', 'makable-projects'),
);

const templateDir = path.resolve(
  process.env['MAKABLE_TEMPLATE_DIR'] ?? path.join(serverDir, '..', 'template'),
);

fs.mkdirSync(projectsDir, { recursive: true });

export const env = {
  port: Number(process.env['PORT'] ?? 3000),
  claudeCodeOauthToken: token,
  /** Root of the generated apps; one subfolder per project. */
  projectsDir,
  /** Base Angular workspace new projects are scaffolded from. */
  templateDir,
} as const;
