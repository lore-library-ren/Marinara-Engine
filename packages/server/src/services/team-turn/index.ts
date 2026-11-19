// ──────────────────────────────────────────────
// Team turn: a reply written by a DSH agent team instead of one model call
// ──────────────────────────────────────────────
// Per chat and off by default (chat metadata `teamTurn: true`). The generation route asks
// its own provider to build the request it would send, captures it unsent, and hands the
// same connection and settings to the team: a lore agent that reads the chat's lorebooks,
// a narrator, and a reviewer that can send the draft back. The approved reply streams out
// where the provider's text would have. Anything that fails before text arrives falls back
// to the normal turn. Each turn appends one line to logs/turns.jsonl in the instance folder.

import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../../lib/logger.js";
import {
  captureLlmRequest,
  type BaseLLMProvider,
  type ChatMessage,
  type ChatOptions,
  type LLMUsage,
} from "../llm/base-provider.js";
import { teamDshDir, teamHost, type TeamEvent } from "./team-host.js";
import {
  rolesFromCapture,
  splitGamePrompt,
  splitPrompt,
  type SplitPrompt,
  type TeamModelChoice,
} from "./team-request.js";
import { prepareTeamWiki, type LoreSource, type TeamWiki } from "./team-wiki.js";

export { teamDshDir } from "./team-host.js";
export { rolesFromCapture, splitGamePrompt, splitPrompt, type TeamApi } from "./team-request.js";
export { prepareTeamWiki } from "./team-wiki.js";

/** Whether a chat has the team turn switched on. */
export function isTeamTurnEnabled(metadata: Record<string, unknown> | null | undefined): boolean {
  return metadata?.teamTurn === true;
}

/** What the last team turn for a chat did, from the instance's turn log; null when it has none. */
export interface TeamTurnSummary {
  at: string;
  ok: boolean;
  ms: number | null;
  /** The reviewer still wanted changes when the revisions ran out. */
  unresolved: boolean;
  error: string | null;
}

/** The newest turns.jsonl record for a chat, reading only the log's tail. */
export function lastTeamTurn(dir: string, chatId: string): TeamTurnSummary | null {
  const path = join(dir, "logs", "turns.jsonl");
  if (!existsSync(path)) return null;
  let text = "";
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, 256 * 1024);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    text = buffer.toString("utf8");
  } finally {
    closeSync(fd);
  }
  for (const line of text.split("\n").reverse()) {
    if (!line.includes(chatId)) continue;
    try {
      const record = JSON.parse(line) as Record<string, unknown>;
      if (record.chatId !== chatId) continue;
      const reviews = Array.isArray(record.reviews) ? (record.reviews as Array<{ verdict?: string }>) : [];
      return {
        at: String(record.at ?? ""),
        ok: record.ok === true,
        ms: typeof record.ms === "number" ? record.ms : null,
        unresolved: record.ok === true && reviews.at(-1)?.verdict === "revise",
        error: typeof record.error === "string" ? record.error : null,
      };
    } catch {
      /* a partial first line */
    }
  }
  return null;
}

/** Progress phases the client labels while a team turn runs. */
export type TeamPhase = "team_lore" | "team_writing" | "team_review" | "team_revising";

export interface TeamTurnOptions {
  dir: string;
  chatId: string;
  requestId: string;
  prompt: SplitPrompt;
  narrator: TeamModelChoice;
  helper: TeamModelChoice;
  wiki: TeamWiki;
  /** Rewrites allowed after the first draft. */
  maxRevisions?: number;
  /** Turn the reviewer off and keep only lore and narrator. */
  noReview?: boolean;
  /** A Game Mode turn: the reply is parsed by the game and its mechanics are already committed. */
  game?: boolean;
  signal: AbortSignal;
  onPhase: (phase: TeamPhase) => void;
}

interface Usage {
  input: number;
  cached: number;
  output: number;
  requests: number;
}

/** Thrown when the team produced no reply; the caller falls back to the normal turn. */
export class TeamTurnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TeamTurnError";
  }
}

function addUsage(total: Usage, part: unknown): void {
  const usage = part as Partial<Usage> | undefined;
  if (!usage) return;
  total.input += usage.input ?? 0;
  total.cached += usage.cached ?? 0;
  total.output += usage.output ?? 0;
  total.requests += usage.requests ?? 0;
}

