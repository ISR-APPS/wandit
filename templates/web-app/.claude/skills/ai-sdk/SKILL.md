---
name: ai-sdk
description: 'Build AI-powered features with the Vercel AI SDK (`ai`, `@ai-sdk/openai`, `@ai-sdk/react`) routed through the Wandit AI gateway. Load ONLY when building AI features that need AI SDK patterns such as `generateText`, `streamText`, structured output (`Output.object`), tool calling, `ToolLoopAgent`, or `useChat`. Do not load for ordinary UI or non-AI work.'
---

# AI SDK with the Wandit AI Gateway

`CLAUDE.md` comes first. Its section "AI features" owns security, auth (`supabase.auth.getUser()` and `app_access`), CORS, input caps, and `enable_ai`. Load this skill only when an AI feature benefits from the Vercel AI SDK (`ai`) instead of a single plain `fetch`.

## Mandatory Wandit Gateway Rules

1. **Always call `enable_ai` first.** Never ask the user for an OpenAI, Anthropic, Google, or `AI_GATEWAY_API_KEY` secret.
2. **Always route through `WANDIT_AI_GATEWAY_URL` with `WANDIT_AI_API_KEY`** inside a Supabase Edge Function. Every call then bills the project owner's Wandit credits and obeys the project's spending caps.
3. **Never call `ai-gateway.vercel.sh` or any provider directly.** Never put `WANDIT_AI_API_KEY` in client code, `.env`, or `VITE_*`.
4. **Use only model IDs returned by `enable_ai`** (`defaultModel` unless a stronger model is required). Do not invent model IDs from memory.
5. **For media (images, speech, transcription, video)**, load the `ai-media` skill (`.claude/skills/ai-media/SKILL.md`) and call the dedicated Wandit media routes directly via `fetch`.

## Edge Function Setup (Deno + OpenAI-Compatible Provider)

The Wandit AI gateway exposes an OpenAI-compatible `/chat/completions` route at `WANDIT_AI_GATEWAY_URL`. Use `createOpenAI` from `npm:@ai-sdk/openai` pointed at `WANDIT_AI_GATEWAY_URL` and `.chat(modelId)` (not the Responses API):

```ts
import { createClient } from "npm:@supabase/supabase-js@2";
import { createOpenAI } from "npm:@ai-sdk/openai";
import { generateText, Output, streamText, tool } from "npm:ai";
import { z } from "npm:zod";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const wanditAi = createOpenAI({
  apiKey: Deno.env.get("WANDIT_AI_API_KEY") ?? "",
  baseURL: Deno.env.get("WANDIT_AI_GATEWAY_URL") ?? "",
});

// Always call `.chat(modelId)` so requests target `/chat/completions`.
const model = wanditAi.chat("google/gemini-3-flash");
```

### Error Mapping

Inspect `error?.statusCode` (from `APICallError`) and map gateway billing/rate limits cleanly:
- `402`: return `{ error: "credits" }` with status `402` (never retry).
- `429`: return `{ error: "busy" }` with status `429`.
- Any other upstream failure: log server-side and return `{ error: "ai" }` with status `502`.

## Structured Output

Use `generateText` with `output: Output.object({ schema })` (AI SDK v6) and a strict `zod` schema with named fields. Always keep the system prompt, schema, and model fixed inside the Edge Function — never accept them from the client.

```ts
const result = await generateText({
  model,
  system: "Extract structured fields from the user note.",
  prompt: userNote.slice(0, 4000),
  output: Output.object({
    schema: z.object({
      title: z.string(),
      priority: z.enum(["low", "medium", "high"]),
      tags: z.array(z.string()).max(5),
    }),
  }),
});
return Response.json(result.output, { headers: corsHeaders });
```

## Tool Calling and Multi-Step Loops

- Define tools with `tool({ description, inputSchema: z.object(...), execute })` inside the Edge Function.
- Bound multi-step runs with `stopWhen: stepCountIs(5)` (or `ToolLoopAgent`) so one request cannot spin endlessly or drain credits.
- Enforce auth and row-level ownership inside every tool's `execute` callback using the caller's Supabase client.

## Streaming Text

- Use `streamText({ model, system, messages })` and return `result.toTextStreamResponse({ headers: corsHeaders })` or `result.toUIMessageStreamResponse({ headers: corsHeaders })`.
- If you install `ai` or `@ai-sdk/react` on the frontend, verify exact APIs against the installed package in `node_modules/ai/docs/` and `node_modules/@ai-sdk/react/docs/` rather than relying on memory, because AI SDK hook signatures change between versions.
- Always pass the user's Supabase session `Authorization: Bearer <access_token>` header when calling the Edge Function, and handle `402` (out of credits) and `429` (rate limit) with translated UI messages.

## After Making Changes

Run `pnpm run typecheck` and `pnpm run lint`, and fix every error before finishing.
