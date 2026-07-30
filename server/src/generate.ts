import {
  query,
  type CanUseTool,
  type HookJSONOutput,
  type Options,
  type PreToolUseHookInput,
  type Query,
  type RewindFilesResult,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { env } from './env.js';
import { recordDecision } from './audit.js';
import { evaluate } from './policy.js';
import { permissions, type PermissionPrompt } from './permissions.js';
import { postgresSessionStore } from './session-store.js';

export const SYSTEM_PROMPT = `You are building a frontend-only Angular application inside an existing Angular 22 workspace.

The workspace is already scaffolded and its dependencies are installed: standalone components (no NgModules), routing enabled, CSS styling, zoneless change detection. Never run \`npm install\` and never create a new workspace — build inside the one that is already here.

SCOPE — THIS IS FRONTEND ONLY:
- Do NOT create a backend server, a database, or API routes.
- Do NOT add server-side code, an Express app, or any persistence layer.
- If the app needs data, either hard-code mock/local data in the component or a small in-app service, or call a public API directly from the component. Nothing else.

HOW TO BUILD:
- Generate files with \`npx ng generate component <name>\` and \`npx ng generate service <name>\`. Do not hand-write component boilerplate that the CLI can scaffold for you.
- One component per feature, all under src/app/.
- Standalone components only. Never introduce an NgModule.
- Register routes in src/app/app.routes.ts. The root template src/app/app.html already contains <router-outlet /> — render your pages through it.
- Keep the app to a handful of components. A small app that works completely beats a large one that is half-finished.
- Styling is plain CSS in each component's .css file.

SHELL ACCESS IS GOVERNED BY A POLICY. These run immediately:
- \`npm run build\`
- \`npm start\`
- \`npx ng generate component|service|pipe <name>\`

Anything else — other shell commands, command chaining (\`&&\`, \`;\`, \`|\`, redirection), installing a package that is not already in package.json, and any \`ng add\` schematic — is paused for a human to approve or decline. Approval is not guaranteed and takes time, so prefer the commands above and do not chain. If a request is declined, do not retry it or look for a way around it: adjust your approach and carry on with what you can do. To look around the project, use the Read, Glob and Grep tools rather than shell commands.

BEFORE YOU FINISH:
- Run \`npm run build\` and make sure it succeeds. If it fails, fix the errors and run it again until it passes. Do not finish on a failing build.
- Do NOT run \`npm start\` or \`ng serve\`. Those start a long-running dev server that never exits and will stall this session. Verify your work with \`npm run build\` only.

When the build passes, reply with a short summary of what you built and which components you created.`;

/**
 * Prepended to the operator's prompt on a resumed run.
 *
 * The session already carries the original "build me an app" instruction, so a
 * follow-up like "make the header blue" arrives with the surrounding context
 * pointing at construction. Naming it as an edit keeps the agent modifying what
 * is on disk instead of re-scaffolding over it.
 */
export const EDIT_PREAMBLE = `FOLLOW-UP EDIT REQUEST — the app already exists in this workspace.

Change the files that are already here. Do not start over, do not re-scaffold the workspace, and do not recreate components that already exist. Read the current source first, then make the smallest change that satisfies the request, reusing the components, routes and styles that are already in place. Only generate a new component if the request genuinely needs one.

Run \`npm run build\` when you are done and leave it passing.

The requested change:

`;

/**
 * Shell tool name differs by platform — the CLI exposes PowerShell on Windows and
 * Bash on POSIX. Listing both keeps the same options object correct on either host;
 * whichever tool the harness does not provide is simply never offered to the model.
 */
const SHELL_TOOLS = ['Bash', 'PowerShell'] as const;

const FILE_TOOLS = ['Read', 'Write', 'Edit', 'Glob', 'Grep'] as const;

/**
 * Applies the policy to every tool call, and records the decision.
 *
 * This runs as a PreToolUse hook because a hook sees *every* call, including
 * the ones the SDK would otherwise allow silently — which is what makes a
 * complete audit log possible. Its `ask` verdict is what routes a call on to
 * `canUseTool` below.
 *
 * `allowedTools` is deliberately not set. It is documented as auto-allowing a
 * tool "without prompting for permission", so a bare entry there would approve
 * a call before `canUseTool` ever ran and turn every `ask` into a silent yes.
 */
function policyHook(params: GenerateParams) {
  return async (input: PreToolUseHookInput): Promise<HookJSONOutput> => {
    const verdict = evaluate(input.tool_name, input.tool_input, { projectDir: params.projectDir });

    recordDecision({
      projectId: params.projectKey,
      sessionId: input.session_id ?? null,
      tool: input.tool_name,
      summary: verdict.summary,
      policy: verdict.decision,
      outcome:
        verdict.decision === 'allow' ? 'allowed' : verdict.decision === 'deny' ? 'denied' : 'prompted',
      source: 'policy',
      reason: verdict.reason,
    });

    if (verdict.decision === 'allow') {
      return {
        continue: true,
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
      };
    }

    if (verdict.decision === 'deny') {
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: verdict.reason,
        },
      };
    }

    return {
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: verdict.reason,
      },
    };
  };
}

