// Stream parsing against a local OpenAI-compatible stub.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { config } from '../src/config.js';
import { createLlm } from '../src/agent/llm.js';

it('separates parallel calls that share an index and keeps thought signatures', async () => {
  const signature = { google: { thought_signature: 'sig-1' } };
  const call = (id: string, name: string, extra = {}) => ({ index: 0, id, type: 'function', function: { name, arguments: '{}' }, ...extra });
  const chunks = [
    { choices: [{ index: 0, delta: { tool_calls: [call('a', 'view_cart', { extra_content: signature })] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [call('b', 'clear_cart')] } }] },
    { choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } },
  ];
  let sent: any;
  const stub = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    sent = JSON.parse(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n');
  }).listen(0);
  await new Promise((r) => stub.once('listening', r));
  config.llmBaseUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  config.llmApiKey = 'stub';
  try {
    const history = [
      { role: 'user' as const, content: 'hi' },
      { role: 'assistant' as const, content: null, tool_calls: [{ id: 'p', type: 'function' as const, function: { name: 'view_cart', arguments: '{}' }, extra_content: signature }] },
      { role: 'tool' as const, tool_call_id: 'p', content: '{}' },
    ];
    const r = await createLlm().complete(history, [], () => {});
    expect(r.toolCalls.map((c) => c.name)).toEqual(['view_cart', 'clear_cart']);
    expect(r.toolCalls[0].extra_content).toEqual(signature);
    expect(r.usage).toEqual({ input: 7, output: 3 });
    expect(sent.messages[1].tool_calls[0].extra_content).toEqual(signature); // sent back unchanged
  } finally {
    stub.close();
  }
});
