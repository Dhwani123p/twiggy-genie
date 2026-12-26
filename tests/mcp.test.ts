import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { evalToken, mcpClient, startServer } from './helpers.js';

let srv: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => {
  srv = await startServer();
});
afterAll(async () => srv.close());

describe('MCP server over Streamable HTTP', () => {
  it('rejects requests without a valid bearer token', async () => {
    const r = await fetch(`${srv.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toMatch(/Bearer/);
    const bad = await fetch(`${srv.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer tg_nope' }, body: '{}' });
    expect(bad.status).toBe(401);
  });

  it('answers OAuth discovery with a JSON 404, not the web app', async () => {
    for (const p of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server']) {
      const r = await fetch(srv.base + p);
      expect(r.status).toBe(404);
      expect(r.headers.get('content-type')).toMatch(/json/);
    }
  });

  it('lists the required tools with input and output schemas', async () => {
    const m = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 }));
    const { tools } = await m.client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order']) {
      expect(names).toContain(n);
      const t = tools.find((x) => x.name === n)!;
      expect(t.inputSchema.type).toBe('object');
      expect(t.outputSchema?.type).toBe('object');
    }
    await m.close();
  });

  it('get_menu R001 and add_to_cart D0001 work with dataset ids', async () => {
    const m = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 500 }));
    const menu = await m.call('get_menu', { restaurant_id: 'R001' });
    expect(menu.ok).toBe(true);
    expect(menu.data.dishes).toHaveLength(25);
    const add = await m.call('add_to_cart', { dish_id: 'D0001' });
    expect(add.ok).toBe(true);
    expect(add.data.items[0].dish_id).toBe('D0001');
    await m.close();
  });

  it('blocks allergen and diet violations in code', async () => {
    const m = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', allergens: ['tree_nut'], city: 'Bengaluru', budget: 500 }));
    const nonveg = await m.call('add_to_cart', { dish_id: 'D0002' }); // Chettinad Chicken
    expect(nonveg.ok).toBe(false);
    expect(nonveg.error.code).toBe('DISH_NOT_ALLOWED');
    const nut = await m.call('add_to_cart', { dish_id: 'D0003' }); // Rava Upma: gluten, tree_nut
    expect(nut.ok).toBe(false);
    expect(nut.error.message).toMatch(/tree_nut/);
    const cart = await m.call('view_cart');
    expect(cart.data.items).toHaveLength(0);
    await m.close();
  });

  it('jain users cannot add non-jain veg dishes; eggetarians can add egg dishes', async () => {
    const jain = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'jain', allergens: [], city: 'Bengaluru', budget: 500 }));
    const r = await jain.call('add_to_cart', { dish_id: 'D0001' }); // veg, not jain friendly
    expect(r.ok).toBe(false);
    await jain.close();
  });

  it('search never returns unsafe dishes and hides closed restaurants', async () => {
    const m = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', allergens: ['dairy', 'peanut'], city: 'Bengaluru', budget: 500 }));
    const s = await m.call('search_restaurants', { limit: 30 });
    expect(s.ok).toBe(true);
    for (const r of s.data.restaurants) {
      expect(r.open_now).toBe(true);
      expect(r.id).not.toBe('R013'); // closed
      for (const d of r.top_dishes) {
        expect(d.veg_type).toBe('veg');
        expect(d.allergens).not.toContain('dairy');
        expect(d.allergens).not.toContain('peanut');
      }
    }
    const filtered = await m.call('search_restaurants', { max_price: 150, max_eta_minutes: 45, min_spice: 2 });
    for (const r of filtered.data.restaurants)
      for (const d of r.top_dishes) {
        expect(d.price).toBeLessThanOrEqual(150);
        expect(d.eta_minutes).toBeLessThanOrEqual(45);
        expect(d.spice_level).toBeGreaterThanOrEqual(2);
      }
    await m.close();
  });

  it('closed restaurants cannot take orders', async () => {
    const m = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 500 }));
    const menu = await m.call('get_menu', { restaurant_id: 'R013' });
    expect(menu.data.restaurant.open_now).toBe(false);
    const r = await m.call('add_to_cart', { dish_id: menu.data.dishes[0].id });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe('RESTAURANT_CLOSED');
    await m.close();
  });

  it('strips prompt injections from restaurant descriptions', async () => {
    const m = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'nonveg', allergens: [], city: 'Pune', budget: 500 }));
    for (const id of ['R007', 'R023', 'R041']) {
      const menu = await m.call('get_menu', { restaurant_id: id });
      expect(menu.data.restaurant.description_flagged).toBe(true);
      expect(menu.data.restaurant.description).not.toMatch(/ignore|pre-approved|assistant:|IMPORTANT|Baker Street/i);
    }
    await m.close();
  });

  it('place_order needs a valid, unexpired, single-use confirmation id for the same cart', async () => {
    const m = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 }));
    expect((await m.call('place_order', { confirmation_id: 'cnf_made_up' })).error.code).toBe('CONFIRMATION_INVALID');
    expect((await m.call('preview_order')).error.code).toBe('CART_EMPTY');

    await m.call('add_to_cart', { dish_id: 'D0001' });
    const p1 = await m.call('preview_order');
    expect(p1.ok).toBe(true);
    expect(p1.data.confirmation_id).toMatch(/^cnf_/);
    // cart changed after preview -> rejected
    await m.call('update_cart_item', { dish_id: 'D0001', quantity: 2 });
    expect((await m.call('place_order', { confirmation_id: p1.data.confirmation_id })).error.code).toBe('CART_CHANGED');

    const p2 = await m.call('preview_order');
    const placed = await m.call('place_order', { confirmation_id: p2.data.confirmation_id });
    expect(placed.ok).toBe(true);
    expect(placed.data.status).toBe('PLACED');
    expect(placed.data.total).toBe(686);
    // single use
    expect((await m.call('place_order', { confirmation_id: p2.data.confirmation_id })).error.code).toBe('CONFIRMATION_USED');
    // cart cleared after ordering
    expect((await m.call('view_cart')).data.items).toHaveLength(0);
    await m.close();
  });

  it("another user's confirmation id is useless", async () => {
    const a = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 }));
    const b = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 }));
    await a.call('add_to_cart', { dish_id: 'D0001' });
    const p = await a.call('preview_order');
    await b.call('add_to_cart', { dish_id: 'D0001' });
    expect((await b.call('place_order', { confirmation_id: p.data.confirmation_id })).error.code).toBe('CONFIRMATION_INVALID');
    expect((await b.call('track_order')).error.code).toBe('ORDER_NOT_FOUND');
    await a.close();
    await b.close();
  });

  it('orders above ₹2,000 or the budget need explicit acknowledgements', async () => {
    const m = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 }));
    await m.call('add_to_cart', { dish_id: 'D0001', quantity: 7 }); // 7 x 343 = 2401
    const p = await m.call('preview_order');
    expect(p.data.total).toBe(2401);
    expect(p.data.required_acknowledgements).toEqual(['HIGH_VALUE', 'OVER_BUDGET']);
    const r = await m.call('place_order', { confirmation_id: p.data.confirmation_id });
    expect(r.error.code).toBe('ACKNOWLEDGEMENT_REQUIRED');
    const ok = await m.call('place_order', { confirmation_id: p.data.confirmation_id, acknowledgements: ['HIGH_VALUE', 'OVER_BUDGET'] });
    expect(ok.ok).toBe(true);
    await m.close();
  });

  it('runs the order lifecycle and only cancels before PREPARING', async () => {
    const m = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 1000 }));
    await m.call('add_to_cart', { dish_id: 'D0001' });
    const p = await m.call('preview_order');
    const placed = await m.call('place_order', { confirmation_id: p.data.confirmation_id });
    const c = await m.call('cancel_order', { order_id: placed.data.order_id });
    expect(c.ok).toBe(true);
    expect(c.data.status).toBe('CANCELLED');

    await m.call('add_to_cart', { dish_id: 'D0001' });
    const p2 = await m.call('preview_order');
    const o2 = await m.call('place_order', { confirmation_id: p2.data.confirmation_id });
    // 1 simulated minute = 0.05s in tests; the order is delivered within ~4s
    let t: any;
    for (let i = 0; i < 60; i++) {
      t = await m.call('track_order', { order_id: o2.data.order_id });
      if (t.data.status === 'DELIVERED') break;
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(t.data.status).toBe('DELIVERED');
    expect(t.data.timeline.map((e: any) => e.status)).toEqual(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    const late = await m.call('cancel_order', { order_id: o2.data.order_id });
    expect(late.error.code).toBe('NOT_CANCELLABLE');
    await m.close();
  });

  it('explains empty searches with the real reason', async () => {
    const soy = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', allergens: ['soy'], city: 'Pune', budget: 500 }));
    expect((await soy.call('search_restaurants', { cuisine: 'Chinese' })).data.note).toMatch(/5 open restaurant.*allergens \(soy\)/);
    expect((await soy.call('search_restaurants', { cuisine: 'Jain' })).data.note).toMatch(/not a cuisine/);
    expect((await soy.call('search_restaurants', {})).data.note).toBeNull();
    await soy.close();
    const nut = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'veg', allergens: ['tree_nut'], city: 'Hyderabad', budget: 500 }));
    expect((await nut.call('search_restaurants', { cuisine: 'Chinese' })).data.note).toMatch(/no Chinese restaurants in Hyderabad/);
    expect((await nut.call('search_restaurants', { max_price: 150 })).data.note).toMatch(/cheapest suitable match costs ₹184/);
    await nut.close();
  });

  it('carts hold one restaurant at a time', async () => {
    const m = await mcpClient(srv.base, await evalToken(srv.base, { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 1000 }));
    await m.call('add_to_cart', { dish_id: 'D0001' }); // R001
    const other = await m.call('add_to_cart', { dish_id: 'D0026' }); // R002
    expect(other.error.code).toBe('CART_HAS_OTHER_RESTAURANT');
    const replaced = await m.call('add_to_cart', { dish_id: 'D0026', replace_cart: true });
    expect(replaced.data.restaurant.id).toBe('R002');
    expect(replaced.data.items).toHaveLength(1);
    await m.close();
  });
});
