/**
 * Custom team turn: Marinara's finished prompt and its provider's own request are handed to a
 * DSH agent team. Pins the prompt split, the request capture (built but never sent), the
 * per-role settings for both wire formats, the lore wiki, and the fallback to the normal turn.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "marinara-team-turn-"));
process.env.DATA_DIR = join(dir, "data");
process.env.NODE_ENV = "test";
process.env.LOG_LEVEL = "silent";

const { captureLlmRequest } = await import("../../packages/server/src/services/llm/base-provider.js");
const { createLLMProvider } = await import("../../packages/server/src/services/llm/provider-registry.js");
const { splitPrompt, escapeTemplateBraces, rolesFromCapture, toResponsesParameters } =
  await import("../../packages/server/src/services/team-turn/team-request.js");
const { prepareTeamWiki } = await import("../../packages/server/src/services/team-turn/team-wiki.js");
const { teamOrProviderStream } = await import("../../packages/server/src/services/team-turn/index.js");

try {
  // ── Prompt split ──
  const names = { character: "Mira", persona: "Ren" };
  const prompt = [
    { role: "system", content: "Preset rules. {{unknown}} stays literal." },
    { role: "user", content: "Hello." },
    { role: "assistant", content: [{ type: "text", text: "Mira waves." }] },
    { role: "system", content: "Injected lore: the bell." },
    { role: "user", content: "I ring the bell." },
  ];
  const split = splitPrompt(prompt, names);
  assert.ok(split);
  assert.equal(split.brief, "Preset rules. { {unknown} } stays literal.\n\nInjected lore: the bell.");
  assert.deepEqual(split.history, [
    { speaker: "Ren", text: "Hello." },
    { speaker: "Mira", text: "Mira waves." },
  ]);
  assert.deepEqual(split.message, { speaker: "Ren", text: "I ring the bell." });
  const withPrefill = [...prompt, { role: "assistant", content: "*" }];
  assert.equal(splitPrompt(withPrefill, names), null, "a trailing assistant message is not her turn");
  assert.equal(splitPrompt(withPrefill, names, { assistantPrefill: true })?.message.text, "I ring the bell.");
  assert.equal(escapeTemplateBraces("{{char}}"), "{ {char} }");

  // ── Capture: the provider builds its request and nothing is sent ──
  // Built the way the generation route builds the capture provider for a custom connection.
  const provider = createLLMProvider("custom", "http://127.0.0.1:9/v1", "sk-team-test");
  const messages = [
    { role: "system" as const, content: "Brief." },
    { role: "user" as const, content: "Go." },
  ];
  const captured = await captureLlmRequest(async () => {
    const stream = provider.chat(messages, {
      model: "glm-5.3-flash",
      temperature: 1,
      topP: 1,
      presencePenalty: 1.5,
      frequencyPenalty: 0.2,
      maxTokens: 20000,
      reasoningEffort: "high",
      customParameters: { thinking: { type: "enabled" } },
      stream: true,
    });
    await stream.next();
  });
  assert.ok(captured, "the request was captured");
  assert.equal(captured.url, "http://127.0.0.1:9/v1/chat/completions");
  const body = captured.body as Record<string, unknown>;
  assert.equal(body.model, "glm-5.3-flash");
  assert.equal(body.presence_penalty, 1.5);

  const roles = rolesFromCapture(captured);
  assert.ok(roles);
  assert.deepEqual(roles.narrator.connection, {
    api: "completions",
    baseUrl: "http://127.0.0.1:9/v1",
    model: "glm-5.3-flash",
    apiKey: "sk-team-test",
  });
  for (const field of ["model", "messages", "stream", "stream_options"]) {
    assert.ok(!(field in roles.narrator.parameters), `${field} is transport, not a setting`);
  }
  assert.equal(roles.narrator.parameters.temperature, 1);
  assert.equal(roles.narrator.parameters.frequency_penalty, 0.2);
  assert.deepEqual(roles.narrator.parameters.thinking, { type: "enabled" }, "custom parameters carry over");
  for (const field of ["temperature", "top_p", "presence_penalty", "frequency_penalty", "max_tokens"]) {
    assert.ok(!(field in roles.helper.parameters), `helpers don't take her prose setting ${field}`);
  }
  assert.deepEqual(roles.helper.parameters.thinking, { type: "enabled" });

  const viaResponses = rolesFromCapture(captured, "responses");
  assert.equal(viaResponses?.narrator.connection.api, "responses");
  assert.equal(viaResponses?.narrator.parameters.max_output_tokens, 20000);
  assert.ok(!("max_tokens" in (viaResponses?.narrator.parameters ?? {})));
  assert.deepEqual(toResponsesParameters({ reasoning_effort: "high" }), { reasoning: { effort: "high" } });
  assert.equal(rolesFromCapture({ url: "http://x/v1/messages", headers: {}, body: { model: "m" } }), null);

  // ── Lore wiki ──
  const books = [
    { id: "book-a", enabled: true, isGlobal: false, characterIds: ["char-1"] },
    { id: "book-b", enabled: true, isGlobal: false, personaId: "persona-9" },
  ];
  let entries = [
    {
      id: "e1",
      lorebookId: "book-a",
      name: "The Bell",
      description: "",
      content: "{{char}} rings it at slack water.",
      keys: ["bell"],
      enabled: true,
    },
    { id: "e2", lorebookId: "book-a", name: "Hidden", content: "Off.", enabled: false },
    { id: "e3", lorebookId: "book-a", name: "Copy", content: "Mira rings it at slack water.", enabled: true },
    { id: "e4", lorebookId: "book-b", name: "The Bell", content: "A second page with the same title.", enabled: true },
  ];
  const source = {
    list: async () => books,
    listEntriesByLorebooks: async (ids: string[]) => entries.filter((entry) => ids.includes(entry.lorebookId)),
  };
  const scope = {
    chatId: "chat-1",
    chatMode: "roleplay",
    characterIds: ["char-1"],
    personaId: null,
    metadata: {},
    characterName: "Mira",
    personaName: "Ren",
  };
  const wiki = await prepareTeamWiki(dir, source, scope);
  assert.equal(wiki.pages, 1, "disabled entries and duplicate bodies are skipped; the persona book doesn't apply");
  assert.match(readFileSync(join(wiki.dir, "the-bell.md"), "utf8"), /Mira rings it at slack water\./);
  const withPersona = await prepareTeamWiki(dir, source, { ...scope, personaId: "persona-9" });
  assert.equal(withPersona.pages, 2);
  assert.ok(existsSync(join(withPersona.dir, "the-bell-2.md")), "titles that collide get distinct handles");
  assert.notEqual(withPersona.version, wiki.version);
  assert.equal((await prepareTeamWiki(dir, source, { ...scope, personaId: "persona-9" })).version, withPersona.version);
  entries = entries.filter((entry) => entry.id !== "e4");
  const changed = await prepareTeamWiki(dir, source, { ...scope, personaId: "persona-9" });
  assert.equal(changed.pages, 1);
  assert.deepEqual(
    readdirSync(changed.dir).filter((name) => name.endsWith(".md")),
    ["the-bell.md"],
    "stale pages are removed",
  );

  // ── Fallback: no team engine means the normal turn, unchanged ──
  process.env.MARINARA_TEAM_DSH_DIR = join(dir, "missing");
  const phases: string[] = [];
  const stream = teamOrProviderStream(
    {
      enabled: true,
      chatId: "chat-1",
      chatMode: "roleplay",
      chatMeta: { teamTurn: true },
      characterIds: ["char-1"],
      personaId: null,
      characterName: "Mira",
      personaName: "Ren",
      assistantPrefill: false,
      captureFrom: () => provider,
      lorebooks: source,
      signal: new AbortController().signal,
      onPhase: (phase) => phases.push(phase),
    },
    async function* () {
      yield "normal ";
      yield "reply";
      return { promptTokens: 1, completionTokens: 2, totalTokens: 3 };
    },
    messages,
    { model: "glm-5.3-flash" },
  );
  let text = "";
  let result = await stream.next();
  while (!result.done) {
    text += result.value;
    result = await stream.next();
  }
  assert.equal(text, "normal reply");
  assert.deepEqual(result.value, { promptTokens: 1, completionTokens: 2, totalTokens: 3 });
  assert.deepEqual(phases, []);

  // An engine folder that can't be started falls back too, after saying so.
  process.env.MARINARA_TEAM_DSH_DIR = dir;
  const fallback = teamOrProviderStream(
    {
      enabled: true,
      chatId: "chat-1",
      chatMode: "roleplay",
      chatMeta: { teamTurn: true },
      characterIds: ["char-1"],
      personaId: null,
      characterName: "Mira",
      personaName: "Ren",
      assistantPrefill: false,
      captureFrom: () => provider,
      lorebooks: source,
      signal: new AbortController().signal,
      onPhase: (phase) => phases.push(phase),
    },
    async function* () {
      yield "normal reply";
    },
    [...messages],
    { model: "glm-5.3-flash", temperature: 1 },
  );
  const first = await fallback.next();
  assert.equal(first.value, "normal reply");
  assert.deepEqual(phases, ["team_lore", "generating"]);
  const log = readFileSync(join(dir, "logs", "turns.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(log.length, 1);
  assert.equal(log[0].ok, false);
  assert.equal(log[0].model, "glm-5.3-flash");
  assert.ok(!JSON.stringify(log[0]).includes("sk-team-test"), "the turn log never holds the key");

  console.log("team-turn regression passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
