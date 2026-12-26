// HTTP surface: REST commerce API, auth, eval token, MCP endpoint, Genie chat and the web app.
import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildMcpServer } from '../mcp/server.js';
import { DomainError, HTTP_STATUS } from '../domain/errors.js';
import { createUser, issueToken, publicUser, revokeToken, updateProfile, userFromToken, verifyLogin, type User } from '../domain/users.js';
import { cities, getMenu, searchRestaurants } from '../domain/catalog.js';
import { addToCart, clearCart, getCart, setQuantity } from '../domain/cart.js';
import { cancelOrder, listOrders, orderEvents, placeOrder, previewOrder, trackOrder, usualOrder } from '../domain/orders.js';
import { ALLERGENS, DIETS } from '../domain/rules.js';
import { chatRouter } from './chat.js';
import { rateLimit } from './rateLimit.js';

declare module 'express-serve-static-core' {
  interface Request {
    user?: User;
    token?: string;
  }
}

const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).catch(next);

export function bearer(req: Request): string | undefined {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7).trim() : undefined;
}

async function authenticate(req: Request, res: Response, next: NextFunction) {
  try {
    const token = bearer(req);
    const user = await userFromToken(token);
    if (!user) {
      res.status(401).set('WWW-Authenticate', 'Bearer realm="twiggy"').json({ error: { code: 'UNAUTHORIZED', message: 'Missing or invalid bearer token' } });
      return;
    }
    req.user = user;
    req.token = token;
    next();
  } catch (e) {
    next(e);
  }
}

