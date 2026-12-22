// Carts: one per user, one restaurant per cart. Every add is checked against the
// user's diet and allergens in code, so no client (LLM or human) can bypass it.
import { createHash } from 'node:crypto';
import { getDb, type Db } from '../db/index.js';
import { config } from '../config.js';
import { getCatalog, closedReason, isOpenNow, userConstraints } from './catalog.js';
import { checkDish } from './rules.js';
import { etaMinutes, haversineKm } from './geo.js';
import { DomainError } from './errors.js';
import type { User } from './users.js';

type Q = Db['query'];

export interface CartWarning {
  code: 'HIGH_VALUE' | 'OVER_BUDGET' | 'RESTAURANT_CLOSED' | 'UNSAFE_ITEM';
  message: string;
}

export interface CartView {
  restaurant: { id: string; name: string; open_now: boolean } | null;
  items: Array<{
    dish_id: string;
    name: string;
    price: number;
    quantity: number;
    line_total: number;
    veg_type: string;
    jain_friendly: boolean;
    spice_level: number;
    allergens: string[];
  }>;
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  total: number;
  eta_minutes: number | null;
  budget: number;
  warnings: CartWarning[];
}

async function q0(): Promise<Q> {
  return (await getDb()).query.bind(await getDb());
}

export async function getCart(u: User, q?: Q): Promise<CartView> {
  q ??= await q0();
  const c = await getCatalog();
  const rows = await q<{ dish_id: string; quantity: number }>('SELECT dish_id, quantity FROM cart_items WHERE user_id = $1 ORDER BY added_at, dish_id', [u.id]);
  const items = rows
    .map((row) => ({ row, d: c.dishes.get(row.dish_id)! }))
    .filter((x) => x.d)
    .map(({ row, d }) => ({
      dish_id: d.id,
      name: d.name,
      price: d.price,
      quantity: row.quantity,
      line_total: d.price * row.quantity,
      veg_type: d.veg_type,
      jain_friendly: d.jain_friendly,
      spice_level: d.spice_level,
      allergens: d.allergens,
    }));
  const restaurantId = items.length ? c.dishes.get(items[0].dish_id)!.restaurant_id : null;
  const r = restaurantId ? c.restaurants.get(restaurantId)! : null;
  const subtotal = items.reduce((s, i) => s + i.line_total, 0);
  const delivery_fee = items.length ? config.deliveryFee : 0;
  const total = subtotal + delivery_fee;
  const warnings: CartWarning[] = [];
  let eta: number | null = null;
  if (r) {
    const prep = Math.max(...items.map((i) => c.dishes.get(i.dish_id)!.prep_minutes));
    eta = etaMinutes(prep, haversineKm(u.lat, u.lng, r.lat, r.lng));
    const closed = closedReason(r);
    if (closed) warnings.push({ code: 'RESTAURANT_CLOSED', message: closed });
    for (const i of items) {
      const v = checkDish(c.dishes.get(i.dish_id)!, userConstraints(u));
      if (!v.safe) warnings.push({ code: 'UNSAFE_ITEM', message: v.reasons.join('; ') });
    }
  }
  if (total > config.highValueThreshold)
    warnings.push({ code: 'HIGH_VALUE', message: `Total ₹${total} is above ₹${config.highValueThreshold}; the user must confirm again explicitly.` });
  if (total > u.budget) warnings.push({ code: 'OVER_BUDGET', message: `Total ₹${total} is above the user's budget of ₹${u.budget}.` });
  return {
    restaurant: r ? { id: r.id, name: r.name, open_now: isOpenNow(r) } : null,
    items,
    item_count: items.reduce((s, i) => s + i.quantity, 0),
    subtotal,
    delivery_fee,
    total,
    eta_minutes: eta,
    budget: u.budget,
    warnings,
  };
}

/** Stable fingerprint of what would be ordered, for whom and where. Any change invalidates a confirmation. */
export function cartHash(u: User, cart: CartView): string {
  const payload = JSON.stringify({
    u: u.id,
    r: cart.restaurant?.id,
    i: cart.items.map((i) => [i.dish_id, i.quantity, i.price]),
    t: cart.total,
    diet: u.diet,
    al: [...u.allergens].sort(),
    addr: [u.address, u.lat, u.lng],
  });
  return createHash('sha256').update(payload).digest('hex');
}

