// ──────────────────────────────────────────────
// Fitness module (Lore fitness RPG): the campaign side of the Training panel
//
// The campaign pack's installer stores what can be chosen (war-table projects, workshop recipes,
// companions, acts and missions) on the game chat as metadata `fitnessCampaign`. What the player
// did with it lives under `fitnessCampaignState`, which nothing else writes:
//
// - War-table projects and workshop recipes are committed actions: the ledger spend comes first,
//   then the result is saved here (and, for a recipe, the item goes into Game Mode's own
//   inventory). Nothing is decided by a narrated turn.
// - Each committed action leaves a line in `pending`. The next turn's locked fitness facts carry
//   those lines once (the project's report, what the workshop made), so the Game Master narrates
//   committed results and a retelling of that turn reads the same lines.
// - The current act and the missions marked done are story state the player keeps; every turn's
//   facts state them.
// ──────────────────────────────────────────────

import { applyGameInventoryOps, normalizeGameInventoryStacks, type GameInventoryOp } from "@marinara-engine/shared";
import type { DB } from "../../db/connection.js";
import { logger } from "../../lib/logger.js";
import { createChatsStorage } from "../storage/chats.storage.js";
import { commitGameInventoryChange, loadGameInventoryItemBook, readMetadata } from "../game/game-inventory.service.js";
import { FitnessLedgerError, fitnessLedger } from "./fitness-ledger-client.js";
import { readFitnessState, syncFitnessProjection } from "./fitness.service.js";

type Cost = { resource: "supplies" | "training"; amount: number };

export interface CampaignProject {
  id: string;
  name: string;
  advisor: string;
  /** The act it opens in; null for any act. */
  act: number | null;
  cost: Cost;
  order: string;
  report: string;
  unlocks: string;
}

export interface CampaignRecipe {
  id: string;
  name: string;
  /** The ruleset item made, as `catalog/id`. */
  item: string;
  itemName: string;
  count: number;
  cost: Cost;
  materials: Array<{ item: string; itemName: string; count: number }>;
  workshop: string;
}

export interface CampaignPack {
  id: string;
  version: number;
  season: { name: string; premise: string; acts: Array<{ act: number; name: string; summary: string }> };
  projects: CampaignProject[];
  recipes: CampaignRecipe[];
  companions: Array<{
    id: string;
    name: string;
    /** The name of the companion's game card, where it differs from `name` ("Cassandra"). */
    cardName?: string;
    summary: string;
    role: string;
    training: string;
  }>;
  missions: Array<{
    id: string;
    name: string;
    act: number | null;
    kind: string;
    companions: string[];
    requires: string[];
    premise: string;
  }>;
  progression?: CampaignProgression;
}

/** Talents the level from the fitness journal unlocks, from the campaign pack's ruleset catalog. */
export interface CampaignProgression {
  /** The ruleset catalog the talents come from; rows are marked `<catalog>/<id>` as if picked. */
  catalog: string;
  /** The sheet field holding the class the talents are filtered by. */
  classField: string;
  talents: Array<{
    id: string;
    name: string;
    classes: string[];
    level: number;
    list: string;
    values: Record<string, unknown>;
  }>;
}

export interface CampaignPending {
  id: string;
  line: string;
  at: string;
}

export interface FitnessCampaignState {
  act: number;
  missionsDone: string[];
  projects: Record<string, { idempotencyKey: string; spendId: string | null; at: string }>;
  crafted: Record<string, { recipeId: string; spendId: string | null; at: string }>;
  /** Committed results the next locked turn reports once. */
  pending: CampaignPending[];
  /** Talents already put on the player's sheet, so each is granted (and announced) once. */
  talentsGranted: string[];
}

const MAX_PENDING = 20;
const MAX_CRAFTED = 200;

export function readCampaignPack(meta: Record<string, unknown>): CampaignPack | null {
  const pack = meta.fitnessCampaign as CampaignPack | undefined;
  return pack && typeof pack === "object" && Array.isArray(pack.projects) ? pack : null;
}

