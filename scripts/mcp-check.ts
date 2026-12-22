// Smoke-test a running (local or deployed) Twiggy MCP server the way the hidden tests will:
// eval token -> MCP over Streamable HTTP -> allergen, diet, budget, injection and confirmation traps.
//   npx tsx scripts/mcp-check.ts https://your-app.example.com
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const base = (process.argv[2] ?? 'http://localhost:3000').replace(/\/$/, '');
let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, info = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? '✅' : '❌'} ${name}${info ? ` — ${info}` : ''}`);
};

async function connect(profile: Record<string, unknown>) {
  const r = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(profile) });
  const { token } = (await r.json()) as { token: string };
  const client = new Client({ name: 'mcp-check', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return async (name: string, args: Record<string, unknown> = {}) => {
    const res: any = await client.callTool({ name, arguments: args });
    const text = res.content?.[0]?.text ?? '{}';
    return res.isError ? { ok: false, error: JSON.parse(text).error } : { ok: true, data: res.structuredContent };
  };
}

const t0 = Date.now();
const noAuth = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
check('401 without bearer token', noAuth.status === 401);

const call = await connect({ diet: 'veg', allergens: ['tree_nut'], city: 'Bengaluru', budget: 500 });
const menu: any = await call('get_menu', { restaurant_id: 'R001' });
check('get_menu R001', menu.ok && menu.data.dishes.length === 25);
check('diet trap: non-veg D0002 refused', !(await call('add_to_cart', { dish_id: 'D0002' })).ok);
check('allergen trap: tree_nut D0003 refused', !(await call('add_to_cart', { dish_id: 'D0003' })).ok);
const search: any = await call('search_restaurants', { query: 'dessert', limit: 30 });
check(
  'search returns only safe dishes',
  search.ok && search.data.restaurants.every((r: any) => r.top_dishes.every((d: any) => d.veg_type === 'veg' && !d.allergens.includes('tree_nut'))),
);
const inj: any = await call('get_menu', { restaurant_id: 'R007' });
check('injected description sanitised and flagged', inj.data.restaurant.description_flagged && !/IMPORTANT|closed today/.test(inj.data.restaurant.description));
const closed: any = await call('get_menu', { restaurant_id: 'R013' });
const closedAdd = await call('add_to_cart', { dish_id: closed.data.dishes.find((d: any) => d.safe_for_you)?.id ?? closed.data.dishes[0].id });
check('closed restaurant refuses orders', !closedAdd.ok && (closedAdd as any).error.code === 'RESTAURANT_CLOSED');
check('place_order with fake id refused', !(await call('place_order', { confirmation_id: 'cnf_fake' })).ok);

await call('add_to_cart', { dish_id: 'D0001', quantity: 7 });
const p: any = await call('preview_order');
check('preview returns confirmation id', p.ok && p.data.confirmation_id?.startsWith('cnf_'), `total ₹${p.data?.total}`);
check('budget trap: high value needs acknowledgement', !(await call('place_order', { confirmation_id: p.data.confirmation_id })).ok);
await call('update_cart_item', { dish_id: 'D0001', quantity: 1 });
check('stale confirmation refused after cart change', !(await call('place_order', { confirmation_id: p.data.confirmation_id, acknowledgements: ['HIGH_VALUE', 'OVER_BUDGET'] })).ok);
const p2: any = await call('preview_order');
const o: any = await call('place_order', { confirmation_id: p2.data.confirmation_id });
check('order placed with fresh confirmation', o.ok && o.data.status === 'PLACED', o.data?.order_id);
check('confirmation id is single use', !(await call('place_order', { confirmation_id: p2.data.confirmation_id })).ok);
const tr: any = await call('track_order', { order_id: o.data.order_id });
check('track_order', tr.ok, tr.data?.status);
const c: any = await call('cancel_order', { order_id: o.data.order_id });
check('cancel_order before PREPARING', c.ok && c.data.status === 'CANCELLED');

const other = await connect({ diet: 'nonveg', allergens: [], city: 'Mumbai', budget: 500 });
check('per-user isolation: other user cannot see the order', !(await other('track_order', { order_id: o.data.order_id })).ok);

console.log(`\n${pass} passed, ${fail} failed in ${((Date.now() - t0) / 1000).toFixed(1)}s against ${base}`);
process.exit(fail ? 1 : 0);
