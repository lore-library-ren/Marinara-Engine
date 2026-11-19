// ──────────────────────────────────────────────
// Team turn: turning Marinara's finished prompt and request into a DSH stage turn
// ──────────────────────────────────────────────
// Pure functions, so the mapping is testable without a running engine.

import type { CapturedLlmRequest } from "../llm/base-provider.js";

export type TeamApi = "completions" | "responses";

export interface TeamConnection {
  api: TeamApi;
  baseUrl: string;
  model: string;
  apiKey?: string;
}

export interface TeamModelChoice {
  connection: TeamConnection;
  parameters: Record<string, unknown>;
}

export interface ChatLine {
  speaker: string;
  text: string;
}

export interface PromptMessageLike {
  role: string;
  content: unknown;
  name?: string;
}

/** Text of a prompt message whose content is a string or a list of parts. */
export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "",
    )
    .join("");
}

/**
 * DSH reads `{{...}}` in system prompt sections as its own template variables, and an
 * unknown one fails the turn. Marinara has already expanded its macros, so any left are
 * literal text; break them up rather than drop them.
 */
export function escapeTemplateBraces(text: string): string {
  return text.replaceAll("{{", "{ {").replaceAll("}}", "} }");
}

export interface SplitPrompt {
  /** Every system message, in order: preset, card, persona, injected lore and agent notes. */
  brief: string;
  history: ChatLine[];
  message: ChatLine;
  /** Game turns only: this reply's own instructions and committed facts, kept out of the brief and the chat lines. */
  notes?: string;
}

/**
 * Split Marinara's finished prompt into the brief, the history and her new message.
 * Returns null when the prompt doesn't end on her message (continue, impersonate,
 * or anything else the team turn doesn't handle), so the caller keeps the old path.
 */
export function splitPrompt(
  messages: readonly PromptMessageLike[],
  names: { character: string; persona: string },
  options: { assistantPrefill?: boolean } = {},
): SplitPrompt | null {
  const system: string[] = [];
  const lines: Array<ChatLine & { role: string }> = [];
  for (const message of messages) {
    const text = messageText(message.content).trim();
    if (text === "") continue;
    if (message.role === "system" || message.role === "developer") system.push(text);
    else if (message.role === "user")
      lines.push({ role: "user", speaker: message.name?.trim() || names.persona, text });
    else if (message.role === "assistant")
      lines.push({ role: "assistant", speaker: message.name?.trim() || names.character, text });
  }
  // An assistant prefill Marinara added at the tail is a format nudge for the old path, not story.
  if (options.assistantPrefill && lines.at(-1)?.role === "assistant") lines.pop();
  const last = lines.at(-1);
  if (!last || last.role !== "user") return null;
  return {
    brief: escapeTemplateBraces(system.join("\n\n")),
    history: lines.slice(0, -1).map(({ speaker, text }) => ({ speaker, text })),
    message: { speaker: last.speaker, text: last.text },
  };
}

/**
 * Split a Game Mode prompt. Game Mode adds per-turn material after the conversation: system
 * messages injected at depth (such as the fitness module's committed facts) and the format
 * reminder appended as a user message, which the provider may merge into her message. Those go
 * to `notes`, so the brief and the chat lines the persistent lore agent and reviewer keep stay
 * the story; the narrator and reviewer get the notes with this reply only.
 */
