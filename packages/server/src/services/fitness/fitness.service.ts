// ──────────────────────────────────────────────
// Fitness module (Lore fitness RPG): Game Mode side of the fitness ledger
//
// - Projection: the ledger's level, XP and resources are written onto the
//   player's card in the game build (`gameCharacterCards[].rulesetSheet`),
//   which swipes never rewind. Values are absolute, so a sync after any other
//   writer clobbered the card simply writes them again.
// - Bonus rolls: pending ledger rolls are thrown with the Engine's secure dice
//   and recorded once by the ledger; only the ledger's stored result is shown.
// - Locked turn facts: the first generation for a player message commits the
//   fitness facts for that turn (new check-ins, rolls, spends, level-ups) under
//   that message's id. Regenerate, swipe and continue answer the same message
//   and read the same record, so retelling never changes or repeats a result.
//
// Everything lives under the chat-metadata key `fitness`, which nothing else
// writes. The ledger being down never blocks a turn: the turn proceeds without
// fitness facts and nothing is locked for it.
// ──────────────────────────────────────────────

import {
  createGameDicePool,
  parseDiceNotation,
  parseGameDicePool,
  serializeGameDicePool,
} from "@marinara-engine/shared";
import type { DB } from "../../db/connection.js";
import { logger } from "../../lib/logger.js";
import { rollDieSecurely } from "../game/dice-rng.js";
import { createCharactersStorage } from "../storage/characters.storage.js";
import { createChatsStorage } from "../storage/chats.storage.js";
import { createGameDicePoolsStorage } from "../storage/game-dice-pools.storage.js";
import { FitnessLedgerError, fitnessLedger } from "./fitness-ledger-client.js";
import {
  campaignAfterLock,
  campaignCompanionNames,
  campaignFactLines,
  readCampaignState,
  talentsUnlocked,
} from "./fitness-campaign.service.js";
import type { FitnessCharacter, FitnessGrant, FitnessJournalEntry } from "./fitness-ledger-client.js";

/** Sheet field ids the module writes; an Inquisition-style ruleset declares these to show them. */
export const FITNESS_SHEET_FIELDS = ["level", "xp", "supplies", "training", "rerolls"] as const;

const MAX_LOCKED_TURNS = 60;
const MAX_FACT_LINES = 12;
const FACT_KINDS = new Set(["check-in", "withdrawal", "bonus-roll", "spend"]);

export interface FitnessTurnRecord {
  facts: string;
  at: string;
  fromSeq: number;
  toSeq: number;
}

export interface FitnessChatState {
  enabled: boolean;
  enabledAt?: string;
  journalCursor: number;
  character: FitnessCharacter | null;
  playerCard: string | null;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  turns: Record<string, FitnessTurnRecord>;
  /** Set when the ledger's journal is behind what this game already saw (a ledger restored from an
   *  older backup). Nothing is written to the card or locked into a turn until the player chooses. */
  reconciliation: { status: "ledger-behind"; ledgerSeq: number; gameSeq: number; detectedAt: string } | null;
  /** Assistant message id → the second chance spent on it (one per turn). */
  secondChances: Record<string, { idempotencyKey: string; spendId: string | null; at: string }>;
}

export interface FitnessSyncResult {
  character: FitnessCharacter;
  unappliedGrants: FitnessGrant[];
  playerCard: string | null;
  rollsResolved: string[];
}

function parseMeta(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw === "string" && raw) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

export function readFitnessState(meta: Record<string, unknown> | null | undefined): FitnessChatState {
  const raw = (meta?.fitness ?? {}) as Partial<FitnessChatState>;
  return {
    enabled: raw.enabled === true,
    enabledAt: raw.enabledAt,
    journalCursor: Number.isFinite(raw.journalCursor) ? Number(raw.journalCursor) : 0,
    character: raw.character ?? null,
    playerCard: raw.playerCard ?? null,
    lastSyncAt: raw.lastSyncAt ?? null,
    lastSyncError: raw.lastSyncError ?? null,
    turns: raw.turns && typeof raw.turns === "object" ? raw.turns : {},
    secondChances: raw.secondChances && typeof raw.secondChances === "object" ? raw.secondChances : {},
    reconciliation: raw.reconciliation ?? null,
  };
}