export function readCampaignState(meta: Record<string, unknown>): FitnessCampaignState {
  const raw = (meta.fitnessCampaignState ?? {}) as Partial<FitnessCampaignState>;
  return {
    act: Number.isInteger(raw.act) && Number(raw.act) >= 1 ? Number(raw.act) : 1,
    missionsDone: Array.isArray(raw.missionsDone) ? raw.missionsDone.filter((id) => typeof id === "string") : [],
    projects: raw.projects && typeof raw.projects === "object" ? raw.projects : {},
    crafted: raw.crafted && typeof raw.crafted === "object" ? raw.crafted : {},
    pending: Array.isArray(raw.pending) ? raw.pending : [],
    talentsGranted: Array.isArray(raw.talentsGranted)
      ? raw.talentsGranted.filter((id): id is string => typeof id === "string")
      : [],
  };
}

/** Whether a project can be ordered in the current act. */
export function projectOpen(project: CampaignProject, state: FitnessCampaignState) {
  return project.act === null || project.act <= state.act;
}

/** The campaign lines for one turn's facts: story state every turn, and the pending results once. */
export function campaignFactLines(meta: Record<string, unknown>): { lines: string[]; pendingIds: string[] } {
  const pack = readCampaignPack(meta);
  if (!pack) return { lines: [], pendingIds: [] };
  const state = readCampaignState(meta);
  const act = pack.season.acts.find((entry) => entry.act === state.act);
  const names = (ids: string[], list: Array<{ id: string; name: string }>) =>
    ids.map((id) => list.find((entry) => entry.id === id)?.name ?? id);
  const done = names(state.missionsDone, pack.missions);
  const projects = names(Object.keys(state.projects), pack.projects);
  const lines = [
    `Campaign: act ${state.act} of ${pack.season.acts.length}${act ? `, ${act.name}` : ""}.` +
      ` Missions done: ${done.length ? done.join(", ") : "none yet"}.` +
      ` War-table projects done: ${projects.length ? projects.join(", ") : "none yet"}.`,
  ];
  if (state.pending.length) {
    lines.push("From the war table and the workshop since the last turn (committed; narrate as fact):");
    lines.push(...state.pending.map((entry) => entry.line));
  }
  return { lines, pendingIds: state.pending.map((entry) => entry.id) };
}

/** The state with the pending lines a turn just locked removed. */
export function campaignAfterLock(meta: Record<string, unknown>, pendingIds: string[]): Record<string, unknown> {
  if (!pendingIds.length || !meta.fitnessCampaignState) return {};
  const state = readCampaignState(meta);
  const taken = new Set(pendingIds);
  return { fitnessCampaignState: { ...state, pending: state.pending.filter((entry) => !taken.has(entry.id)) } };
}

async function loadCampaign(db: DB, chatId: string) {
  const chat = await createChatsStorage(db).getById(chatId);
  if (!chat) throw new FitnessLedgerError(404, "Chat not found");
  const meta = readMetadata(typeof chat.metadata === "string" ? JSON.parse(chat.metadata || "{}") : chat.metadata);
  if (!readFitnessState(meta).enabled) throw new FitnessLedgerError(409, "The fitness module is off for this game");
  const pack = readCampaignPack(meta);
  if (!pack) throw new FitnessLedgerError(409, "This game has no campaign pack installed");
  return { meta, pack, state: readCampaignState(meta) };
}

const pendingWith = (state: FitnessCampaignState, entry: CampaignPending) =>
  [...state.pending.filter((p) => p.id !== entry.id), entry].slice(-MAX_PENDING);

/**
 * The talents a sheet gains at this level: each class talent of the pack's progression whose level is
 * reached and that was never granted to this owner before. The rows are written as the sheet's
 * catalog picker writes them (`_catalog` marks the entry), so a ruleset fight reads what each does
 * from the catalog's own mechanics. The player's (owner null) are announced once in the next turn's
 * locked facts; a companion's are granted quietly, recorded as `<name>/<talent>`. Returns null when
 * nothing is new.
 */
