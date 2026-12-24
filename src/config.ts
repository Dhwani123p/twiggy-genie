// Load .env when present (Node >= 21.7). Real env vars always win.
import { existsSync } from 'node:fs';
if (existsSync('.env')) {
  try {
    process.loadEnvFile('.env');
  } catch {
    /* ignore malformed .env */
  }
}

// Central configuration. Every value can be overridden by an environment variable.
const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);
const bool = (v: string | undefined, d: boolean) => (v === undefined || v === '' ? d : ['1', 'true', 'yes'].includes(v.toLowerCase()));

export const config = {
  port: num(process.env.PORT, 3000),
  publicUrl: process.env.PUBLIC_URL ?? '',
  databaseUrl: process.env.DATABASE_URL ?? '',
  // Used only when DATABASE_URL is empty: embedded Postgres (PGlite). "memory://" for an in-memory DB.
  pgliteDir: process.env.PGLITE_DIR ?? './.data/pglite',

  // Commerce rules
  highValueThreshold: num(process.env.HIGH_VALUE_THRESHOLD, 2000),
  confirmationTtlSeconds: num(process.env.CONFIRMATION_TTL_SECONDS, 600),
  maxQuantityPerItem: num(process.env.MAX_QTY_PER_ITEM, 20),
  deliveryFee: num(process.env.DELIVERY_FEE, 0),
  // When true, a restaurant is also closed outside its open_hours (IST). is_open=false is always enforced.
  enforceOpenHours: bool(process.env.ENFORCE_OPEN_HOURS, false),
  // Order simulator: how many real seconds one simulated minute lasts.
  simSecondsPerMinute: num(process.env.SIM_SECONDS_PER_MINUTE, 6),
  simTickMs: num(process.env.SIM_TICK_MS, 3000),

  // Auth
  tokenTtlDays: num(process.env.TOKEN_TTL_DAYS, 30),

  // LLM for Genie (any OpenAI-compatible endpoint; Gemini by default)
  llmBaseUrl: process.env.LLM_BASE_URL ?? 'https://generativelanguage.googleapis.com/v1beta/openai/',
  llmApiKey: process.env.LLM_API_KEY ?? '',
  llmModel: process.env.LLM_MODEL ?? 'gemini-3.5-flash-lite',
  // USD per 1M tokens, used for the cost column of the evals
  llmInputPricePerM: num(process.env.LLM_INPUT_PRICE_PER_M, 0.3),
  llmOutputPricePerM: num(process.env.LLM_OUTPUT_PRICE_PER_M, 2.5),
  // Unset = provider default
  llmTemperature: process.env.LLM_TEMPERATURE ? Number(process.env.LLM_TEMPERATURE) : undefined,
  // Searches and menus per user message; after this Genie must answer with what it has found.
  agentMaxLookups: num(process.env.AGENT_MAX_LOOKUPS, 5),
  agentMaxSteps: num(process.env.AGENT_MAX_STEPS, 10),
};
