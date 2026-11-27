// Fitness module routes (Lore fitness RPG). The fitness ledger is a separate service that owns
// activity and rewards; these routes let the Game Mode panel read it, turn the module on for a
// chat, log a manual check-in and make committed actions (war-table projects, workshop recipes,
// second chances, campaign progress) without going through a narrated turn.
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { createChatsStorage } from "../services/storage/chats.storage.js";
import { FitnessLedgerError, fitnessLedger } from "../services/fitness/fitness-ledger-client.js";
import {
  readFitnessState,
  setFitnessEnabled,
  syncFitnessProjection,
  takeSecondChance,
  acceptRestoredLedger,
} from "../services/fitness/fitness.service.js";
import { lastTeamTurn, teamDshDir } from "../services/team-turn/index.js";
import {
  craftRecipe,
  orderWarTableProject,
  readCampaignPack,
  readCampaignState,
  updateCampaignProgress,
} from "../services/fitness/fitness-campaign.service.js";
import {
  SETUP_RACES,
  SetupError,
  readSetupOptions,
  runSetup,
  savePlayerFile,
  setupContentDir,
  setupDataDir,
} from "../services/fitness/fitness-setup.service.js";
import { requirePrivilegedAccess } from "../middleware/privileged-gate.js";
import { join } from "node:path";

const CATEGORIES = ["moved", "strength", "mobility", "meal", "hydration", "rest"] as const;

const enableSchema = z.object({ enabled: z.boolean() }).strict();
const acknowledgeSchema = z.object({ grantIds: z.array(z.string().min(1).max(200)).max(500) }).strict();
const logSchema = z
  .object({
    entryId: z.string().min(8).max(100),
    category: z.enum(CATEGORIES),
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    note: z.string().max(500).optional(),
  })
  .strict();
const spendSchema = z
  .object({
    chatId: z.string().min(1).max(200),
    idempotencyKey: z.string().min(8).max(200),
    resource: z.enum(["supplies", "training", "reroll"]),
    amount: z.number().int().min(1).max(100),
    purpose: z.string().min(1).max(200),
    detail: z.string().max(1000).optional(),
  })
  .strict();

const campaignActionSchema = z
  .object({ id: z.string().min(1).max(120), idempotencyKey: z.string().min(8).max(200) })
  .strict();
const campaignProgressSchema = z
  .object({
    act: z.number().int().min(1).max(20).optional(),
    mission: z
      .object({ id: z.string().min(1).max(120), done: z.boolean() })
      .strict()
      .optional(),
  })
  .strict();

const secondChanceSchema = z
  .object({ messageId: z.string().min(1).max(200), idempotencyKey: z.string().min(8).max(200) })
  .strict();

const idList = z.array(z.string().min(1).max(60)).max(20);
const playerSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    description: z.string().max(4000).optional(),
    pronouns: z.string().max(40).optional(),
    race: z.enum(SETUP_RACES).optional(),
    class: z.string().min(1).max(60).optional(),
    abilities: z.record(z.string().min(1).max(60), z.number().int().min(-3).max(6)).optional(),
    skills: idList.optional(),
    saves: idList.optional(),
    carry: idList.optional(),
    gameName: z.string().max(200).optional(),
    connection: z.string().max(200).nullable().optional(),
    fitness: z.boolean().optional(),
  })
  .strict();
const chatIdSchema = z.string().min(1).max(200);
// A player file to save to, by name inside the players folder (the file the form was loaded from).
const playerFileSchema = z
  .string()
  .regex(/^[\w.-]+\.json$/)
  .max(100)
  .optional();
const setupSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("update-content") }).strict(),
  z.object({ action: z.literal("new-game"), player: playerSchema, file: playerFileSchema }).strict(),
  z
    .object({ action: z.literal("set-player"), chatId: chatIdSchema, player: playerSchema, file: playerFileSchema })
    .strict(),
  z.object({ action: z.literal("set-race"), chatId: chatIdSchema, race: z.enum(SETUP_RACES) }).strict(),
  z.object({ action: z.literal("refresh-campaign"), chatId: chatIdSchema }).strict(),
  z.object({ action: z.literal("backup-ledger") }).strict(),
]);

const MANUAL_KIND: Record<(typeof CATEGORIES)[number], string> = {
  moved: "walk",
  strength: "strength",
  mobility: "mobility",
  meal: "meal-habit",
  hydration: "manual",
  rest: "recovery-day",
};

