# ai-app-builder

An operator UI for building apps with the Claude Agent SDK. You describe an app in the
chat panel; the agent builds it in its own project folder and the preview panel shows
the result.

## Layout

```
.
├── builder-app/        Angular CLI workspace (standalone components) — the operator UI
├── server/             Node/Express TypeScript service — all Agent SDK calls run here
├── template/           Base Angular app that new projects are copied from
└── makable-projects/   Generated apps, one subfolder per project (gitignored)
```

The split matters: the Agent SDK holds credentials and touches the filesystem, so it
only ever runs in `server/`. The browser never sees a token.

## Prerequisites

- Node.js 20+ (developed on 22)
- npm 10+
- A Claude subscription that can mint an OAuth token
- A working sandbox — generated apps are never built or served on the host. macOS needs
  nothing; Linux needs `bubblewrap`; Windows needs a one-time
  `npx @anthropic-ai/sandbox-runtime windows-install` (one UAC prompt). Previews fail
  closed without it. See [SECURITY.md](SECURITY.md).

## Setup

Install each side once:

```bash
cd builder-app && npm install
cd ../server   && npm install
```

### Authentication

**`CLAUDE_CODE_OAUTH_TOKEN` must be set on `./server`, and `ANTHROPIC_API_KEY` must not be set.**

Generate a token:

```bash
claude setup-token
```

Put it in `server/.env` (copy `server/.env.example` to start):

```ini
CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-...
```

`server/.env` is gitignored — never commit it.

Why `ANTHROPIC_API_KEY` must be unset: the Agent SDK resolves credentials in precedence
order and `ANTHROPIC_API_KEY` **wins over** `CLAUDE_CODE_OAUTH_TOKEN`. If both are
present, runs silently bill the API key instead of your Claude subscription. Because that
failure is invisible at runtime, the server refuses to start when it sees the variable —
check your shell profile too, not just `server/.env`:

```bash
# should print nothing
echo $ANTHROPIC_API_KEY
```

## Running in development

Two terminals — start the server first, since the UI proxies to it.

```bash
# terminal 1
cd server && npm run dev          # http://localhost:3000

# terminal 2
cd builder-app && npm start       # http://localhost:4200
```

Open <http://localhost:4200>.

VS Code users can instead run the **dev: both** task (`.vscode/tasks.json`), which starts
both in parallel.

### How the proxy works

`builder-app` serves on port 4200 and the API on 3000, so a direct call would be
cross-origin. Instead `ng serve` proxies `/api/*` to the backend, configured in
[`builder-app/proxy.conf.json`](builder-app/proxy.conf.json) and wired into the `serve`
target in `angular.json`:

```json
{ "/api": { "target": "http://localhost:3000", "secure": false, "changeOrigin": true } }
```

The browser only ever talks to `localhost:4200`, so there is no CORS in dev and the
server needs no CORS middleware. Frontend code just calls relative paths like
`fetch('/api/health')`.

To verify it end to end, with both processes running:

```bash
curl http://localhost:4200/api/health
# {"ok":true,"projectsDir":"...","auth":"claude-code-oauth-token"}
```

If that 502s, the backend is not up on port 3000.

## Generated apps

Agent runs are scoped to `makable-projects/<projectId>`. The directory is gitignored
except for `.gitkeep`, so generated code never lands in this repo. Project ids are
restricted to lowercase letters, digits and hyphens, and paths that would escape the
folder are rejected.

Override the location with `MAKABLE_PROJECTS_DIR` in `server/.env`.

## The project template

`template/` is a stock Angular 22 workspace — standalone components, routing enabled, CSS
styling, zoneless, Vitest. Its root component is a blank slate (`app.html` is just
`<router-outlet />`) while the shell (`app.config.ts`, `main.ts`, `index.html`,
`angular.json`) is intact.

`template/node_modules` is already installed (~207 MB) and `package-lock.json` is
committed. Copying the folder therefore yields a project that builds immediately — no
`npm install`, no network.

