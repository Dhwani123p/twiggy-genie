// Thin LLM layer over any OpenAI-compatible Chat Completions endpoint (Gemini by default;
// Groq, OpenRouter, OpenAI... also fit). Streams text and assembles tool calls.
import OpenAI from 'openai';
import { config } from '../config.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string }; extra_content?: unknown }>;
  tool_call_id?: string;
}

export interface ToolSpec {
  type: 'function';
  function: { name: string; description?: string; parameters: Record<string, unknown> };
}

export interface LlmResult {
  content: string;
  /** extra_content is opaque provider data (Gemini thought signatures) that must be sent back unchanged. */
  toolCalls: Array<{ id: string; name: string; arguments: string; extra_content?: unknown }>;
  usage: { input: number; output: number };
  /** Why the provider stopped; null if the stream ended without saying. */
  finishReason?: string | null;
}

export interface LlmClient {
  model: string;
  complete(messages: ChatMessage[], tools: ToolSpec[], onText: (delta: string) => void): Promise<LlmResult>;
}

export function llmConfigured() {
  return Boolean(config.llmApiKey);
}

export function createLlm(): LlmClient {
  const client = new OpenAI({ apiKey: config.llmApiKey, baseURL: config.llmBaseUrl, maxRetries: Number(process.env.LLM_MAX_RETRIES ?? 3), timeout: 25_000 });
  return {
    model: config.llmModel,
    async complete(messages, tools, onText) {
      const stream = await client.chat.completions.create({
        model: config.llmModel,
        messages: messages as any,
        ...(tools.length ? { tools: tools as any, tool_choice: 'auto' as const } : {}),
        ...(config.llmTemperature !== undefined ? { temperature: config.llmTemperature } : {}),
        stream: true,
        stream_options: { include_usage: true },
      });
      let content = '';
      const calls: LlmResult['toolCalls'] = [];
      const slotByIndex = new Map<number, number>();
      let usage = { input: 0, output: 0 };
      let finishReason: string | null = null;
      for await (const chunk of stream as any) {
        const choice = chunk.choices?.[0];
        const delta = choice?.delta;
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (delta?.content) {
          content += delta.content;
          onText(delta.content);
        }
        for (const tc of delta?.tool_calls ?? []) {
          const index = tc.index ?? 0;
          let i = slotByIndex.get(index);
          // Some providers reuse one index for parallel calls; a different id means a new call.
          if (i === undefined || (tc.id && calls[i].id && tc.id !== calls[i].id)) {
            i = calls.push({ id: '', name: '', arguments: '' }) - 1;
            slotByIndex.set(index, i);
          }
          if (tc.extra_content) calls[i].extra_content = tc.extra_content;
          if (tc.id) calls[i].id = tc.id;
          if (tc.function?.name) calls[i].name += tc.function.name;
          if (tc.function?.arguments) calls[i].arguments += tc.function.arguments;
        }
        const u = chunk.usage ?? chunk.x_groq?.usage;
        if (u) usage = { input: u.prompt_tokens ?? 0, output: u.completion_tokens ?? 0 };
      }
      const toolCalls = calls
        .filter((c) => c.name)
        .map((c, i) => ({ ...c, id: c.id || `call_${Date.now()}_${i}` }));
      return { content, toolCalls, usage, finishReason };
    },
  };
}

export function costUsd(usage: { input: number; output: number }) {
  return (usage.input * config.llmInputPricePerM + usage.output * config.llmOutputPricePerM) / 1_000_000;
}
