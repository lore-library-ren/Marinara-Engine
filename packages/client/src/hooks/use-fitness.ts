// ──────────────────────────────────────────────
// Hook: Game Mode fitness module (Lore fitness RPG)
// ──────────────────────────────────────────────
// The fitness ledger owns activity and rewards; the server's /fitness routes read
// it for one chat and make committed spends and manual check-ins.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api-client";

export type FitnessCategory = "moved" | "strength" | "mobility" | "meal" | "hydration" | "rest";
export type FitnessResource = "supplies" | "training" | "reroll";

export interface FitnessCharacter {
  xp: number;
  level: number;
  nextLevelXp: number | null;
  resources: { supplies: number; training: number };
  rerolls: number;
}

export interface FitnessGrant {
  id: string;
  explanation: string;
  createdAt: string;
}

export interface FitnessDayCategory {
  category: FitnessCategory;
  earned: boolean;
  detail: string;
}

export interface FitnessChatView {
  enabled: boolean;
  character: FitnessCharacter | null;
  playerCard: string | null;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  lockedTurns: number;
  reconciliation: { status: "ledger-behind"; ledgerSeq: number; gameSeq: number; detectedAt: string } | null;
  ledger: {
    reachable: boolean;
    error?: string;
    summary?: { today: string; day: { categories: FitnessDayCategory[] } };
    unappliedGrants?: FitnessGrant[];
    journal?: Array<{ seq: number; localDate: string | null; kind: string; message: string }>;
  };
  /** The campaign pack's choices and this game's progress; null when no pack is installed. */
  campaign?: FitnessCampaignView | null;
  /** The optional DSH agent team for this game. */
  team?: {
    enabled: boolean;
    review: boolean;
    /** A team engine folder is configured on the server. */
    engine: boolean;
    last: { at: string; ok: boolean; ms: number | null; unresolved: boolean; error: string | null } | null;
  };
}

export interface FitnessCampaignCost {
  resource: "supplies" | "training";
  amount: number;
}

export interface FitnessCampaignView {
  pack: {
    season: { name: string; premise: string; acts: Array<{ act: number; name: string; summary: string }> };
    projects: Array<{
      id: string;
      name: string;
      advisor: string;
      act: number | null;
      cost: FitnessCampaignCost;
      order: string;
      report: string;
      unlocks: string;
    }>;
    recipes: Array<{
      id: string;
      name: string;
      item: string;
      itemName: string;
      count: number;
      cost: FitnessCampaignCost;
      materials: Array<{ item: string; itemName: string; count: number }>;
      workshop: string;
    }>;
    companions: Array<{ id: string; name: string; summary: string; role: string; training: string }>;
    missions: Array<{
      id: string;
      name: string;
      act: number | null;
      kind: string;
      companions: string[];
      requires: string[];
      premise: string;
    }>;
  };
  state: { act: number; missionsDone: string[]; projectsDone: string[]; pending: number };
}

export const fitnessKeys = {
  chat: (chatId: string) => ["fitness", "chat", chatId] as const,
};

export function useFitnessChat(chatId: string | null, enabled: boolean) {
  return useQuery<FitnessChatView>({
    queryKey: fitnessKeys.chat(chatId ?? ""),
    queryFn: () => api.get<FitnessChatView>(`/fitness/chats/${chatId}`),
    enabled: enabled && !!chatId,
    staleTime: 30_000,
  });
}

function useFitnessMutation<TInput>(chatId: string, run: (input: TInput) => Promise<unknown>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: () => qc.invalidateQueries({ queryKey: fitnessKeys.chat(chatId) }),
  });
}

export function useFitnessEnable(chatId: string) {
  return useFitnessMutation(chatId, (enabled: boolean) => api.post(`/fitness/chats/${chatId}/enable`, { enabled }));
}

export function useFitnessSync(chatId: string) {
  return useFitnessMutation(chatId, () => api.post(`/fitness/chats/${chatId}/sync`));
}

export function useFitnessAcknowledge(chatId: string) {
  return useFitnessMutation(chatId, (grantIds: string[]) =>
    api.post(`/fitness/chats/${chatId}/acknowledge`, { grantIds }),
  );
}

