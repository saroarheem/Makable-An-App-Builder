import fs from 'node:fs';
import { Router } from 'express';
import { env } from './env.js';
import { runAgent, resolveProject, userProjectsDir, isValidProjectId, type ProjectRef } from './agent.js';
import {
  AuthError,
  authenticate,
  clearSessionCookie,
  createUser,
  currentUser,
  endLoginSession,
  requireUser,
  sessionTokenOf,
  setSessionCookie,
  startLoginSession,
} from './auth.js';
import { readAudit } from './audit.js';
import { permissions, permissionConfig } from './permissions.js';
import { ensureProjectScaffold } from './scaffold.js';
import { checkpointFrom, runGenerate, rewindProject, toProgress } from './generate.js';
import { findCheckpoint, listCheckpoints, recordCheckpoint } from './checkpoints.js';
import { openSse } from './sse.js';
import { previews, previewConfig, runBuild } from './preview.js';
import { STATIC_BUILD_ARGS, deployToNetlify, resolveBrowserDir, zipDirectory } from './deploy.js';
import { sandboxConfig } from './sandbox.js';

export const api = Router();

api.get('/health', (_req, res) => {
  res.json({
    ok: true,
    projectsDir: env.projectsDir,
    templateDir: env.templateDir,
    // Never echo the token itself — the UI only needs to know it resolved.
    auth: 'claude-code-oauth-token',
    sandbox: sandboxConfig,
  });
});

// ---------------------------------------------------------------------------
// Authentication. Everything below `api.use(requireUser)` is private, so a new
// endpoint is authenticated by default rather than public until someone
// remembers to guard it.
// ---------------------------------------------------------------------------

function readCredentials(req: { body?: any }): { email: string; password: string } {
  const { email, password } = req.body ?? {};
  if (typeof email !== 'string' || typeof password !== 'string') {
    throw new AuthError(400, 'Body must include "email" and "password" strings.');
  }
  return { email, password };
}

api.post('/auth/register', async (req, res) => {
  try {
    const { email, password } = readCredentials(req);
    const user = await createUser(email, password);
    setSessionCookie(res, await startLoginSession(user.id));
    res.status(201).json({ user });
  } catch (error) {
    respondToAuthError(res, error);
  }
});

api.post('/auth/login', async (req, res) => {
  try {
    const { email, password } = readCredentials(req);
    const user = await authenticate(email, password);
    setSessionCookie(res, await startLoginSession(user.id));
    res.json({ user });
  } catch (error) {
    respondToAuthError(res, error);
  }
});

api.post('/auth/logout', async (req, res) => {
  const token = sessionTokenOf(req);
  if (token !== undefined) await endLoginSession(token);
  clearSessionCookie(res);
  res.json({ ok: true });
});

function respondToAuthError(res: any, error: unknown): void {
  if (error instanceof AuthError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  console.error('[auth]', error);
  res.status(500).json({ error: 'Something went wrong signing you in.' });
}

api.use(requireUser);

// --- everything below requires a signed-in user -----------------------------

api.get('/auth/me', (req, res) => {
  res.json({ user: currentUser(req) });
});

api.get('/projects', (req, res) => {
  const user = currentUser(req);

  // Only ever lists this tenant's own directory.
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(userProjectsDir(user.id), { withFileTypes: true });
  } catch {
    entries = [];
  }

  const projects = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();

  res.json({ projects });
});

interface PromptBody {
  prompt: string;
  projectId: string;
  resume?: string | undefined;
}

/** Returns the validated body, or null after responding with a 400. */
function readPromptBody(req: { body?: any }, res: any): PromptBody | null {
  const { prompt, projectId, resume } = req.body ?? {};

  if (typeof prompt !== 'string' || prompt.trim() === '') {
    res.status(400).json({ error: 'Body must include a non-empty "prompt" string.' });
    return null;
  }
  if (typeof projectId !== 'string' || projectId === '') {
    res.status(400).json({ error: 'Body must include a "projectId" string.' });
    return null;
  }

  return { prompt, projectId, resume: typeof resume === 'string' ? resume : undefined };
}

/**
 * Scaffolds the project from ./template if needed, then runs the Agent SDK against
 * it with a frontend-only system prompt and a restricted tool set.
 *
 * Streams SSE: `session` (carries session_id), `progress` (turn-by-turn activity),
 * `error`, then `done` (repeats session_id so it can be stored for resuming).
 */
