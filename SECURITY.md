# Security model

This tool runs code it did not write. An agent generates an Angular app from a prompt,
and that app is then built and served so an operator can look at it. Both the generated
source and its transitive npm dependencies are untrusted input, so everything derived from
them runs inside a sandbox rather than on the host.

## Trust boundaries

| Runs where | What | Why |
| ---------- | ---- | --- |
| Host, trusted | `server/` — Express, scaffolding, the preview manager | Ours. Holds the OAuth token and is the thing enforcing the boundary. |
| Host, restricted by policy | The Agent SDK run | Writes project files. Confined by `tools` plus a `PreToolUse` policy hook and a `canUseTool` approval prompt — see [the permission policy](README.md#permission-policy). Every decision is audited. |
| **Sandbox** | `npm run build`, `npm start` / `ng serve`, any `npm install` | Executes generated code and npm lifecycle scripts. Fully untrusted. |
| Browser | The preview iframe | Cross-origin to the builder, `sandbox=` attribute, loopback URLs only. |

The browser never sees the token; it only talks to its own origin through the dev proxy.

## What the sandbox isolates

Isolation comes from [`@anthropic-ai/sandbox-runtime`](https://www.npmjs.com/package/@anthropic-ai/sandbox-runtime),
which uses the OS's own primitives: `sandbox-exec` on macOS, bubblewrap on Linux, and on
Windows a dedicated `srt-sandbox` local account fenced by Windows Filtering Platform
filters and NTFS ACLs.

### Filesystem

Each sandboxed command can write **only inside its own `makable-projects/<id>` folder**.
It cannot read or write the rest of the repo, the server's `.env`, your home directory, or
another project.

This is why builds and dev servers run in a supervisor child process
(`server/src/sandbox-runner.ts`) instead of directly in the server. `SandboxManager` is a
process-wide singleton whose filesystem grants are session-level, and Windows rejects
per-exec filesystem grants outright — so one process cannot hold a different grant per
project. One session per process is what makes per-project scoping possible at all.

Two deliberate extras:

- **Sibling projects are denied explicitly.** Every sandboxed process runs as the same
  `srt-sandbox` account, and grants accumulate on that one account, so two projects
  running at once would otherwise be reachable by each other. Each launch passes per-exec
  denies for the project folders that exist at that moment.
- **`node_modules` is read-only by default.** It is hardlinked from `template/`, so its
  files share inodes — and therefore their security descriptors — with the template and
  with every other project scaffolded from it. Write access there would let one project
  mutate dependencies that every future project resolves through. Builds and dev servers
  do not need it; Angular caches under `.angular/cache` and emits to `dist/`. Set
  `MAKABLE_SANDBOX_ALLOW_DEPS_WRITE=1` to lift it when you genuinely need to install.

### Network

Egress is allowlisted to `registry.npmjs.org` and nothing else. A generated app cannot
call out to an arbitrary host, and neither can a postinstall script. Override with
`MAKABLE_SANDBOX_ALLOWED_DOMAINS` (comma-separated) if a project legitimately needs
another registry.

On Windows the fence is a kernel-level WFP filter keyed on the sandbox account's SID, so a
process that strips its proxy environment variables and dials out directly is still
blocked. The toolchain is also configured not to need the network for things it would
otherwise phone home for: `NG_CLI_ANALYTICS=false`, `NO_UPDATE_NOTIFIER=1`.

### The preview port still works

The egress fence filters **outbound** connections made by the sandbox account. A dev
server inside the sandbox still binds a normal TCP listener on loopback, and your browser
— running as you, unfiltered — connects inbound to it as before. `allowLocalBinding` is
set explicitly, since without it the dev server could not listen at all.

Ports are ephemeral and per project, chosen by the host and passed in with
`npm start -- --port <n>`.

## Fail-closed

If the sandbox is not installed or not working, **no build and no dev server starts**.
There is no host fallback: running a generated app directly on the machine is the exact
thing this exists to prevent. The preview panel shows the setup instructions instead.

Only success is cached, so after running the installer you can retry without restarting
the server.

## What is *not* isolated

Stated plainly, because a security doc that only lists wins is not useful.

- **The agent itself runs on the host.** Its file writes are confined by the SDK's tool
  scoping and a `PreToolUse` shell allowlist, not by this sandbox. Those are different
  mechanisms with different failure modes.
- **Scaffolding is host-side.** Copying `template/` and hardlinking `node_modules` is done
  by the server's own code before any untrusted code exists in the folder.
- **One sandbox account is shared.** Per-exec denies cover the projects that exist when a
  command launches. A project created *after* a dev server started is not retroactively
  denied to it, so a long-running dev server could reach a project made later. Restart the
  preview to re-apply denies.
- **Windows support is alpha** upstream, and its known limitations apply here — DNS
  resolution goes through the system resolver and is not fenced (the subsequent connect
  still is), and on a shared host the loopback proxy's auth token is readable from the
  runner's command line by other local principals.
- **Process cleanup is best-effort.** The sandboxed dev server runs under a different
  account, so a force-kill from a non-elevated server process may not reach it. Stops are
  graceful first (the supervisor is asked to shut down over stdin so it can run
  `SandboxManager.reset()` and release its filesystem grants); the recorded-port reaper in
  `preview.ts` is the backstop.
- **The preview iframe is sandboxed by the browser, not by us.** It keeps
  `allow-same-origin` because the framed app needs its own origin for Vite's HMR socket;
  that grants it its own origin, not the builder's.

## Setup

macOS needs nothing (`sandbox-exec` ships with the OS). Linux needs `bubblewrap`.

Windows needs a one-time, per-machine install that self-elevates with a single UAC prompt:

```powershell
npx @anthropic-ai/sandbox-runtime windows-install
```

It provisions the `srt-sandbox` local account, the `sandbox-runtime-users` group, and a
machine-wide WFP filter set keyed on that account's SID. No logout is needed and your own
network is unaffected — the filters only match the sandbox account. It is idempotent.

To remove it:

```powershell
npx @anthropic-ai/sandbox-runtime windows-uninstall
```

## Verifying

Check the effective policy:

```bash
curl http://localhost:3000/api/health
# {"ok":true,...,"sandbox":{"enabled":true,"allowedDomains":["registry.npmjs.org"]}}
```

Check the sandbox itself, without running a build:

```bash
cd server
node node_modules/tsx/dist/cli.mjs src/sandbox-runner.ts --preflight
echo $?   # 0 once the sandbox is usable
```

Confirm it fails closed — with the sandbox uninstalled, a preview request must return 503
and allocate no port:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://localhost:3000/api/preview/demo-app
# 503
```

## Reporting

This is a local development tool with no deployment surface. If you find a way for
generated code to escape the project folder or reach the network outside the allowlist,
open an issue with the reproducing prompt.
