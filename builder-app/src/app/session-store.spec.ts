import { TestBed } from '@angular/core/testing';
import { SessionStore } from './session-store';

describe('SessionStore', () => {
  let store: SessionStore;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    store = TestBed.inject(SessionStore);
  });

  it('starts with no session, so the first prompt builds', () => {
    expect(store.sessionId()).toBeNull();
    expect(store.isFollowUp()).toBe(false);
  });

  it('reports a follow-up once a session id has arrived', () => {
    store.setSessionId('sess-1');
    expect(store.sessionId()).toBe('sess-1');
    expect(store.isFollowUp()).toBe(true);
  });

  it('drops the session when the project changes, since resume is bound to a cwd', () => {
    store.setSessionId('sess-1');
    store.setProjectId('other-app');

    expect(store.sessionId()).toBeNull();
    expect(store.isFollowUp()).toBe(false);
  });

  // Every send re-commits the normalized id, so an unchanged value must not
  // quietly end the conversation.
  it('keeps the session when the project id is re-set to the same value', () => {
    store.setProjectId('demo-app');
    store.setSessionId('sess-1');
    store.setProjectId('demo-app');

    expect(store.sessionId()).toBe('sess-1');
  });

  it('keeps history newest-first and never duplicates a checkpoint', () => {
    const first = { uuid: 'a', sessionId: 's1', description: 'build it', createdAt: 1 };
    const second = { uuid: 'b', sessionId: 's1', description: 'make it blue', createdAt: 2 };

    store.setCheckpoints([first]);
    store.addCheckpoint(second);
    store.addCheckpoint(second);

    expect(store.checkpoints().map((entry) => entry.uuid)).toEqual(['b', 'a']);
  });

  it('clears history when the project changes, since it is per-project', () => {
    store.setCheckpoints([{ uuid: 'a', sessionId: 's1', description: 'x', createdAt: 1 }]);
    store.setProjectId('other-app');

    expect(store.checkpoints()).toEqual([]);
  });

  it('bumps the revision so the preview can force a reload', () => {
    expect(store.revision()).toBe(0);
    store.markUpdated();
    store.markUpdated();
    expect(store.revision()).toBe(2);
  });
});
