---
name: ai-sdk
description: 'Build AI-powered features with the Vercel AI SDK (`ai`, `@ai-sdk/openai`) inside Supabase Edge Functions routed through the Wandit AI gateway. Load ONLY when building AI features that need AI SDK patterns such as `generateText`, structured output (`Output.object`), tool calling, or `ToolLoopAgent`. Do not load for ordinary UI or non-AI work.'
---

# AI SDK with the Wandit AI Gateway (Mobile)

`CLAUDE.md` comes first. Its section "AI features" owns security, auth (`supabase.auth.getUser()`), CORS, input caps, and `enable_ai`. Load this skill only when an AI feature benefits from the Vercel AI SDK (`ai`) inside a Supabase Edge Function instead of a single plain `fetch`.

## Mandatory Wandit Gateway Rules

1. **Always call `enable_ai` first.** Never ask the user for an OpenAI, Anthropic, Google, or `AI_GATEWAY_API_KEY` secret.
2. **Always route through `WANDIT_AI_GATEWAY_URL` with `WANDIT_AI_API_KEY`** inside a Supabase Edge Function. Every call bills the project owner's Wandit credits and obeys the project's spending caps.
3. **Never call `ai-gateway.vercel.sh` or any provider directly.** Never put `WANDIT_AI_API_KEY` in mobile app code, `.env`, or `EXPO_PUBLIC_*`.
4. **Use only model IDs returned by `enable_ai`** (`defaultModel` unless a stronger model is required). Do not invent model IDs from memory.
5. **Non-streaming responses on mobile:** `supabase.functions.invoke` in React Native does not read SSE streams reliably. Prefer `generateText` (including structured output and tool calls) returning JSON over streaming.
6. **For media (images, speech, transcription, video)**, load the `ai-media` skill (`.claude/skills/ai-media/SKILL.md`) and call the dedicated Wandit media routes directly via `fetch`.

## Edge Function Setup (Deno + OpenAI-Compatible Provider)

Use `createOpenAI` from `npm:@ai-sdk/openai` pointed at `WANDIT_AI_GATEWAY_URL` and `.chat(modelId)` (so requests hit `/chat/completions`):

```ts
import { createOpenAI } from "npm:@ai-sdk/openai";
import { generateText, Output, stepCountIs, tool } from "npm:ai";
import { z } from "npm:zod";

const wanditAi = createOpenAI({
  apiKey: Deno.env.get("WANDIT_AI_API_KEY") ?? "",
  baseURL: Deno.env.get("WANDIT_AI_GATEWAY_URL") ?? "",
});

const model = wanditAi.chat("google/gemini-3-flash");
```

### Error Mapping

Inspect `error?.statusCode` (from `APICallError`):
- `402`: return `{ error: "credits" }` with status `402` (never retry).
- `429`: return `{ error: "busy" }` with status `429`.
- Any other upstream failure: log server-side and return `{ error: "ai" }` with status `502`.

## Structured Output and Tool Calling

- Use `generateText({ model, system, prompt, output: Output.object({ schema }) })` with a strict `zod` schema for typed JSON outputs.
- Define tools with `tool({ description, inputSchema: z.object(...), execute })` and cap steps with `stopWhen: stepCountIs(5)` so one request cannot spin endlessly or drain credits.
- Keep system prompts, schemas, and model selection fixed inside the Edge Function; validate and cap all client inputs.
- Do not install native-code AI packages into the Expo app. Keep AI SDK calls inside the Supabase Edge Function and invoke it from `<feature>.mutations.ts` via `supabase.functions.invoke("<slug>", { body })`.

## After Making Changes

Run `pnpm run typecheck` and `pnpm run lint`, and fix every error before finishing.
