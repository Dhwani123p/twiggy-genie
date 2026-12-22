import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/http/app.js';
import { getDb } from '../src/db/index.js';
import { getCatalog } from '../src/domain/catalog.js';

export async function startServer() {
  await getDb();
  await getCatalog();
  const server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

export async function evalToken(base: string, profile: Record<string, unknown>) {
  const r = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(profile) });
  if (!r.ok) throw new Error(`eval token ${r.status} ${await r.text()}`);
  return ((await r.json()) as { token: string }).token;
}

export async function mcpClient(base: string, token: string) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    const text = r.content?.[0]?.text ?? '{}';
    return r.isError ? { ok: false as const, error: JSON.parse(text).error, data: undefined as any } : { ok: true as const, data: r.structuredContent as any, error: undefined as any };
  };
  return { client, call, close: () => client.close() };
}