function writeLog(dir: string, record: Record<string, unknown>): void {
  try {
    const logs = join(dir, "logs");
    mkdirSync(logs, { recursive: true });
    appendFileSync(join(logs, "turns.jsonl"), `${JSON.stringify(record)}\n`);
  } catch {
    /* the log must never break a turn */
  }
}

/**
 * Run a team turn. Yields the approved reply as text, the way a provider stream would,
 * and returns its token usage. Throws TeamTurnError if no reply came back.
 */
export async function* runTeamTurn(options: TeamTurnOptions): AsyncGenerator<string, LLMUsage> {
  const started = Date.now();
  const { prompt, narrator, helper, wiki } = options;
  const body = {
    chatId: options.chatId,
    requestId: options.requestId,
    narrator,
    lore: helper,
    ...(options.noReview ? {} : { reviewer: helper }),
    ...(options.maxRevisions === undefined ? {} : { maxRevisions: options.maxRevisions }),
    persona: prompt.brief,
    loreDir: wiki.dir,
    loreVersion: wiki.version,
    history: prompt.history,
    message: prompt.message,
    narratorIndex: false,
    ...(options.game ? { mode: "game", ...(prompt.notes ? { turnNotes: prompt.notes } : {}) } : {}),
  };
  const record: Record<string, unknown> = {
    at: new Date(started).toISOString(),
    chatId: options.chatId,
    requestId: options.requestId,
    api: narrator.connection.api,
    model: narrator.connection.model,
    host: (() => {
      try {
        return new URL(narrator.connection.baseUrl).host;
      } catch {
        return null;
      }
    })(),
    lorePages: wiki.pages,
    historyLines: prompt.history.length,
    briefChars: prompt.brief.length,
    ...(options.game ? { game: true, notesChars: prompt.notes?.length ?? 0 } : {}),
  };
  const reviews: unknown[] = [];
  const failures: unknown[] = [];
  let suggested: unknown;
  let reads = 0;
  let questions = 0;
  let fallbackLore = false;
  let prose: string | undefined;
  let done: Record<string, unknown> | undefined;
  try {
    for await (const event of teamHost(options.dir).turn(body, options.signal) as AsyncIterable<TeamEvent>) {
      const data = (event.data ?? {}) as Record<string, unknown>;
      switch (event.name) {
        case "stage":
          if (data.phase === "lore") options.onPhase("team_lore");
          else if (data.phase === "narrator") options.onPhase("team_writing");
          else if (data.phase === "review") options.onPhase("team_review");
          break;
        case "review":
          reviews.push(data);
          if (data.verdict === "revise") options.onPhase("team_revising");
          break;
        case "lore_suggested":
          suggested = data.suggestions;
          break;
        case "lore_fallback":
          fallbackLore = true;
          break;
        case "lore_read":
          reads++;
          break;
        case "lore_question":
          questions++;
          break;
        case "agent_error":
        case "error":
          failures.push(data);
          break;
        case "prose":
          prose = typeof data.text === "string" ? data.text : undefined;
          break;
        case "done":
          done = data;
          break;
      }
    }
    if (!prose || prose.trim() === "") {
      throw new TeamTurnError(
        failures.length
          ? `The team failed: ${JSON.stringify(failures[0]).slice(0, 300)}`
          : "The team returned no reply",
      );
    }
    const total: Usage = { input: 0, cached: 0, output: 0, requests: 0 };
    const usage = (done?.usage ?? {}) as Record<string, unknown>;
    for (const part of Object.values(usage)) addUsage(total, part);
    Object.assign(record, {
      ok: true,
      ms: Date.now() - started,
      rounds: done?.rounds,
      usage,
      suggested,
      fallbackLore,
      reads,
      questions,
      reviews,
      failures,
      proseChars: prose.length,
      // Her later edits and swipes are judged against this, without copying the reply here.
      proseHash: createHash("sha256").update(prose).digest("hex").slice(0, 16),
    });
    // The record is complete before the text goes out, in case the caller stops reading after it.
    yield prose;
    return {
      promptTokens: total.input + total.cached,
      completionTokens: total.output,
      totalTokens: total.input + total.cached + total.output,
      cachedPromptTokens: total.cached,
      finishReason: "stop",
    };
  } catch (error) {
    Object.assign(record, {
      ok: false,
      ms: Date.now() - started,
      aborted: options.signal.aborted,
      error: error instanceof Error ? error.message : String(error),
      reviews,
      failures,
    });
    if (error instanceof TeamTurnError || options.signal.aborted) throw error;
    throw new TeamTurnError(error instanceof Error ? error.message : String(error));
  } finally {
    writeLog(options.dir, record);
  }
}