export async function fitnessRoutes(app: FastifyInstance) {
  const chats = createChatsStorage(app.db);

  // Ledger errors keep their meaning: 503 when it is down, its own 4xx for a refused request.
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof FitnessLedgerError) return reply.status(error.status).send({ error: error.message });
    if (error instanceof SetupError) return reply.status(error.status).send({ error: error.message });
    if (error instanceof z.ZodError)
      return reply.status(400).send({ error: error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
    throw error;
  });

  async function chatView(chatId: string) {
    const chat = await chats.getById(chatId);
    if (!chat) return null;
    const meta = typeof chat.metadata === "string" ? JSON.parse(chat.metadata || "{}") : (chat.metadata ?? {});
    const state = readFitnessState(meta);
    let ledger: Record<string, unknown> = { reachable: false };
    try {
      const [summary, projection, journal] = await Promise.all([
        fitnessLedger.summary(),
        fitnessLedger.projection(chatId),
        fitnessLedger.journalRecent(25),
      ]);
      ledger = { reachable: true, summary, unappliedGrants: projection.unappliedGrants, journal };
    } catch (error) {
      ledger = { reachable: false, error: (error as Error).message };
    }
    return {
      enabled: state.enabled,
      character: state.character,
      playerCard: state.playerCard,
      lastSyncAt: state.lastSyncAt,
      lastSyncError: state.lastSyncError,
      lockedTurns: Object.keys(state.turns).length,
      lockedUserMessageIds: Object.keys(state.turns),
      secondChanceMessageIds: Object.keys(state.secondChances),
      reconciliation: state.reconciliation,
      ledger,
      // The campaign pack's choices and what this game did with them (war table, workshop, acts).
      campaign: (() => {
        const pack = readCampaignPack(meta);
        if (!pack) return null;
        const progress = readCampaignState(meta);
        return {
          pack,
          state: {
            act: progress.act,
            missionsDone: progress.missionsDone,
            projectsDone: Object.keys(progress.projects),
            pending: progress.pending.length,
          },
        };
      })(),
      // The optional DSH agent team for this game (off by default; see the team-turn service).
      team: (() => {
        const dir = teamDshDir();
        return {
          enabled: meta.teamTurn === true,
          review: meta.teamTurnReview !== false,
          engine: dir !== null,
          last: dir ? lastTeamTurn(dir, chatId) : null,
        };
      })(),
    };
  }

  app.get<{ Params: { chatId: string } }>("/chats/:chatId", async (req, reply) => {
    const view = await chatView(req.params.chatId);
    return view ?? reply.status(404).send({ error: "Chat not found" });
  });

  app.post<{ Params: { chatId: string } }>("/chats/:chatId/enable", async (req, reply) => {
    const { enabled } = enableSchema.parse(req.body);
    if (!(await chats.getById(req.params.chatId))) return reply.status(404).send({ error: "Chat not found" });
    await setFitnessEnabled(app.db, req.params.chatId, enabled);
    return chatView(req.params.chatId);
  });

  // Turn the DSH agent team on or off for this game. Mechanics are unaffected either way.
  app.post<{ Params: { chatId: string } }>("/chats/:chatId/team", async (req, reply) => {
    const { enabled } = enableSchema.parse(req.body);
    if (!(await chats.getById(req.params.chatId))) return reply.status(404).send({ error: "Chat not found" });
    await chats.patchMetadata(req.params.chatId, { teamTurn: enabled });
    return chatView(req.params.chatId);
  });

  app.post<{ Params: { chatId: string } }>("/chats/:chatId/sync", async (req, reply) => {
    const synced = await syncFitnessProjection(app.db, req.params.chatId);
    if (!synced) return reply.status(404).send({ error: "Chat not found" });
    return { ...(await chatView(req.params.chatId)), rollsResolved: synced.rollsResolved };
  });

  app.post<{ Params: { chatId: string } }>("/chats/:chatId/acknowledge", async (req) => {
    const { grantIds } = acknowledgeSchema.parse(req.body);
    return fitnessLedger.acknowledge(req.params.chatId, grantIds, "seen in the Game Mode fitness panel");
  });

  app.post<{ Params: { chatId: string } }>("/chats/:chatId/second-chance", async (req) => {
    const { messageId, idempotencyKey } = secondChanceSchema.parse(req.body);
    return takeSecondChance(app.db, req.params.chatId, messageId, idempotencyKey);
  });

  app.post<{ Params: { chatId: string } }>("/chats/:chatId/war-table", async (req) => {
    const { id, idempotencyKey } = campaignActionSchema.parse(req.body);
    const ordered = await orderWarTableProject(app.db, req.params.chatId, id, idempotencyKey);
    return { ...ordered, view: await chatView(req.params.chatId) };
  });

  app.post<{ Params: { chatId: string } }>("/chats/:chatId/craft", async (req) => {
    const { id, idempotencyKey } = campaignActionSchema.parse(req.body);
    const crafted = await craftRecipe(app.db, req.params.chatId, id, idempotencyKey);
    return { ...crafted, view: await chatView(req.params.chatId) };
  });

  app.post<{ Params: { chatId: string } }>("/chats/:chatId/campaign", async (req) => {
    await updateCampaignProgress(app.db, req.params.chatId, campaignProgressSchema.parse(req.body));
    return chatView(req.params.chatId);
  });

  app.post<{ Params: { chatId: string } }>("/chats/:chatId/accept-restored-ledger", async (req, reply) => {
    const synced = await acceptRestoredLedger(app.db, req.params.chatId);
    if (!synced) return reply.status(404).send({ error: "Chat not found" });
    return chatView(req.params.chatId);
  });

  app.post("/log", async (req) => {
    const input = logSchema.parse(req.body);
    const record: Record<string, unknown> = {
      source: "manual",
      sourceRecordId: `marinara-${input.entryId}`,
      kind: MANUAL_KIND[input.category],
      category: input.category,
      start: input.date ?? new Date().toISOString(),
      ...(input.note ? { note: input.note } : {}),
      ...(input.category === "hydration" ? { quantities: { goalMet: true } } : {}),
    };
    const { results } = await fitnessLedger.logActivities([record]);
    return results[0];
  });

  app.post("/spend", async (req) => {
    const input = spendSchema.parse(req.body);
    const spent = await fitnessLedger.spend(input);
    await syncFitnessProjection(app.db, input.chatId).catch(() => null);
    return spent;
  });
  // Setup: the campaign checkout's commands (install a game, change its character or race, refresh
  // the campaign, update and rebuild the content, back up the journal) as fixed actions. They
  // rewrite games and run programs on this machine, so they take Marinara's privileged-access check.
  const SETUP_GATE = { trustedNetwork: true, feature: "Fitness setup" };

  app.get<{ Querystring: { chatId?: string } }>("/setup", async (req, reply) => {
    if (!requirePrivilegedAccess(req, reply, SETUP_GATE)) return;
    // The open game's player as its card has it, so the form starts from this game's character.
    let current: { name: string; class?: string; race?: string; pronouns?: string } | null = null;
    const chat = req.query.chatId ? await chats.getById(req.query.chatId) : null;
    if (chat) {
      const meta = typeof chat.metadata === "string" ? JSON.parse(chat.metadata || "{}") : (chat.metadata ?? {});
      const name = readFitnessState(meta).playerCard;
      const cards: any[] = Array.isArray(meta.gameCharacterCards) ? meta.gameCharacterCards : [];
      const fields = cards.find((card) => card?.name === name)?.rulesetSheet?.build?.fields ?? {};
      if (name) {
        current = {
          name,
          class: typeof fields.class === "string" ? fields.class : undefined,
          race: typeof fields.race === "string" ? fields.race : undefined,
          pronouns: typeof fields.pronouns === "string" ? fields.pronouns : undefined,
        };
      }
    }
    return { ...readSetupOptions(), current };
  });

  app.post("/setup/run", async (req, reply) => {
    if (!requirePrivilegedAccess(req, reply, SETUP_GATE)) return;
    const input = setupSchema.parse(req.body);
    const contentDir = setupContentDir();
    if (!contentDir)
      throw new SetupError(409, "The lore-fitness-rpg checkout was not found; set MARINARA_FITNESS_CONTENT_DIR.");
    const node = process.execPath;
    const install = join("content", "install.mjs");
    // The installer works through this server's HTTP API, from loopback like a local user.
    const base = `${req.protocol}://127.0.0.1:${req.socket.localPort}`;
    const step = (args: string[], file = node, cwd = contentDir) => ({ file, args, cwd });
    switch (input.action) {
      case "update-content":
        return runSetup("update the campaign content", [
          step(["pull", "--ff-only"], "git"),
          step([join("content", "build.mjs")]),
        ]);
      case "new-game": {
        const file = savePlayerFile(input.player, input.file);
        return runSetup(`install a game for ${input.player.name}`, [step([install, "--base", base, "--player", file])]);
      }
      case "set-player": {
        const file = savePlayerFile(input.player, input.file);
        return runSetup(`move the game to ${input.player.name}`, [
          step([install, "--base", base, "--chat", input.chatId, "--set-player", "--player", file]),
        ]);
      }
      case "set-race":
        return runSetup(`change race to ${input.race}`, [
          step([install, "--base", base, "--chat", input.chatId, "--set-race", input.race]),
        ]);
      case "refresh-campaign":
        return runSetup("refresh the campaign", [
          step([install, "--base", base, "--chat", input.chatId, "--refresh-campaign"]),
        ]);
      case "backup-ledger": {
        const dataDir = setupDataDir();
        if (!dataDir) throw new SetupError(409, "No fitness data folder is configured; set MARINARA_FITNESS_DATA_DIR.");
        return runSetup("back up the journal", [
          step([join("src", "cli.ts"), "backup", "--data", dataDir], node, join(contentDir, "service")),
        ]);
      }
    }
  });
}
