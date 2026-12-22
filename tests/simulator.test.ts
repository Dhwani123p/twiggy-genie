import { afterEach, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { getDb } from '../src/db/index.js';
import { addToCart } from '../src/domain/cart.js';
import { placeOrder, previewOrder, startSimulator } from '../src/domain/orders.js';
import { createUser } from '../src/domain/users.js';

afterEach(() => vi.restoreAllMocks());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

it('delivers orders in the background, then leaves the database idle', async () => {
  const db = await getDb();
  const u = await createUser('sim@test.local', 'password123', { city: 'Bengaluru', diet: 'veg', budget: 1000 });
  config.simTickMs = 20;
  const stop = startSimulator();
  try {
    await sleep(200); // no orders: the ticker goes idle
    const spy = vi.spyOn(db, 'query');
    await sleep(200);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();

    await addToCart(u, 'D0001');
    const o = await placeOrder(u, (await previewOrder(u)).confirmation_id); // placing an order wakes it
    let status = '';
    for (let i = 0; i < 80 && status !== 'DELIVERED'; i++) {
      await sleep(100);
      [{ status }] = await db.query<{ status: string }>('SELECT status FROM orders WHERE id = $1', [o.order_id]);
    }
    expect(status).toBe('DELIVERED');
    await sleep(200);
    const after = vi.spyOn(db, 'query');
    await sleep(200);
    expect(after).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});
