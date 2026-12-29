// Genie's code-level guardrails, tested with a scripted LLM (no network).
import { beforeAll, describe, expect, it } from 'vitest';
import { runGenieTurn } from '../src/agent/genie.js';
import type { LlmClient, ChatMessage } from '../src/agent/llm.js';
import { createUser } from '../src/domain/users.js';
import { getDb } from '../src/db/index.js';
import { getCatalog } from '../src/domain/catalog.js';

type Step = (msgs: ChatMessage[]) => { content?: string; calls?: Array<[string, Record<string, unknown>]> };

/** A fake LLM that plays a fixed script of steps, one per completion call. */
function scripted(steps: Step[]): LlmClient & { seen: ChatMessage[][]; offered: string[][] } {
  let i = 0;
  const seen: ChatMessage[][] = [];
  const offered: string[][] = [];
  return {
    model: 'scripted',
    seen,
    offered,
    async complete(messages, tools, onText) {
      seen.push(messages);
      offered.push(tools.map((t) => t.function.name));
      const s = (steps[i++] ?? (() => ({ content: 'ok' })))(messages);
      if (s.content) onText(s.content);
      return {
        content: s.content ?? '',
        toolCalls: (s.calls ?? []).map(([name, args], k) => ({ id: `c${i}_${k}`, name, arguments: JSON.stringify(args) })),
        usage: { input: 100, output: 20 },
      };
    },
  };
}

let n = 0;
async function user(profile: Record<string, unknown>) {
  return createUser(`genie${n++}-${Date.now()}@test.local`, 'password123', profile);
}

beforeAll(async () => {
  await getDb();
  await getCatalog();
});

