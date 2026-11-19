// Game: Fitness panel (Lore fitness RPG). Shows what the fitness ledger committed for this
// game — level, resources, today's check-ins, new rewards and the journal — and makes the
// committed actions that must not go through a narrated turn: manual check-ins and war-table
// spends. Results reach the Game Master as locked facts on the next turn.
import { useMemo } from "react";
import { Check, Dumbbell, Loader2, RefreshCw, X } from "lucide-react";
import { toast } from "sonner";
import { useTranslation as useUiTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import {
  type FitnessCategory,
  type FitnessResource,
  useFitnessAcceptRestoredLedger,
  useFitnessAcknowledge,
  useFitnessChat,
  useFitnessEnable,
  useFitnessLog,
  useFitnessSecondChance,
  useFitnessSpend,
  useFitnessSync,
  useFitnessTeam,
} from "../../hooks/use-fitness";

interface Props {
  chatId: string;
  open: boolean;
  onClose: () => void;
  /** The latest Game Master reply, the only turn a second chance can change. */
  getLatestTurnId: () => string | null;
  /** Regenerate the latest turn (the game's own retry). */
  onRetryTurn: () => void;
}

const CATEGORIES: FitnessCategory[] = ["moved", "strength", "mobility", "meal", "hydration", "rest"];

/** Default war-table projects; the campaign content pack can replace these later. */
const WAR_TABLE: Array<{ id: string; resource: FitnessResource; amount: number }> = [
  { id: "scouts", resource: "supplies", amount: 2 },
  { id: "drill", resource: "training", amount: 2 },
  { id: "provision", resource: "supplies", amount: 4 },
];

const SECTION = "border-b border-white/8 px-4 py-3";
const SECTION_TITLE = "mb-2 text-[0.65rem] font-semibold uppercase tracking-wider text-white/50";
const BUTTON =
  "rounded border border-white/15 bg-white/5 px-2 py-1 text-xs text-white/80 transition-colors hover:bg-white/10 disabled:opacity-40 active:scale-95";

export function GameFitnessPanel({ chatId, open, onClose, getLatestTurnId, onRetryTurn }: Props) {
  const { t: localizeUi } = useUiTranslation();
  const view = useFitnessChat(chatId, open);
  const enable = useFitnessEnable(chatId);
  const sync = useFitnessSync(chatId);
  const acknowledge = useFitnessAcknowledge(chatId);
  const log = useFitnessLog(chatId);
  const spend = useFitnessSpend(chatId);
  const secondChance = useFitnessSecondChance(chatId);
  const acceptRestored = useFitnessAcceptRestoredLedger(chatId);
  const team = useFitnessTeam(chatId);

  const data = view.data;
  const character = data?.character ?? null;
  const teamView = data?.team;
  const categories = data?.ledger.summary?.day.categories ?? [];
  const grants = data?.ledger.unappliedGrants ?? [];
  const journal = useMemo(
    () => (data?.ledger.journal ?? []).filter((entry) => entry.kind !== "activity").slice(0, 12),
    [data?.ledger.journal],
  );
  const xpProgress =
    character && character.nextLevelXp ? Math.min(100, Math.round((character.xp / character.nextLevelXp) * 100)) : 100;
  const balance = (resource: FitnessResource) =>
    !character ? 0 : resource === "reroll" ? character.rerolls : character.resources[resource];

  const fail = (error: unknown) => toast.error(error instanceof Error ? error.message : String(error));

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={localizeUi("ui.game.gamefitnesspanel.title")}
      className="fixed inset-y-0 z-[80] flex items-center justify-center bg-black/70 p-3 pb-[max(var(--mari-safe-area-inset-bottom,env(safe-area-inset-bottom)),0.75rem)] pt-[max(env(safe-area-inset-top),0.75rem)] backdrop-blur-sm sm:p-4"
      style={{ left: "var(--mari-chat-ui-inset-left, 0px)", right: "var(--mari-chat-ui-inset-right, 0px)" }}
    >
      <div className="relative flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-lg border border-white/10 bg-black shadow-[0_0_40px_rgba(0,0,0,0.8)] supports-[height:100dvh]:max-h-[85dvh]">
        <div className="flex items-center justify-between border-b border-white/8 bg-white/[0.02] px-4 py-3">
          <div className="flex items-center gap-2">
            <Dumbbell size={15} className="text-amber-400/80" />
            <h2 className="text-sm font-semibold tracking-wide text-white/90">
              {localizeUi("ui.game.gamefitnesspanel.title")}
            </h2>
          </div>
          <div className="flex items-center gap-1">
            {data?.enabled && (
              <button
                onClick={() => sync.mutate(undefined, { onError: fail })}
                disabled={sync.isPending}
                aria-label={localizeUi("ui.game.gamefitnesspanel.sync")}
                title={localizeUi("ui.game.gamefitnesspanel.sync")}
                className="rounded p-1 text-white/40 transition-colors hover:bg-white/10 hover:text-white/70"
              >
                <RefreshCw size={14} className={cn(sync.isPending && "animate-spin")} />
              </button>
            )}
            <button
              onClick={onClose}
              aria-label={localizeUi("navigation.common.close")}
              className="rounded p-1 text-white/40 transition-colors hover:bg-white/10 hover:text-white/70"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="overflow-y-auto">
          {view.isLoading && (
            <div className="flex justify-center p-6">
              <Loader2 className="animate-spin text-white/50" size={18} />
            </div>
          )}

          {data && !data.ledger.reachable && (
            <div className={cn(SECTION, "text-xs text-amber-300/90")}>
              {localizeUi("ui.game.gamefitnesspanel.unreachable")}
              {data.ledger.error && <div className="mt-1 text-white/40">{data.ledger.error}</div>}
            </div>
          )}

          {data?.reconciliation && (
            <div className={cn(SECTION, "space-y-2 text-xs text-amber-300/90")}>
              <p>{localizeUi("ui.game.gamefitnesspanel.ledgerBehind")}</p>
              <button
                className={BUTTON}
                disabled={acceptRestored.isPending}
                onClick={() => acceptRestored.mutate(undefined, { onError: fail })}
              >
                {localizeUi("ui.game.gamefitnesspanel.acceptRestored")}
              </button>
            </div>
          )}

          {data && !data.enabled && (
            <div className={cn(SECTION, "space-y-3 text-xs text-white/70")}>
              <p>{localizeUi("ui.game.gamefitnesspanel.intro")}</p>
              <button
                className={BUTTON}
                disabled={enable.isPending || !data.ledger.reachable}
                onClick={() => enable.mutate(true, { onError: fail })}
              >
                {localizeUi("ui.game.gamefitnesspanel.enable")}
              </button>
            </div>
          )}

          {data?.enabled && character && (
            <div className={SECTION}>
              <div className="flex items-baseline justify-between text-sm text-white/90">
                <span>
                  {data.playerCard ?? localizeUi("ui.game.gamefitnesspanel.character")} ·{" "}
                  {localizeUi("ui.game.gamefitnesspanel.level", { level: character.level })}
                </span>
                <span className="text-xs tabular-nums text-white/50">
                  {character.nextLevelXp
                    ? localizeUi("ui.game.gamefitnesspanel.xpOf", { xp: character.xp, next: character.nextLevelXp })
                    : localizeUi("ui.game.gamefitnesspanel.xp", { xp: character.xp })}
                </span>
              </div>
              <div className="mt-1.5 h-1.5 overflow-hidden rounded bg-white/10">
                <div className="h-full bg-amber-400/70" style={{ width: `${xpProgress}%` }} />
              </div>
              <div className="mt-2 grid grid-cols-3 gap-2 text-center text-xs text-white/70">
                {(["supplies", "training", "reroll"] as FitnessResource[]).map((resource) => (
                  <div key={resource} className="rounded bg-white/[0.04] px-2 py-1.5">
                    <div className="text-base tabular-nums text-white/90">{balance(resource)}</div>
                    <div>{localizeUi(`ui.game.gamefitnesspanel.resource.${resource}`)}</div>
                  </div>
                ))}
              </div>
              {!data.playerCard && (
                <p className="mt-2 text-[0.7rem] text-white/40">{localizeUi("ui.game.gamefitnesspanel.noCard")}</p>
              )}
            </div>
          )}

          {data?.enabled && character && (
            <div className={SECTION}>
              <div className={SECTION_TITLE}>{localizeUi("ui.game.gamefitnesspanel.secondChance")}</div>
              <p className="mb-2 text-[0.7rem] text-white/50">
                {localizeUi("ui.game.gamefitnesspanel.secondChanceHelp")}
              </p>
              <button
                className={BUTTON}
                disabled={secondChance.isPending || character.rerolls < 1 || !getLatestTurnId()}
                onClick={() => {
                  const messageId = getLatestTurnId();
                  if (!messageId) return;
                  secondChance.mutate(messageId, {
                    onSuccess: () => {
                      onClose();
                      onRetryTurn();
                    },
                    onError: fail,
                  });
                }}
              >
                {localizeUi("ui.game.gamefitnesspanel.useSecondChance")}
              </button>
            </div>
          )}

          {data?.enabled && grants.length > 0 && (
            <div className={SECTION}>
              <div className={SECTION_TITLE}>{localizeUi("ui.game.gamefitnesspanel.newRewards")}</div>
              <ul className="space-y-1 text-xs text-white/80">
                {grants.slice(-8).map((grant) => (
                  <li key={grant.id}>{grant.explanation}</li>
                ))}
              </ul>
              <button
                className={cn(BUTTON, "mt-2")}
                disabled={acknowledge.isPending}
                onClick={() =>
                  acknowledge.mutate(
                    grants.map((grant) => grant.id),
                    { onError: fail },
                  )
                }
              >
                {localizeUi("ui.game.gamefitnesspanel.acknowledge")}
              </button>
            </div>
          )}

          {data?.enabled && categories.length > 0 && (
            <div className={SECTION}>
              <div className={SECTION_TITLE}>
                {localizeUi("ui.game.gamefitnesspanel.today", { date: data.ledger.summary?.today ?? "" })}
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                {CATEGORIES.map((category) => {
                  const state = categories.find((entry) => entry.category === category);
                  return (
                    <div
                      key={category}
                      className="flex items-center justify-between rounded bg-white/[0.04] px-2 py-1.5 text-xs text-white/80"
                    >
                      <span>{localizeUi(`ui.game.gamefitnesspanel.category.${category}`)}</span>
                      {state?.earned ? (
                        <Check size={13} className="text-emerald-400" />
                      ) : (
                        <button
                          className={BUTTON}
                          disabled={log.isPending}
                          onClick={() =>
                            log.mutate(category, {
                              onSuccess: () => toast.success(localizeUi("ui.game.gamefitnesspanel.logged")),
                              onError: fail,
                            })
                          }
                        >
                          {localizeUi("ui.game.gamefitnesspanel.log")}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {data?.enabled && character && (
            <div className={SECTION}>
              <div className={SECTION_TITLE}>{localizeUi("ui.game.gamefitnesspanel.warTable")}</div>
              <div className="space-y-1.5">
                {WAR_TABLE.map((project) => (
                  <div key={project.id} className="flex items-center justify-between gap-2 text-xs text-white/80">
                    <span>{localizeUi(`ui.game.gamefitnesspanel.project.${project.id}`)}</span>
                    <button
                      className={BUTTON}
                      disabled={spend.isPending || balance(project.resource) < project.amount}
                      onClick={() =>
                        spend.mutate(
                          {
                            resource: project.resource,
                            amount: project.amount,
                            purpose: `War table: ${localizeUi(`ui.game.gamefitnesspanel.project.${project.id}`)}`,
                          },
                          {
                            onSuccess: () => toast.success(localizeUi("ui.game.gamefitnesspanel.committed")),
                            onError: fail,
                          },
                        )
                      }
                    >
                      {localizeUi("ui.game.gamefitnesspanel.cost", {
                        amount: project.amount,
                        resource: localizeUi(`ui.game.gamefitnesspanel.resource.${project.resource}`),
                      })}
                    </button>
                  </div>
                ))}
              </div>
              <p className="mt-2 text-[0.7rem] text-white/40">{localizeUi("ui.game.gamefitnesspanel.lockedNote")}</p>
            </div>
          )}

          {teamView && (teamView.engine || teamView.enabled) && (
            <div className={SECTION}>
              <div className={SECTION_TITLE}>{localizeUi("ui.game.gamefitnesspanel.team")}</div>
              <p className="mb-2 text-[0.7rem] text-white/50">{localizeUi("ui.game.gamefitnesspanel.teamHelp")}</p>
              <button
                className={cn(BUTTON, teamView.enabled && "border-amber-300/40 bg-amber-300/10")}
                disabled={team.isPending}
                aria-pressed={teamView.enabled}
                onClick={() => team.mutate(!teamView.enabled, { onError: fail })}
              >
                {localizeUi(teamView.enabled ? "ui.game.gamefitnesspanel.teamOn" : "ui.game.gamefitnesspanel.teamOff")}
              </button>
              {teamView.enabled && !teamView.engine && (
                <p className="mt-2 text-[0.7rem] text-amber-200/80">
                  {localizeUi("ui.game.gamefitnesspanel.teamNoEngine")}
                </p>
              )}
              {teamView.enabled && teamView.last && (
                <p className="mt-2 text-[0.7rem] text-white/40">
                  {!teamView.last.ok
                    ? localizeUi("ui.game.gamefitnesspanel.teamFellBack")
                    : teamView.last.unresolved
                      ? localizeUi("ui.game.gamefitnesspanel.teamUnresolved")
                      : localizeUi("ui.game.gamefitnesspanel.teamLastOk", {
                          seconds: Math.round((teamView.last.ms ?? 0) / 1000),
                        })}
                </p>
              )}
            </div>
          )}

          {data?.enabled && journal.length > 0 && (
            <div className="px-4 py-3">
              <div className={SECTION_TITLE}>{localizeUi("ui.game.gamefitnesspanel.journal")}</div>
              <ul className="space-y-1 text-[0.7rem] text-white/60">
                {journal.map((entry) => (
                  <li key={entry.seq}>{entry.message}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
