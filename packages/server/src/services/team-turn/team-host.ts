// ──────────────────────────────────────────────
// Team turn: the local DSH instance that runs the agent team
// ──────────────────────────────────────────────
// The instance lives in its own folder (C:\dev\Marinara-DSH by default on Windows) with
// start.ps1, stop.ps1 and run\host.log. It listens on 127.0.0.1 only. Its launch token
// is in host.log, and exchanging it gives a session cookie for the stage route.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../../lib/logger.js";

const DEFAULT_WINDOWS_DIR = "C:\\dev\\Marinara-DSH";
const START_WAIT_MS = 45_000;

/** The DSH instance folder, or null when none is configured or present. */
export function teamDshDir(): string | null {
  const configured = process.env.MARINARA_TEAM_DSH_DIR?.trim();
  if (configured) return existsSync(configured) ? configured : null;
  if (process.platform === "win32" && existsSync(DEFAULT_WINDOWS_DIR)) return DEFAULT_WINDOWS_DIR;
  return null;
}

export interface TeamEvent {
  name: string;
  data: unknown;
}

interface Session {
  base: string;
  cookie: string;
  logStamp: number;
}

const TOKEN_LINE = /(https?:\/\/[^\s?]+)\/?\?token=([A-Za-z0-9._~-]+)/g;

function hostLog(dir: string): string {
  return join(dir, "run", "host.log");
}

function readLaunch(dir: string): { base: string; token: string; stamp: number } | null {
  const path = hostLog(dir);
  if (!existsSync(path)) return null;
  const match = [...readFileSync(path, "utf8").matchAll(TOKEN_LINE)].at(-1);
  if (!match) return null;
  return { base: match[1]!.replace(/\/+$/, ""), token: match[2]!, stamp: statSync(path).mtimeMs };
}

async function reachable(base: string): Promise<boolean> {
  try {
    const response = await fetch(`${base}/api/stage/status`, { signal: AbortSignal.timeout(3_000) });
    // Unauthenticated is still a live host.
    return response.status < 500;
  } catch {
    return false;
  }
}

/**
 * Run start.ps1, which launches DSH with Start-Process as its own hidden process and exits.
 * Not spawned detached: on Windows a detached PowerShell exits without running the script.
 */
async function startHost(dir: string): Promise<void> {
  const script = join(dir, "start.ps1");
  if (process.platform !== "win32" || !existsSync(script)) {
    throw new Error(`The team engine isn't running and can't be started from here (${dir})`);
  }
  logger.info("[team-turn] Starting the team engine from %s", dir);
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let text = "";
    child.stdout.on("data", (chunk) => (text += String(chunk)));
    child.stderr.on("data", (chunk) => (text += String(chunk)));
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve(text.trim()) : reject(new Error(`start.ps1 failed (${code}): ${text.trim().slice(0, 300)}`)),
    );
  });
  logger.info("[team-turn] %s", output);
}

export class TeamHost {
  private session: Session | null = null;
  private starting: Promise<Session> | null = null;

  constructor(private readonly dir: string) {}

  private async connect(): Promise<Session> {
    let launch = readLaunch(this.dir);
    if (!launch || !(await reachable(launch.base))) {
      const before = launch?.stamp ?? 0;
      await startHost(this.dir);
      const deadline = Date.now() + START_WAIT_MS;
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        launch = readLaunch(this.dir);
        if (launch && launch.stamp > before && (await reachable(launch.base))) break;
        if (Date.now() > deadline) throw new Error("The team engine didn't start in time");
      }
    }
    const response = await fetch(`${launch.base}/connect?token=${launch.token}&interactions=none`, {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 302) throw new Error(`The team engine refused the launch token (${response.status})`);
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    return { base: launch.base, cookie, logStamp: launch.stamp };
  }

  private async ensure(): Promise<Session> {
    if (this.session) return this.session;
    this.starting ??= this.connect().finally(() => {
      this.starting = null;
    });
    this.session = await this.starting;
    return this.session;
  }

  /** Run one stage turn, yielding its events as they arrive. */
  async *turn(body: unknown, signal: AbortSignal): AsyncGenerator<TeamEvent> {
    let session = await this.ensure();
    let response = await this.post(session, body, signal);
    if (response.status === 401 || response.status === 403) {
      // The host restarted since we connected: its token and our cookie are stale.
      this.session = null;
      session = await this.ensure();
      response = await this.post(session, body, signal);
    }
    if (!response.ok || !response.body) {
      throw new Error(`The team engine answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
    }
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(part, { stream: true });
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end < 0) break;
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const name = /^event: (.*)$/m.exec(block)?.[1];
        const payload = /^data: (.*)$/m.exec(block)?.[1];
        if (name === undefined || payload === undefined) continue;
        let data: unknown = payload;
        try {
          data = JSON.parse(payload);
        } catch {
          /* keep the raw text */
        }
        yield { name, data };
      }
    }
  }

  private post(session: Session, body: unknown, signal: AbortSignal): Promise<Response> {
    return fetch(`${session.base}/api/stage/turn`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: session.cookie },
      body: JSON.stringify(body),
      signal,
    });
  }
}

let shared: { dir: string; host: TeamHost } | null = null;

/** One host client per instance folder for the life of the server. */
export function teamHost(dir: string): TeamHost {
  if (!shared || shared.dir !== dir) shared = { dir, host: new TeamHost(dir) };
  return shared.host;
}