/**
 * Asks the operator, and blocks the agent until they answer.
 *
 * Only reached for calls the policy marked `ask`. Every exit path settles — an
 * answer, the timeout, or the run being stopped — because a permission request
 * the SDK never hears back about parks the tool call with no deadline.
 */
function permissionCallback(params: GenerateParams): CanUseTool {
  return async (toolName, input, { signal }) => {
    const verdict = evaluate(toolName, input, { projectDir: params.projectDir });

    const outcome = await permissions.request(
      {
        projectId: params.projectId,
        tool: toolName,
        summary: verdict.summary,
        reason: verdict.reason,
      },
      { signal, notify: (prompt) => params.onPermissionPrompt?.(prompt) },
    );

    recordDecision({
      projectId: params.projectKey,
      sessionId: params.sessionId ?? null,
      tool: toolName,
      summary: verdict.summary,
      policy: verdict.decision,
      outcome: outcome.approved ? 'allowed' : 'denied',
      source: outcome.source,
      reason: outcome.note ?? verdict.reason,
    });

    return outcome.approved
      ? { behavior: 'allow', updatedInput: input }
      : {
          behavior: 'deny',
          message:
            `The operator declined: ${verdict.summary}. ` +
            `${outcome.note ?? verdict.reason} Do not retry it or work around it — ` +
            `continue with what you can do without it.`,
        };
  };
}

export interface GenerateParams {
  prompt: string;
  projectId: string;
  /** Tenant-scoped `<userId>/<projectId>`. Everything persisted is keyed by this. */
  projectKey: string;
  projectDir: string;
  /** Called when the agent needs the operator to approve something. */
  onPermissionPrompt?: ((prompt: PermissionPrompt) => void) | undefined;
  /** Recorded against audit entries once the run reports its session. */
  sessionId?: string | undefined;
  /** Previous session_id, to continue this project's conversation. */
  resume?: string | undefined;
  signal?: AbortSignal | undefined;
}

/**
 * Checkpointing options, shared by a generation and by the rewind that later
 * restores it. They must match: a session resumed without checkpointing enabled
 * cannot rewind the checkpoints its original run recorded.
 *
 * `replay-user-messages` is what makes the checkpoint id obtainable at all.
 * Every user message carries a `uuid`, but on `SDKUserMessage` it is optional
 * and not emitted for the prompts we send; the replay the flag turns on comes
 * back as `SDKUserMessageReplay`, where `uuid` and `session_id` are required.
 * That uuid is exactly what `rewindFiles()` takes.
 */
const CHECKPOINT_OPTIONS = {
  enableFileCheckpointing: true,
  extraArgs: { 'replay-user-messages': null },
} as const satisfies Partial<Options>;

/** Returns the SDK's Query — an AsyncGenerator, so callers can still `for await`. */
export function runGenerate(params: GenerateParams): Query {
  const abortController = new AbortController();
  params.signal?.addEventListener('abort', () => abortController.abort(), { once: true });

  const options: Options = {
    cwd: params.projectDir,
    abortController,
    ...CHECKPOINT_OPTIONS,

    // `tools` restricts which tools exist at all. Approval is handled entirely by
    // the policy hook and callback below — see policyHook for why `allowedTools`
    // must stay unset.
    tools: [...FILE_TOOLS, ...SHELL_TOOLS],

    // Not `acceptEdits`: that approves file edits before the policy is consulted,
    // which would skip the check that a write lands inside the project folder.
    permissionMode: 'default',

    hooks: {
      PreToolUse: [{ hooks: [(hookInput) => policyHook(params)(hookInput as PreToolUseHookInput)] }],
    },
    canUseTool: permissionCallback(params),

    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: SYSTEM_PROMPT,
    },

    // Without this the SDK loads ~/.claude and project settings, so whatever the
    // operator has allowed locally would silently widen this sandbox.
    settingSources: [],

    // Mirror transcripts to Postgres so a session outlives this process and can
    // be resumed by another instance. The SDK derives SessionKey.projectKey from
    // the cwd, which is `<projects>/<userId>/<projectId>` — tenant-scoped by
    // construction.
    sessionStore: postgresSessionStore,

    env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: env.claudeCodeOauthToken },
    ...(params.resume ? { resume: params.resume } : {}),
  };

  const prompt = params.resume ? `${EDIT_PREAMBLE}${params.prompt}` : params.prompt;

  return query({ prompt, options });
}