### Creating a new project from the template

Copy the whole directory, `node_modules` included:

```bash
# macOS / Linux
cp -R template makable-projects/my-app
```

```powershell
# Windows — robocopy is much faster than Copy-Item for node_modules.
# It exits 1 on success ("files copied"); only codes >= 8 are errors.
robocopy template makable-projects\my-app /E /MT:16
```

```js
// Cross-platform, from Node
await fs.promises.cp('template', 'makable-projects/my-app', { recursive: true });
```

Then verify and run:

```bash
cd makable-projects/my-app
npm start        # http://localhost:4200 — no install needed
```

Copying ~207 MB takes roughly 10–15 seconds on a local SSD, against a minute or more for
a cold `npm install`.

### Optionally rename the project

A copy keeps the name `template`, which only shows up in the build output path
(`dist/template`), the browser tab title, and the workspace metadata. To rename:

- `package.json` → `"name"`
- `angular.json` → the `projects.template` key and the two `buildTarget` values
- `src/index.html` → `<title>`

### Changing what new projects start with

Edit `template/` directly, then re-run `npm install` there if you touched dependencies.
Existing projects are independent copies and are not affected retroactively.

`POST /api/generate` does this automatically — the manual copy above is only needed when
you want a project outside the agent flow.

## API

| Method   | Route                     | Purpose                                                       |
| -------- | ------------------------- | ------------------------------------------------------------- |
| `GET`    | `/api/health`             | Liveness plus resolved paths. Never returns the token.        |
| `GET`    | `/api/projects`           | Lists project folders under `makable-projects/`.              |
| `POST`   | `/api/generate`           | Scaffolds if needed, builds the app, starts the preview. **The main route.** |
| `GET`    | `/api/previews`           | All running dev servers plus the effective timings.           |
| `POST`   | `/api/preview/:projectId` | Start/reuse a dev server without running the agent.           |
| `GET`    | `/api/preview/:projectId` | Status; doubles as the UI keep-alive.                         |
| `DELETE` | `/api/preview/:projectId` | Stop that project's dev server.                               |
| `POST`   | `/api/deploy/:projectId`  | Static build + zip; `{ target: 'netlify' }` also publishes it. |
| `GET`    | `/api/deploy/:projectId/download` | Download the most recent packaged build.              |
| `GET`    | `/api/permissions`        | Approval requests still waiting on an operator.               |
| `POST`   | `/api/permissions/:id`    | Answer one: `{ approved, note? }`.                            |
| `GET`    | `/api/audit/:projectId`   | Every policy and operator decision, newest first.             |
| `GET`    | `/api/checkpoints/:projectId` | The project's history, newest first.                      |
| `POST`   | `/api/checkpoints/:projectId/:uuid/rewind` | Restore that project's files to a checkpoint. |
| `POST`   | `/api/chat`               | Unrestricted escape hatch, streams raw SDK messages.          |

### `POST /api/generate`

Body: `{ prompt, projectId, resume? }`.

1. If `makable-projects/<projectId>` doesn't exist, copies `template/` into it —
   hardlinking `node_modules` — and rewrites the project name in `package.json`,
   `angular.json` (including `buildTarget`s) and the `index.html` title.
2. Runs the Agent SDK with `cwd` set to that folder, a frontend-only system prompt,
   `permissionMode: "acceptEdits"`, and a restricted tool set.
3. Streams progress as SSE.