api.post('/generate', async (req, res) => {
  const body = readPromptBody(req, res);
  if (body === null) return;

  const user = currentUser(req);
  let project: ProjectRef;
  try {
    project = resolveProject(user.id, body.projectId, { create: false });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    return;
  }

  const sse = openSse(res);

  // Stop the agent if the operator navigates away or hits stop.
  const abort = new AbortController();
  res.on('close', () => abort.abort());

  let sessionId: string | null = null;
  let recordedCheckpoint: { uuid: string } | null = null;
  let result: { subtype: string; numTurns: number; durationMs: number; costUsd: number; text?: string } | null =
    null;

  try {
    const scaffold = await ensureProjectScaffold(body.projectId, project.dir);
    sse.send('scaffold', {
      projectId: body.projectId,
      projectDir: scaffold.dir,
      created: scaffold.created,
      durationMs: scaffold.durationMs,
    });

    for await (const message of runGenerate({
      prompt: body.prompt,
      projectId: body.projectId,
      projectKey: project.key,
      projectDir: project.dir,
      resume: body.resume,
      signal: abort.signal,
      // The agent is blocked until the operator answers, so the prompt goes out
      // on the stream the panel is already reading.
      onPermissionPrompt: (prompt) => sse.send('permission', prompt),
      get sessionId() {
        return sessionId ?? undefined;
      },
    })) {
      // Emitted as soon as the session exists so the client can store it even if
      // the run is interrupted before it finishes.
      const id = (message as { session_id?: string }).session_id;
      if (id && sessionId === null) {
        sessionId = id;
        sse.send('session', { sessionId, projectId: body.projectId });
      }

      // The first replayed user message is the prompt we just sent; later ones
      // are tool results. Its uuid is the checkpoint these edits can be undone
      // back to, so it is recorded before the agent has changed anything.
      const checkpoint = checkpointFrom(message);
      if (checkpoint !== null && recordedCheckpoint === null) {
        recordedCheckpoint = recordCheckpoint(project.key, {
          ...checkpoint,
          description: body.prompt,
        });
        sse.send('checkpoint', { projectId: body.projectId, ...recordedCheckpoint });
      }

      for (const progress of toProgress(message)) {
        sse.send('progress', progress);
      }

      if (message.type === 'result') {
        result = {
          subtype: message.subtype,
          numTurns: message.num_turns,
          durationMs: message.duration_ms,
          costUsd: message.total_cost_usd,
          text: message.subtype === 'success' ? message.result : undefined,
        };
      }
    }

    // The agent is done; bring up the preview before closing the stream so the
    // panel can point its iframe somewhere.
    if (result?.subtype === 'success' && !abort.signal.aborted) {
      await startPreview(sse, project);
    }

    sse.send('done', {
      ok: result?.subtype === 'success',
      subtype: result?.subtype ?? 'unknown',
      sessionId,
      projectId: body.projectId,
      numTurns: result?.numTurns,
      durationMs: result?.durationMs,
      totalCostUsd: result?.costUsd,
      result: result?.text,
      preview: previews.get(project.key) ?? null,
      checkpoint: recordedCheckpoint,
    });
  } catch (error) {
    sse.send('error', {
      message: error instanceof Error ? error.message : String(error),
      sessionId,
    });
  } finally {
    sse.end();
  }
});

/**
 * Verify the build, then start (or reuse) the project's dev server, reporting each
 * stage over the open SSE stream.
 */
async function startPreview(
  sse: { send(event: string, data: unknown): void },
  project: ProjectRef,
): Promise<void> {
  const projectId = project.projectId;
  // Run on every generation, including when a dev server is already up: a later
  // run can break the build, and reporting `reused` without checking would leave
  // the operator looking at a stale page with no error.
  sse.send('preview', { projectId, status: 'building' });

  const build = await runBuild(project.dir);
  if (!build.ok) {
    sse.send('preview', {
      projectId,
      status: 'error',
      error: '`npm run build` failed, so the preview was not updated.',
      detail: build.output.trim().split('\n').slice(-40).join('\n'),
    });
    return;
  }

  const running = previews.get(project.key);
  if (running?.status === 'ready') {
    // ng serve is watching the project, so it has already recompiled itself.
    previews.touch(project.key);
    sse.send('preview', { ...running, reused: true });
    return;
  }

  sse.send('preview', { projectId, status: 'starting' });
  const state = await previews.ensure(project.key, project.dir);
  sse.send('preview', { ...state, reused: false });
}