/**
 * The replayed prompt for this run, or null for any other message.
 *
 * Tool results also arrive as `type: 'user'` messages, so the caller keeps only
 * the first one it sees per run — that is the operator's own prompt, and its
 * uuid is the checkpoint the files can later be rewound to.
 */
export function checkpointFrom(message: unknown): { uuid: string; sessionId: string } | null {
  const candidate = message as { type?: string; isReplay?: boolean; uuid?: string; session_id?: string };

  if (candidate?.type !== 'user' || candidate.isReplay !== true) return null;
  if (!candidate.uuid || !candidate.session_id) return null;

  return { uuid: candidate.uuid, sessionId: candidate.session_id };
}

/** An input channel that stays open but never sends, so no turn is started. */
function idleInput(): { stream: AsyncGenerator<SDKUserMessage>; close: () => void } {
  let release: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => (release = resolve));

  async function* stream(): AsyncGenerator<SDKUserMessage> {
    await closed;
  }

  return { stream: stream(), close: () => release() };
}

export interface RewindParams {
  projectDir: string;
  /** Session the checkpoint was recorded in. */
  sessionId: string;
  /** Checkpoint uuid — the replayed user message to restore files to. */
  uuid: string;
  dryRun?: boolean;
}

/**
 * Restore a project's files to a checkpoint.
 *
 * Rewinding needs a live session, so this resumes the one the checkpoint came
 * from — but with an input channel that never sends, so the agent is never
 * prompted and no model tokens are spent. `rewindFiles` is a control request,
 * not a turn.
 */
export async function rewindProject(params: RewindParams): Promise<RewindFilesResult> {
  const input = idleInput();

  const session = query({
    prompt: input.stream,
    options: {
      cwd: params.projectDir,
      resume: params.sessionId,
      ...CHECKPOINT_OPTIONS,
      settingSources: [],
      env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: env.claudeCodeOauthToken },
    },
  });

  // The control response arrives on the message stream, so it has to be pumped
  // for `rewindFiles` to settle.
  const pump = (async () => {
    for await (const _message of session) {
      // Nothing to report: this session exists only to carry the rewind.
    }
  })().catch(() => undefined);

  try {
    return await session.rewindFiles(params.uuid, { dryRun: params.dryRun ?? false });
  } finally {
    input.close();
    await session.return(undefined).catch(() => undefined);
    await pump;
  }
}

export interface Progress {
  kind: 'text' | 'tool' | 'notice';
  text: string;
}

/** Turn one SDK message into progress lines the chat panel can render. */
export function toProgress(message: any): Progress[] {
  if (message?.type === 'assistant') {
    const out: Progress[] = [];
    for (const block of message.message?.content ?? []) {
      if (block?.type === 'text' && block.text.trim() !== '') {
        out.push({ kind: 'text', text: block.text.trim() });
      } else if (block?.type === 'tool_use') {
        out.push({ kind: 'tool', text: describeToolUse(block.name, block.input) });
      }
    }
    return out;
  }

  if (message?.type === 'system' && message.subtype === 'api_retry') {
    return [
      {
        kind: 'notice',
        text: `Claude API busy (${message.error ?? 'retrying'}) — attempt ${message.attempt}/${message.max_retries}`,
      },
    ];
  }

  return [];
}

function describeToolUse(name: string, input: any): string {
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return `$ ${input?.command ?? ''}`.trim();
    case 'Write':
      return `Creating ${relative(input?.file_path)}`;
    case 'Edit':
      return `Editing ${relative(input?.file_path)}`;
    case 'Read':
      return `Reading ${relative(input?.file_path)}`;
    case 'Glob':
      return `Finding ${input?.pattern ?? 'files'}`;
    case 'Grep':
      return `Searching for ${input?.pattern ?? ''}`;
    default:
      return name;
  }
}

function relative(filePath: unknown): string {
  if (typeof filePath !== 'string') return 'a file';
  // Show the path from src/ onward; absolute container paths are noise in the UI.
  const marker = filePath.lastIndexOf('src');
  return marker === -1 ? filePath.split(/[/\\]/).pop()! : filePath.slice(marker).replace(/\\/g, '/');
}
