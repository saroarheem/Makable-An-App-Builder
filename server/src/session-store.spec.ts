import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Runs against a real Postgres. Start one with:
 *   docker run -d --name makable-pg -e POSTGRES_PASSWORD=makable \
 *     -e POSTGRES_DB=makable -p 55432:5432 postgres:17-alpine
 */
process.env['DATABASE_URL'] ??= 'postgresql://postgres:makable@127.0.0.1:55432/makable';

const { pool, migrate } = await import('./db.js');
const { postgresSessionStore: store, projectKeyFor, deleteTenantSessions } = await import(
  './session-store.js'
);

const alice = '11111111-1111-4111-8111-111111111111';
const bob = '22222222-2222-4222-8222-222222222222';

const entry = (uuid: string | undefined, type: string, extra: Record<string, unknown> = {}) => ({
  type,
  ...(uuid === undefined ? {} : { uuid }),
  timestamp: '2026-07-31T00:00:00.000Z',
  ...extra,
});

beforeAll(async () => {
  await migrate();
  await pool.query("delete from agent_session_entries where project_key like '%-1111-%' or project_key like '%-2222-%'");
  await pool.query("delete from agent_sessions where project_key like '%-1111-%' or project_key like '%-2222-%'");
});

afterAll(async () => {
  await pool.end();
});

describe('append and load', () => {
  it('round-trips entries in append order', async () => {
    const key = { projectKey: projectKeyFor(alice, 'todo-app'), sessionId: 's-order' };
    await store.append(key, [entry('a', 'user'), entry('b', 'assistant')]);
    await store.append(key, [entry('c', 'result', { subtype: 'success' })]);

    const loaded = await store.load(key);
    expect(loaded?.map((e) => e.uuid)).toEqual(['a', 'b', 'c']);
    expect(loaded?.[2]).toMatchObject({ type: 'result', subtype: 'success' });
  });

  it('treats uuid as an idempotency key so replays do not duplicate', async () => {
    const key = { projectKey: projectKeyFor(alice, 'todo-app'), sessionId: 's-dedup' };
    await store.append(key, [entry('x', 'user')]);
    await store.append(key, [entry('x', 'user'), entry('y', 'assistant')]);

    expect((await store.load(key))?.map((e) => e.uuid)).toEqual(['x', 'y']);
  });

  it('appends entries without a uuid every time, as the contract requires', async () => {
    const key = { projectKey: projectKeyFor(alice, 'todo-app'), sessionId: 's-nouuid' };
    await store.append(key, [entry(undefined, 'title')]);
    await store.append(key, [entry(undefined, 'title')]);

    expect((await store.load(key))).toHaveLength(2);
  });

  it('returns null for a session that was never written', async () => {
    const key = { projectKey: projectKeyFor(alice, 'todo-app'), sessionId: 'never-existed' };
    expect(await store.load(key)).toBeNull();
  });

  it('keeps subagent transcripts separate from the main one', async () => {
    const base = { projectKey: projectKeyFor(alice, 'todo-app'), sessionId: 's-sub' };
    await store.append(base, [entry('main-1', 'user')]);
    await store.append({ ...base, subpath: 'subagent-7' }, [entry('sub-1', 'user')]);

    expect((await store.load(base))?.map((e) => e.uuid)).toEqual(['main-1']);
    expect((await store.load({ ...base, subpath: 'subagent-7' }))?.map((e) => e.uuid)).toEqual(['sub-1']);
    expect(await store.listSubkeys!(base)).toEqual(['subagent-7']);
  });
});

describe('tenant isolation', () => {
  it('does not leak sessions between tenants that use the same project id', async () => {
    const aliceKey = { projectKey: projectKeyFor(alice, 'shared-name'), sessionId: 'same-id' };
    const bobKey = { projectKey: projectKeyFor(bob, 'shared-name'), sessionId: 'same-id' };

    await store.append(aliceKey, [entry('alice-only', 'user', { text: 'alice' })]);
    await store.append(bobKey, [entry('bob-only', 'user', { text: 'bob' })]);

    expect((await store.load(aliceKey))?.map((e) => e.uuid)).toEqual(['alice-only']);
    expect((await store.load(bobKey))?.map((e) => e.uuid)).toEqual(['bob-only']);
  });

  it('lists only the sessions under the given project key', async () => {
    const sessions = await store.listSessions!(projectKeyFor(bob, 'shared-name'));
    expect(sessions.map((s) => s.sessionId)).toEqual(['same-id']);
    expect(sessions[0]!.mtime).toBeGreaterThan(0);
  });

  it('deletes a tenant without touching another', async () => {
    await deleteTenantSessions(bob);

    expect(await store.load({ projectKey: projectKeyFor(bob, 'shared-name'), sessionId: 'same-id' })).toBeNull();
    expect(
      (await store.load({ projectKey: projectKeyFor(alice, 'shared-name'), sessionId: 'same-id' }))?.length,
    ).toBe(1);
  });
});

describe('delete', () => {
  it('removes a single session and its index row', async () => {
    const key = { projectKey: projectKeyFor(alice, 'todo-app'), sessionId: 's-delete' };
    await store.append(key, [entry('gone', 'user')]);

    await store.delete!(key);

    expect(await store.load(key)).toBeNull();
    expect((await store.listSessions!(key.projectKey)).map((s) => s.sessionId)).not.toContain('s-delete');
  });
});