async function loadChat(db: DB, chatId: string) {
  const chat = await createChatsStorage(db).getById(chatId);
  if (!chat) return null;
  return { chat, meta: parseMeta(chat.metadata) };
}

async function playerName(db: DB, chat: { personaId?: string | null }, meta: Record<string, unknown>) {
  const setup = meta.gameSetupConfig as { personaId?: string | null } | null | undefined;
  const personaId = chat.personaId || setup?.personaId || null;
  if (!personaId) return null;
  const persona = await createCharactersStorage(db).getPersona(personaId);
  return persona?.name?.trim() || null;
}

/** Roll a notation such as "1d20" with the Engine's secure dice. */
export function rollFitnessNotation(notation: string): number {
  const parsed = parseDiceNotation(notation);
  if (!parsed) throw new Error(`Invalid dice notation: ${notation}`);
  let total = parsed.modifier ?? 0;
  for (let i = 0; i < parsed.count; i += 1) total += rollDieSecurely(parsed.sides);
  return total;
}

/** Throw every pending ledger bonus roll once. The ledger keeps the first result it records. */
export async function resolvePendingFitnessRolls(): Promise<string[]> {
  const resolved: string[] = [];
  for (const roll of await fitnessLedger.pendingBonusRolls()) {
    const result = rollFitnessNotation(roll.notation);
    const answer = await fitnessLedger.resolveBonusRoll(roll.id, result, `Marinara Engine dice, ${roll.notation}`);
    resolved.push(...answer.effects);
  }
  return resolved;
}

function emptyBuild() {
  return { abilities: {}, skills: {}, saves: {}, bonuses: {}, fields: {}, lists: {} };
}

