import type { SessionKey, SessionStore, SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import { pool } from './db.js';

/**
 * The tenant-scoped key for a project's transcripts.
 *
 * `SessionKey.projectKey` is the SDK's multi-tenancy hook — "multi-tenant
 * deployments should set this to a tenant ID". The SDK derives it from the
 * resolved cwd rather than taking it as an option, and because every project now
 * lives at `<projects>/<userId>/<projectId>`, the derived key already contains
 * the owner: two tenants with a project of the same name get different keys.
 *
 * This helper produces the same shape for the reads and bulk operations this
 * server issues itself.
 */
export function projectKeyFor(userId: string, projectId: string): string {
  return `${userId}/${projectId}`;
}

/** '' is the main transcript; the SDK omits `subpath` for it. */
function subpathOf(key: SessionKey): string {
  return key.subpath ?? '';
}

/**
 * Mirrors Agent SDK transcripts into Postgres.
 *
 * The SDK writes locally first and calls this afterwards, so this is a mirror
 * rather than the source of truth during a run — but it is what a *resume*
 * loads from, which is what lets a session outlive the machine that started it.
 */
export const postgresSessionStore: SessionStore = {
  async append(key: SessionKey, entries: SessionStoreEntry[]): Promise<void> {
    if (entries.length === 0) return;

    const subpath = subpathOf(key);
    const client = await pool.connect();

    try {
      // One transaction so a partially-written batch never becomes visible, and
      // so the mtime sidecar cannot race ahead of the rows it describes.
      await client.query('begin');

      for (const entry of entries) {
        const uuid = typeof entry.uuid === 'string' ? entry.uuid : null;

        await client.query(
          `insert into agent_session_entries (project_key, session_id, subpath, entry_uuid, entry)
           values ($1, $2, $3, $4, $5)
           on conflict (project_key, session_id, subpath, entry_uuid)
             where entry_uuid is not null do nothing`,
          [key.projectKey, key.sessionId, subpath, uuid, JSON.stringify(entry)],
        );
      }

      await client.query(
        `insert into agent_sessions (project_key, session_id, mtime)
         values ($1, $2, $3)
         on conflict (project_key, session_id)
           do update set mtime = greatest(agent_sessions.mtime, excluded.mtime)`,
        [key.projectKey, key.sessionId, Date.now()],
      );

      await client.query('commit');
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  },

  async load(key: SessionKey): Promise<SessionStoreEntry[] | null> {
    const { rows } = await pool.query<{ entry: SessionStoreEntry }>(
      `select entry from agent_session_entries
       where project_key = $1 and session_id = $2 and subpath = $3
       order by seq asc`,
      [key.projectKey, key.sessionId, subpathOf(key)],
    );

    // null means "never written" — distinct from a session that exists but is
    // empty, which the SDK is allowed to see as an empty array.
    if (rows.length === 0) {
      const { rowCount } = await pool.query(
        'select 1 from agent_sessions where project_key = $1 and session_id = $2',
        [key.projectKey, key.sessionId],
      );
      if (rowCount === 0) return null;
    }

    // jsonb may reorder object keys; the SDK documents that as acceptable.
    return rows.map((row) => row.entry);
  },

  async listSessions(projectKey: string): Promise<Array<{ sessionId: string; mtime: number }>> {
    const { rows } = await pool.query<{ session_id: string; mtime: string }>(
      'select session_id, mtime from agent_sessions where project_key = $1',
      [projectKey],
    );

    // bigint comes back as a string from pg to avoid precision loss.
    return rows.map((row) => ({ sessionId: row.session_id, mtime: Number(row.mtime) }));
  },

  async delete(key: SessionKey): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(
        'delete from agent_session_entries where project_key = $1 and session_id = $2',
        [key.projectKey, key.sessionId],
      );
      await client.query('delete from agent_sessions where project_key = $1 and session_id = $2', [
        key.projectKey,
        key.sessionId,
      ]);
      await client.query('commit');
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  },

  async listSubkeys(key: { projectKey: string; sessionId: string }): Promise<string[]> {
    const { rows } = await pool.query<{ subpath: string }>(
      `select distinct subpath from agent_session_entries
       where project_key = $1 and session_id = $2 and subpath <> ''`,
      [key.projectKey, key.sessionId],
    );
    return rows.map((row) => row.subpath);
  },
};

/**
 * Remove every transcript belonging to a tenant. Used when deleting a user.
 *
 * Matches the user id anywhere in the key, because the SDK's cwd-derived keys
 * carry it as a path segment rather than a prefix. The id is a uuid, so it
 * cannot collide with another tenant's.
 */
export async function deleteTenantSessions(userId: string): Promise<void> {
  const prefix = `%${userId}%`;
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('delete from agent_session_entries where project_key like $1', [prefix]);
    await client.query('delete from agent_sessions where project_key like $1', [prefix]);
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
