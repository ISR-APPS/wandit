/**
 * The AI panel uses this catalog for model search and spending rows.
 * The gateway contracts supply the model ids and the UTC usage points.
 */
import type {
	AppAiDailyUsagePoint,
	AppAiMediaModels,
	AppAiModel,
	AppAiStatus,
} from "@wandit/contracts";
import type { Dictionary } from "@/lib/i18n";

type ModelId = AppAiModel | AppAiMediaModels[keyof AppAiMediaModels][number];

function model(
	label: string,
	provider: string,
	summary: keyof Dictionary["appBuilder"]["ai"]["summary"],
) {
	return {
		label,
		provider,
		summaryKey: `appBuilder.ai.summary.${summary}` as const,
	};
}

/** Each gateway model needs a display name and a translated example before it can appear in the panel. */
export const AI_MODELS = {
	"google/gemini-3-flash": model("Gemini 3 Flash", "Google", "photos"),
	"google/gemini-3.1-flash-lite": model(
		"Gemini 3.1 Flash Lite",
		"Google",
		"quick",
	),
	"openai/gpt-5.4-mini": model("GPT-5.4 Mini", "OpenAI", "support"),
	"openai/gpt-5.4-nano": model("GPT-5.4 Nano", "OpenAI", "quick"),
	"openai/gpt-5.4": model("GPT-5.4", "OpenAI", "analysis"),
	"anthropic/claude-haiku-4.5": model(
		"Claude Haiku 4.5",
		"Anthropic",
		"support",
	),
	"openai/gpt-6.1-sol": model("GPT-6.1 Sol", "OpenAI", "writing"),
	"openai/gpt-6.2-sol": model("GPT-6.2 Sol", "OpenAI", "support"),
	"openai/gpt-6.2-astra": model("GPT-6.2 Astra", "OpenAI", "analysis"),
	"openai/gpt-6.1-terra": model("GPT-6.1 Terra", "OpenAI", "analysis"),
	"google/gemini-4-neon": model("Gemini 4 Neon", "Google", "photos"),
	"google/gemini-4-carbon": model("Gemini 4 Carbon", "Google", "analysis"),
	"google/gemini-4-hydrogen": model("Gemini 4 Hydrogen", "Google", "support"),
	"google/gemini-4-argon": model("Gemini 4 Argon", "Google", "writing"),
	"google/gemini-3.8-flash": model("Gemini 3.8 Flash", "Google", "photos"),
	"google/gemini-3.7-flash": model("Gemini 3.7 Flash", "Google", "quick"),
	"anthropic/claude-sonnet-5.5": model(
		"Claude Sonnet 5.5",
		"Anthropic",
		"writing",
	),
	"anthropic/claude-haiku-5.5": model("Claude Haiku 5.5", "Anthropic", "quick"),
	"anthropic/claude-opus-5.5": model(
		"Claude Opus 5.5",
		"Anthropic",
		"analysis",
	),
	"deepseek/deepseek-v4.1-flash-1017": model(
		"DeepSeek V4.1 Flash",
		"DeepSeek",
		"support",
	),
	"zai/glm-5.3": model("GLM 5.3", "Zhipu", "writing"),
	"google/gemini-nano-banana-2.1": model(
		"Nano Banana 2.1",
		"Google",
		"product",
	),
	"google/gemini-3.1-flash-image": model(
		"Gemini 3.1 Flash Image",
		"Google",
		"art",
	),
	"google/gemini-2.5-flash-image": model(
		"Gemini 2.5 Flash Image",
		"Google",
		"product",
	),
	"bytedance/seedream-5.5": model("Seedream 5.5", "ByteDance", "art"),
	"meta/muse-image-1.0": model("Muse Image 1.0", "Meta", "art"),
	"heygen/heygen-video-1": model("HeyGen Video 1", "HeyGen", "productVideo"),
	"bytedance/seedance-2.5-flash": model(
		"Seedance 2.5 Flash",
		"ByteDance",
		"clip",
	),
	"bytedance/seedance-2.5": model("Seedance 2.5", "ByteDance", "productVideo"),
	"minimax/minimax-h3-max": model("MiniMax H3 Max", "MiniMax", "clip"),
	"elevenlabs/eleven-flash-v2.5": model(
		"Eleven Flash v2.5",
		"ElevenLabs",
		"read",
	),
	"elevenlabs/eleven-v4-turbo": model("Eleven v4 Turbo", "ElevenLabs", "read"),
	"elevenlabs/eleven-v4": model("Eleven v4", "ElevenLabs", "narrate"),
	"elevenlabs/eleven-multilingual-v2": model(
		"Eleven Multilingual v2",
		"ElevenLabs",
		"languages",
	),
	"elevenlabs/scribe-v2": model("Scribe v2", "ElevenLabs", "recording"),
	"openai/gpt-transcribe": model("GPT Transcribe", "OpenAI", "voiceNote"),
} satisfies Record<ModelId, ReturnType<typeof model>>;

/** Return one point per UTC date, oldest first. The last point includes the current day. */
export function buildDailyUsageSeries(
	dailyUsage: readonly AppAiDailyUsagePoint[],
	days: 7 | 30,
	now: Date,
): AppAiDailyUsagePoint[] {
	const byDate = new Map(dailyUsage.map((point) => [point.date, point]));
	return Array.from({ length: days }, (_, index) => {
		// Local calendar days can start before or after the gateway reset.
		const day = new Date(now);
		day.setUTCDate(now.getUTCDate() - days + 1 + index);
		const [date] = day.toISOString().split("T");
		return byDate.get(date) ?? { date, credits: 0, requests: 0 };
	});
}

/** The status response gives the chat default by id and lists each media default first. */
export function modelGroups(status: AppAiStatus) {
	const mediaKinds = ["image", "video", "speech", "transcription"] as const;
	return [
		{
			kind: "chat" as const,
			models: status.models,
			defaultModel: status.defaultModel,
		},
		...mediaKinds.map((kind) => ({
			kind,
			models: status.mediaModels[kind],
			defaultModel: status.mediaModels[kind][0],
		})),
	];
}
