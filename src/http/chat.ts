// POST /api/chat streams Genie's reply as Server-Sent Events:
// text deltas, tool calls and results, guardrail hits, cart / preview / order updates, done.
import { Router } from 'express';
import { runGenieTurn, getConversationMessages } from '../agent/genie.js';
import { DomainError } from '../domain/errors.js';
import { rateLimit } from './rateLimit.js';

export function chatRouter() {
  const r = Router();

  r.post('/', rateLimit({ windowMs: 60_000, max: 30 }), async (req, res) => {
    const { message, conversation_id } = req.body ?? {};
    if (typeof message !== 'string' || !message.trim()) {
      res.status(400).json({ error: { code: 'INVALID_INPUT', message: 'message is required' } });
      return;
    }
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const send = (e: { type: string }) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    try {
      await runGenieTurn({ userId: req.user!.id, conversationId: typeof conversation_id === 'string' ? conversation_id : undefined, text: message, emit: send });
    } catch (e: any) {
      console.error('[chat]', e);
      send({ type: 'error', message: e instanceof DomainError ? e.message : [429, 503].includes(e?.status) ? 'Genie is very busy right now. Please try again in a minute.' : 'Genie hit an error. Please try again.' } as any);
    }
    res.end();
  });

  r.get('/:id', async (req, res) => {
    const msgs = await getConversationMessages(req.user!.id, String(req.params.id));
    if (!msgs) {
      res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No such conversation' } });
      return;
    }
    res.json({ messages: msgs.filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content).map((m) => ({ role: m.role, content: m.content })) });
  });

  return r;
}
