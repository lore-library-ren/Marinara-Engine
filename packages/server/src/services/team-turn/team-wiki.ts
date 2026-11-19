// ──────────────────────────────────────────────
// Team turn: a chat's lorebooks as the lore agent's wiki
// ──────────────────────────────────────────────
// One Markdown page per enabled entry of every lorebook that applies to the chat, written
// under the DSH instance folder (never into Marinara's data). Pages are rewritten only when
// the entries change; the version tells the engine when its lore agent needs a fresh index.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { filterRelevantLorebooks } from "../lorebook/index.js";
import { resolveLorebookScopeExclusions } from "../lorebook/game-lorebook-scope.js";

interface BookLike {
  id: string;
  enabled?: boolean;
  [key: string]: unknown;
}

interface EntryLike {
  id: string;
  lorebookId: string;
  name?: string | null;
  description?: string | null;
  content?: string | null;
  keys?: string[] | null;
  secondaryKeys?: string[] | null;
  enabled?: boolean | null;
}

export interface LoreSource {
  list(): Promise<unknown[]>;
  listEntriesByLorebooks(ids: string[]): Promise<unknown[]>;
}

export interface ChatScope {
  chatId: string;
  chatMode: string;
  characterIds: string[];
  personaId: string | null;
  metadata: Record<string, unknown>;
  characterName: string;
  personaName: string;
}

export interface TeamWiki {
  dir: string;
  version: string;
  pages: number;
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").replace(/,/g, ";").trim();

function macros(text: string, scope: ChatScope): string {
  return text
    .replace(/\{\{char\}\}/gi, scope.characterName)
    .replace(/\{\{user\}\}/gi, scope.personaName)
    .replace(/\{\{[^{}]*\}\}/g, "")
    .trim();
}

/** The chat's lore as wiki pages, rebuilt only when its entries changed. */
export async function prepareTeamWiki(root: string, source: LoreSource, scope: ChatScope): Promise<TeamWiki> {
  const books = (await source.list()) as BookLike[];
  const activeLorebookIds = Array.isArray(scope.metadata.activeLorebookIds)
    ? (scope.metadata.activeLorebookIds as unknown[]).map(String)
    : [];
  const relevant = filterRelevantLorebooks(
    books as never,
    {
      chatId: scope.chatId,
      characterIds: scope.characterIds,
      personaId: scope.personaId,
      activeLorebookIds,
      ...resolveLorebookScopeExclusions(scope.chatMode, scope.metadata),
    } as never,
  ) as unknown as BookLike[];
  const entries = (await source.listEntriesByLorebooks(relevant.map((book) => book.id))) as EntryLike[];

  // Books repeat entries; keep one page per distinct body.
  const drafts: Array<{
    handle: string;
    title: string;
    summary: string;
    keys: string[];
    body: string;
    related: string[];
  }> = [];
  const byTitle = new Map<string, string>();
  const seen = new Set<string>();
  const handles = new Set<string>();
  for (const entry of entries) {
    if (entry.enabled === false) continue;
    const body = macros(entry.content ?? "", scope);
    if (body === "") continue;
    const digest = createHash("sha256").update(body).digest("hex");
    if (seen.has(digest)) continue;
    seen.add(digest);
    const title = oneLine(macros(entry.name ?? "", scope)) || "Untitled";
    let handle =
      title
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 60) || "entry";
    for (let n = 2; handles.has(handle); n++) handle = `${handle.replace(/-\d+$/, "")}-${n}`;
    handles.add(handle);
    const summary = oneLine(macros(entry.description ?? "", scope)) || oneLine(body).slice(0, 220);
    const keys = [...(entry.keys ?? []), ...(entry.secondaryKeys ?? [])]
      .map((key) => oneLine(macros(key, scope)))
      .filter(Boolean);
    // An entry may end with "See also: Title; Title", naming other entries; those become the page's links.
    const related = (/^See also:\s*(.+)$/im.exec(body)?.[1] ?? "")
      .split(";")
      .map((name) => oneLine(name).toLowerCase())
      .filter(Boolean);
    byTitle.set(title.toLowerCase(), handle);
    drafts.push({ handle, title, summary, keys, body, related });
  }
  const pages = drafts.map((page) => {
    const links = [...new Set(page.related.flatMap((name) => byTitle.get(name) ?? []))].filter(
      (h) => h !== page.handle,
    );
    return {
      handle: page.handle,
      text: `---\nhandle: ${page.handle}\ntitle: ${page.title}\nsummary: ${page.summary}\nkeys: ${page.keys.join(", ")}\nlinks: ${links.join(", ")}\n---\n${page.body}\n`,
    };
  });

  const version = createHash("sha256")
    .update(pages.map((page) => page.text).join("\u0000"))
    .digest("hex")
    .slice(0, 16);
  const dir = join(root, "wiki", scope.chatId.replace(/[^A-Za-z0-9_-]/g, "_"));
  const stampPath = join(dir, ".version");
  if (!existsSync(stampPath) || readFileSync(stampPath, "utf8") !== version) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const page of pages) writeFileSync(join(dir, `${page.handle}.md`), page.text);
    writeFileSync(stampPath, version);
  }
  return { dir, version, pages: pages.length };
}
