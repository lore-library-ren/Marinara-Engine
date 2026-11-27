// Game: Fitness panel (Lore fitness RPG). Shows what the fitness ledger committed for this
// game — level, resources, today's check-ins, new rewards and the journal — and makes the
// committed actions that must not go through a narrated turn: manual check-ins, war-table
// projects, workshop recipes and campaign progress. Results reach the Game Master as locked
// facts on the next turn. Tabs: Today, War table (projects and the workshop), Companions,
// Campaign, Journal and Setup; the middle four read the campaign pack the installer stored on the
// game, and Setup (GameFitnessSetup) runs the campaign checkout's commands without a terminal.
import { lazy, Suspense, useMemo, useState } from "react";
import { Check, Dumbbell, Loader2, RefreshCw, X } from "lucide-react";
import { toast } from "sonner";
import { useTranslation as useUiTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import { gameInventoryCountItems, gameInventoryItemsNamed, type GameInventoryStack } from "@marinara-engine/shared";
import {
  type FitnessCategory,
  type FitnessResource,
  useFitnessAcceptRestoredLedger,
  useFitnessAcknowledge,
  useFitnessCampaignProgress,
  useFitnessChat,
  useFitnessEnable,
  useFitnessLog,
  useFitnessSecondChance,
  useFitnessSync,
  useFitnessTeam,
  useFitnessWarTable,
} from "../../hooks/use-fitness";
// Loaded on first use: it is seldom opened and keeps the game bundle within its size budget.
const GameFitnessSetup = lazy(() =>
  import("./GameFitnessSetup").then((module) => ({ default: module.GameFitnessSetup })),
);

interface Props {
  chatId: string;
  open: boolean;
  onClose: () => void;
  /** The latest Game Master reply, the only turn a second chance can change. */
  getLatestTurnId: () => string | null;
  /** Regenerate the latest turn (the game's own retry). */
  onRetryTurn: () => void;
  /** Make a workshop recipe; the game applies the inventory the server answers with. */
  onCraft: (recipeId: string) => Promise<unknown>;
  /** The game's inventory, to show how many of each material the pack holds. */
  inventory: readonly GameInventoryStack[];
}

type Tab = "today" | "warTable" | "companions" | "campaign" | "journal" | "setup";
const TABS: Tab[] = ["today", "warTable", "companions", "campaign", "journal", "setup"];

const CATEGORIES: FitnessCategory[] = ["moved", "strength", "mobility", "meal", "hydration", "rest"];

const SECTION = "border-b border-white/8 px-4 py-3";
const SECTION_TITLE = "mb-2 text-[0.65rem] font-semibold uppercase tracking-wider text-white/50";
const BUTTON =
  "rounded border border-white/15 bg-white/5 px-2 py-1 text-xs text-white/80 transition-colors hover:bg-white/10 disabled:opacity-40 active:scale-95";

export function GameFitnessPanel({ chatId, open, onClose, getLatestTurnId, onRetryTurn, onCraft, inventory }: Props) {
  const { t: localizeUi } = useUiTranslation();
  const view = useFitnessChat(chatId, open);
  const enable = useFitnessEnable(chatId);
  const sync = useFitnessSync(chatId);
  const acknowledge = useFitnessAcknowledge(chatId);
  const log = useFitnessLog(chatId);
  const warTable = useFitnessWarTable(chatId);
  const progress = useFitnessCampaignProgress(chatId);
  const [tab, setTab] = useState<Tab>("today");
  const [crafting, setCrafting] = useState<string | null>(null);
  const held = (itemName: string) => gameInventoryCountItems(inventory, gameInventoryItemsNamed(inventory, itemName));
  const secondChance = useFitnessSecondChance(chatId);
  const acceptRestored = useFitnessAcceptRestoredLedger(chatId);
  const team = useFitnessTeam(chatId);

  const data = view.data;
  const character = data?.character ?? null;
  const teamView = data?.team;
  const campaign = data?.campaign ?? null;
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
      <div
        className={cn(
          "relative flex w-full",
          data?.enabled
            ? "h-[85vh] supports-[height:100dvh]:h-[85dvh]"
            : "max-h-[85vh] supports-[height:100dvh]:max-h-[85dvh]",
          "max-w-md flex-col overflow-hidden rounded-lg border border-white/10 bg-black shadow-[0_0_40px_rgba(0,0,0,0.8)]",
        )}
      >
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

        <div className="min-h-0 flex-1 overflow-y-auto">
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

          {data && !data.enabled && tab !== "setup" && (
            <div className={cn(SECTION, "space-y-3 text-xs text-white/70")}>
              <p>{localizeUi("ui.game.gamefitnesspanel.intro")}</p>
              <div className="flex flex-wrap gap-2">
                <button
                  className={BUTTON}
                  disabled={enable.isPending || !data.ledger.reachable}
                  onClick={() => enable.mutate(true, { onError: fail })}
                >
                  {localizeUi("ui.game.gamefitnesspanel.enable")}
                </button>
                <button className={BUTTON} onClick={() => setTab("setup")}>
                  {localizeUi("ui.game.gamefitnesspanel.tab.setup")}
                </button>
              </div>
            </div>
          )}

          {data?.enabled && (
            <div
              role="tablist"
              className="sticky top-0 z-10 flex gap-0.5 overflow-x-auto border-b border-white/8 bg-black px-2 py-2 sm:gap-1 sm:px-3"
            >
              {TABS.map((id) => (
                <button
                  key={id}
                  role="tab"
                  aria-selected={tab === id}
                  onClick={() => setTab(id)}
                  className={cn(
                    "shrink-0 rounded px-1.5 py-1 text-xs text-white/60 transition-colors hover:bg-white/10 sm:px-2",
                    tab === id && "bg-white/10 text-white/90",
                  )}
                >
                  {localizeUi(`ui.game.gamefitnesspanel.tab.${id}`)}
                </button>
              ))}
            </div>
          )}

          {data?.enabled && tab === "today" && (
            <>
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
                          className="flex items-center justify-between gap-2 rounded bg-white/[0.04] px-2 py-1.5 text-xs text-white/80"
                        >
                          <span className="min-w-0">{localizeUi(`ui.game.gamefitnesspanel.category.${category}`)}</span>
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
                    {localizeUi(
                      teamView.enabled ? "ui.game.gamefitnesspanel.teamOn" : "ui.game.gamefitnesspanel.teamOff",
                    )}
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
            </>
          )}

          {data?.enabled && tab === "warTable" && (
            <>
              {!campaign && (
                <div className={cn(SECTION, "text-xs text-white/50")}>
                  {localizeUi("ui.game.gamefitnesspanel.noCampaign")}
                </div>
              )}
              {campaign && character && (
                <div className={SECTION}>
                  <div className={SECTION_TITLE}>{localizeUi("ui.game.gamefitnesspanel.warTable")}</div>
                  <ul className="space-y-2">
                    {campaign.pack.projects
                      .filter((project) => project.act === null || project.act <= campaign.state.act)
                      .map((project) => {
                        const done = campaign.state.projectsDone.includes(project.id);
                        return (
                          <li key={project.id} className="text-xs text-white/80">
                            <div className="flex items-start justify-between gap-2">
                              <div>
                                <div className="text-white/90">{project.name}</div>
                                <div className="text-[0.7rem] text-white/45">{project.advisor}</div>
                              </div>
                              {done ? (
                                <span className="flex shrink-0 items-center gap-1 text-[0.7rem] text-emerald-400">
                                  <Check size={12} />
                                  {localizeUi("ui.game.gamefitnesspanel.done")}
                                </span>
                              ) : (
                                <button
                                  className={cn(BUTTON, "shrink-0")}
                                  disabled={warTable.isPending || balance(project.cost.resource) < project.cost.amount}
                                  onClick={() =>
                                    warTable.mutate(project.id, {
                                      onSuccess: () => toast.success(localizeUi("ui.game.gamefitnesspanel.committed")),
                                      onError: fail,
                                    })
                                  }
                                >
                                  {localizeUi(`ui.game.gamefitnesspanel.costOf.${project.cost.resource}`, {
                                    count: project.cost.amount,
                                  })}
                                </button>
                              )}
                            </div>
                            <p className="mt-1 text-[0.7rem] text-white/55">{done ? project.report : project.order}</p>
                          </li>
                        );
                      })}
                  </ul>
                  <p className="mt-2 text-[0.7rem] text-white/40">
                    {localizeUi("ui.game.gamefitnesspanel.lockedNote")}
                  </p>
                </div>
              )}
              {campaign && character && campaign.pack.recipes.length > 0 && (
                <div className={SECTION}>
                  <div className={SECTION_TITLE}>{localizeUi("ui.game.gamefitnesspanel.workshop")}</div>
                  <ul className="space-y-1.5">
                    {campaign.pack.recipes.map((recipe) => {
                      const short = recipe.materials.some((material) => held(material.itemName) < material.count);
                      return (
                        <li key={recipe.id} className="flex items-center justify-between gap-2 text-xs text-white/80">
                          <div>
                            <div className="text-white/90">
                              {recipe.name}
                              {recipe.count > 1 && (
                                <span className="ml-1">
                                  {localizeUi("ui.game.gamefitnesspanel.countOf", {
                                    count: recipe.count,
                                    item: recipe.itemName,
                                  })}
                                </span>
                              )}
                            </div>
                            {recipe.materials.length > 0 && (
                              <div className={cn("text-[0.7rem]", short ? "text-amber-300/70" : "text-white/45")}>
                                {localizeUi("ui.game.gamefitnesspanel.uses", {
                                  materials: recipe.materials
                                    .map((material) =>
                                      localizeUi("ui.game.gamefitnesspanel.material", {
                                        count: material.count,
                                        item: material.itemName,
                                        held: held(material.itemName),
                                      }),
                                    )
                                    .join(", "),
                                })}
                              </div>
                            )}
                          </div>
                          <button
                            className={cn(BUTTON, "shrink-0")}
                            disabled={crafting !== null || short || balance(recipe.cost.resource) < recipe.cost.amount}
                            onClick={() => {
                              setCrafting(recipe.id);
                              onCraft(recipe.id)
                                .then(() =>
                                  toast.success(
                                    localizeUi("ui.game.gamefitnesspanel.crafted", { item: recipe.itemName }),
                                  ),
                                )
                                .catch(fail)
                                .finally(() => {
                                  setCrafting(null);
                                  void view.refetch();
                                });
                            }}
                          >
                            {crafting === recipe.id ? (
                              <Loader2 size={12} className="animate-spin" />
                            ) : (
                              localizeUi(`ui.game.gamefitnesspanel.costOf.${recipe.cost.resource}`, {
                                count: recipe.cost.amount,
                              })
                            )}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  <p className="mt-2 text-[0.7rem] text-white/40">
                    {localizeUi("ui.game.gamefitnesspanel.workshopNote")}
                  </p>
                </div>
              )}
            </>
          )}

          {data?.enabled && tab === "companions" && (
            <div className={SECTION}>
              {!campaign && (
                <p className="text-xs text-white/50">{localizeUi("ui.game.gamefitnesspanel.noCampaign")}</p>
              )}
              <ul className="space-y-3">
                {campaign?.pack.companions.map((companion) => {
                  const missions = campaign.pack.missions.filter(
                    (mission) =>
                      mission.companions.includes(companion.id) &&
                      (mission.act === null || mission.act <= campaign.state.act),
                  );
                  return (
                    <li key={companion.id} className="text-xs text-white/75">
                      <div className="text-sm text-white/90">{companion.name}</div>
                      <p className="mt-0.5">{companion.summary}</p>
                      <p className="mt-1 text-[0.7rem] text-white/50">
                        {companion.role} {companion.training}
                      </p>
                      {missions.length > 0 && (
                        <p className="mt-1 text-[0.7rem] text-white/45">
                          {localizeUi("ui.game.gamefitnesspanel.withMissions", {
                            missions: missions
                              .map(
                                (mission) =>
                                  `${mission.name}${campaign.state.missionsDone.includes(mission.id) ? " ✓" : ""}`,
                              )
                              .join(", "),
                          })}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {data?.enabled && tab === "campaign" && (
            <div className={SECTION}>
              {!campaign && (
                <p className="text-xs text-white/50">{localizeUi("ui.game.gamefitnesspanel.noCampaign")}</p>
              )}
              {campaign && (
                <>
                  <div className="text-sm text-white/90">{campaign.pack.season.name}</div>
                  <p className="mt-1 text-[0.7rem] text-white/55">{campaign.pack.season.premise}</p>
                  <div className={cn(SECTION_TITLE, "mt-3")}>{localizeUi("ui.game.gamefitnesspanel.acts")}</div>
                  <ul className="space-y-2">
                    {campaign.pack.season.acts.map((act) => (
                      <li
                        key={act.act}
                        className={cn(
                          "rounded px-2 py-1.5 text-xs",
                          act.act === campaign.state.act ? "bg-amber-300/10 text-white/90" : "text-white/55",
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span>
                            {localizeUi("ui.game.gamefitnesspanel.actName", { act: act.act, name: act.name })}
                          </span>
                          {act.act === campaign.state.act ? (
                            <span className="text-[0.7rem] text-amber-300/90">
                              {localizeUi("ui.game.gamefitnesspanel.currentAct")}
                            </span>
                          ) : (
                            <button
                              className={BUTTON}
                              disabled={progress.isPending}
                              onClick={() => progress.mutate({ act: act.act }, { onError: fail })}
                            >
                              {localizeUi("ui.game.gamefitnesspanel.setAct")}
                            </button>
                          )}
                        </div>
                        {act.act === campaign.state.act && (
                          <p className="mt-1 text-[0.7rem] text-white/55">{act.summary}</p>
                        )}
                      </li>
                    ))}
                  </ul>
                  <div className={cn(SECTION_TITLE, "mt-3")}>{localizeUi("ui.game.gamefitnesspanel.missions")}</div>
                  <ul className="space-y-1.5">
                    {campaign.pack.missions
                      .filter((mission) => mission.act === null || mission.act === campaign.state.act)
                      .map((mission) => {
                        const done = campaign.state.missionsDone.includes(mission.id);
                        return (
                          <li key={mission.id} className="flex items-start gap-2 text-xs text-white/80">
                            <input
                              type="checkbox"
                              className="mt-0.5"
                              checked={done}
                              disabled={progress.isPending}
                              aria-label={mission.name}
                              onChange={() =>
                                progress.mutate({ mission: { id: mission.id, done: !done } }, { onError: fail })
                              }
                            />
                            <div>
                              <div className={cn("text-white/90", done && "text-white/50 line-through")}>
                                {mission.name}
                                <span className="ml-1 text-[0.65rem] text-white/40">
                                  {localizeUi(`ui.game.gamefitnesspanel.missionKind.${mission.kind}`)}
                                </span>
                              </div>
                              <p className="text-[0.7rem] text-white/50">{mission.premise}</p>
                            </div>
                          </li>
                        );
                      })}
                  </ul>
                  <p className="mt-2 text-[0.7rem] text-white/40">
                    {localizeUi("ui.game.gamefitnesspanel.campaignNote")}
                  </p>
                </>
              )}
            </div>
          )}

          {data && tab === "setup" && (
            <Suspense
              fallback={
                <div className="flex justify-center p-6">
                  <Loader2 className="animate-spin text-white/50" size={18} />
                </div>
              }
            >
              <GameFitnessSetup chatId={chatId} playerCard={data.playerCard} />
            </Suspense>
          )}

          {data?.enabled && tab === "journal" && (
            <div className="px-4 py-3">
              <div className={SECTION_TITLE}>{localizeUi("ui.game.gamefitnesspanel.journal")}</div>
              {journal.length === 0 && (
                <p className="text-[0.7rem] text-white/40">{localizeUi("ui.game.gamefitnesspanel.journalEmpty")}</p>
              )}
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