/** Pull the ledger's character into the chat's game build and fitness state. */
export async function syncFitnessProjection(db: DB, chatId: string): Promise<FitnessSyncResult | null> {
  const loaded = await loadChat(db, chatId);
  if (!loaded) return null;
  const chats = createChatsStorage(db);
  try {
    const state = readFitnessState(loaded.meta);
    const ledgerSeq = (await fitnessLedger.journalRecent(1))[0]?.seq ?? 0;
    if (state.journalCursor > ledgerSeq) {
      // The game has seen journal entries the ledger no longer has: the ledger was restored from
      // an older backup. Overwriting the card would silently drop progress the player saw.
      await chats.patchMetadata(chatId, (current) => {
        const fresh = readFitnessState(current);
        return {
          fitness: {
            ...fresh,
            reconciliation: fresh.reconciliation ?? {
              status: "ledger-behind",
              ledgerSeq,
              gameSeq: fresh.journalCursor,
              detectedAt: new Date().toISOString(),
            },
          },
        };
      });
      logger.warn(
        "[fitness] Chat %s has seen ledger entry %d but the ledger ends at %d",
        chatId,
        state.journalCursor,
        ledgerSeq,
      );
      throw new FitnessLedgerError(409, "The fitness journal is behind this game (restored from a backup?)");
    }
    const rollsResolved = await resolvePendingFitnessRolls();
    const projection = await fitnessLedger.projection(chatId);
    const name = await playerName(db, loaded.chat, loaded.meta);
    const character = projection.character;
    const values: Record<string, number> = {
      level: character.level,
      xp: character.xp,
      supplies: character.resources.supplies,
      training: character.resources.training,
      rerolls: character.rerolls,
    };
    let playerCard: string | null = null;
    await chats.patchMetadata(chatId, (current) => {
      const state = readFitnessState(current);
      const patch: Record<string, unknown> = {};
      const cards = Array.isArray(current.gameCharacterCards)
        ? (current.gameCharacterCards as Array<Record<string, unknown>>)
        : [];
      const index = name
        ? cards.findIndex(
            (card) =>
              String(card?.name ?? "")
                .trim()
                .toLowerCase() === name.toLowerCase(),
          )
        : -1;
      let campaignState = readCampaignState(current);
      let campaignChanged = false;
      const next = [...cards];
      let cardsChanged = false;
      const sheetOf = (card: Record<string, unknown>) =>
        (card.rulesetSheet && typeof card.rulesetSheet === "object" ? card.rulesetSheet : {}) as Record<
          string,
          unknown
        >;
      if (index >= 0) {
        const card = cards[index]!;
        const sheet = sheetOf(card);
        const build = { ...emptyBuild(), ...((sheet.build as Record<string, unknown>) ?? {}) };
        const fields = { ...((build.fields as Record<string, unknown>) ?? {}) };
        const changed = FITNESS_SHEET_FIELDS.some((id) => fields[id] !== values[id]);
        const nextBuild = { ...build, fields: { ...fields, ...values } };
        // Talents the level now reaches go on the sheet, and the next turn's facts announce them.
        const unlocked = talentsUnlocked(current, nextBuild, character.level, campaignState);
        if (unlocked) {
          nextBuild.lists = unlocked.lists;
          campaignState = unlocked.state;
          campaignChanged = true;
        }
        if (changed || unlocked) {
          next[index] = { ...card, rulesetSheet: { ...sheet, v: Number(sheet.v) || 1, build: nextBuild } };
          cardsChanged = true;
        }
        playerCard = String(card.name);
      }
      // The pack's companions train alongside the Inquisitor: their sheets keep the same level, and
      // their class talents come with it, quietly.
      const companions = campaignCompanionNames(current);
      cards.forEach((card, i) => {
        if (i === index) return;
        const cardName = String(card?.name ?? "").trim();
        if (!companions.has(cardName.toLowerCase())) return;
        const sheet = sheetOf(card);
        if (!sheet.build) return;
        const build = { ...emptyBuild(), ...(sheet.build as Record<string, unknown>) };
        const fields = { ...((build.fields as Record<string, unknown>) ?? {}) };
        const nextBuild = { ...build, fields: { ...fields, level: character.level } };
        const unlocked = talentsUnlocked(current, nextBuild, character.level, campaignState, cardName);
        if (unlocked) {
          nextBuild.lists = unlocked.lists;
          campaignState = unlocked.state;
          campaignChanged = true;
        }
        if (fields.level !== character.level || unlocked) {
          next[i] = { ...card, rulesetSheet: { ...sheet, v: Number(sheet.v) || 1, build: nextBuild } };
          cardsChanged = true;
        }
      });
      if (cardsChanged) patch.gameCharacterCards = next;
      if (campaignChanged) patch.fitnessCampaignState = campaignState;
      patch.fitness = { ...state, character, playerCard, lastSyncAt: new Date().toISOString(), lastSyncError: null };
      return patch;
    });
    return { character, unappliedGrants: projection.unappliedGrants, playerCard, rollsResolved };
  } catch (error) {
    const message = (error as Error).message;
    logger.warn("[fitness] Sync for chat %s failed: %s", chatId, message);
    await chats
      .patchMetadata(chatId, (current) => ({ fitness: { ...readFitnessState(current), lastSyncError: message } }), {
        touchUpdatedAt: false,
      })
      .catch(() => undefined);
    throw error;
  }
}

/** Turn the module on or off for a chat. Turning it on also turns on the sighted dice pool, so
 *  every retelling of a turn faces the same dice. */
export async function setFitnessEnabled(db: DB, chatId: string, enabled: boolean) {
  const loaded = await loadChat(db, chatId);
  if (!loaded) return null;
  let cursor = readFitnessState(loaded.meta).journalCursor;
  if (enabled && cursor === 0) {
    // Start the turn facts and the panel's "new" list from now, not from months of earlier history.
    const latest = await fitnessLedger.journalRecent(1).catch(() => []);
    cursor = latest[0]?.seq ?? 0;
    const earlier = await fitnessLedger.projection(chatId).catch(() => null);
    if (earlier?.unappliedGrants.length) {
      await fitnessLedger
        .acknowledge(
          chatId,
          earlier.unappliedGrants.map((grant) => grant.id),
          "earned before the fitness module was turned on for this game",
        )
        .catch(() => undefined);
    }
  }
  await createChatsStorage(db).patchMetadata(chatId, (current) => {
    const state = readFitnessState(current);
    const patch: Record<string, unknown> = {
      fitness: {
        ...state,
        enabled,
        enabledAt: enabled ? new Date().toISOString() : state.enabledAt,
        journalCursor: cursor,
      },
    };
    if (enabled) {
      patch.gameOneRequestDice = true;
      patch.gameDicePoolMode = true;
    }
    return patch;
  });
  return enabled ? syncFitnessProjection(db, chatId).catch(() => null) : null;
}

