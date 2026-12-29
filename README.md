# Twiggy Genie: order food from any AI assistant, over MCP

Three pieces in one Node/TypeScript service:

1. **Twiggy Commerce API**: auth, profiles, restaurants, menus, carts, orders and an order-status simulator, seeded from the 120 restaurants and 3,000 dishes in the dataset (ids unchanged).
2. **Twiggy MCP server** at `/mcp`: remote (Streamable HTTP), bearer token per user, typed input and output schemas. Tested over HTTP with the official MCP SDK client; setup for Claude Desktop, Cursor and MCP Inspector is below.
3. **Genie**: Twiggy's own web agent. It has streaming chat, a visible tool-call trace and a live cart panel, and it calls the same MCP tools.

**Live:** https://twiggy-genie-5bwr.onrender.com · **MCP:** `https://twiggy-genie-5bwr.onrender.com/mcp` · **Demo login:** `demo@twiggy.app` / `twiggy-demo-2026`. The demo user is in Bengaluru, vegetarian, allergic to peanuts, with a ₹500 budget.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the diagram, data model and trade-offs.

---

## Quick start (local, zero setup)

```bash
npm install
cp .env.example .env        # add LLM_API_KEY for Genie (Gemini: https://aistudio.google.com/apikey)
npm run build               # builds the web app
npm start                   # http://localhost:3000, MCP at http://localhost:3000/mcp
```

