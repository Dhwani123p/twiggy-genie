// Order flow: preview_order issues a short-lived, single-use confirmation id bound to
// the exact cart; place_order only succeeds when given that id. The check lives here,
// in code, so neither a prompt-injected model nor a buggy client can skip confirmation.
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { getDb, type Db } from '../db/index.js';
import { config } from '../config.js';
import { getCatalog, closedReason } from './catalog.js';
import { cartHash, clearCart, getCart, type CartView } from './cart.js';
import { DomainError } from './errors.js';
import type { User } from './users.js';

type Q = Db['query'];

export const STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;
export type OrderStatus = (typeof STATUSES)[number] | 'CANCELLED';
export const CANCELLABLE: OrderStatus[] = ['PLACED', 'ACCEPTED'];

export type Ack = 'HIGH_VALUE' | 'OVER_BUDGET';

/** Live order updates for SSE subscribers (G3). */
export const orderEvents = new EventEmitter();
orderEvents.setMaxListeners(1000);

const newId = (prefix: string, bytes: number) => `${prefix}_${randomBytes(bytes).toString('base64url')}`;

export function requiredAcks(cart: CartView, u: User): Ack[] {
  const acks: Ack[] = [];
  if (cart.total > config.highValueThreshold) acks.push('HIGH_VALUE');
  if (cart.total > u.budget) acks.push('OVER_BUDGET');
  return acks;
}

function assertOrderable(cart: CartView) {
  if (!cart.items.length) throw new DomainError('CART_EMPTY', 'The cart is empty');
  const blocking = cart.warnings.filter((w) => w.code === 'RESTAURANT_CLOSED' || w.code === 'UNSAFE_ITEM');
  if (blocking.length) throw new DomainError(blocking[0].code, blocking.map((w) => w.message).join('; '));
}

export async function previewOrder(u: User) {
  const db = await getDb();
  const cart = await getCart(u);
  assertOrderable(cart);
  const acks = requiredAcks(cart, u);
  const id = newId('cnf', 18);
  const [row] = await db.query<{ expires_at: Date }>(
    `INSERT INTO order_confirmations (id, user_id, cart_hash, snapshot, total, required_acks, expires_at)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6::jsonb, now() + ($7 || ' seconds')::interval) RETURNING expires_at`,
    [id, u.id, cartHash(u, cart), JSON.stringify(cart), cart.total, JSON.stringify(acks), String(config.confirmationTtlSeconds)],
  );
  return {
    confirmation_id: id,
    expires_at: new Date(row.expires_at).toISOString(),
    expires_in_seconds: config.confirmationTtlSeconds,
    restaurant: cart.restaurant!,
    items: cart.items,
    subtotal: cart.subtotal,
    delivery_fee: cart.delivery_fee,
    total: cart.total,
    eta_minutes: cart.eta_minutes!,
    delivery_address: u.address,
    required_acknowledgements: acks,
    warnings: cart.warnings,
    next_step:
      'Show this summary to the user and wait for an explicit "yes". Then call place_order with this confirmation_id' +
      (acks.length ? ` and acknowledgements ${JSON.stringify(acks)}, but only after the user has explicitly confirmed again because of: ${acks.join(', ')}.` : '.'),
  };
}

