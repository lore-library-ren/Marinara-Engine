// ──────────────────────────────────────────────
// Fitness module: client for the Lore fitness ledger service
//
// The ledger (a separate service, see the lore-fitness-rpg repository) owns
// activity, check-ins, XP, level, resources, rerolls and bonus-roll results.
// Marinara reads it and asks it to record dice results and spends; it never
// computes rewards itself. Calls time out quickly so an absent ledger never
// holds up a Game Mode turn.
// ──────────────────────────────────────────────

import { getFitnessLedgerUrl } from "../../config/runtime-config.js";

export interface FitnessCharacter {
  xp: number;
  level: number;
  nextLevelXp: number | null;
  resources: { supplies: number; training: number };
  rerolls: number;
  ruleVersion: number;
}

export interface FitnessGrant {
  id: string;
  kind: "check-in" | "bonus" | "reversal";
  checkInId: string | null;
  ruleVersion: number;
  xp: number;
  resource: string | null;
  amount: number;
  reversesGrantId: string | null;
  explanation: string;
  createdAt: string;
}

export interface FitnessBonusRoll {
  id: string;
  checkInId: string;
  notation: string;
  status: "pending" | "resolved" | "cancelled";
  result: number | null;
  resolvedBy: string | null;
  localDate: string;
  category: string;
}

export interface FitnessProjection {
  chatId: string;
  character: FitnessCharacter;
  unappliedGrants: FitnessGrant[];
  appliedGrantCount: number;
  pendingBonusRolls: FitnessBonusRoll[];
}

export interface FitnessJournalEntry {
  seq: number;
  at: string;
  localDate: string | null;
  kind: string;
  message: string;
}

export class FitnessLedgerError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const TIMEOUT_MS = 4000;

export async function ledgerRequest<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${getFitnessLedgerUrl()}${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    // 503: the ledger is down or unreachable; callers report it and carry on.
    throw new FitnessLedgerError(503, `Fitness ledger unreachable: ${(error as Error).message}`);
  }
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    throw new FitnessLedgerError(502, `Fitness ledger sent a non-JSON reply (${response.status})`);
  }
  if (!response.ok) {
    const message = (parsed as { error?: string } | null)?.error ?? `Fitness ledger answered ${response.status}`;
    throw new FitnessLedgerError(response.status, message);
  }
  return parsed as T;
}

export const fitnessLedger = {
  status: () => ledgerRequest<Record<string, unknown>>("GET", "/v1/status"),
  summary: () => ledgerRequest<Record<string, unknown>>("GET", "/v1/summary"),
  projection: (chatId: string) =>
    ledgerRequest<FitnessProjection>("GET", `/v1/projection?chatId=${encodeURIComponent(chatId)}`),
  acknowledge: (chatId: string, grantIds: string[], note?: string) =>
    ledgerRequest<{ acknowledged: string[]; unknown: string[] }>("POST", "/v1/projection/ack", {
      chatId,
      grantIds,
      note,
    }),
  pendingBonusRolls: () =>
    ledgerRequest<{ bonusRolls: FitnessBonusRoll[] }>("GET", "/v1/bonus-rolls?status=pending").then(
      (r) => r.bonusRolls,
    ),
  resolveBonusRoll: (id: string, result: number, detail?: string) =>
    ledgerRequest<{ roll: FitnessBonusRoll; alreadyResolved?: boolean; cancelled?: boolean; effects: string[] }>(
      "POST",
      `/v1/bonus-rolls/${encodeURIComponent(id)}/resolve`,
      { result, resolvedBy: "marinara-dice", detail },
    ),
  journalAfter: (seq: number, limit = 200) =>
    ledgerRequest<{ entries: FitnessJournalEntry[] }>("GET", `/v1/journal?after=${seq}&limit=${limit}`).then(
      (r) => r.entries,
    ),
  journalRecent: (limit = 50) =>
    ledgerRequest<{ entries: FitnessJournalEntry[] }>("GET", `/v1/journal?limit=${limit}`).then((r) => r.entries),
  spend: (body: Record<string, unknown>) => ledgerRequest<Record<string, unknown>>("POST", "/v1/spends", body),
  logActivities: (records: unknown[]) =>
    ledgerRequest<{ results: Array<Record<string, unknown>> }>("POST", "/v1/activities", {
      clientId: "marinara-desktop",
      records,
    }),
};