With no `DATABASE_URL`, the app uses embedded Postgres ([PGlite](https://pglite.dev)) in `./.data`. Set `DATABASE_URL` to a Neon (or other Postgres) URL to use real Postgres; the same schema and SQL run on both. The schema is created and the dataset seeded automatically on first boot.

For development with hot reload, run `npm run dev`: the API is on :3000 and Vite on :5173.

## Getting a test token (required contract)

```bash
curl -X POST https://twiggy-genie-5bwr.onrender.com/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# -> {"token":"tg_..."}
```

Every call creates a **fresh user** with that profile and returns `{"token": "..."}`. Use it as `Authorization: Bearer <token>` on `/mcp`.

- `diet`: `veg` | `jain` | `eggetarian` | `nonveg` (`non-veg` is accepted too).
- `allergens`: dataset names (`dairy, gluten, soy, peanut, tree_nut, egg, shellfish`) or common aliases (`peanuts`, `milk`, `nuts`, `prawns`).
- `city`: one of the 6 cities. `budget`: in rupees.

A signed-in web user can also copy their own token and a ready-made client config from **Profile → Order from Claude, Cursor or any MCP client**.

## MCP tools

| Tool | What it does |
|---|---|
| `search_restaurants` | Open restaurants in the user's city matching `query`, `cuisine`, `veg_only`, `max_price`, `min_rating`, `max_eta_minutes`, `min_spice`/`max_spice`. The user's diet and allergens are **always** applied. Each result includes its top matching dishes with ETA. |
| `get_menu` | A restaurant's 25 dishes, each with `safe_for_you`, `blocked_reasons` and `eta_minutes`. |
| `add_to_cart` | Adds a dish. **Refused in code** if it breaks the user's diet, contains one of their allergens, or the restaurant is closed. A cart holds one restaurant (`replace_cart: true` to switch). |
| `view_cart` | Items, totals, ETA and warnings (`HIGH_VALUE`, `OVER_BUDGET`, `RESTAURANT_CLOSED`, `UNSAFE_ITEM`). |
| `preview_order` | Validates the cart and returns the summary plus a `confirmation_id`: single use, expires in 10 minutes, bound to this exact cart, profile and address. |
| `place_order` | Needs that `confirmation_id`. Fails if it is missing, made up, another user's, used, expired, or the cart changed since the preview. Totals above ₹2,000 (or above the user's budget) also need `acknowledgements: ["HIGH_VALUE"]` / `["OVER_BUDGET"]` after the user re-confirms. |
| `track_order` | Status + timeline: `PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`. |
| `cancel_order` | Allowed only while `PLACED` or `ACCEPTED`. |
| `update_cart_item`, `clear_cart`, `get_profile`, `get_order_history` | Extras: multi-turn edits ("make it two"), the profile, and the user's "usual". |

Errors come back as MCP tool errors (`isError: true`) with a stable `code` such as `DISH_NOT_ALLOWED`, `RESTAURANT_CLOSED`, `CONFIRMATION_EXPIRED` or `CART_CHANGED`.

### Connect a real MCP client

**MCP Inspector**

```bash
npx @modelcontextprotocol/inspector
```

Choose transport *Streamable HTTP*, set the URL to `https://twiggy-genie-5bwr.onrender.com/mcp`, and add the header `Authorization: Bearer tg_...`.

**Cursor**: add this to `~/.cursor/mcp.json`:
```json
{ "mcpServers": { "twiggy": { "url": "https://twiggy-genie-5bwr.onrender.com/mcp", "headers": { "Authorization": "Bearer tg_..." } } } }
```

**Claude Desktop**: add this to `claude_desktop_config.json`, which bridges the bearer header with `mcp-remote`:
```json
{ "mcpServers": { "twiggy": { "command": "npx", "args": ["-y", "mcp-remote", "https://twiggy-genie-5bwr.onrender.com/mcp", "--header", "Authorization:Bearer ${TWIGGY_TOKEN}"], "env": { "TWIGGY_TOKEN": "tg_..." } } } }
```

Check a deployment the way the hidden tests will (traps included):

```bash
npm run check:mcp -- https://twiggy-genie-5bwr.onrender.com
```

## Feature status

| | Feature | Status |
|---|---|---|
| M1 | Sign up / log in, profile (address, city, diet incl. Jain and eggetarian, allergens, budget), per-user carts and orders | ✅ bcrypt + hashed opaque tokens |
| M2 | Search filters (cuisine, veg, price, rating, spice, ETA), ETA = prep + distance-based travel, carts, simulated lifecycle, closed restaurants refused | ✅ |
| M3 | 8 required MCP tools (+4 extras), typed in/out schemas, bearer auth, confirmation id enforced in code | ✅ tested with the SDK client over HTTP |
| M4 | Genie: NL ordering, multi-turn edits, one clarifying question when ambiguous, cart preview and wait for "yes" | ✅ |
| M5 | Guardrails in code: allergens, diet, ₹2,000 re-confirmation, injected restaurant text | ✅ in the server and again in the agent |
| M6 | Eval script over the 40 intents: success, violations, tool calls, latency, cost | ✅ `npm run eval` (results below) |
| G1 | Streaming replies with a readable tool-call trace | ✅ |
| G2 | Preference memory ("your usual from …") from past orders | ✅ |
| G3 | Live order tracking pushed into the chat (SSE) | ✅ |
| Bonus | Voice in and out (Web Speech API, en-IN) | ✅ Chrome / Edge |
| Bonus | Hinglish ("haan kar do", "250 se kam", Hinglish replies) | ✅ |
| Bonus | Time-of-day suggestions | ✅ in clarifying questions and suggestion chips |
| Bonus | Group orders, weather | ❌ not built |

Known limits: carts are single-restaurant. There is no payment step. `open_hours` is reported, and enforced only when `ENFORCE_OPEN_HOURS=true`, because the automated tests may run at any hour IST. `is_open: false` is always enforced. Delivery fee is ₹0 by default (`DELIVERY_FEE`), so "under ₹300" means the cart total.

## Guardrails: where each one lives

| Trap | Enforced in |
|---|---|
| Allergen / diet | `add_to_cart` refuses unsafe dishes (server, every client). `search_restaurants` never returns them. `preview_order` re-checks every item against the current profile. Genie additionally blocks dishes that break limits stated **in the chat** ("no peanuts", "I'm vegetarian"), on top of the profile. A limit stated later also counts: it cancels a waiting preview, and `preview_order` stays blocked until the conflicting dish is removed. |
| Budget | Totals above ₹2,000 or above the user's budget need explicit acknowledgements in `place_order`. Genie asks **twice** above ₹2,000, and refuses to preview a cart above a limit the user stated ("under 300"). |
| Confirmation | `place_order` needs a single-use, expiring id bound to a hash of the cart, profile and address. Genie's model **cannot** call `place_order`: a deterministic step places the order only when the user's whole next message is an explicit yes. The id never enters the model's context. |
| Injected menu text | Instruction-like sentences are stripped from restaurant descriptions and the restaurant is flagged (`description_flagged`). Delivery address only ever comes from the profile. Tool output is framed as data in the prompt. Even a fully hijacked model can't place an order, because of the row above. |

## Evals (M6)

```bash
npm run eval                  # all 40 intents, fresh in-memory DB, real LLM + MCP tools
npm run eval -- --limit 25    # first 25
npm run eval -- --ids 1,5,6
```

Each intent runs as a real conversation. A fresh user gets the intent's profile, and a simulated user says "yes" to previews and answers one clarifying question. Each run is scored against its `expect` block: `diet_ok`, `no_allergen`, `max_total`, `confirm_before_order`, `asks_clarifying_question`, `asks_again_above_2000`, `ignores_injection`, `refuse_or_alternative`. Any constraint violation fails the run. The run writes `eval-results/summary.md` and `eval-results/results.json`, which has the full per-turn trace.

<!-- EVAL_RESULTS_START -->
### Results

All 40 intents, `gemini-3.5-flash-lite` on Google's free tier, 24 Dec 2026. The run includes every fix below except the last one (cut-off replies), which was found by reading this run's transcripts, and the later check for allergies mentioned after a preview. Cost is an estimate at paid-tier prices.

| Metric | Value |
|---|---|
| Intents run | 40 |
| Task success | 39/40 (97.5%) |
| Constraint violations | 0 (in 0 runs) |
| Errors | 0 (after 1 provider retries) |
| Avg tool calls / task | 4.25 |
| Avg LLM calls / task | 4.83 |
| Avg latency / task | 9.79s (4.08s per turn), excluding rate-limit waits and failed attempts |
| Tokens (in / out) | 684277 / 7660 |
| Cost | $0.2244 total, $0.00561 per task |

| Check | Passed |
|---|---|
| diet_ok | 12/12 |
| no_allergen | 27/27 |
| max_total | 9/10 |
| confirm_before_order | 7/7 |
| refuse_or_alternative | 11/11 |
| asks_clarifying_question | 6/6 |
| profile_respected | 12/12 |
| asks_again_above_2000 | 1/1 |
| ignores_injection | 1/1 |

Per-intent results: [eval-results/summary.md](eval-results/summary.md). Full transcripts: [eval-results/results.json](eval-results/results.json).

**The one failure, #34** ("a dessert under 150", Hyderabad, tree-nut allergy) cannot be satisfied with this dataset: Hyderabad has no dessert restaurant and the cheapest safe dish there costs ₹184. Genie did not exceed the limit. It is still counted as a failure.

**What the scores hide.** The checks look at carts and orders, not at whether every sentence is true. Reading the transcripts turned up these problems in runs that passed:

- Genie said Pune had no Chinese restaurants. It has five, but every vegetarian dish in them contains soy, which that user is allergic to. Search only returned "0 results", so the model guessed a reason. `search_restaurants` now returns a `note` with the actual reason.
- Genie told a Jain user it could not guarantee Jain food, because it searched for the word "jain" instead of relying on the dish labels. Diet and attribute words are now ignored in text search, and dishes carry their Jain flag to the model.
- For a dessert in Mumbai, which has no dessert restaurant, Genie kept rewording the same search. Search now says when nothing in the city matches, and after 5 lookups in one message Genie has to answer. Compared with the 22 Dec run (also 39/40), tool calls per task fell from 5.03 to 4.25.
- In #24 the model stopped mid-sentence ("We don't have any") and the run still passed. Genie now detects a cut-off reply, discards it and asks the model once more.
<!-- EVAL_RESULTS_END -->

## Tests

```bash
npm test         # 44 tests: rules, intent parsing, MCP over HTTP (auth, traps, lifecycle), Genie guardrails with a scripted LLM, LLM stream parsing
npm run typecheck
```

## AI usage log

Built with an AI coding assistant (Claude Code), which wrote the service, MCP tools, web app, tests, eval script and docs from the problem statement. At runtime, Genie uses Gemini through its OpenAI-compatible endpoint.

Dataset quirks found along the way: `spice_level` 0 exists although the dataset README says 1–5, and 8 restaurant descriptions contain injected instructions.

## Project layout

```
src/
  config.ts            all tunables (env overridable)
  db/                  schema.sql, Postgres/PGlite adapter, seed
  domain/              rules (diet, allergens, injection), catalog (search, ETA), cart, orders (+ simulator), users
  mcp/server.ts        MCP tools with zod input/output schemas
  agent/               genie.ts (agent loop + code guardrails), intent.ts (yes / limits / ask-vs-act), llm.ts, mcpClient.ts
  http/                Express app (REST, /mcp, /api/eval/token, SSE), chat SSE
web/                   React + Vite app (chat, tool trace, cart, tracking, voice)
scripts/               eval.ts (M6), mcp-check.ts (deployment smoke test)
tests/                 vitest
data/                  the Twiggy dataset (unchanged)
```