export function useFitnessLog(chatId: string) {
  return useFitnessMutation(chatId, (category: FitnessCategory) =>
    api.post<{ status: string; effects?: string[] }>("/fitness/log", { entryId: crypto.randomUUID(), category }),
  );
}

export interface FitnessSpendInput {
  resource: FitnessResource;
  amount: number;
  purpose: string;
}

export function useFitnessSpend(chatId: string) {
  return useFitnessMutation(chatId, (input: FitnessSpendInput) =>
    api.post("/fitness/spend", { chatId, idempotencyKey: crypto.randomUUID(), ...input }),
  );
}

/** Spend a recovery-earned second chance to rethrow the latest turn's dice. */
export function useFitnessSecondChance(chatId: string) {
  return useFitnessMutation(chatId, (messageId: string) =>
    api.post(`/fitness/chats/${chatId}/second-chance`, { messageId, idempotencyKey: crypto.randomUUID() }),
  );
}

/** After a ledger restore: continue this game from the ledger as it now stands. */
export function useFitnessAcceptRestoredLedger(chatId: string) {
  return useFitnessMutation(chatId, () => api.post(`/fitness/chats/${chatId}/accept-restored-ledger`));
}

/** Turn the DSH agent team on or off for this game. */
export function useFitnessTeam(chatId: string) {
  return useFitnessMutation(chatId, (enabled: boolean) => api.post(`/fitness/chats/${chatId}/team`, { enabled }));
}

/** Order a war-table project from the campaign pack. */
export function useFitnessWarTable(chatId: string) {
  return useFitnessMutation(chatId, (projectId: string) =>
    api.post(`/fitness/chats/${chatId}/war-table`, { id: projectId, idempotencyKey: crypto.randomUUID() }),
  );
}

/** Set the current act or mark a mission done. */
export function useFitnessCampaignProgress(chatId: string) {
  return useFitnessMutation(chatId, (input: { act?: number; mission?: { id: string; done: boolean } }) =>
    api.post(`/fitness/chats/${chatId}/campaign`, input),
  );
}

// ── Setup: the campaign checkout's commands as fixed actions (server: fitness-setup.service) ──

export interface FitnessSetupClass {
  id: string;
  name: string;
  abilities: Record<string, number>;
  skills: Record<string, string>;
  saves: Record<string, string>;
}

/** A player file: the character a game is built from (content/player.example.json). */
export interface FitnessPlayer {
  name: string;
  description?: string;
  pronouns?: string;
  race?: string;
  class?: string;
  abilities?: Record<string, number>;
  skills?: string[];
  saves?: string[];
  carry?: string[];
  gameName?: string;
  connection?: string | null;
  fitness?: boolean;
}

export interface FitnessSetupOptions {
  configured: boolean;
  contentDir: string | null;
  dataDir: string | null;
  built: boolean;
  classes: FitnessSetupClass[];
  races: string[];
  abilities: string[];
  skills: string[];
  saves: string[];
  items: string[];
  players: Array<{ file: string; player: Partial<FitnessPlayer> }>;
  running: string | null;
  /** The open game's player as its card has it. */
  current: { name: string; class?: string; race?: string; pronouns?: string } | null;
}

export type FitnessSetupAction =
  | { action: "update-content" }
  | { action: "new-game"; player: FitnessPlayer; file?: string }
  | { action: "set-player"; chatId: string; player: FitnessPlayer; file?: string }
  | { action: "set-race"; chatId: string; race: string }
  | { action: "refresh-campaign"; chatId: string }
  | { action: "backup-ledger" };

export interface FitnessSetupResult {
  ok: boolean;
  command: string;
  output: string;
  chatId: string | null;
}

export function useFitnessSetup(chatId: string, enabled: boolean) {
  return useQuery<FitnessSetupOptions>({
    queryKey: ["fitness", "setup", chatId],
    queryFn: () => api.get<FitnessSetupOptions>(`/fitness/setup?chatId=${encodeURIComponent(chatId)}`),
    enabled,
    retry: false,
  });
}

/** Runs one setup action. Games, cards and lorebooks may all change, so every query reloads. */
export function useFitnessSetupRun() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: FitnessSetupAction) => api.post<FitnessSetupResult>("/fitness/setup/run", input),
    onSettled: () => qc.invalidateQueries(),
  });
}
