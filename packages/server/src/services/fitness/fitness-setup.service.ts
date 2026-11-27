// Fitness setup (Lore fitness RPG): the campaign checkout's own commands, run from the Training
// panel's Setup tab instead of a terminal. Each action is a fixed command with arguments taken from a
// checked form; nothing typed is run as a shell command. The installer (content/install.mjs) talks to
// this Marinara over HTTP, so it is given this server's own loopback address.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DEFAULT_WINDOWS_CONTENT_DIR = "C:\\Dev\\lore-fitness-rpg";
const DEFAULT_WINDOWS_DATA_DIR = "C:\\Dev\\Lore-Fitness-RPG-Data";
const RUN_TIMEOUT_MS = 5 * 60_000;
const OUTPUT_LIMIT = 20_000;

export const SETUP_RACES = ["human", "elf", "dwarf", "qunari"] as const;

/** The lore-fitness-rpg checkout, or null when none is configured or present. */
export function setupContentDir(): string | null {
  const configured = process.env.MARINARA_FITNESS_CONTENT_DIR?.trim();
  const dir = configured || (process.platform === "win32" ? DEFAULT_WINDOWS_CONTENT_DIR : "");
  return dir && existsSync(join(dir, "content", "install.mjs")) ? dir : null;
}

/** The fitness data folder (the ledger's data root; player files live in its `players` folder). */
export function setupDataDir(): string | null {
  const configured = process.env.MARINARA_FITNESS_DATA_DIR?.trim();
  const dir = configured || (process.platform === "win32" ? DEFAULT_WINDOWS_DATA_DIR : "");
  return dir && existsSync(dir) ? dir : null;
}

export interface SetupClass {
  id: string;
  name: string;
  abilities: Record<string, number>;
  skills: Record<string, string>;
  saves: Record<string, string>;
}

export interface PlayerFile {
  file: string;
  player: Record<string, unknown>;
}

export interface SetupOptions {
  configured: boolean;
  contentDir: string | null;
  dataDir: string | null;
  built: boolean;
  classes: SetupClass[];
  races: readonly string[];
  /** Every ability, skill and save the ruleset sheet names, for the form's choices. */
  abilities: string[];
  skills: string[];
  saves: string[];
  items: string[];
  players: PlayerFile[];
  running: string | null;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

let running: string | null = null;

export function readSetupOptions(): SetupOptions {
  const contentDir = setupContentDir();
  const dataDir = setupDataDir();
  const dist = contentDir ? join(contentDir, "content", "dist") : null;
  const classesJson = dist
    ? (readJson(join(dist, "classes.json")) as Record<string, Omit<SetupClass, "id">> | null)
    : null;
  const classes = Object.entries(classesJson ?? {}).map(([id, value]) => ({ id, ...value }));
  const ruleset = contentDir ? (readJson(join(contentDir, "content", "ruleset", "inquisition.json")) as any) : null;
  const ids = (list: unknown): string[] =>
    Array.isArray(list) ? list.map((entry: any) => String(entry?.id)).filter(Boolean) : [];
  const sheet = ruleset?.sheet ?? {};
  const catalogs: any[] = Array.isArray(ruleset?.catalogs) ? ruleset.catalogs : [];
  const items = ids(catalogs.find((catalog) => catalog?.id === "quartermaster")?.entries);
  return {
    configured: contentDir !== null,
    contentDir,
    dataDir,
    built: classes.length > 0,
    classes,
    races: SETUP_RACES,
    abilities: ids(sheet.abilities),
    skills: ids(sheet.skills),
    saves: ids(sheet.saves),
    items,
    players: listPlayerFiles(dataDir),
    running,
  };
}

function playersDir(dataDir: string | null): string | null {
  return dataDir ? join(dataDir, "players") : null;
}

function listPlayerFiles(dataDir: string | null): PlayerFile[] {
  const dir = playersDir(dataDir);
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith(".json"))
    .sort()
    .map((file) => ({ file, player: (readJson(join(dir, file)) as Record<string, unknown>) ?? {} }));
}

/** A file name for a character: "Lavellan" → "lavellan.json". */
export function playerFileName(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .slice(0, 60);
  return `${slug || "player"}.json`;
}

/**
 * Saves the form as the character's player file (the file it was loaded from, else one named after
 * the character), so the file stays the record of how the game was
 * built and can be used again (a rebuild, another machine). Fields the installer reads are kept;
 * anything else already in the file (a "$comment") is preserved.
 */
export function savePlayerFile(player: Record<string, unknown>, fileName?: string): string {
  const dir = playersDir(setupDataDir());
  if (!dir) throw new SetupError(409, "No fitness data folder is configured, so the player file has nowhere to go.");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, fileName ?? playerFileName(String(player.name)));
  const existing = (readJson(path) as Record<string, unknown> | null) ?? {};
  writeFileSync(path, `${JSON.stringify({ ...existing, ...player }, null, 2)}\n`);
  return path;
}

export class SetupError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface SetupResult {
  ok: boolean;
  command: string;
  output: string;
  /** The chat the installer reported ("game ready: chat …"), when it made or changed one. */
  chatId: string | null;
}

function runCommand(file: string, args: string[], cwd: string): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { cwd, timeout: RUN_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        const text = [stdout, stderr].filter((part) => part && part.trim()).join("\n");
        const failure = error
          ? `\n${(error as NodeJS.ErrnoException).code === "ENOENT" ? `${file} was not found` : error.message}`
          : "";
        resolve({ ok: !error, output: (text + (error && !text.includes(error.message) ? failure : "")).trim() });
      },
    );
  });
}

/**
 * Runs the steps one after another, stopping at the first failure. One setup run at a time: a
 * second click while a game is being installed would otherwise install a second copy of it.
 */
export async function runSetup(
  label: string,
  steps: Array<{ file: string; args: string[]; cwd: string }>,
): Promise<SetupResult> {
  if (running) throw new SetupError(409, `Setup is already running: ${running}.`);
  running = label;
  try {
    const outputs: string[] = [];
    let ok = true;
    for (const step of steps) {
      outputs.push(`> ${[step.file === process.execPath ? "node" : step.file, ...step.args].join(" ")}`);
      const result = await runCommand(step.file, step.args, step.cwd);
      if (result.output) outputs.push(result.output);
      if (!result.ok) {
        ok = false;
        break;
      }
    }
    let output = outputs.join("\n");
    if (output.length > OUTPUT_LIMIT) output = `…${output.slice(-OUTPUT_LIMIT)}`;
    const chatId = /game ready: chat (\S+)/.exec(output)?.[1] ?? null;
    return { ok, command: label, output, chatId };
  } finally {
    running = null;
  }
}