export function talentsUnlocked(
  meta: Record<string, unknown>,
  build: Record<string, unknown>,
  level: number,
  state: FitnessCampaignState,
  owner: string | null = null,
): { lists: Record<string, unknown>; state: FitnessCampaignState } | null {
  const progression = readCampaignPack(meta)?.progression;
  if (!progression?.talents?.length) return null;
  const fields = (build.fields ?? {}) as Record<string, unknown>;
  const klass = String(fields[progression.classField] ?? "")
    .trim()
    .toLowerCase();
  if (!klass) return null;
  const key = (id: string) => (owner ? `${owner}/${id}` : id);
  const granted = new Set(state.talentsGranted);
  const lists = { ...((build.lists ?? {}) as Record<string, unknown>) };
  const held = (list: string) => (Array.isArray(lists[list]) ? (lists[list] as Array<Record<string, unknown>>) : []);
  const fresh = progression.talents.filter(
    (talent) => talent.classes.includes(klass) && talent.level <= level && !granted.has(key(talent.id)),
  );
  if (!fresh.length) return null;
  const at = new Date().toISOString();
  let pending = state.pending;
  for (const talent of fresh) {
    const mark = `${progression.catalog}/${talent.id}`;
    // A row the player already picked by hand counts as granted.
    if (!held(talent.list).some((row) => row._catalog === mark)) {
      lists[talent.list] = [...held(talent.list), { ...talent.values, _catalog: mark }];
    }
    if (owner) continue;
    const notes = typeof talent.values.notes === "string" ? ` ${talent.values.notes}` : "";
    pending = pendingWith(
      { ...state, pending },
      { id: `talent:${talent.id}`, at, line: `- New talent at level ${talent.level}: ${talent.name}.${notes}` },
    );
  }
  return {
    lists,
    state: { ...state, pending, talentsGranted: [...state.talentsGranted, ...fresh.map((talent) => key(talent.id))] },
  };
}

/** The names of the pack's companions, lowercased, whose cards follow the Inquisitor's level. */
export function campaignCompanionNames(meta: Record<string, unknown>): Set<string> {
  return new Set((readCampaignPack(meta)?.companions ?? []).map((c) => (c.cardName ?? c.name).trim().toLowerCase()));
}

/** Order a war-table project: spend its cost in the ledger, then record it and its report. */
export async function orderWarTableProject(db: DB, chatId: string, projectId: string, idempotencyKey: string) {
  const { pack, state } = await loadCampaign(db, chatId);
  const project = pack.projects.find((entry) => entry.id === projectId);
  if (!project) throw new FitnessLedgerError(404, `No war-table project "${projectId}"`);
  const previous = state.projects[projectId];
  if (previous && previous.idempotencyKey !== idempotencyKey)
    throw new FitnessLedgerError(409, `${project.name} is already done`);
  if (!previous && !projectOpen(project, state))
    throw new FitnessLedgerError(409, `${project.name} opens in act ${project.act}`);

  const spent = (await fitnessLedger.spend({
    idempotencyKey,
    resource: project.cost.resource,
    amount: project.cost.amount,
    purpose: `War table: ${project.name}`,
    chatId,
    detail: `project ${project.id}`,
  })) as { spend?: { id?: string } };

  if (!previous) {
    const at = new Date().toISOString();
    await createChatsStorage(db).patchMetadata(chatId, (current) => {
      const fresh = readCampaignState(current);
      if (fresh.projects[projectId]) return {};
      return {
        fitnessCampaignState: {
          ...fresh,
          projects: { ...fresh.projects, [projectId]: { idempotencyKey, spendId: spent.spend?.id ?? null, at } },
          pending: pendingWith(fresh, {
            id: `project:${projectId}`,
            at,
            line: `- War-table report from ${project.advisor} (${project.name}): ${project.report} Opens: ${project.unlocks}`,
          }),
        },
      };
    });
  }
  await syncFitnessProjection(db, chatId).catch(() => null);
  return { projectId, replayed: Boolean(previous) };
}

/** Make a workshop recipe: check the materials, spend supplies in the ledger, then take the
 *  materials and add the item in Game Mode's inventory in one write with the record. */