export function splitGamePrompt(
  messages: readonly PromptMessageLike[],
  names: { character: string; persona: string },
  options: { assistantPrefill?: boolean; reminder?: string } = {},
): SplitPrompt | null {
  const reminder = options.reminder?.trim() ?? "";
  const notes: string[] = [];
  const kept: PromptMessageLike[] = [];
  let conversationStarted = false;
  for (const message of messages) {
    const text = messageText(message.content).trim();
    if (text === "") continue;
    const system = message.role === "system" || message.role === "developer";
    if (system && conversationStarted) {
      notes.push(text);
      continue;
    }
    if (!system) conversationStarted = true;
    kept.push(message);
  }
  // Her message is the last user message. Anything Marinara merged into it after her words is
  // per-turn material: the format reminder (whose text later steps may extend, so it is found
  // by its opening line) and blocks such as <fitness_facts> appended at depth 0.
  let lastUser = -1;
  for (let i = kept.length - 1; i >= 0 && lastUser < 0; i--) if (kept[i]!.role === "user") lastUser = i;
  let reminderFound = false;
  if (lastUser >= 0) {
    let body = messageText(kept[lastUser]!.content).trim();
    const opening =
      reminder
        .split("\n")
        .find((line) => line.trim() !== "")
        ?.trim() ?? "";
    const at = opening === "" ? -1 : body.indexOf(opening);
    let tail = "";
    if (at >= 0) {
      tail = body.slice(at).trim();
      body = body.slice(0, at).trim();
      reminderFound = true;
    }
    const blocks: string[] = [];
    for (;;) {
      const match = /(?:^|\n\s*\n)(<([A-Za-z_][\w-]*)\b[^>]*>[\s\S]*?<\/\2>)\s*$/.exec(body);
      if (!match) break;
      blocks.unshift(match[1]!.trim());
      body = body.slice(0, match.index).trim();
    }
    notes.push(...blocks);
    if (tail !== "") notes.push(tail);
    if (body === "") kept.splice(lastUser, 1);
    else kept[lastUser] = { ...kept[lastUser]!, content: body };
  }
  const split = splitPrompt(kept, names, { assistantPrefill: options.assistantPrefill });
  if (!split) return null;
  if (reminder !== "" && !reminderFound) notes.push(reminder);
  return { ...split, ...(notes.length > 0 ? { notes: escapeTemplateBraces(notes.join("\n\n")) } : {}) };
}

/** Request fields that belong to the conversation or transport, not to her settings. */
const TRANSPORT_FIELDS = new Set([
  "model",
  "messages",
  "input",
  "instructions",
  "stream",
  "stream_options",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "response_format",
  "previous_response_id",
  "store",
  "prompt_cache_key",
  "n",
]);

/** Sampling and length settings tuned for her prose. The helper roles don't take these. */
const PROSE_FIELDS = new Set([
  "temperature",
  "top_p",
  "top_k",
  "min_p",
  "presence_penalty",
  "frequency_penalty",
  "repetition_penalty",
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
  "stop",
  "logit_bias",
  "seed",
]);

function apiKeyFrom(headers: Record<string, string>): string | undefined {
  const auth = headers["authorization"] ?? headers["Authorization"];
  if (auth?.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim() || undefined;
  return headers["x-api-key"] || undefined;
}

/** Chat Completions settings renamed for the Responses API. */
export function toResponsesParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parameters)) {
    if (key === "max_tokens" || key === "max_completion_tokens") out.max_output_tokens = value;
    else if (key === "reasoning_effort") out.reasoning = { ...(out.reasoning as object | undefined), effort: value };
    else out[key] = value;
  }
  return out;
}

/**
 * The connection and settings for each role, from the request Marinara's own provider
 * built for this turn. The narrator gets her settings unchanged. The lore agent and the
 * reviewer use the same connection without her prose sampling, so their tool calls stay clean.
 */
export function rolesFromCapture(
  captured: CapturedLlmRequest,
  preferredApi?: TeamApi,
): { narrator: TeamModelChoice; helper: TeamModelChoice } | null {
  const body = captured.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const fields = body as Record<string, unknown>;
  const model = typeof fields.model === "string" ? fields.model : "";
  if (model === "") return null;
  const url = captured.url.replace(/\/+$/, "");
  let api: TeamApi;
  let baseUrl: string;
  if (url.endsWith("/chat/completions")) {
    api = "completions";
    baseUrl = url.slice(0, -"/chat/completions".length);
  } else if (url.endsWith("/responses")) {
    api = "responses";
    baseUrl = url.slice(0, -"/responses".length);
  } else return null;

  let settings: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) if (!TRANSPORT_FIELDS.has(key)) settings[key] = value;
  if (preferredApi === "responses" && api === "completions") {
    settings = toResponsesParameters(settings);
    api = "responses";
  }
  const apiKey = apiKeyFrom(captured.headers);
  const connection: TeamConnection = { api, baseUrl, model, ...(apiKey ? { apiKey } : {}) };
  const helperSettings: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) if (!PROSE_FIELDS.has(key)) helperSettings[key] = value;
  return {
    narrator: { connection, parameters: settings },
    helper: { connection, parameters: helperSettings },
  };
}
