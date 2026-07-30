import { TestBed } from '@angular/core/testing';
import { ChatPanel } from './chat-panel';
import { AgentApi, type AgentEvent, type GenerateRequest } from '../agent-api';
import { SessionStore } from '../session-store';

/** Records what was sent and replays a scripted SSE stream back. */
class FakeAgentApi {
  readonly requests: GenerateRequest[] = [];
  script: AgentEvent[] = [];

  async *generate(body: GenerateRequest): AsyncGenerator<AgentEvent> {
    this.requests.push(body);
    for (const event of this.script) yield event;
  }

  async keepPreviewAlive(): Promise<void> {}

  decisions: Array<{ id: string; approved: boolean }> = [];
  async decidePermission(id: string, approved: boolean): Promise<void> {
    this.decisions.push({ id, approved });
  }

  async checkpoints(): Promise<[]> {
    return [];
  }

  rewindCalls: Array<{ projectId: string; uuid: string }> = [];
  rewindResult = {
    checkpoint: { uuid: 'cp-1', sessionId: 'sess-1', description: 'build it', createdAt: 1 },
    rewind: { canRewind: true, filesChanged: ['src/app/app.html'] },
    build: { ok: true },
  };

  async rewind(projectId: string, uuid: string) {
    this.rewindCalls.push({ projectId, uuid });
    return this.rewindResult;
  }
}

describe('ChatPanel', () => {
  let api: FakeAgentApi;
  let panel: any;

  beforeEach(() => {
    api = new FakeAgentApi();
    TestBed.configureTestingModule({
      providers: [{ provide: AgentApi, useValue: api }],
    });
    panel = TestBed.createComponent(ChatPanel).componentInstance;
  });

  async function send(prompt: string, script: AgentEvent[]): Promise<void> {
    api.script = script;
    panel.draft.set(prompt);
    await panel.send();
  }

  const SESSION: AgentEvent = { event: 'session', data: { sessionId: 'sess-1' } };
  const DONE: AgentEvent = { event: 'done', data: { ok: true } };

  it('sends no resume on the first prompt, then resumes the same session', async () => {
    await send('Build a todo app', [SESSION, DONE]);
    await send('Make the header blue', [DONE]);

    expect(api.requests.length).toBe(2);
    expect(api.requests[0].resume).toBeUndefined();
    expect(api.requests[1].resume).toBe('sess-1');
    // Same project, so the agent resumes against the same cwd.
    expect(api.requests[1].projectId).toBe(api.requests[0].projectId);
  });

  it('refreshes the preview after an edit lands, but not after the first build', async () => {
    const session = TestBed.inject(SessionStore);

    await send('Build a todo app', [SESSION, DONE]);
    expect(session.revision()).toBe(0);

    await send('Make the header blue', [DONE]);
    expect(session.revision()).toBe(1);
  });

  it('does not refresh when the run failed', async () => {
    await send('Build a todo app', [SESSION, DONE]);
    await send('Break it', [{ event: 'done', data: { ok: false, subtype: 'error_max_turns' } }]);

    expect(TestBed.inject(SessionStore).revision()).toBe(0);
  });

  it('surfaces an approval request and clears it once answered', async () => {
    const prompt = {
      id: 'req-1',
      projectId: 'demo-app',
      tool: 'Bash',
      summary: 'npm install lodash',
      reason: 'Installs a package not in package.json: lodash.',
    };

    await send('Build a todo app', [SESSION, { event: 'permission', data: prompt }, DONE]);
    // The run finished in this fake, which clears anything still open — so
    // drive the decision path directly.
    panel.pending.set([prompt]);

    await panel.decide(prompt, true);

    expect(api.decisions).toEqual([{ id: 'req-1', approved: true }]);
    expect(panel.pending()).toEqual([]);
  });

  it('records the checkpoint a run reports, so it appears in history', async () => {
    const checkpoint = { uuid: 'cp-1', sessionId: 'sess-1', description: 'Build a todo app', createdAt: 1 };

    await send('Build a todo app', [SESSION, { event: 'checkpoint', data: checkpoint }, DONE]);

    expect(TestBed.inject(SessionStore).checkpoints()).toEqual([checkpoint]);
  });

  it('restores files and refreshes the preview when a history entry is clicked', async () => {
    const session = TestBed.inject(SessionStore);
    const checkpoint = { uuid: 'cp-1', sessionId: 'sess-1', description: 'build it', createdAt: 1 };

    await panel.restore(checkpoint);

    expect(api.rewindCalls).toEqual([{ projectId: session.projectId(), uuid: 'cp-1' }]);
    // Rewinding changes files at the same preview URL, so the iframe is forced.
    expect(session.revision()).toBe(1);
  });

  it('starts a fresh session when the operator switches project', async () => {
    await send('Build a todo app', [SESSION, DONE]);

    // What editing the project field does.
    TestBed.inject(SessionStore).setProjectId('other-app');
    await send('Build a calculator', [DONE]);

    expect(api.requests[1].resume).toBeUndefined();
    expect(api.requests[1].projectId).toBe('other-app');
  });
});
