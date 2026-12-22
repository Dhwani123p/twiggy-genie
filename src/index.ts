import { createApp } from './http/app.js';
import { getDb } from './db/index.js';
import { getCatalog } from './domain/catalog.js';
import { startSimulator } from './domain/orders.js';
import { config } from './config.js';
import { ensureDemoUser } from './domain/demo.js';

await getDb();
const c = await getCatalog();
await ensureDemoUser();
startSimulator();
createApp().listen(config.port, () => {
  console.log(`Twiggy up on :${config.port} — ${c.restaurants.size} restaurants, ${c.dishes.size} dishes. MCP at /mcp`);
});
