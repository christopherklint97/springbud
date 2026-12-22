import type { Env } from "../config.ts";

export type ChatMessage =
	| { role: "system" | "user"; content: string | ContentPart[] }
	| { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
	| { role: "tool"; tool_call_id: string; content: string };

export type ContentPart =
	| { type: "text"; text: string }
	| { type: "input_audio"; input_audio: { data: string; format: string } };

export type ToolCall = {
	id: string;
	type: "function";
	function: { name: string; arguments: string };
};

export type ToolDef = {
	type: "function";
	function: {
		name: string;
		description: string;
		parameters: Record<string, unknown>;
	};
};

export type ChatResult = {
	content: string | null;
	toolCalls: ToolCall[];
	costUsd?: number;
};

/** A speech-to-text answer with the usage OpenRouter reported for it (when it did). */
export type TranscriptionResult = {
	text: string;
	/** The cost OpenRouter reported (usage.cost), in USD. */
	costUsd?: number;
	/** The billed audio length, when usage is reported in seconds (usage.seconds). */
	seconds?: number;
};

/** The single interface the router and transcriber use, so tests can swap in a fake. */
export interface ModelClient {
	chat(opts: {
		model: string;
		messages: ChatMessage[];
		tools?: ToolDef[];
		toolChoice?: "auto" | "required" | "none";
		/** Output cap, reasoning included. */
		maxTokens?: number;
		/** Reasoning effort; unset = the model's default. */
		effort?: "low" | "medium" | "high";
		timeoutMs?: number;
	}): Promise<ChatResult>;
	transcribe(opts: {
		model: string;
		audioBase64: string;
		format: string;
		language?: string;
		timeoutMs?: number;
	}): Promise<TranscriptionResult>;
}

export class NotConfiguredError extends Error {}

export class OpenRouterClient implements ModelClient {
	constructor(private readonly env: Env) {}

	private headers(): Record<string, string> {
		if (!this.env.OPENROUTER_API_KEY)
			throw new NotConfiguredError("OPENROUTER_API_KEY is not set");
		return {
			Authorization: `Bearer ${this.env.OPENROUTER_API_KEY}`,
			"Content-Type": "application/json",
			"HTTP-Referer": this.env.PUBLIC_URL,
			"X-Title": "Springbud",
		};
	}

	async chat(opts: Parameters<ModelClient["chat"]>[0]): Promise<ChatResult> {
		const body: Record<string, unknown> = {
			model: opts.model,
			messages: opts.messages,
			// No temperature or parallel_tool_calls: with require_parameters, current Anthropic
			// models on OpenRouter have no endpoint that accepts them. The router uses only the
			// first tool call.
			max_tokens: opts.maxTokens ?? 800,
			provider: {
				require_parameters: true,
				data_collection: this.env.OPENROUTER_DATA_COLLECTION,
			},
			usage: { include: true },
		};
		// Reasoning is billed as output but kept out of the response: nothing here reads it.
		if (opts.effort) body.reasoning = { effort: opts.effort, exclude: true };
		if (opts.tools?.length) {
			body.tools = opts.tools;
			body.tool_choice = opts.toolChoice ?? "auto";
		}
		const res = await fetch(
			`${this.env.OPENROUTER_BASE_URL}/chat/completions`,
			{
				method: "POST",
				headers: this.headers(),
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
			},
		);
		if (!res.ok)
			throw new Error(`OpenRouter HTTP ${res.status}: ${await errorText(res)}`);
		const data = (await res.json()) as {
			choices?: {
				message?: { content?: string | null; tool_calls?: ToolCall[] };
			}[];
			usage?: { cost?: number };
			error?: { message?: string };
		};
		if (data.error)
			throw new Error(`OpenRouter error: ${data.error.message ?? "unknown"}`);
		const msg = data.choices?.[0]?.message;
		if (!msg) throw new Error("OpenRouter: empty response");
		return {
			content: msg.content ?? null,
			toolCalls: msg.tool_calls ?? [],
			costUsd: data.usage?.cost,
		};
	}

	async transcribe(
		opts: Parameters<ModelClient["transcribe"]>[0],
	): Promise<TranscriptionResult> {
		const res = await fetch(
			`${this.env.OPENROUTER_BASE_URL}/audio/transcriptions`,
			{
				method: "POST",
				headers: this.headers(),
				body: JSON.stringify({
					model: opts.model,
					input_audio: { data: opts.audioBase64, format: opts.format },
					...(opts.language ? { language: opts.language } : {}),
					temperature: 0,
					response_format: "json",
				}),
				signal: AbortSignal.timeout(opts.timeoutMs ?? 90_000),
			},
		);
		if (!res.ok)
			throw new Error(
				`transcription HTTP ${res.status}: ${await errorText(res)}`,
			);
		const data = (await res.json()) as {
			text?: string;
			usage?: { cost?: number; seconds?: number };
		};
		const num = (v: unknown) =>
			typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
		return {
			text: (data.text ?? "").trim(),
			costUsd: num(data.usage?.cost),
			seconds: num(data.usage?.seconds),
		};
	}
}

/** A short, single-line error body. Provider errors never contain our key, but stay brief. */
async function errorText(res: Response): Promise<string> {
	const text = await res.text().catch(() => "");
	return text.replace(/\s+/g, " ").slice(0, 200);
}
