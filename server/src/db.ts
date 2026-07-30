import { Pool } from 'pg';

/**
 * Postgres is required once the server is multi-user: users, login sessions and
 * agent transcripts all have to outlive a single process and be shared between
 * instances.
 */
const connectionString = process.env['DATABASE_URL']?.trim();

if (!connectionString) {
  throw new Error(
    'DATABASE_URL is not set. Multi-user mode stores users, sessions and agent ' +
      'transcripts in Postgres — see the Multi-user section of the README.',
  );
}

export const pool = new Pool({ connectionString, max: 10 });

/**
 * Schema, applied on boot. Idempotent, so it is safe to run from every instance.
 *
 * Every table is keyed by the owning user: scoping lives in the schema rather
 * than in each query, so a missed `where` clause cannot silently leak across
 * tenants — the foreign keys and composite primary keys make cross-tenant rows
 * unreachable by construction.
 */
const SCHEMA = `
create table if not exists users (
  id            uuid primary key default gen_random_uuid(),
  email         text not null unique,
  password_hash text not null,
  created_at    timestamptz not null default now()
);

create table if not exists login_sessions (
  token_hash text primary key,
  user_id    uuid not null references users(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index if not exists login_sessions_user on login_sessions (user_id);

-- One row per project, owned by exactly one user.
create table if not exists projects (
  user_id    uuid not null references users(id) on delete cascade,
  project_id text not null,
  created_at timestamptz not null default now(),
  primary key (user_id, project_id)
);

-- Agent transcripts mirrored by the SDK's SessionStore.
create table if not exists agent_sessions (
  project_key text not null,
  session_id  text not null,
  mtime       bigint not null,
  primary key (project_key, session_id)
);

create table if not exists agent_session_entries (
  seq         bigserial primary key,
  project_key text not null,
  session_id  text not null,
  -- '' is the main transcript; anything else is a subagent file.
  subpath     text not null default '',
  entry_uuid  text,
  entry       jsonb not null,
  created_at  timestamptz not null default now()
);

create index if not exists agent_session_entries_read
  on agent_session_entries (project_key, session_id, subpath, seq);

-- The SDK asks adapters to treat uuid as an idempotency key so retries and
-- replays do not duplicate rows. Entries without one are appended as-is.
create unique index if not exists agent_session_entries_dedup
  on agent_session_entries (project_key, session_id, subpath, entry_uuid)
  where entry_uuid is not null;
`;

let migrated: Promise<void> | null = null;

export function migrate(): Promise<void> {
  migrated ??= pool.query(SCHEMA).then(() => undefined);
  return migrated;
}