/** What the generation route knows at the point where it would call the provider. */
export interface TeamSeam {
  /** The chat has the team turn on and this is a plain roleplay or game reply (not continue or impersonate). */
  enabled: boolean;
  chatId: string;
  chatMode: string;
  chatMeta: Record<string, unknown>;
  characterIds: string[];
  personaId: string | null;
  characterName: string;
  personaName: string;
  assistantPrefill: boolean;
  /** Game Mode's format reminder for this turn, when the chat is a game. */
  gameReminder?: string;
  /** The chat's provider without retry, admission or fallback wrappers, for capturing its request. */
  captureFrom: () => BaseLLMProvider;
  lorebooks: LoreSource;
  signal: AbortSignal;
  onPhase: (phase: TeamPhase | "generating") => void;
}

async function prepareTeamTurn(
  seam: TeamSeam,
  dir: string,
  messages: ChatMessage[],
  options: ChatOptions,
): Promise<TeamTurnOptions | string> {
  const game = seam.chatMode === "game";
  const names = { character: seam.characterName, persona: seam.personaName };
  const prompt = game
    ? splitGamePrompt(messages as never, names, {
        assistantPrefill: seam.assistantPrefill,
        reminder: seam.gameReminder,
      })
    : splitPrompt(messages as never, names, { assistantPrefill: seam.assistantPrefill });
  if (!prompt) return "the prompt doesn't end on her message";
  const captured = await captureLlmRequest(async () => {
    const stream = seam.captureFrom().chat(messages, { ...options, stream: true });
    try {
      await stream.next();
    } finally {
      await stream.return(undefined).catch(() => undefined);
    }
  });
  if (!captured) return "the provider built no request";
  const preferredApi = seam.chatMeta.teamTurnApi === "responses" ? "responses" : undefined;
  const roles = rolesFromCapture(captured, preferredApi);
  if (!roles) return `the connection isn't OpenAI-compatible (${captured.url})`;
  seam.onPhase("team_lore");
  const wiki = await prepareTeamWiki(dir, seam.lorebooks, {
    chatId: seam.chatId,
    chatMode: seam.chatMode,
    characterIds: seam.characterIds,
    personaId: seam.personaId,
    metadata: seam.chatMeta,
    characterName: seam.characterName,
    personaName: seam.personaName,
  });
  const maxRevisions = seam.chatMeta.teamTurnMaxRevisions;
  return {
    dir,
    chatId: seam.chatId,
    requestId: randomUUID(),
    prompt,
    narrator: roles.narrator,
    helper: roles.helper,
    wiki,
    ...(typeof maxRevisions === "number" && Number.isInteger(maxRevisions) && maxRevisions >= 0
      ? { maxRevisions }
      : {}),
    noReview: seam.chatMeta.teamTurnReview === false,
    ...(game ? { game: true } : {}),
    signal: seam.signal,
    onPhase: seam.onPhase,
  };
}

/**
 * The reply stream for the generation route: the team's when the chat has it on and it
 * works, otherwise the provider's own. A team failure before any text falls back quietly.
 */
export async function* teamOrProviderStream(
  seam: TeamSeam,
  providerStream: () => AsyncGenerator<string, LLMUsage | void, unknown>,
  messages: ChatMessage[],
  options: ChatOptions,
): AsyncGenerator<string, LLMUsage | void, unknown> {
  if (seam.enabled) {
    const dir = teamDshDir();
    if (!dir) {
      logger.warn("[team-turn] Chat %s has the team turn on, but no team engine folder was found", seam.chatId);
    } else {
      try {
        const prepared = await prepareTeamTurn(seam, dir, messages, options);
        if (typeof prepared === "string") {
          logger.info("[team-turn] Using the normal turn for chat %s: %s", seam.chatId, prepared);
        } else {
          return yield* runTeamTurn(prepared);
        }
      } catch (error) {
        if (seam.signal.aborted) throw error;
        logger.warn(error, "[team-turn] Team turn failed for chat %s; using the normal turn", seam.chatId);
        seam.onPhase("generating");
      }
    }
  }
  return yield* providerStream();
}