Tools are limited to `Read`, `Write`, `Edit`, `Glob`, `Grep` and the shell, and every
call is put through the [permission policy](#permission-policy) — some run immediately,
the rest wait for a human.

SSE events, in order:

| Event      | Payload                                                              |
| ---------- | -------------------------------------------------------------------- |
| `scaffold` | `{ projectId, projectDir, created, durationMs }`                     |
| `session`  | `{ sessionId, projectId }` — emitted as soon as the session exists   |
| `progress` | `{ kind: 'text' \| 'tool' \| 'notice', text }`, one per turn action  |
| `checkpoint` | `{ projectId, uuid, sessionId, description, createdAt }`            |
| `permission` | `{ id, projectId, tool, summary, reason }` — the run is blocked until answered |
| `error`    | `{ message, sessionId }`                                             |
| `done`     | `{ ok, sessionId, numTurns, durationMs, totalCostUsd, result }`      |

```bash
curl -N -X POST http://localhost:4200/api/generate \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"Build a tip calculator","projectId":"tip-calc"}'
```

`sessionId` arrives on both `session` and `done`. Store it and pass it back as `resume`
to continue the same conversation against that project — the agent keeps its context and
the scaffold step is skipped.

When `resume` is set the operator's prompt is prefixed with an edit preamble
(`EDIT_PREAMBLE` in `server/src/generate.ts`) before it reaches the SDK. The resumed
session still carries the original "build me an app" instruction, so without reframing a
follow-up like *make the header blue* reads as another build request; the preamble points
the agent at the files already on disk instead.

The operator UI does this automatically — see [Follow-up edits](#follow-up-edits).

## Live preview

When a generation succeeds the server verifies the build and then serves the project,
so the operator sees the running app rather than a description of it.

Both steps run **inside a sandbox**, one session per project: the build and the dev server
can write only to `makable-projects/<id>` and can reach only `registry.npmjs.org`. If the
sandbox is unavailable neither starts — there is no host fallback. The dev server still
binds a normal loopback port, because the egress fence is outbound-only.
[SECURITY.md](SECURITY.md) has the full model, the deliberate limitations, and setup.

1. **Build check** — `npm run build` runs on every generation, including when a dev
   server is already up. A later run can break the build, and reporting the preview as
   reused without checking would leave a stale page on screen with no error.
2. **Reuse or start** — if a dev server for that project is already running it is reused;
   otherwise `npm start` is spawned on a free ephemeral port.
3. **Readiness** — the server waits for the URL `ng serve` prints on its own
   `Local:` line rather than assuming a host. Vite binds `localhost`, which resolves to
   IPv6 `::1` before `127.0.0.1` on Windows, so a hardcoded `127.0.0.1` probe reports
   "not ready" for a dev server that is already up.

The port for each project is tracked in memory and mirrored to
`makable-projects/.preview-registry.json`.

### Follow-up edits

`builder-app/src/app/session-store.ts` holds the current `projectId` and `sessionId` as
signals, injected by both panels. The first prompt sends no `resume` and builds; every
prompt after it sends the `sessionId` from the previous run, so the agent continues in the
same session and the same cwd rather than starting a new project. The chat header shows an
**editing** badge while a session is live.

Editing the project field clears the session id — a session is bound to the cwd it was
created in, so resuming it against a different folder would edit the wrong app.

Once an edit lands, the preview refreshes on its own. `ng serve` keeps watching the
project and rebuilds on change, measured at ~1s for both a template edit and a newly
routed component, served at the same URL. Because a reused preview keeps that URL, the
panel also bumps a revision counter on a successful edit and varies the iframe `src`
(`?r=<n>`), which forces a re-fetch from the builder's side. The frame is cross-origin —
it runs on its own dev-server port — so varying `src` is the only reload lever available
here; `contentWindow.location.reload()` is blocked.

### History and rewinding

Generations run with `enableFileCheckpointing: true`, so the SDK backs up each
file before modifying it. One checkpoint is recorded per prompt; the chat panel
lists them under **History**, and clicking one restores the project's files to
how they were at that point.

Getting the checkpoint id is the fiddly part. `rewindFiles()` takes the uuid of a
user message, but on `SDKUserMessage` that field is *optional* and is not emitted
for prompts we send. The `replay-user-messages` CLI flag — passed through
`extraArgs: { 'replay-user-messages': null }`, where `null` means a boolean flag
— makes the SDK echo each user message back as `SDKUserMessageReplay`, where
`uuid` and `session_id` are required. Tool results arrive as user messages too,
so only the first replay of a run is kept: that one is the operator's prompt.

Checkpoints are stored per project in `makable-projects/.checkpoints.json` —
beside the preview registry rather than inside a project, because each project
folder is writable by its sandboxed dev server and a generated app should not be
able to edit its own history.

Rewinding resumes the checkpoint's session with an input channel that never
sends, so the agent is never prompted: `rewindFiles()` is a control request and
**costs no model tokens**. Afterwards the build is re-verified and the preview is
refreshed via the same revision counter used after an edit.

Two things it deliberately does not do: **only files are restored**, so the
agent's conversation still contains the turns that came after and a follow-up
prompt continues from that context; and checkpoints from a session are only
usable while that session can be resumed.

### Failures

Both failure modes surface in the preview panel with the underlying output, expandable
via **Show output**:

- `npm run build` fails → the compiler error, and no dev server is started.
- `ng serve` exits, times out, or compiles with errors → its captured output. (`ng serve`
  stays alive and serves an error overlay on a compile error, so an open port alone is
  not treated as success.)

### Idle shutdown

Dev servers are stopped after **15 minutes** without use. While a preview is on screen
the panel polls `GET /api/preview/:projectId` every 60s, which resets the timer. If one
is reaped, `POST /api/preview/:projectId` brings it back without re-running the agent.

Tune with `MAKABLE_PREVIEW_IDLE_MS` (the sweep interval follows it automatically, capped
at 60s), `MAKABLE_PREVIEW_READY_TIMEOUT_MS`, `MAKABLE_PREVIEW_BUILD_TIMEOUT_MS`.

Sandbox knobs: `MAKABLE_SANDBOX_ALLOWED_DOMAINS` (comma-separated egress allowlist,
default `registry.npmjs.org`) and `MAKABLE_SANDBOX_ALLOW_DEPS_WRITE=1` (makes
`node_modules` writable — off by default because it is hardlinked from `template/`).

### Surviving a crash

`npm` spawns `ng` as a child, so signalling `npm` alone strands the dev server. Shutdown
kills the whole process tree, but signal handlers do not run when the server is
force-killed — which `tsx watch` does on every reload. Each dev server's port is
therefore recorded on disk, and startup reaps whatever the previous process left behind.

Reaping resolves the **live listener on the recorded port** rather than trusting the
recorded pid: on Windows `shell: true` is required to spawn `npm.cmd`, which makes the
recorded pid a `cmd.exe` wrapper that dies with the server while its `ng serve`
grandchild keeps the port. The listener lookup deliberately omits netstat's `-p tcp`
filter, since that shows IPv4 only and these listeners are IPv6-only.

## Deploying

The **Deploy** button in the preview panel builds the project as plain static
files, packages them, and publishes them.

The build runs in the project's sandbox like every other build, with
`--output-mode=static` — Angular's own words for it are "generates a static site
build artifact for deployment on any static hosting service". The template has
no SSR configured, so that is what a build produces anyway; passing it
explicitly makes it guaranteed rather than incidental, and it fails loudly if a
project ever adds hybrid rendering. The output lands in
`dist/<workspace-name>/browser`, resolved from `angular.json` rather than the
project id, since a workspace can be renamed.

That directory is zipped **with its contents at the archive root** — `index.html`
at the top level, not nested under a folder — because that is what a static host
unpacks as the site.

### Why Netlify

One artifact serves both requirements. Netlify accepts a whole site as a single
`POST .../deploys` with `Content-Type: application/zip`, so the same zip the
operator can download is the exact bytes that get published. Vercel's API
registers each file by SHA and uploads them individually, which would mean
building the payload a second time in a different shape.

Set `NETLIFY_AUTH_TOKEN` in `server/.env` (create one under
[User settings → Applications](https://app.netlify.com/user/applications)).
Without it the zip still builds and downloads; only publishing is unavailable,
and the error says so.

The first deploy creates a site with a Netlify-assigned name — no name is
requested, so a taken subdomain cannot fail the very first publish — and the site
id is recorded in `makable-projects/.netlify-sites.json` so later deploys reuse
it and the URL stays stable. If that site is deleted in Netlify's UI, the next
deploy notices and creates a fresh one.

A failed publish is reported as a **partial success**: the zip is already built,
so the download stays available and only the live URL is missing.

## Permission policy

Every tool call a generation makes is classified by
[`server/src/policy.ts`](server/src/policy.ts) as **allow**, **ask**, or **deny**.

| Runs immediately | Waits for a human |
| ---------------- | ----------------- |
| `Read`/`Write`/`Edit`/`Glob`/`Grep` inside the project's own folder | The same tools pointed anywhere else |
| `npm run build`, `npm start` | Any other shell command |
| `npx ng generate component\|service\|pipe` | Any other schematic |
| `npm install` of packages already in `package.json` | Installing a package that is not listed |
| | Any `ng add` schematic, listed or not — it installs *and* rewrites workspace config |
| | Command chaining (`&&`, `;`, `\|`, redirection), which can't be judged a piece at a time |
| | `WebFetch`/`WebSearch`, which reach the network outside the sandbox's egress allowlist |

`deny` is reserved for calls that approving could not make safe, so almost everything
unrecognised is an **ask** — the operator decides with the command in front of them
rather than the run failing opaquely. A declined call returns a message telling the agent
not to retry or route around it.

### How it is enforced

A `PreToolUse` hook classifies and logs; its `ask` verdict routes the call on to a
`canUseTool` callback, which surfaces the prompt over the open SSE stream and blocks the
agent until `POST /api/permissions/:id` answers. Every exit settles — an answer, the
`MAKABLE_PERMISSION_TIMEOUT_MS` timeout (default 5 min, denies), or the run being stopped
— because a permission request the SDK never hears back about parks the tool call with no
deadline of its own.

Two SDK details shape that split, both worth knowing before changing it:

- **`allowedTools` is an auto-approve list, not a restriction.** It is documented as
  auto-allowing a tool "without prompting for permission", so a bare entry there approves
  a call *before* `canUseTool` runs and would turn every `ask` into a silent yes. It is
  deliberately unset; `tools` is what limits which tools exist.
- **`permissionMode` is `default`, not `acceptEdits`.** `acceptEdits` approves file edits
  before the policy is consulted, which would skip the check that a write lands inside the
  project folder.

The hook is what makes the audit log complete: it sees every call, including ones the SDK
would otherwise allow without prompting.

`settingSources: []` is also set, otherwise the SDK loads `~/.claude/settings.json` and
whatever the operator has allowed locally would widen the policy.

### Audit log

Every decision is appended to `makable-projects/.audit/<projectId>.jsonl` — the policy
verdict, what actually happened, and who decided it (`policy`, `operator`, `timeout`, or
`aborted`). Read it back with `GET /api/audit/:projectId`.

It lives outside the project folders on purpose: a generated app's dev server can write
anywhere inside its own folder, so a log kept there would be editable by the code it is
auditing.

### `POST /api/chat`

Same body, but no system prompt, no scaffolding and no tool restrictions; streams raw SDK
messages as `message` events. Useful for poking at a project directly.

## Scripts

`builder-app/`

| Command         | Does                                        |
| --------------- | ------------------------------------------- |
| `npm start`     | Dev server on 4200 with the `/api` proxy    |
| `npm run build` | Production build into `dist/`               |
| `npm test`      | Unit tests (Vitest)                         |

`server/`

| Command             | Does                                  |
| ------------------- | ------------------------------------- |
| `npm run dev`       | Watch-mode dev server on 3000 (tsx)   |
| `npm run build`     | Compile TypeScript into `dist/`       |
| `npm start`         | Run the compiled server               |
| `npm run typecheck` | Type-check without emitting           |