export async function addToCart(u: User, dishId: string, quantity = 1, replaceCart = false): Promise<CartView> {
  const c = await getCatalog();
  const d = c.dishes.get(dishId.trim().toUpperCase());
  if (!d) throw new DomainError('DISH_NOT_FOUND', `No dish with id ${dishId}`);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > config.maxQuantityPerItem)
    throw new DomainError('INVALID_QUANTITY', `quantity must be an integer from 1 to ${config.maxQuantityPerItem}`);
  const r = c.restaurants.get(d.restaurant_id)!;
  const closed = closedReason(r);
  if (closed) throw new DomainError('RESTAURANT_CLOSED', closed, { restaurant_id: r.id });
  const verdict = checkDish(d, userConstraints(u));
  if (!verdict.safe)
    throw new DomainError('DISH_NOT_ALLOWED', `Blocked by the user's profile: ${verdict.reasons.join('; ')}`, { dish_id: d.id, reasons: verdict.reasons });

  const db = await getDb();
  return db.tx(async (q) => {
    const existing = await q<{ dish_id: string }>('SELECT dish_id FROM cart_items WHERE user_id = $1', [u.id]);
    const otherRestaurant = existing.find((e) => c.dishes.get(e.dish_id)?.restaurant_id !== d.restaurant_id);
    if (otherRestaurant) {
      if (!replaceCart) {
        const cur = c.restaurants.get(c.dishes.get(otherRestaurant.dish_id)!.restaurant_id)!;
        throw new DomainError(
          'CART_HAS_OTHER_RESTAURANT',
          `The cart has items from ${cur.name}. A cart holds one restaurant; call again with replace_cart=true to start a new cart.`,
          { current_restaurant_id: cur.id },
        );
      }
      await q('DELETE FROM cart_items WHERE user_id = $1', [u.id]);
    }
    const [row] = await q<{ quantity: number }>(
      `INSERT INTO cart_items (user_id, dish_id, quantity) VALUES ($1,$2,$3)
       ON CONFLICT (user_id, dish_id) DO UPDATE SET quantity = cart_items.quantity + EXCLUDED.quantity
       RETURNING quantity`,
      [u.id, d.id, quantity],
    );
    if (row.quantity > config.maxQuantityPerItem) throw new DomainError('INVALID_QUANTITY', `At most ${config.maxQuantityPerItem} of one dish`);
    await upsertCartHeader(q, u.id, d.restaurant_id);
    return getCart(u, q);
  });
}

export async function setQuantity(u: User, dishId: string, quantity: number): Promise<CartView> {
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > config.maxQuantityPerItem)
    throw new DomainError('INVALID_QUANTITY', `quantity must be an integer from 0 to ${config.maxQuantityPerItem}`);
  const db = await getDb();
  const id = dishId.trim().toUpperCase();
  return db.tx(async (q) => {
    const rows = await q('SELECT 1 FROM cart_items WHERE user_id = $1 AND dish_id = $2', [u.id, id]);
    if (!rows.length) throw new DomainError('NOT_IN_CART', `${id} is not in the cart`);
    if (quantity === 0) await q('DELETE FROM cart_items WHERE user_id = $1 AND dish_id = $2', [u.id, id]);
    else await q('UPDATE cart_items SET quantity = $3 WHERE user_id = $1 AND dish_id = $2', [u.id, id, quantity]);
    await q('UPDATE carts SET updated_at = now() WHERE user_id = $1', [u.id]);
    return getCart(u, q);
  });
}

export async function clearCart(u: User, q?: Q): Promise<CartView> {
  q ??= await q0();
  await q('DELETE FROM cart_items WHERE user_id = $1', [u.id]);
  await q('UPDATE carts SET restaurant_id = NULL, updated_at = now() WHERE user_id = $1', [u.id]);
  return getCart(u, q);
}

async function upsertCartHeader(q: Q, userId: number, restaurantId: string) {
  await q(
    `INSERT INTO carts (user_id, restaurant_id, updated_at) VALUES ($1,$2,now())
     ON CONFLICT (user_id) DO UPDATE SET restaurant_id = EXCLUDED.restaurant_id, updated_at = now()`,
    [userId, restaurantId],
  );
}