function characterLine(character: FitnessCharacter, playerCard: string | null): string {
  const who = playerCard ?? "The player character";
  const next = character.nextLevelXp === null ? "maximum level" : `next level at ${character.nextLevelXp} XP`;
  return `${who}: level ${character.level} (${character.xp} XP; ${next}). Supplies ${character.resources.supplies}, training ${character.resources.training}, Fade-touched second chances ${character.rerolls}.`;
}

export function composeFitnessFacts(
  character: FitnessCharacter,
  playerCard: string | null,
  entries: FitnessJournalEntry[],
  previousLevel: number | null,
  /** The campaign pack's lines: story state, then committed war-table and workshop results. */
  campaign: string[] = [],
): string {
  const lines = entries
    .filter((entry) => FACT_KINDS.has(entry.kind) && !entry.message.startsWith("This also supports"))
    // Rolls are thrown before the facts are composed; their results follow as their own lines.
    .map((entry) => `- ${entry.message.replace(/ Bonus roll \S+ pending\.$/, "")}`);
  const shown = lines.slice(0, MAX_FACT_LINES);
  if (lines.length > shown.length) shown.push(`- …and ${lines.length - shown.length} more ledger entries.`);
  if (previousLevel !== null && character.level > previousLevel)
    shown.unshift(`- Level up: ${previousLevel} → ${character.level}.`);
  return [
    `<fitness_facts locked="true">`,
    "Committed by the fitness ledger before this turn. State these results as fact and never change the numbers;",
    "the real-world activity behind them is the Inquisitor's training and preparation. Mention them lightly and",
    "in character, never as obligation, guilt or a missed-day penalty.",
    characterLine(character, playerCard),
    shown.length ? "Since the last turn:" : "Nothing new from the ledger since the last turn.",
    ...shown,
    ...campaign,
    "</fitness_facts>",
  ].join("\n");
}

/**
 * The fitness facts for one turn, committed on the first generation for `userMessageId` and
 * returned unchanged for every later generation that answers the same message.
 */
export async function prepareFitnessTurnFacts(
  db: DB,
  chatId: string,
  userMessageId: string | null,
): Promise<string | null> {
  const loaded = await loadChat(db, chatId);
  if (!loaded) return null;
  const state = readFitnessState(loaded.meta);
  if (!state.enabled) return null;
  if (userMessageId && state.turns[userMessageId]) return state.turns[userMessageId]!.facts;

  let sync: FitnessSyncResult | null;
  let entries: FitnessJournalEntry[];
  try {
    sync = await syncFitnessProjection(db, chatId);
    entries = userMessageId ? await fitnessLedger.journalAfter(state.journalCursor) : [];
  } catch {
    return null;
  }
  if (!sync) return null;
  const reloaded = await loadChat(db, chatId);
  const campaign = campaignFactLines(reloaded?.meta ?? loaded.meta);
  const facts = composeFitnessFacts(
    sync.character,
    sync.playerCard,
    entries,
    state.character?.level ?? null,
    campaign.lines,
  );
  if (!userMessageId) return facts;

  const toSeq = entries.reduce((max, entry) => Math.max(max, entry.seq), state.journalCursor);
  let locked = facts;
  await createChatsStorage(db).patchMetadata(chatId, (current) => {
    const fresh = readFitnessState(current);
    const existing = fresh.turns[userMessageId];
    if (existing) {
      // Another generation for the same message committed first; its facts stand.
      locked = existing.facts;
      return {};
    }
    const turns = {
      ...fresh.turns,
      [userMessageId]: { facts, at: new Date().toISOString(), fromSeq: fresh.journalCursor, toSeq },
    };
    const keys = Object.keys(turns);
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_LOCKED_TURNS))) delete turns[key];
    return {
      fitness: { ...fresh, turns, journalCursor: Math.max(fresh.journalCursor, toSeq) },
      // The war-table and workshop results this turn reported are now locked into it.
      ...campaignAfterLock(current, campaign.pendingIds),
    };
  });
  return locked;
}