export async function craftRecipe(db: DB, chatId: string, recipeId: string, idempotencyKey: string) {
  const { meta, pack, state } = await loadCampaign(db, chatId);
  const recipe = pack.recipes.find((entry) => entry.id === recipeId);
  if (!recipe) throw new FitnessLedgerError(404, `No workshop recipe "${recipeId}"`);
  if (state.crafted[idempotencyKey])
    return { recipeId, replayed: true, results: [], inventory: normalizeGameInventoryStacks(meta.gameInventory) };

  const rules = await loadGameInventoryItemBook(db, { chatId }, "player");
  if (!rules?.offers(recipe.item)) throw new FitnessLedgerError(409, `This game's ruleset has no ${recipe.itemName}`);
  const ops: GameInventoryOp[] = [
    ...recipe.materials.map(
      (material) => ({ op: "take", name: material.itemName, count: material.count, as: "used" }) as GameInventoryOp,
    ),
    { op: "add", name: recipe.itemName, item: recipe.item, count: recipe.count, log: true } as GameInventoryOp,
  ];
  // Refusing before the spend keeps supplies from being taken for an item that cannot be made.
  const trial = applyGameInventoryOps(normalizeGameInventoryStacks(meta.gameInventory), ops, undefined, rules);
  const missing = recipe.materials.filter((_, index) => !trial.results[index]?.ok);
  if (missing.length)
    throw new FitnessLedgerError(
      409,
      `Needs ${missing.map((material) => `${material.count} ${material.itemName}`).join(" and ")} in the Inquisitor's pack`,
    );

  const spent = (await fitnessLedger.spend({
    idempotencyKey,
    resource: recipe.cost.resource,
    amount: recipe.cost.amount,
    purpose: `Workshop: ${recipe.name}`,
    chatId,
    detail: `recipe ${recipe.id}`,
  })) as { spend?: { id?: string } };

  const at = new Date().toISOString();
  const committed = await commitGameInventoryChange(db, chatId, (stacks, metadata) => {
    const fresh = readCampaignState(metadata);
    if (fresh.crafted[idempotencyKey])
      return { stacks, journal: [], value: { replayed: true, results: [] as unknown[] } };
    const outcome = applyGameInventoryOps(stacks, ops, undefined, rules);
    const lost = recipe.materials.filter((_, index) => !outcome.results[index]?.ok);
    // The supplies are already spent; the item is still made, and the gap is logged.
    if (lost.length) logger.warn("[fitness] Workshop %s for chat %s ran without %j", recipe.id, chatId, lost);
    const crafted = Object.entries({
      ...fresh.crafted,
      [idempotencyKey]: { recipeId: recipe.id, spendId: spent.spend?.id ?? null, at },
    }).slice(-MAX_CRAFTED);
    return {
      stacks: outcome.stacks,
      journal: outcome.journal,
      metadata: {
        fitnessCampaignState: {
          ...fresh,
          crafted: Object.fromEntries(crafted),
          pending: pendingWith(fresh, {
            id: `craft:${idempotencyKey}`,
            at,
            line: `- Made at Skyhold: ${recipe.count} × ${recipe.itemName} (${recipe.name}), now in the Inquisitor's pack. ${recipe.workshop}`,
          }),
        },
      },
      value: { replayed: false, results: outcome.results as unknown[] },
    };
  });
  if (!committed) throw new FitnessLedgerError(404, "Chat not found");
  await syncFitnessProjection(db, chatId).catch(() => null);
  return {
    recipeId,
    ...committed.value,
    inventory: committed.stacks,
    ...(committed.playerStats ? { playerStats: committed.playerStats } : {}),
  };
}

/** Set the current act or mark a mission done or not done. */
export async function updateCampaignProgress(
  db: DB,
  chatId: string,
  input: { act?: number; mission?: { id: string; done: boolean } },
) {
  const { pack } = await loadCampaign(db, chatId);
  if (input.act !== undefined && !pack.season.acts.some((entry) => entry.act === input.act))
    throw new FitnessLedgerError(400, `No act ${input.act}`);
  if (input.mission && !pack.missions.some((entry) => entry.id === input.mission!.id))
    throw new FitnessLedgerError(404, `No mission "${input.mission.id}"`);
  await createChatsStorage(db).patchMetadata(chatId, (current) => {
    const fresh = readCampaignState(current);
    const done = new Set(fresh.missionsDone);
    if (input.mission) {
      if (input.mission.done) done.add(input.mission.id);
      else done.delete(input.mission.id);
    }
    return { fitnessCampaignState: { ...fresh, act: input.act ?? fresh.act, missionsDone: [...done] } };
  });
}