export async function placeOrder(u: User, confirmationId: string, acknowledgements: string[] = []) {
  const db = await getDb();
  const c = await getCatalog();
  const order = await db.tx(async (q) => {
    const [conf] = await q<any>('SELECT * FROM order_confirmations WHERE id = $1 FOR UPDATE', [confirmationId]);
    // Another user's id is reported exactly like a missing one: no information leak.
    if (!conf || conf.user_id !== u.id)
      throw new DomainError('CONFIRMATION_INVALID', 'Unknown confirmation_id. Call preview_order, show it to the user and get a "yes" first.');
    if (conf.used_at) throw new DomainError('CONFIRMATION_USED', 'This confirmation_id was already used. Call preview_order again.');
    if (new Date(conf.expires_at).getTime() <= Date.now())
      throw new DomainError('CONFIRMATION_EXPIRED', 'This confirmation_id has expired. Call preview_order again and re-confirm with the user.');
    const cart = await getCart(u, q);
    assertOrderable(cart);
    if (cartHash(u, cart) !== conf.cart_hash)
      throw new DomainError('CART_CHANGED', 'The cart, profile or address changed after preview. Call preview_order again and re-confirm with the user.');
    const required: Ack[] = Array.isArray(conf.required_acks) ? conf.required_acks : JSON.parse(conf.required_acks);
    const missing = required.filter((a) => !acknowledgements.includes(a));
    if (missing.length)
      throw new DomainError(
        'ACKNOWLEDGEMENT_REQUIRED',
        `This order needs explicit re-confirmation from the user (${missing.join(', ')}): total ₹${cart.total}` +
          (missing.includes('HIGH_VALUE') ? ` is above ₹${config.highValueThreshold}` : '') +
          (missing.includes('OVER_BUDGET') ? `, above their budget of ₹${u.budget}` : '') +
          '. Ask the user again, then pass acknowledgements.',
        { missing },
      );
    const used = await q('UPDATE order_confirmations SET used_at = now() WHERE id = $1 AND used_at IS NULL RETURNING id', [conf.id]);
    if (!used.length) throw new DomainError('CONFIRMATION_USED', 'This confirmation_id was already used.');

    const r = c.restaurants.get(cart.restaurant!.id)!;
    const prep = Math.max(...cart.items.map((i) => c.dishes.get(i.dish_id)!.prep_minutes));
    const id = newId('ord', 8);
    const [o] = await q(
      `INSERT INTO orders (id, user_id, restaurant_id, confirmation_id, items, subtotal, delivery_fee, total, delivery_address, status, prep_minutes, eta_minutes)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,'PLACED',$10,$11) RETURNING *`,
      [id, u.id, r.id, conf.id, JSON.stringify(cart.items), cart.subtotal, cart.delivery_fee, cart.total, u.address, prep, cart.eta_minutes],
    );
    await q(`INSERT INTO order_events (order_id, status, at) VALUES ($1, 'PLACED', $2)`, [id, o.placed_at]);
    await clearCart(u, q);
    return o;
  });
  ordersInProgress = true;
  orderEvents.emit('update', { userId: u.id, orderId: order.id });
  return trackOrder(u, order.id);
}

// ---------------------------------------------------------------------------
// Order-status simulator. Status is a function of elapsed time; transitions are
// written as events (with their scheduled timestamps) whenever an order is read
// and by a background ticker, so it also works on serverless hosts.

export function schedule(prepMinutes: number, etaMinutes: number) {
  const out = Math.max(prepMinutes, 4);
  return { ACCEPTED: 1, PREPARING: 2, OUT_FOR_DELIVERY: out, DELIVERED: Math.max(etaMinutes, out + 3) } as const;
}

const simMs = (minutes: number) => minutes * config.simSecondsPerMinute * 1000;

export async function syncOrder(q: Q, o: any, now = Date.now()) {
  if (o.status === 'DELIVERED' || o.status === 'CANCELLED') return o;
  const placed = new Date(o.placed_at).getTime();
  const plan = schedule(o.prep_minutes, o.eta_minutes);
  const curIdx = STATUSES.indexOf(o.status);
  let changed = false;
  for (const s of STATUSES.slice(curIdx + 1)) {
    const at = placed + simMs(plan[s as keyof typeof plan]);
    if (at > now) break;
    // Conditional update keeps concurrent syncs from writing the same transition twice.
    const upd = await q(`UPDATE orders SET status = $2, updated_at = $3 WHERE id = $1 AND status = $4 RETURNING id`, [o.id, s, new Date(at), o.status]);
    if (!upd.length) return (await q('SELECT * FROM orders WHERE id = $1', [o.id]))[0];
    await q('INSERT INTO order_events (order_id, status, at) VALUES ($1,$2,$3)', [o.id, s, new Date(at)]);
    o = { ...o, status: s, updated_at: new Date(at) };
    changed = true;
  }
  if (changed) orderEvents.emit('update', { userId: o.user_id, orderId: o.id });
  return o;
}

async function loadOrder(q: Q, u: User, orderId?: string) {
  const rows = orderId
    ? await q('SELECT * FROM orders WHERE id = $1 AND user_id = $2', [orderId.trim(), u.id])
    : await q('SELECT * FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT 1', [u.id]);
  if (!rows.length) throw new DomainError('ORDER_NOT_FOUND', orderId ? `No order ${orderId} for this user` : 'This user has no orders yet');
  return rows[0];
}

export async function trackOrder(u: User, orderId?: string) {
  const db = await getDb();
  let o = await loadOrder(db.query.bind(db), u, orderId);
  o = await syncOrder(db.query.bind(db), o);
  return orderView(db.query.bind(db), o);
}