/**
 * The last packaged build per project, so the download and the Netlify deploy
 * ship the identical artifact instead of building twice.
 */
const bundles = new Map<string, { zip: Buffer; files: string[]; builtAt: number }>();

/**
 * Build the project as plain static files, package them, and optionally push
 * them live. `{ target: 'netlify' }` also deploys; the default only packages.
 */
api.post('/deploy/:projectId', async (req, res) => {
  const user = currentUser(req);
  const projectId = req.params.projectId;

  let project: ProjectRef;
  try {
    project = resolveProject(user.id, projectId, { create: false });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    return;
  }

  if (!fs.existsSync(project.dir)) {
    res.status(404).json({ error: `Project "${projectId}" does not exist.` });
    return;
  }

  // Runs in the project's sandbox, same as every other build.
  const build = await runBuild(project.dir, STATIC_BUILD_ARGS);
  if (!build.ok) {
    res.status(422).json({
      error: '`npm run build` failed, so there is nothing to deploy.',
      detail: build.output.trim().split('\n').slice(-40).join('\n'),
    });
    return;
  }

  let bundle;
  try {
    bundle = await zipDirectory(resolveBrowserDir(project.dir));
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    return;
  }

  bundles.set(project.key, { ...bundle, builtAt: Date.now() });

  const packaged = {
    ok: true,
    fileCount: bundle.files.length,
    sizeBytes: bundle.zip.byteLength,
    download: `/api/deploy/${encodeURIComponent(projectId)}/download`,
  };

  if (req.body?.target !== 'netlify') {
    res.json(packaged);
    return;
  }

  try {
    const deployment = await deployToNetlify(project.key, bundle);
    res.json({ ...packaged, netlify: deployment });
  } catch (error) {
    // The zip is already built and downloadable, so this is a partial success.
    res.status(502).json({
      ...packaged,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

/** Download the most recently packaged build. */
api.get('/deploy/:projectId/download', (req, res) => {
  if (!isValidProjectId(req.params.projectId)) {
    res.status(400).json({ error: 'Invalid project id.' });
    return;
  }
  const user = currentUser(req);
  const projectId = req.params.projectId;
  const bundle = bundles.get(`${user.id}/${projectId}`);

  if (bundle === undefined) {
    res.status(404).json({ error: `No packaged build for "${projectId}". Deploy it first.` });
    return;
  }

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${projectId}.zip"`);
  res.send(bundle.zip);
});

/** Answer a pending approval request. */
api.post('/permissions/:id', (req, res) => {
  const approved = req.body?.approved;
  if (typeof approved !== 'boolean') {
    res.status(400).json({ error: 'Body must include an "approved" boolean.' });
    return;
  }

  const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
  const settled = permissions.resolve(req.params.id, approved, note);

  if (!settled) {
    // Already answered, timed out, or the run was stopped.
    res.status(404).json({ error: 'That request is no longer open.' });
    return;
  }

  res.json({ ok: true, approved });
});

/** Requests still waiting — lets a reloaded panel pick up an in-flight prompt. */
api.get('/permissions', (req, res) => {
  const projectId = typeof req.query['projectId'] === 'string' ? req.query['projectId'] : undefined;
  res.json({ pending: permissions.list(projectId), config: permissionConfig });
});

/** Every policy and operator decision for the project, newest first. */
api.get('/audit/:projectId', (req, res) => {
  if (!isValidProjectId(req.params.projectId)) {
    res.status(400).json({ error: 'Invalid project id.' });
    return;
  }

  const user = currentUser(req);
  const limit = Number(req.query['limit'] ?? 200);
  res.json({
    entries: readAudit(`${user.id}/${req.params.projectId}`, Number.isFinite(limit) ? limit : 200),
  });
});

/** History for the project — one entry per generation or edit, newest first. */
api.get('/checkpoints/:projectId', (req, res) => {
  if (!isValidProjectId(req.params.projectId)) {
    res.status(400).json({ error: 'Invalid project id.' });
    return;
  }
  const user = currentUser(req);
  res.json({ checkpoints: listCheckpoints(`${user.id}/${req.params.projectId}`) });
});

/**
 * Restore the project's files to a checkpoint, then bring the preview back in
 * line with what is now on disk.
 *
 * The rewind resumes the checkpoint's session but never prompts the agent, so
 * this costs no model tokens.
 */
api.post('/checkpoints/:projectId/:uuid/rewind', async (req, res) => {
  const user = currentUser(req);
  const { projectId, uuid } = req.params;

  let project: ProjectRef;
  try {
    project = resolveProject(user.id, projectId, { create: false });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    return;
  }

  const checkpoint = findCheckpoint(project.key, uuid);
  if (checkpoint === undefined) {
    res.status(404).json({ error: `No checkpoint "${uuid}" recorded for "${projectId}".` });
    return;
  }

  let rewind;
  try {
    rewind = await rewindProject({
      projectDir: project.dir,
      sessionId: checkpoint.sessionId,
      uuid: checkpoint.uuid,
      dryRun: req.body?.dryRun === true,
    });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    return;
  }

  if (!rewind.canRewind) {
    res.status(409).json({ error: rewind.error ?? 'The files could not be rewound.', rewind });
    return;
  }

  // ng serve is watching the project and will have recompiled already, but the
  // build is re-verified so a rewind to a broken state surfaces as an error
  // rather than a stale page.
  const build = req.body?.dryRun === true ? { ok: true, output: '' } : await runBuild(project.dir);

  res.json({
    checkpoint,
    rewind,
    build: { ok: build.ok, detail: build.ok ? undefined : lastLines(build.output) },
    preview: previews.get(project.key) ?? null,
  });
});

function lastLines(output: string, limit = 40): string {
  return output.trim().split('\n').slice(-limit).join('\n');
}

api.get('/previews', (req, res) => {
  const user = currentUser(req);
  // Keys are `<userId>/<projectId>`, so a tenant only ever sees their own.
  const mine = previews.list().filter((state) => state.projectId.startsWith(`${user.id}/`));
  res.json({ previews: mine, config: previewConfig });
});

/**
 * Start (or reuse) a dev server without running the agent. Lets the UI bring a
 * preview back after the idle sweeper stopped it, instead of forcing a new
 * generation just to get the iframe working again.
 */
api.post('/preview/:projectId', async (req, res) => {
  const user = currentUser(req);
  let project: ProjectRef;
  try {
    project = resolveProject(user.id, req.params.projectId, { create: false });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    return;
  }

  if (!fs.existsSync(project.dir)) {
    res.status(404).json({ error: `Project "${req.params.projectId}" does not exist.` });
    return;
  }

  const state = await previews.ensure(project.key, project.dir);
  res.status(state.status === 'error' ? 503 : 200).json(state);
});

/** Also acts as the UI's keep-alive: polling this resets the idle timer. */
api.get('/preview/:projectId', (req, res) => {
  if (!isValidProjectId(req.params.projectId)) {
    res.status(400).json({ error: 'Invalid project id.' });
    return;
  }
  const user = currentUser(req);
  const projectId = `${user.id}/${req.params.projectId}`;
  const state = previews.get(projectId);

  if (!state) {
    res.status(404).json({ error: `No dev server running for "${projectId}".` });
    return;
  }

  previews.touch(projectId);
  res.json(state);
});

api.delete('/preview/:projectId', async (req, res) => {
  if (!isValidProjectId(req.params.projectId)) {
    res.status(400).json({ error: 'Invalid project id.' });
    return;
  }
  const user = currentUser(req);
  const stopped = await previews.stop(`${user.id}/${req.params.projectId}`);
  res.json({ stopped });
});

/**
 * Lower-level escape hatch: runs the agent with no system prompt and no tool
 * restrictions, streaming raw SDK messages. `/generate` is the route the operator
 * UI uses; this one is for poking at a project directly.
 */
api.post('/chat', async (req, res) => {
  const body = readPromptBody(req, res);
  if (body === null) return;

  const sse = openSse(res);

  const abort = new AbortController();
  res.on('close', () => abort.abort());

  try {
    for await (const message of runAgent({
      prompt: body.prompt,
      userId: currentUser(req).id,
      projectId: body.projectId,
      resume: body.resume,
      signal: abort.signal,
    })) {
      sse.send('message', message);
    }
    sse.send('done', { ok: true });
  } catch (error) {
    sse.send('error', { message: error instanceof Error ? error.message : String(error) });
  } finally {
    sse.end();
  }
});
