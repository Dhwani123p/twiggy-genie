// Genie talks to Twiggy over MCP, exactly like Claude Desktop or Cursor would. It uses an
// in-process transport (no network hop) but the same server, tools, schemas and per-user auth.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from '../mcp/server.js';

export interface ToolOutcome {
  ok: boolean;
  data: any; // structuredContent on success, { error } on failure
  text: string;
}

export async function connectUserMcp(userId: number) {
  const server = buildMcpServer(userId);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: 'genie', version: '1.0.0' });
  await client.connect(clientT);
  const { tools } = await client.listTools();

  async function call(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    try {
      const r: any = await client.callTool({ name, arguments: args });
      const text = (r.content ?? []).map((c: any) => (c.type === 'text' ? c.text : '')).join('');
      if (r.isError) {
        let data: any;
        try {
          data = JSON.parse(text);
        } catch {
          data = { error: { code: 'TOOL_ERROR', message: text } };
        }
        return { ok: false, data, text };
      }
      return { ok: true, data: r.structuredContent ?? JSON.parse(text || '{}'), text };
    } catch (e: any) {
      // Schema validation failures from the SDK land here (bad arguments from the model).
      const error = { code: 'INVALID_ARGUMENTS', message: String(e?.message ?? e).slice(0, 500) };
      return { ok: false, data: { error }, text: JSON.stringify({ error }) };
    }
  }

  return {
    tools,
    call,
    close: async () => {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
    },
  };
}
