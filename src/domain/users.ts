// Users, profiles and bearer tokens.
import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { getDb } from '../db/index.js';
import { config } from '../config.js';
import { normalizeAllergens, normalizeDiet, type Diet } from './rules.js';
import { cityCenter } from './catalog.js';
import { DomainError } from './errors.js';

export interface User {
  id: number;
  email: string;
  name: string;
  address: string;
  city: string;
  lat: number;
  lng: number;
  diet: Diet;
  allergens: string[];
  budget: number;
  is_eval: boolean;
}

export interface ProfileInput {
  name?: string;
  address?: string;
  city?: string;
  lat?: number;
  lng?: number;
  diet?: string;
  allergens?: string[];
  budget?: number;
}

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

function rowToUser(r: any): User {
  return {
    id: r.id,
    email: r.email,
    name: r.name,
    address: r.address,
    city: r.city,
    lat: Number(r.lat),
    lng: Number(r.lng),
    diet: r.diet,
    allergens: Array.isArray(r.allergens) ? r.allergens : JSON.parse(r.allergens ?? '[]'),
    budget: r.budget,
    is_eval: r.is_eval,
  };
}

/** Validates and normalises a profile. Throws DomainError on bad input. */
export async function resolveProfile(p: ProfileInput, base?: User) {
  const diet = p.diet !== undefined ? normalizeDiet(p.diet) : base?.diet ?? null;
  if (!diet) throw new DomainError('INVALID_PROFILE', 'diet must be one of veg, jain, eggetarian, nonveg');
  const cityName = p.city ?? base?.city;
  if (!cityName) throw new DomainError('INVALID_PROFILE', 'city is required');
  const center = await cityCenter(cityName);
  if (!center) throw new DomainError('INVALID_PROFILE', `Twiggy does not deliver to ${cityName} yet`);
  const cityChanged = !base || center.city !== base.city;
  const lat = p.lat ?? (cityChanged ? center.lat : base!.lat);
  const lng = p.lng ?? (cityChanged ? center.lng : base!.lng);
  const budget = p.budget ?? base?.budget ?? 500;
  if (!Number.isFinite(budget) || budget <= 0 || budget > 100000) throw new DomainError('INVALID_PROFILE', 'budget must be between 1 and 100000');
  if (p.allergens !== undefined && !Array.isArray(p.allergens)) throw new DomainError('INVALID_PROFILE', 'allergens must be an array');
  return {
    name: (p.name ?? base?.name ?? '').slice(0, 100),
    address: (p.address ?? base?.address ?? `${center.city} city centre`).slice(0, 300),
    city: center.city,
    lat,
    lng,
    diet,
    allergens: normalizeAllergens(p.allergens ?? base?.allergens ?? []),
    budget: Math.round(budget),
  };
}

export async function createUser(email: string, password: string, profile: ProfileInput, isEval = false): Promise<User> {
  const db = await getDb();
  const e = email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new DomainError('INVALID_EMAIL', 'A valid email is required');
  if (password.length < 8) throw new DomainError('WEAK_PASSWORD', 'Password must be at least 8 characters');
  const p = await resolveProfile(profile);
  const existing = await db.query('SELECT 1 FROM users WHERE email = $1', [e]);
  if (existing.length) throw new DomainError('EMAIL_TAKEN', 'An account with this email already exists');
  const hash = await bcrypt.hash(password, isEval ? 4 : 10);
  const [row] = await db.query(
    `INSERT INTO users (email, password_hash, name, address, city, lat, lng, diet, allergens, budget, is_eval)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11) RETURNING *`,
    [e, hash, p.name, p.address, p.city, p.lat, p.lng, p.diet, JSON.stringify(p.allergens), p.budget, isEval],
  );
  return rowToUser(row);
}

let dummyHash: string | undefined;

export async function verifyLogin(email: string, password: string): Promise<User> {
  const db = await getDb();
  const [row] = await db.query('SELECT * FROM users WHERE email = $1', [email.trim().toLowerCase()]);
  // Compare against a dummy hash when the user does not exist, so timing does not reveal accounts.
  dummyHash ??= await bcrypt.hash('not-a-real-password', 10);
  const ok = await bcrypt.compare(password, row?.password_hash ?? dummyHash);
  if (!row || !ok) throw new DomainError('INVALID_CREDENTIALS', 'Wrong email or password');
  return rowToUser(row);
}

export async function issueToken(userId: number, kind: 'session' | 'eval'): Promise<string> {
  const db = await getDb();
  const token = `tg_${randomBytes(32).toString('base64url')}`;
  await db.query(`INSERT INTO auth_tokens (token_hash, user_id, kind, expires_at) VALUES ($1,$2,$3, now() + ($4 || ' days')::interval)`, [
    hashToken(token),
    userId,
    kind,
    String(config.tokenTtlDays),
  ]);
  return token;
}

export async function userFromToken(token: string | undefined | null): Promise<User | null> {
  if (!token || !token.startsWith('tg_') || token.length > 200) return null;
  const db = await getDb();
  const [row] = await db.query(
    `SELECT u.* FROM auth_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = $1 AND t.expires_at > now()`,
    [hashToken(token)],
  );
  return row ? rowToUser(row) : null;
}

export async function revokeToken(token: string) {
  const db = await getDb();
  await db.query('DELETE FROM auth_tokens WHERE token_hash = $1', [hashToken(token)]);
}

export async function getUser(id: number): Promise<User | null> {
  const db = await getDb();
  const [row] = await db.query('SELECT * FROM users WHERE id = $1', [id]);
  return row ? rowToUser(row) : null;
}

export async function updateProfile(u: User, p: ProfileInput): Promise<User> {
  const db = await getDb();
  const r = await resolveProfile(p, u);
  const [row] = await db.query(
    `UPDATE users SET name=$2, address=$3, city=$4, lat=$5, lng=$6, diet=$7, allergens=$8::jsonb, budget=$9 WHERE id=$1 RETURNING *`,
    [u.id, r.name, r.address, r.city, r.lat, r.lng, r.diet, JSON.stringify(r.allergens), r.budget],
  );
  return rowToUser(row);
}

export function publicUser(u: User) {
  const { is_eval, ...rest } = u;
  return rest;
}