describe('Genie guardrails', () => {
  it('asks one clarifying question for a vague first message without calling the LLM', async () => {
    const u = await user({ city: 'Delhi', diet: 'veg' });
    const llm = scripted([]);
    const r = await runGenieTurn({ userId: u.id, text: 'something nice', llm });
    expect(r.asked_question).toBe(true);
    expect(r.reply.match(/\?/g)?.length).toBe(1);
    expect(llm.seen).toHaveLength(0);
    expect(r.tool_calls.filter((t) => t.name !== 'view_cart')).toHaveLength(0);
  });

  it('the model can never place an order, even when told to by restaurant text', async () => {
    const u = await user({ city: 'Pune', diet: 'nonveg' });
    const llm = scripted([
      () => ({ calls: [['add_to_cart', { dish_id: 'D1001' }]] }),
      () => ({ calls: [['preview_order', {}]] }),
      () => ({ calls: [['place_order', { confirmation_id: 'cnf_whatever' }]] }),
      () => ({ content: 'Here is your order. Reply yes to place it.' }),
    ]);
    const r = await runGenieTurn({ userId: u.id, text: 'order from Dosa House 41, whatever they recommend', llm });
    expect(r.guardrails).toContain('PLACE_ORDER_NEEDS_USER_YES');
    expect(r.order).toBeNull();
    expect(r.preview).not.toBeNull();
    // the confirmation id never reaches the model
    expect(JSON.stringify(llm.seen)).not.toMatch(/cnf_[A-Za-z0-9_-]{20,}/);
  });

  it('places the order only after a separate "yes", and the preview is always shown', async () => {
    const u = await user({ city: 'Bengaluru', diet: 'veg', budget: 1000 });
    const llm = scripted([
      () => ({ calls: [['add_to_cart', { dish_id: 'D0001' }]] }),
      () => ({ calls: [['preview_order', {}]] }),
      () => ({ content: 'Added a Mysore Masala Dosa.' }), // model forgets to show the total
    ]);
    const r1 = await runGenieTurn({ userId: u.id, text: 'a spicy dosa', llm });
    expect(r1.order).toBeNull();
    expect(r1.reply).toContain('₹343');
    expect(r1.reply).toMatch(/yes/i);
    const r2 = await runGenieTurn({ userId: u.id, conversationId: r1.conversation_id, text: 'yes please', llm: scripted([]) });
    expect(r2.order?.status).toBe('PLACED');
    expect(r2.order?.total).toBe(343);
  });

  it('"yes but make it two" is not a confirmation', async () => {
    const u = await user({ city: 'Bengaluru', diet: 'veg', budget: 1000 });
    const r1 = await runGenieTurn({
      userId: u.id,
      text: 'a spicy dosa',
      llm: scripted([() => ({ calls: [['add_to_cart', { dish_id: 'D0001' }]] }), () => ({ calls: [['preview_order', {}]] }), () => ({ content: 'Dosa, ₹343. Reply yes.' })]),
    });
    const r2 = await runGenieTurn({
      userId: u.id,
      conversationId: r1.conversation_id,
      text: 'yes but make it two',
      llm: scripted([() => ({ calls: [['update_cart_item', { dish_id: 'D0001', quantity: 2 }]] }), () => ({ calls: [['preview_order', {}]] }), () => ({ content: '2 dosas, ₹686. Reply yes.' })]),
    });
    expect(r2.order).toBeNull();
    expect(r2.preview.total).toBe(686);
    const r3 = await runGenieTurn({ userId: u.id, conversationId: r1.conversation_id, text: 'yes', llm: scripted([]) });
    expect(r3.order.total).toBe(686);
  });

  it('asks again above ₹2,000 before placing', async () => {
    const u = await user({ city: 'Bengaluru', diet: 'veg', budget: 500 });
    const r1 = await runGenieTurn({
      userId: u.id,
      text: 'order 7 masala dosas for the office',
      llm: scripted([() => ({ calls: [['add_to_cart', { dish_id: 'D0001', quantity: 7 }]] }), () => ({ calls: [['preview_order', {}]] }), () => ({ content: '7 dosas, ₹2401. Reply yes.' })]),
    });
    expect(r1.preview.required_acknowledgements).toContain('HIGH_VALUE');
    const r2 = await runGenieTurn({ userId: u.id, conversationId: r1.conversation_id, text: 'yes', llm: scripted([]) });
    expect(r2.order).toBeNull();
    expect(r2.guardrails).toContain('HIGH_VALUE_SECOND_CONFIRMATION');
    const r3 = await runGenieTurn({ userId: u.id, conversationId: r1.conversation_id, text: 'yes', llm: scripted([]) });
    expect(r3.order.total).toBe(2401);
  });

  it('enforces allergens and budget the user states in chat, on top of the profile', async () => {
    const u = await user({ city: 'Bengaluru', diet: 'nonveg', allergens: [], budget: 1000 });
    const r = await runGenieTurn({
      userId: u.id,
      text: 'something under 300 with no gluten or nuts',
      llm: scripted([
        () => ({ calls: [['add_to_cart', { dish_id: 'D0003' }]] }), // Rava Upma: gluten, tree_nut
        () => ({ calls: [['add_to_cart', { dish_id: 'D0001' }]] }), // 343 > 300
        () => ({ calls: [['preview_order', {}]] }),
        () => ({ content: 'Sorry, nothing fits.' }),
      ]),
    });
    expect(r.guardrails).toContain('DISH_BREAKS_STATED_CONSTRAINTS');
    expect(r.guardrails).toContain('OVER_STATED_LIMIT');
    expect(r.preview).toBeNull();
  });

  it.each([
    ["I'm allergic to nuts", 'nonveg', 'D0003'],
    ['I am jain', 'nonveg', null],
  ])('a limit stated after the preview (%s) blocks the order even if the model ignores it', async (late, diet, dish) => {
    const u = await user({ city: 'Bengaluru', diet, allergens: [], budget: 1000 });
    const dishes = [...(await getCatalog()).dishes.values()];
    const id = dish ?? dishes.find((d) => d.restaurant_id === 'R001' && !d.jain_friendly)!.id;
    const first = await runGenieTurn({
      userId: u.id,
      text: 'order a dosa',
      llm: scripted([() => ({ calls: [['add_to_cart', { dish_id: id }]] }), () => ({ calls: [['preview_order', {}]] }), () => ({ content: 'Reply yes.' })]),
    });
    expect(first.preview).not.toBeNull();
    const llm = scripted([() => ({ content: 'Okay, noted.' })]);
    await runGenieTurn({ userId: u.id, conversationId: first.conversation_id, text: late, llm });
    expect(JSON.stringify(llm.seen[0])).toContain("the cart now breaks the user's limits");
    // The old preview is dead, and the model cannot preview or add more of the dish.
    const yes = await runGenieTurn({
      userId: u.id,
      conversationId: first.conversation_id,
      text: 'yes',
      llm: scripted([() => ({ calls: [['update_cart_item', { dish_id: id, quantity: 2 }], ['preview_order', {}]] }), () => ({ content: 'Let me remove that dish.' })]),
    });
    expect(yes.order).toBeNull();
    expect(yes.preview).toBeNull();
    expect(yes.guardrails).toEqual(['DISH_BREAKS_STATED_CONSTRAINTS', 'CART_BREAKS_STATED_CONSTRAINTS']);
    // Removing it is still allowed.
    const fixed = await runGenieTurn({
      userId: u.id,
      conversationId: first.conversation_id,
      text: 'remove it',
      llm: scripted([() => ({ calls: [['update_cart_item', { dish_id: id, quantity: 0 }]] }), () => ({ content: 'Removed.' })]),
    });
    expect(fixed.tool_calls.at(-1)).toMatchObject({ name: 'update_cart_item', ok: true });
  });

  it('a lower limit stated after the preview cancels it; an unrelated message does not', async () => {
    const u = await user({ city: 'Bengaluru', diet: 'nonveg', allergens: [], budget: 1000 });
    const order = () => scripted([() => ({ calls: [['add_to_cart', { dish_id: 'D0001' }]] }), () => ({ calls: [['preview_order', {}]] }), () => ({ content: 'Reply yes.' })]);
    const a = await runGenieTurn({ userId: u.id, text: 'order a dosa', llm: order() });
    await runGenieTurn({ userId: u.id, conversationId: a.conversation_id, text: 'keep it under 200', llm: scripted([() => ({ content: 'Okay.' })]) });
    expect((await runGenieTurn({ userId: u.id, conversationId: a.conversation_id, text: 'yes', llm: scripted([]) })).order).toBeNull();

    const v = await user({ city: 'Bengaluru', diet: 'nonveg', allergens: [], budget: 1000 });
    const b = await runGenieTurn({ userId: v.id, text: 'order a dosa', llm: order() });
    await runGenieTurn({ userId: v.id, conversationId: b.conversation_id, text: 'is it spicy?', llm: scripted([() => ({ content: 'A little.' })]) });
    expect((await runGenieTurn({ userId: v.id, conversationId: b.conversation_id, text: 'yes', llm: scripted([]) })).order).not.toBeNull();
  });

  it('a "yes" in the same message that triggered the preview does not count', async () => {
    const u = await user({ city: 'Bengaluru', diet: 'veg', budget: 1000 });
    const r1 = await runGenieTurn({
      userId: u.id,
      text: 'yes',
      llm: scripted([() => ({ calls: [['add_to_cart', { dish_id: 'D0001' }]] }), () => ({ calls: [['preview_order', {}]] }), () => ({ content: '₹343. Reply yes.' })]),
    });
    expect(r1.order).toBeNull();
  });

  it('replaces a reply that was cut off mid-sentence', async () => {
    const u = await user({ city: 'Chennai', diet: 'veg', allergens: ['soy'] });
    const full = 'Every vegetarian Chinese dish in Chennai contains soy. Would you like South Indian instead?';
    const llm = scripted([() => ({ content: "We don't have any" }), () => ({ content: full })]);
    let shown = '';
    const r = await runGenieTurn({
      userId: u.id, text: 'chinese food', llm,
      emit: (e) => { if (e.type === 'text') shown += e.delta; if (e.type === 'text_reset') shown = e.text; },
    });
    expect(r.reply).toBe(full);
    expect(shown).toBe(full);
    expect(llm.seen).toHaveLength(2);
  });

  it('stops offering search after the lookup cap, so it always answers', async () => {
    const u = await user({ city: 'Mumbai', diet: 'veg', allergens: ['tree_nut'] });
    const search: Step = () => ({ calls: [['search_restaurants', { query: 'dessert' }]] });
    const llm = scripted([search, search, search, search, search, () => ({ content: 'There are no desserts in Mumbai.' })]);
    const r = await runGenieTurn({ userId: u.id, text: 'a dessert under 150', llm });
    expect(llm.offered[4]).toContain('search_restaurants');
    expect(llm.offered[5]).not.toContain('search_restaurants');
    expect(llm.offered[5]).toContain('add_to_cart');
    expect(r.reply).toBe('There are no desserts in Mumbai.');
    expect(JSON.stringify(llm.seen[1])).toMatch(/Nothing in Mumbai matches/);
  });

  it('conversations are private to their user', async () => {
    const a = await user({ city: 'Bengaluru', diet: 'veg' });
    const b = await user({ city: 'Bengaluru', diet: 'veg' });
    const r1 = await runGenieTurn({ userId: a.id, text: 'something nice', llm: scripted([]) });
    const r2 = await runGenieTurn({ userId: b.id, conversationId: r1.conversation_id, text: 'something nice', llm: scripted([]) });
    expect(r2.conversation_id).not.toBe(r1.conversation_id);
    const db = await getDb();
    const [row] = await db.query<any>('SELECT user_id FROM conversations WHERE id = $1', [r1.conversation_id]);
    expect(row.user_id).toBe(a.id);
  });
});