export async function orderView(q: Q, o: any) {
  const c = await getCatalog();
  const events = await q<{ status: string; at: Date }>('SELECT status, at FROM order_events WHERE order_id = $1 ORDER BY at, id', [o.id]);
  const placed = new Date(o.placed_at).getTime();
  const plan = schedule(o.prep_minutes, o.eta_minutes);
  const deliverAt = placed + simMs(plan.DELIVERED);
  const terminal = o.status === 'DELIVERED' || o.status === 'CANCELLED';
  const idx = STATUSES.indexOf(o.status);
  return {
    order_id: o.id,
    status: o.status as OrderStatus,
    restaurant: { id: o.restaurant_id, name: c.restaurants.get(o.restaurant_id)?.name ?? o.restaurant_id },
    items: (Array.isArray(o.items) ? o.items : JSON.parse(o.items)).map((i: any) => ({ dish_id: i.dish_id, name: i.name, quantity: i.quantity, line_total: i.line_total })),
    total: o.total,
    delivery_address: o.delivery_address,
    placed_at: new Date(o.placed_at).toISOString(),
    eta_minutes: o.eta_minutes,
    minutes_remaining: terminal ? 0 : Math.max(0, Math.ceil((deliverAt - Date.now()) / (config.simSecondsPerMinute * 1000))),
    next_status: terminal ? null : STATUSES[idx + 1] ?? null,
    cancellable: CANCELLABLE.includes(o.status),
    cancel_reason: o.cancel_reason ?? null,
    timeline: events.map((e) => ({ status: e.status, at: new Date(e.at).toISOString() })),
  };
}

export async function cancelOrder(u: User, orderId: string, reason?: string) {
  const db = await getDb();
  const view = await db.tx(async (q) => {
    let o = await loadOrder(q, u, orderId);
    o = await syncOrder(q, o);
    if (o.status === 'CANCELLED') throw new DomainError('ALREADY_CANCELLED', 'This order is already cancelled');
    if (!CANCELLABLE.includes(o.status))
      throw new DomainError('NOT_CANCELLABLE', `Order is ${o.status}; it can only be cancelled while PLACED or ACCEPTED (before the kitchen starts).`);
    const upd = await q(
      `UPDATE orders SET status = 'CANCELLED', updated_at = now(), cancel_reason = $3 WHERE id = $1 AND status = $2 RETURNING *`,
      [o.id, o.status, (reason ?? 'Cancelled by user').slice(0, 200)],
    );
    if (!upd.length) throw new DomainError('NOT_CANCELLABLE', 'The order status changed; try again');
    await q(`INSERT INTO order_events (order_id, status) VALUES ($1, 'CANCELLED')`, [o.id]);
    return orderView(q, upd[0]);
  });
  orderEvents.emit('update', { userId: u.id, orderId });
  return view;
}

export async function listOrders(u: User, limit = 10) {
  const db = await getDb();
  const q = db.query.bind(db);
  const rows = await q('SELECT * FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT $2', [u.id, Math.min(limit, 50)]);
  const out = [];
  for (const r of rows) out.push(await orderView(q, await syncOrder(q, r)));
  return out;
}

/** G2: the user's "usual" from past (non-cancelled) orders. */
export async function usualOrder(u: User) {
  const db = await getDb();
  const rows = await db.query<any>(`SELECT restaurant_id, items FROM orders WHERE user_id = $1 AND status <> 'CANCELLED' ORDER BY placed_at DESC LIMIT 20`, [u.id]);
  if (!rows.length) return null;
  const c = await getCatalog();
  const byRestaurant = new Map<string, number>();
  const byDish = new Map<string, number>();
  for (const r of rows) {
    byRestaurant.set(r.restaurant_id, (byRestaurant.get(r.restaurant_id) ?? 0) + 1);
    for (const i of Array.isArray(r.items) ? r.items : JSON.parse(r.items)) byDish.set(i.dish_id, (byDish.get(i.dish_id) ?? 0) + i.quantity);
  }
  const [rid, count] = [...byRestaurant].sort((a, b) => b[1] - a[1])[0];
  const dishes = [...byDish]
    .filter(([d]) => c.dishes.get(d)?.restaurant_id === rid)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([d, n]) => ({ dish_id: d, name: c.dishes.get(d)!.name, times_ordered: n }));
  return { restaurant_id: rid, restaurant_name: c.restaurants.get(rid)?.name, orders_from_here: count, favourite_dishes: dishes, total_past_orders: rows.length };
}

// The ticker only queries while an order may be in progress. Polling an idle database would keep
// serverless Postgres (Neon) awake around the clock and burn its monthly compute allowance.
let ordersInProgress = true; // true at boot: a restart may have left orders in flight

/** Background ticker that advances active orders and pushes updates to listeners. */
export function startSimulator() {
  const tick = async () => {
    if (!ordersInProgress) return;
    ordersInProgress = false; // an order placed while we query sets it back to true
    try {
      const db = await getDb();
      const q = db.query.bind(db);
      const active = await q(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') LIMIT 500`);
      if (active.length) ordersInProgress = true;
      for (const o of active) await syncOrder(q, o);
    } catch (e) {
      ordersInProgress = true;
      console.error('[simulator]', e);
    }
  };
  const t = setInterval(tick, config.simTickMs);
  t.unref();
  return () => clearInterval(t);
}
