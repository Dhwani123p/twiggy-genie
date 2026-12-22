// Seeds the demo login documented in the README, so judges can try the web app immediately.
import { getDb } from '../db/index.js';
import { createUser } from './users.js';

export const DEMO_EMAIL = process.env.DEMO_EMAIL ?? 'demo@twiggy.app';
export const DEMO_PASSWORD = process.env.DEMO_PASSWORD ?? 'twiggy-demo-2026';

export async function ensureDemoUser() {
  const db = await getDb();
  const rows = await db.query('SELECT 1 FROM users WHERE email = $1', [DEMO_EMAIL]);
  if (rows.length) return;
  await createUser(DEMO_EMAIL, DEMO_PASSWORD, {
    name: 'Demo',
    city: 'Bengaluru',
    address: '12th Main, Indiranagar, Bengaluru',
    diet: 'veg',
    allergens: ['peanut'],
    budget: 500,
  });
  console.log(`Demo user created: ${DEMO_EMAIL}`);
}