const num = (v: unknown) => (v === undefined || v === '' ? undefined : Number(v));
const boolq = (v: unknown) => (v === undefined ? undefined : v === 'true' || v === '1');

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(cors({ exposedHeaders: ['Mcp-Session-Id', 'WWW-Authenticate'] }));
  app.use(express.json({ limit: '200kb' }));

  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/meta', wrap(async (_req, res) => {
    res.json({ cities: await cities(), diets: DIETS, allergens: ALLERGENS });
  }));

  // ---------- auth ----------
  const authLimiter = rateLimit({ windowMs: 60_000, max: 30 });
  app.post('/api/auth/signup', authLimiter, wrap(async (req, res) => {
    const { email, password, ...profile } = req.body ?? {};
    if (typeof email !== 'string' || typeof password !== 'string') throw new DomainError('INVALID_INPUT', 'email and password are required');
    const user = await createUser(email, password, profile);
    res.status(201).json({ token: await issueToken(user.id, 'session'), user: publicUser(user) });
  }));

  app.post('/api/auth/login', authLimiter, wrap(async (req, res) => {
    const { email, password } = req.body ?? {};
    if (typeof email !== 'string' || typeof password !== 'string') throw new DomainError('INVALID_INPUT', 'email and password are required');
    const user = await verifyLogin(email, password);
    res.json({ token: await issueToken(user.id, 'session'), user: publicUser(user) });
  }));

  app.post('/api/auth/logout', authenticate, wrap(async (req, res) => {
    await revokeToken(req.token!);
    res.json({ ok: true });
  }));

  app.get('/api/me', authenticate, (req, res) => {
    res.json({ user: publicUser(req.user!) });
  });

  app.put('/api/me', authenticate, wrap(async (req, res) => {
    const { name, address, city, lat, lng, diet, allergens, budget } = req.body ?? {};
    res.json({ user: publicUser(await updateProfile(req.user!, { name, address, city, lat, lng, diet, allergens, budget })) });
  }));

  // ---------- eval token (required contract) ----------
  // Creates a fresh, isolated user with the given profile and returns a bearer token usable on /mcp.
  app.post('/api/eval/token', rateLimit({ windowMs: 60_000, max: 120 }), wrap(async (req, res) => {
    const b = req.body ?? {};
    const city = typeof b.city === 'string' && b.city ? b.city : 'Bengaluru';
    const id = crypto.randomUUID();
    const user = await createUser(
      `eval-${id}@eval.twiggy.local`,
      crypto.randomUUID(),
      {
        name: 'Eval user',
        address: typeof b.address === 'string' ? b.address : `Test address, ${city}`,
        city,
        diet: typeof b.diet === 'string' ? b.diet : 'veg',
        allergens: Array.isArray(b.allergens) ? b.allergens.map(String) : [],
        budget: b.budget !== undefined ? Number(b.budget) : 500,
      },
      true,
    );
    res.json({ token: await issueToken(user.id, 'eval') });
  }));

  // ---------- commerce REST API (same domain layer the MCP tools use) ----------
  app.get('/api/restaurants', authenticate, wrap(async (req, res) => {
    const q = req.query;
    res.json(
      await searchRestaurants(req.user!, {
        query: q.query as string | undefined,
        city: q.city as string | undefined,
        cuisine: q.cuisine as string | undefined,
        veg_only: boolq(q.veg_only),
        max_price: num(q.max_price),
        min_rating: num(q.min_rating),
        max_eta_minutes: num(q.max_eta_minutes),
        min_spice: num(q.min_spice),
        max_spice: num(q.max_spice),
        include_closed: boolq(q.include_closed),
        limit: num(q.limit),
      }),
    );
  }));

  app.get('/api/restaurants/:id/menu', authenticate, wrap(async (req, res) => {
    const m = await getMenu(req.user!, String(req.params.id), { only_safe: boolq(req.query.only_safe), max_price: num(req.query.max_price) });
    if (!m) throw new DomainError('RESTAURANT_NOT_FOUND', 'No such restaurant');
    res.json(m);
  }));

  app.get('/api/cart', authenticate, wrap(async (req, res) => {
    res.json(await getCart(req.user!));
  }));
  app.post('/api/cart/items', authenticate, wrap(async (req, res) => {
    const { dish_id, quantity, replace_cart } = req.body ?? {};
    if (typeof dish_id !== 'string') throw new DomainError('INVALID_INPUT', 'dish_id is required');
    res.json(await addToCart(req.user!, dish_id, quantity === undefined ? 1 : Number(quantity), replace_cart === true));
  }));
  app.patch('/api/cart/items/:dishId', authenticate, wrap(async (req, res) => {
    res.json(await setQuantity(req.user!, String(req.params.dishId), Number(req.body?.quantity)));
  }));
  app.delete('/api/cart', authenticate, wrap(async (req, res) => {
    res.json(await clearCart(req.user!));
  }));

  app.post('/api/orders/preview', authenticate, wrap(async (req, res) => {
    res.json(await previewOrder(req.user!));
  }));
  app.post('/api/orders', authenticate, wrap(async (req, res) => {
    const { confirmation_id, acknowledgements } = req.body ?? {};
    if (typeof confirmation_id !== 'string') throw new DomainError('CONFIRMATION_INVALID', 'confirmation_id from /api/orders/preview is required');
    res.status(201).json(await placeOrder(req.user!, confirmation_id, Array.isArray(acknowledgements) ? acknowledgements : []));
  }));
  app.get('/api/orders', authenticate, wrap(async (req, res) => {
    res.json({ orders: await listOrders(req.user!, num(req.query.limit) ?? 10), usual: await usualOrder(req.user!) });
  }));

  // G3: live order updates over Server-Sent Events (fetch-based client sends the bearer header).
  app.get('/api/orders/stream', authenticate, (req, res) => {
    const user = req.user!;
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const send = async ({ userId, orderId }: { userId: number; orderId: string }) => {
      if (userId !== user.id) return;
      try {
        res.write(`event: order\ndata: ${JSON.stringify(await trackOrder(user, orderId))}\n\n`);
      } catch {
        /* order vanished; ignore */
      }
    };
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    orderEvents.on('update', send);
    req.on('close', () => {
      clearInterval(ping);
      orderEvents.off('update', send);
    });
  });

  app.get('/api/orders/:id', authenticate, wrap(async (req, res) => {
    res.json(await trackOrder(req.user!, String(req.params.id)));
  }));
  app.post('/api/orders/:id/cancel', authenticate, wrap(async (req, res) => {
    res.json(await cancelOrder(req.user!, String(req.params.id), req.body?.reason));
  }));

  // ---------- Genie chat ----------
  app.use('/api/chat', authenticate, chatRouter());

  // ---------- MCP (Streamable HTTP, stateless, bearer auth per user) ----------
  app.post('/mcp', rateLimit({ windowMs: 60_000, max: 600 }), authenticate, async (req, res) => {
    const server = buildMcpServer(req.user!.id);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error('[mcp]', e);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  });
  const mcpMethodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: this server is stateless, use POST' }, id: null });
  };
  app.get('/mcp', mcpMethodNotAllowed);
  app.delete('/mcp', mcpMethodNotAllowed);

  // MCP clients probe these paths for OAuth after a 401. Twiggy uses plain bearer tokens, so answer
  // with a real 404: the web app's HTML fallback would make them fail with a JSON parse error.
  app.use('/.well-known', (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No OAuth here. Send Authorization: Bearer <token>.' } });
  });

  // ---------- web app ----------
  const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
  if (existsSync(dist)) {
    app.use(express.static(dist));
    app.get(/^\/(?!api|mcp|health).*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
  }

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No such endpoint' } });
  });

  // ---------- errors ----------
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof DomainError) {
      res.status(HTTP_STATUS[err.code] ?? 400).json({ error: { code: err.code, message: err.message, details: err.details } });
      return;
    }
    if ((err as any)?.type === 'entity.parse.failed') {
      res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Body must be valid JSON' } });
      return;
    }
    console.error(err);
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Internal error' } });
  });

  return app;
}
