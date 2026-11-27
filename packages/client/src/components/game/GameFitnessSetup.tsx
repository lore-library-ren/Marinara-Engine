// Game: Fitness panel, Setup tab (Lore fitness RPG). The campaign checkout's commands as fixed
// actions with forms, so no terminal is needed: change this game's character or start a new game for
// one (both save the character as a player file first), change race, refresh the campaign, update
// and rebuild the content, and back up the journal. The server runs the commands; this shows their
// output.
import { useEffect, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { useTranslation as useUiTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import { showConfirmDialog } from "../../lib/app-dialogs";
import { usePersonas } from "../../hooks/use-characters";
import { useConnections } from "../../hooks/use-connections";
import { useChatStore } from "../../stores/chat.store";
import {
  type FitnessPlayer,
  type FitnessSetupAction,
  type FitnessSetupOptions,
  type FitnessSetupResult,
  useFitnessSetup,
  useFitnessSetupRun,
} from "../../hooks/use-fitness";

const SECTION = "border-b border-white/8 px-4 py-3";
const SECTION_TITLE = "mb-2 text-[0.65rem] font-semibold uppercase tracking-wider text-white/50";
const BUTTON =
  "rounded border border-white/15 bg-white/5 px-2 py-1 text-xs text-white/80 transition-colors hover:bg-white/10 disabled:opacity-40 active:scale-95";
const FIELD =
  "w-full rounded border border-white/15 bg-white/5 px-2 py-1 text-xs text-white/90 outline-none focus:border-amber-300/50";
const LABEL = "mb-0.5 block text-[0.65rem] text-white/50";
const NEW_PERSONA = "\u0000new";

interface Props {
  chatId: string;
  /** The name on this game's player card, to pick the matching player file. */
  playerCard: string | null;
}

function chip(on: boolean) {
  return cn(
    "rounded-full border px-2 py-0.5 text-[0.7rem] transition-colors",
    on ? "border-amber-300/50 bg-amber-300/15 text-amber-100" : "border-white/15 text-white/55 hover:bg-white/10",
  );
}

function toggle(list: string[] | undefined, id: string): string[] {
  const current = list ?? [];
  return current.includes(id) ? current.filter((value) => value !== id) : [...current, id];
}

const PLAYER_FIELDS = [
  "name",
  "description",
  "pronouns",
  "race",
  "class",
  "abilities",
  "skills",
  "saves",
  "carry",
  "gameName",
  "connection",
  "fitness",
] as const;

/** The character fields of a player file; notes such as "$comment" stay in the file only. */
function playerFields(file: Partial<FitnessPlayer> | undefined): Partial<FitnessPlayer> {
  return Object.fromEntries(PLAYER_FIELDS.filter((key) => file?.[key] !== undefined).map((key) => [key, file?.[key]]));
}

function startingPlayer(options: FitnessSetupOptions, playerCard: string | null): FitnessPlayer {
  // A player file for this character wins; otherwise the game's own card; otherwise the first class.
  const file = options.players.find((entry) => entry.player.name === playerCard);
  const card = options.current && options.current.name === playerCard ? options.current : null;
  return {
    name: playerCard ?? "",
    race: card?.race ?? "human",
    class: card?.class ?? options.classes[0]?.id,
    pronouns: card?.pronouns ?? "",
    fitness: true,
    ...playerFields(file?.player),
  } as FitnessPlayer;
}

export function GameFitnessSetup({ chatId, playerCard }: Props) {
  const { t: localizeUi } = useUiTranslation();
  const setup = useFitnessSetup(chatId, true);
  const run = useFitnessSetupRun();
  const personas = usePersonas();
  const connections = useConnections();
  const setActiveChatId = useChatStore((state) => state.setActiveChatId);
  const [player, setPlayer] = useState<FitnessPlayer | null>(null);
  const [personaChoice, setPersonaChoice] = useState<string>("");
  const [race, setRace] = useState("elf");
  // The player file the form came from, saved back to instead of a new file beside it.
  const [loadedFile, setLoadedFile] = useState<string | undefined>(undefined);
  const [result, setResult] = useState<FitnessSetupResult | null>(null);
  const options = setup.data;
  const t = (key: string, values?: Record<string, unknown>) =>
    localizeUi(`ui.game.gamefitnesspanel.setup.${key}`, values);

  useEffect(() => {
    if (options && !player) {
      const initial = startingPlayer(options, playerCard);
      setPlayer(initial);
      setLoadedFile(options.players.find((entry) => entry.player.name === playerCard)?.file);
      setPersonaChoice(initial.name);
      if (initial.race) setRace(initial.race);
    }
  }, [options, player, playerCard]);

  const personaNames = useMemo(
    () => [...new Set((personas.data ?? []).map((persona) => persona.name).filter(Boolean))].sort(),
    [personas.data],
  );
  const connectionList = (connections.data ?? []) as Array<{ id: string; name: string }>;
  const klass = options?.classes.find((entry) => entry.id === player?.class);

  if (setup.isLoading || (options && !player)) {
    return (
      <div className="flex justify-center p-6">
        <Loader2 className="animate-spin text-white/50" size={18} />
      </div>
    );
  }
  if (setup.error || !options) {
    return (
      <div className={cn(SECTION, "text-xs text-amber-300/90")}>
        {t("refused")}
        <div className="mt-1 text-white/40">{setup.error instanceof Error ? setup.error.message : null}</div>
      </div>
    );
  }
  if (!options.configured) {
    return <div className={cn(SECTION, "text-xs text-amber-300/90")}>{t("notConfigured")}</div>;
  }

  const busy = run.isPending || options.running !== null;
  const go = (input: FitnessSetupAction) =>
    run.mutate(input, {
      onSuccess: (answer) => {
        setResult(answer);
        if (answer.ok && input.action === "set-player" && input.player.race) setRace(input.player.race);
      },
      onError: (error) =>
        setResult({
          ok: false,
          command: input.action,
          output: error instanceof Error ? error.message : String(error),
          chatId: null,
        }),
    });
  const edit = (patch: Partial<FitnessPlayer>) => setPlayer((current) => ({ ...(current as FitnessPlayer), ...patch }));
  const cleanPlayer = (): FitnessPlayer => {
    const p = player as FitnessPlayer;
    const abilities = Object.fromEntries(Object.entries(p.abilities ?? {}).filter(([, value]) => value !== 0));
    return {
      ...p,
      name: p.name.trim(),
      pronouns: p.pronouns?.trim() || undefined,
      description: p.description?.trim() || undefined,
      gameName: p.gameName?.trim() || undefined,
      abilities,
      connection: p.connection || null,
    };
  };
  const ready = !!player?.name.trim() && !!player?.class;

  const changeCharacter = async () => {
    const next = cleanPlayer();
    const ok = await showConfirmDialog({
      title: t("changeTitle"),
      message: t("changeConfirm", { name: next.name }),
      confirmLabel: t("changeCharacter"),
    });
    if (ok) go({ action: "set-player", chatId, player: next, file: loadedFile });
  };

  return (
    <>
      <div className={SECTION}>
        <div className={SECTION_TITLE}>{t("character")}</div>
        {options.players.length > 0 && (
          <div className="mb-2">
            <label className={LABEL}>{t("loadFile")}</label>
            <select
              className={FIELD}
              value=""
              onChange={(event) => {
                const file = options.players.find((entry) => entry.file === event.target.value);
                if (!file) return;
                const loaded = { ...startingPlayer(options, null), ...playerFields(file.player) } as FitnessPlayer;
                setPlayer(loaded);
                setLoadedFile(file.file);
                setPersonaChoice(personaNames.includes(loaded.name) ? loaded.name : NEW_PERSONA);
                if (loaded.race) setRace(loaded.race);
              }}
            >
              <option value="">{t("loadFilePick")}</option>
              {options.players.map((entry) => (
                <option key={entry.file} value={entry.file}>
                  {entry.file}
                  {entry.player.name
                    ? localizeUi("ui.game.gameinventory.ownNameValue1", { value1: entry.player.name })
                    : ""}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="grid grid-cols-2 gap-2">
          <div className="col-span-2">
            <label className={LABEL}>{t("persona")}</label>
            <select
              className={FIELD}
              value={personaNames.includes(personaChoice) ? personaChoice : NEW_PERSONA}
              onChange={(event) => {
                setPersonaChoice(event.target.value);
                // Another character: save to its own file, not over the one loaded for someone else.
                setLoadedFile(options.players.find((entry) => entry.player.name === event.target.value)?.file);
                edit({ name: event.target.value === NEW_PERSONA ? "" : event.target.value });
              }}
            >
              {personaNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
              <option value={NEW_PERSONA}>{t("newPersona")}</option>
            </select>
            {!personaNames.includes(personaChoice) && (
              <>
                <input
                  className={cn(FIELD, "mt-1")}
                  placeholder={t("newPersonaName")}
                  value={player?.name ?? ""}
                  onChange={(event) => edit({ name: event.target.value })}
                />
                <textarea
                  className={cn(FIELD, "mt-1 h-16 resize-none")}
                  placeholder={t("newPersonaDescription")}
                  value={player?.description ?? ""}
                  onChange={(event) => edit({ description: event.target.value })}
                />
              </>
            )}
          </div>
          <div>
            <label className={LABEL}>{t("class")}</label>
            <select
              className={FIELD}
              value={player?.class ?? ""}
              onChange={(event) => edit({ class: event.target.value })}
            >
              {options.classes.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={LABEL}>{t("race")}</label>
            <select
              className={FIELD}
              value={player?.race ?? "human"}
              onChange={(event) => edit({ race: event.target.value })}
            >
              {options.races.map((id) => (
                <option key={id} value={id}>
                  {t(`raceName.${id}`)}
                </option>
              ))}
            </select>
          </div>
          <div className="col-span-2">
            <label className={LABEL}>{t("pronouns")}</label>
            <input
              className={FIELD}
              placeholder={localizeUi("ui.game.gamefitnesssetup.sheHer")}
              value={player?.pronouns ?? ""}
              onChange={(event) => edit({ pronouns: event.target.value })}
            />
          </div>
        </div>

        <div className={cn(LABEL, "mt-3")}>{t("abilities")}</div>
        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
          {options.abilities.map((id) => {
            const bonus = player?.abilities?.[id] ?? 0;
            const baseScore = klass?.abilities[id] ?? 0;
            return (
              <label
                key={id}
                className="flex items-center justify-between gap-1 rounded bg-white/[0.03] px-1.5 py-1 text-[0.7rem] text-white/70"
              >
                <span className="capitalize">{id}</span>
                <span className="flex items-center gap-1">
                  <span className="text-white/40">{baseScore}+</span>
                  <input
                    type="number"
                    min={-3}
                    max={6}
                    className="w-9 rounded border border-white/15 bg-white/5 px-1 text-right text-white/90"
                    value={bonus}
                    onChange={(event) =>
                      edit({ abilities: { ...(player?.abilities ?? {}), [id]: Number(event.target.value) || 0 } })
                    }
                  />
                </span>
              </label>
            );
          })}
        </div>

        <div className={cn(LABEL, "mt-3")}>{t("skills")}</div>
        <div className="flex flex-wrap gap-1">
          {options.skills.map((id) => {
            const fromClass = klass?.skills[id] !== undefined;
            const on = fromClass || (player?.skills ?? []).includes(id);
            return (
              <button
                key={id}
                type="button"
                disabled={fromClass}
                title={fromClass ? t("fromClass") : undefined}
                className={cn(chip(on), fromClass && "opacity-60")}
                onClick={() => edit({ skills: toggle(player?.skills, id) })}
              >
                {id}
              </button>
            );
          })}
        </div>

        <div className={cn(LABEL, "mt-3")}>{t("saves")}</div>
        <div className="flex flex-wrap gap-1">
          {options.saves.map((id) => {
            const fromClass = klass?.saves[id] !== undefined;
            const on = fromClass || (player?.saves ?? []).includes(id);
            return (
              <button
                key={id}
                type="button"
                disabled={fromClass}
                title={fromClass ? t("fromClass") : undefined}
                className={cn(chip(on), fromClass && "opacity-60")}
                onClick={() => edit({ saves: toggle(player?.saves, id) })}
              >
                {id}
              </button>
            );
          })}
        </div>

        <div className={cn(LABEL, "mt-3")}>{t("carry")}</div>
        <div className="flex flex-wrap gap-1">
          {options.items.map((id) => (
            <button
              key={id}
              type="button"
              className={chip((player?.carry ?? []).includes(id))}
              onClick={() => edit({ carry: toggle(player?.carry, id) })}
            >
              {id}
            </button>
          ))}
        </div>

        <div className="mt-3 flex flex-wrap gap-2">
          <button className={BUTTON} disabled={busy || !ready} onClick={() => void changeCharacter()}>
            {t("changeCharacter")}
          </button>
        </div>
        <p className="mt-1 text-[0.7rem] text-white/40">{t("changeNote")}</p>
      </div>

      <div className={SECTION}>
        <div className={SECTION_TITLE}>{t("newGame")}</div>
        <div className="grid grid-cols-2 gap-2">
          <div className="col-span-2">
            <label className={LABEL}>{t("gameName")}</label>
            <input
              className={FIELD}
              placeholder={
                player?.name ? localizeUi("ui.game.gamefitnesssetup.inquisitionValue1", { value1: player.name }) : ""
              }
              value={player?.gameName ?? ""}
              onChange={(event) => edit({ gameName: event.target.value })}
            />
          </div>
          <div className="col-span-2">
            <label className={LABEL}>{t("connection")}</label>
            <select
              className={FIELD}
              value={player?.connection ?? ""}
              onChange={(event) => edit({ connection: event.target.value || null })}
            >
              <option value="">{t("defaultConnection")}</option>
              {connectionList.map((connection) => (
                <option key={connection.id} value={connection.id}>
                  {connection.name}
                </option>
              ))}
            </select>
          </div>
          <label className="col-span-2 flex items-center gap-2 text-xs text-white/70">
            <input
              type="checkbox"
              checked={player?.fitness !== false}
              onChange={(event) => edit({ fitness: event.target.checked })}
            />
            {t("fitnessOn")}
          </label>
        </div>
        <button
          className={cn(BUTTON, "mt-2")}
          disabled={busy || !ready}
          onClick={() => go({ action: "new-game", player: cleanPlayer(), file: loadedFile })}
        >
          {t("startNewGame")}
        </button>
        <p className="mt-1 text-[0.7rem] text-white/40">{t("newGameNote", { folder: options.dataDir ?? "" })}</p>
      </div>

      <div className={SECTION}>
        <div className={SECTION_TITLE}>{t("thisGame")}</div>
        <div className="flex flex-wrap items-center gap-2">
          <select className={cn(FIELD, "w-auto")} value={race} onChange={(event) => setRace(event.target.value)}>
            {options.races.map((id) => (
              <option key={id} value={id}>
                {t(`raceName.${id}`)}
              </option>
            ))}
          </select>
          <button className={BUTTON} disabled={busy} onClick={() => go({ action: "set-race", chatId, race })}>
            {t("setRace")}
          </button>
          <button className={BUTTON} disabled={busy} onClick={() => go({ action: "refresh-campaign", chatId })}>
            {t("refreshCampaign")}
          </button>
        </div>
      </div>

      <div className={SECTION}>
        <div className={SECTION_TITLE}>{t("maintenance")}</div>
        <div className="flex flex-wrap gap-2">
          <button className={BUTTON} disabled={busy} onClick={() => go({ action: "update-content" })}>
            {t("updateContent")}
          </button>
          <button
            className={BUTTON}
            disabled={busy || !options.dataDir}
            onClick={() => go({ action: "backup-ledger" })}
          >
            {t("backupLedger")}
          </button>
        </div>
        {!options.built && <p className="mt-1 text-[0.7rem] text-amber-300/80">{t("notBuilt")}</p>}
      </div>

      {(busy || result) && (
        <div className="px-4 py-3">
          <div className={SECTION_TITLE}>{t("output")}</div>
          {busy ? (
            <div className="flex items-center gap-2 text-xs text-white/60">
              <Loader2 className="animate-spin" size={12} />
              {t("running")}
            </div>
          ) : (
            result && (
              <>
                <div className={cn("text-xs", result.ok ? "text-emerald-300/90" : "text-red-300/90")}>
                  {result.ok ? t("done") : t("failed")}
                </div>
                {result.ok && result.chatId && result.chatId !== chatId && (
                  <button className={cn(BUTTON, "mt-1")} onClick={() => setActiveChatId(result.chatId)}>
                    {t("openGame")}
                  </button>
                )}
                <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap rounded bg-white/[0.03] p-2 text-[0.65rem] text-white/60">
                  {result.output}
                </pre>
              </>
            )
          )}
        </div>
      )}
    </>
  );
}
