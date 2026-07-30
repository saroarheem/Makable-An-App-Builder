import { randomBytes, createHash, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { NextFunction, Request, Response } from 'express';
import { pool } from './db.js';

const scrypt = promisify(scryptCallback) as (
  password: string,
  salt: Buffer,
  keylen: number,
) => Promise<Buffer>;

const SESSION_COOKIE = 'makable_session';
const SESSION_DAYS = 30;

export interface User {
  id: string;
  email: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: User;
    }
  }
}

// ---------------------------------------------------------------------------
// Passwords
// ---------------------------------------------------------------------------

/** scrypt with a per-user salt; the parameters are stored with the hash. */
async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${derived.toString('base64')}`;
}

async function passwordMatches(password: string, stored: string): Promise<boolean> {
  const [scheme, salt, expected] = stored.split('$');
  if (scheme !== 'scrypt' || salt === undefined || expected === undefined) return false;

  const derived = await scrypt(password, Buffer.from(salt, 'base64'), 64);
  const expectedBuffer = Buffer.from(expected, 'base64');

  // Length check first: timingSafeEqual throws on a mismatch rather than returning false.
  return derived.length === expectedBuffer.length && timingSafeEqual(derived, expectedBuffer);
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

export async function createUser(email: string, password: string): Promise<User> {
  const normalized = email.trim().toLowerCase();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw new AuthError(400, 'That does not look like an email address.');
  }
  if (password.length < 8) {
    throw new AuthError(400, 'Use a password of at least 8 characters.');
  }

  const hash = await hashPassword(password);

  try {
    const { rows } = await pool.query<User>(
      'insert into users (email, password_hash) values ($1, $2) returning id, email',
      [normalized, hash],
    );
    return rows[0]!;
  } catch (error) {
    if ((error as { code?: string }).code === '23505') {
      throw new AuthError(409, 'That email is already registered.');
    }
    throw error;
  }
}

export async function authenticate(email: string, password: string): Promise<User> {
  const { rows } = await pool.query<{ id: string; email: string; password_hash: string }>(
    'select id, email, password_hash from users where email = $1',
    [email.trim().toLowerCase()],
  );

  const record = rows[0];

  // Hash even when the user is unknown, so a missing account and a wrong
  // password take the same time and cannot be told apart.
  const stored = record?.password_hash ?? `scrypt$${randomBytes(16).toString('base64')}$${randomBytes(64).toString('base64')}`;
  const ok = await passwordMatches(password, stored);

  if (!record || !ok) {
    throw new AuthError(401, 'Wrong email or password.');
  }

  return { id: record.id, email: record.email };
}

// ---------------------------------------------------------------------------
// Login sessions
// ---------------------------------------------------------------------------

/** Only the hash is stored, so a database leak does not hand over live sessions. */
function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function startLoginSession(userId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);

  await pool.query(
    'insert into login_sessions (token_hash, user_id, expires_at) values ($1, $2, $3)',
    [tokenHash(token), userId, expires],
  );

  return token;
}

export async function endLoginSession(token: string): Promise<void> {
  await pool.query('delete from login_sessions where token_hash = $1', [tokenHash(token)]);
}

async function resolveUser(token: string): Promise<User | null> {
  const { rows } = await pool.query<User>(
    `select u.id, u.email
       from login_sessions s
       join users u on u.id = s.user_id
      where s.token_hash = $1 and s.expires_at > now()`,
    [tokenHash(token)],
  );
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// HTTP glue
// ---------------------------------------------------------------------------

export class AuthError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'AuthError';
  }
}

/** Minimal cookie parsing — the only cookie this server sets is its own. */
function readCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined;

  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) {
      return decodeURIComponent(part.slice(index + 1).trim());
    }
  }
  return undefined;
}

export function setSessionCookie(res: Response, token: string): void {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    // The dev server is plain http on localhost; secure would drop the cookie.
    secure: process.env['NODE_ENV'] === 'production',
    maxAge: SESSION_DAYS * 24 * 60 * 60 * 1000,
    path: '/',
  });
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE, { path: '/' });
}

export function sessionTokenOf(req: Request): string | undefined {
  return readCookie(req.headers.cookie, SESSION_COOKIE);
}

/**
 * Rejects anything without a valid session.
 *
 * Applied to the whole `/api` router rather than per route, so a new endpoint
 * is authenticated by default instead of being public until someone remembers.
 */
export async function requireUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = sessionTokenOf(req);
  const user = token === undefined ? null : await resolveUser(token);

  if (user === null) {
    res.status(401).json({ error: 'Sign in to continue.' });
    return;
  }

  req.user = user;
  next();
}

/** The authenticated user, or a hard failure. Never trusts a client-sent id. */
export function currentUser(req: Request): User {
  if (req.user === undefined) {
    throw new Error('currentUser() called on an unauthenticated request.');
  }
  return req.user;
}