/** The user message a generation answers: the new one, or the one before the reply being retold. */
export function answeredUserMessageId(
  messages: Array<{ id: string; role: string }>,
  input: { regenerateMessageId?: string | null; continueMessageId?: string | null },
  currentTurnUserMessageId: string | null,
): string | null {
  const target = input.regenerateMessageId ?? input.continueMessageId ?? null;
  if (!target) return currentTurnUserMessageId;
  const index = messages.findIndex((message) => message.id === target);
  for (let i = index - 1; i >= 0; i -= 1) if (messages[i]!.role === "user") return messages[i]!.id;
  return null;
}

/**
 * The Fade-touched second chance: the one sanctioned way to change a locked result. It spends one
 * recovery-earned reroll in the ledger and rethrows the sighted dice pool the latest turn was
 * dealt, so the regenerate that follows faces new dice. Fitness facts stay as committed: they are
 * real activity, not luck. One second chance per turn; a retry with the same key is a no-op.
 */
export async function takeSecondChance(db: DB, chatId: string, messageId: string, idempotencyKey: string) {
  const chats = createChatsStorage(db);
  const loaded = await loadChat(db, chatId);
  if (!loaded) throw new FitnessLedgerError(404, "Chat not found");
  const state = readFitnessState(loaded.meta);
  if (!state.enabled) throw new FitnessLedgerError(409, "The fitness module is off for this game");
  const previous = state.secondChances[messageId];
  if (previous && previous.idempotencyKey !== idempotencyKey)
    throw new FitnessLedgerError(409, "This turn already took its second chance");

  const messages = await chats.listMessages(chatId);
  const latestAssistant = [...messages].reverse().find((message) => message.role === "assistant");
  if (latestAssistant?.id !== messageId)
    throw new FitnessLedgerError(409, "Only the latest turn can take a second chance");
  const pools = createGameDicePoolsStorage(db);
  const row = await pools.getEarliestForMessage(chatId, messageId);
  // Refusing here prevents spending a second chance on a turn whose retelling could not change.
  if (!row) throw new FitnessLedgerError(409, "This turn was dealt no dice to throw again");

  const spent = (await fitnessLedger.spend({
    idempotencyKey,
    resource: "reroll",
    amount: 1,
    purpose: "Fade-touched second chance: the last turn's dice are thrown again",
    chatId,
    detail: `message ${messageId}`,
  })) as { spend?: { id?: string }; replayed?: boolean };

  if (!previous) {
    const turn = (parseGameDicePool(row.pool) as { turn?: number } | null)?.turn ?? 0;
    await pools.save({
      chatId,
      messageId,
      swipeIndex: row.swipeIndex,
      pool: serializeGameDicePool(createGameDicePool((sides) => rollDieSecurely(sides), turn)),
      consumed: "[]",
    });
    await chats.patchMetadata(chatId, (current) => {
      const fresh = readFitnessState(current);
      return {
        fitness: {
          ...fresh,
          secondChances: {
            ...fresh.secondChances,
            [messageId]: { idempotencyKey, spendId: spent.spend?.id ?? null, at: new Date().toISOString() },
          },
        },
      };
    });
  }
  await syncFitnessProjection(db, chatId).catch(() => null);
  return { messageId, replayed: Boolean(previous) };
}

/** Accept the ledger as it now stands after a ledger restore: continue from its journal. */
export async function acceptRestoredLedger(db: DB, chatId: string) {
  const ledgerSeq = (await fitnessLedger.journalRecent(1))[0]?.seq ?? 0;
  await createChatsStorage(db).patchMetadata(chatId, (current) => ({
    fitness: { ...readFitnessState(current), journalCursor: ledgerSeq, reconciliation: null },
  }));
  return syncFitnessProjection(db, chatId);
}
