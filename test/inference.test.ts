import { afterEach, expect, test } from "bun:test";
import { fauxAssistantMessage as reply, fauxProvider, fauxThinking, fauxToolCall, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import type { InferenceRunRequest, InferenceRunStartEvent, InferenceStreamEvent, PluginContext } from "@windline/sdk";
import plugin from "../src/index.js";
import { models } from "../src/models.js";

const scope = plugin.scopes["inference@1"];
const call = { caller: "plugin:caller" };
const req: InferenceRunRequest = {
  model: "fixture/one", systemPrompt: "private instructions",
  messages: [{ id: "q", role: "user", parts: [{ type: "text", text: "private question" }] }],
};
const spec = {
  name: "lookup", description: "private description",
  inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
};

function setup(options: {
  deny?: string; cancel?: boolean; edit?: Partial<InferenceRunStartEvent>; secret?: boolean; missingKey?: boolean;
  duringRunStart?: () => void;
} = {}) {
  const fake = fauxProvider({ provider: "fixture", models: [{ id: "one", reasoning: true, input: ["text", "image"] }, { id: "two" }] });
  models.setProvider(fake.provider);
  const events: InferenceStreamEvent[] = [];
  const hooks: unknown[] = [];
  const permissions: unknown[] = [];
  const credentials = options.missingKey ? { apiKeyEnv: "PI_TEST_MISSING_272ad0" } : options.secret ? { apiKeySecret: "secret:key:local" } : { apiKey: "private-key" };
  let configSnapshot: Record<string, unknown> = { providers: { fixture: credentials } };
  plugin.init({
    name: "windline-pi", config: { get: () => configSnapshot },
    scopes: { providers: () => ["local"], call: async () => ({ value: "private-secret" }) },
    tokens: { verifyDelegation: (token: string, { expectedPlugin }: any) => {
      if (token !== "valid" || expectedPlugin !== "windline-pi") throw new Error("private");
    } },
    permissions: { check: (input: any) => {
      permissions.push(input);
      return { allowed: input.permission !== options.deny };
    } },
    emit: async (ref: string, name: string, data: any, run: Function) => {
      hooks.push({ ref, name, data });
      if (options.cancel) return { cancelled: true };
      options.duringRunStart?.();
      hooks.push(await run({ data: { ...data, ...options.edit } }));
      return { cancelled: false };
    },
  } as unknown as PluginContext);
  return {
    fake, hooks, permissions, events,
    setConfig: (next: Record<string, unknown>) => { configSnapshot = next; },
    onEvent: (e: InferenceStreamEvent) => { events.push(e); },
  };
}

afterEach(() => {
  plugin.unload();
  models.deleteProvider("fixture");
});

test("Pi runs a mediated tool loop with private deltas, cumulative usage and redacted hooks", async () => {
  const { fake, hooks, events, onEvent, permissions } = setup({ secret: true, edit: { effort: "max", maxOutputTokens: 123 } });
  const requests: TranscriptContext[] = [];
  let settings: any;
  fake.setResponses([
    (ctx, opts) => {
      requests.push(ctx);
      settings = opts;
      return reply([fauxThinking("private thinking"), fauxToolCall("lookup", { value: "private input" }, { id: "t" })], { stopReason: "toolUse" });
    },
    ctx => { requests.push(ctx); return reply("private answer"); },
  ]);
  const calls: unknown[] = [];
  const result = await scope.run(call, { ...req, delegation: "valid" }, {
    tools: { list: () => [spec], call: async (id, name, input, signal) => {
      calls.push({ id, name, input, aborted: signal.aborted });
      return { content: [{ type: "resource", uri: "data:example", text: "private result" }] };
    } }, onEvent,
  });
  expect(result).toMatchObject({ reason: "stop", text: "private answer", reasoning: "private thinking", effortUsed: "high" });
  expect(settings).toMatchObject({ apiKey: "private-secret", maxTokens: 123, reasoning: "high" });
  expect(permissions).toEqual(["inference.run", "inference.providers.windline-pi.run"].map(permission =>
    ({ permission, caller: call.caller, delegation: "valid" })));
  expect(getCurrentTools(requests[0].messages).map(t => t.name)).toEqual(["lookup"]);
  expect(calls).toEqual([{ id: "t", name: "lookup", input: { value: "private input" }, aborted: false }]);
  expect(JSON.stringify(requests[1])).toContain("private result");
  expect(events.filter(e => e.type.startsWith("tool_call"))).toMatchObject([
    { type: "tool_call_start", callId: "t", mediation: "windline" },
    { type: "tool_call_end", callId: "t", mediation: "windline" },
  ]);
  const usages = events.filter(e => e.type === "usage");
  expect(usages).toHaveLength(2);
  expect(result.usage!.inputTokens).toBeGreaterThan(usages[0].usage.inputTokens);
  expect(events.at(-1)).toMatchObject({ type: "finish", reason: "stop", effortUsed: "high", usage: result.usage });
  expect(JSON.stringify(hooks)).not.toContain("private");
  expect(hooks[1]).toMatchObject({ reason: "stop", effortUsed: "high" });
});

test("handoff preserves tool history, compaction and current images while skipping prior thinking and files", async () => {
  const { fake } = setup();
  let seen: TranscriptContext | undefined;
  fake.setResponses([ctx => { seen = structuredClone(ctx); return reply("ok"); }]);
  const image = { type: "attachment_ref", kind: "image", sizeBytes: 3, mimeType: "image/png" } as const;
  const entries: NonNullable<InferenceRunRequest["handoff"]>["entries"] = [];
  function add(role: typeof entries[number]["role"], parts: typeof entries[number]["parts"]) {
    const seq = entries.length + 1;
    entries.push({ role, parts, seq, createdAt: seq, hash: String(seq), id: String(seq),
      kind: seq === 1 ? "compaction" : "message", status: "completed" });
  }
  add("system", [{ type: "compaction", owner: "plugin", summary: "saved summary", coversThroughMessageId: "prior" }]);
  add("user", [{ ...image, attachmentId: "old" }]);
  add("assistant", [{ type: "reasoning", text: "hidden" }, { type: "tool_call", callId: "call", name: "lookup", input: {} }]);
  add("tool", [{ type: "tool_result", callId: "call", name: "lookup", content: [{ type: "text", text: "old result" }] }]);
  add("user", [{ ...image, attachmentId: "new" }]);
  const handoff = { version: 1 as const, target: { provider: "windline-pi", model: req.model }, sessionId: "s", entries,
    input: { fromEntryId: "5" }, tools: [] };
  const reads: string[] = [];
  const result = await scope.run(call, { model: req.model, handoff }, {
    attachments: { read: async id => { reads.push(id); return { data: "YWJj", mimeType: image.mimeType }; } },
  });
  expect(result.reason).toBe("stop");
  expect(reads).toEqual(["new"]);
  expect(seen!.messages.map(m => m.role)).toEqual(["user", "user", "assistant", "toolResult", "user"]);
  expect(JSON.stringify(seen)).not.toContain("hidden");
  for (const value of ["saved summary", "old result", "YWJj"]) expect(JSON.stringify(seen)).toContain(value);
  handoff.input.fromEntryId = "missing";
  expect((await scope.run(call, { model: req.model, handoff })).error?.code).toBe("invalid_request");
});

test("permissions, delegation, malformed input and RunStart veto fail before dispatch", async () => {
  const { fake, onEvent, events } = setup({ deny: "inference.providers.windline-pi.run" });
  expect((await scope.run(call, req, { onEvent })).error?.code).toBe("permission_denied");
  expect(events).toHaveLength(1);
  expect(fake.state.callCount).toBe(0);
  const blocked = setup({ cancel: true });
  expect((await scope.run(call, req)).error?.code).toBe("permission_denied");
  expect((await scope.run(call, { ...req, delegation: "wrong" })).error?.code).toBe("permission_denied");
  expect((await scope.run(call, { ...req, messages: [] })).error?.code).toBe("invalid_request");
  expect(blocked.hooks).toHaveLength(1);
  expect(blocked.fake.state.callCount).toBe(0);
  const edited = setup({ edit: { model: "openai/gpt-4o-mini" } });
  expect((await scope.run(call, req)).error?.code).toBe("model_not_found");
  expect(edited.fake.state.callCount).toBe(0);
});

test("output schemas are checked and provider failures stay private", async () => {
  const { fake, hooks } = setup();
  fake.setResponses([reply('{"ok":true}'), reply("{}"), reply("", { stopReason: "error", errorMessage: "429 private" })]);
  const input = { ...req, outputSchema: { type: "object", required: ["ok"] } };
  expect((await scope.run(call, input)).structuredOutput).toEqual({ ok: true });
  expect((await scope.run(call, input)).error?.code).toBe("provider_error");
  const failed = await scope.run(call, req);
  expect(failed.error).toMatchObject({ code: "rate_limit", retryable: true });
  expect(JSON.stringify([failed, hooks])).not.toContain("private");
});

for (const action of ["abort", "unload"]) test(`${action} settles once even when a tool ignores cancellation`, async () => {
  const { fake, events, onEvent } = setup();
  const controller = new AbortController();
  fake.setResponses([reply(fauxToolCall("lookup", { value: "hello" }), { stopReason: "toolUse" })]);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const result = await scope.run(call, req, {
    signal: controller.signal, onEvent, tools: { list: () => [spec], call: async () => {
      if (action === "abort") controller.abort();
      else plugin.unload();
      await wait;
      return { content: [] };
    } },
  });
  release();
  await Bun.sleep(5);
  expect(result.reason).toBe("cancelled");
  expect(events.filter(e => e.type === "finish")).toHaveLength(1);
  expect(events.at(-1)).toMatchObject({ type: "finish", reason: "cancelled" });
  expect(fake.state.callCount).toBe(1);
});

test("catalog and dispatch only use explicit Windline credentials", async () => {
  const hostKey = process.env.OPENAI_API_KEY;
  try {
    process.env.OPENAI_API_KEY = "unrelated";
    const permissions = { check: () => ({ allowed: true }) };
    plugin.init({ config: { get: () => ({}) }, permissions } as unknown as PluginContext);
    expect(await scope.listModels(call)).toEqual([]);
    const { fake } = setup({ missingKey: true });
    expect((await scope.run(call, req)).error?.code).toBe("auth");
    expect(fake.state.callCount).toBe(0);
    expect(() => plugin.init({ config: { get: () => ({ providers: {
      fixture: { apiKey: "key", baseURL: "http://example.com" },
    } }) } } as unknown as PluginContext)).toThrow("HTTPS");
  } finally {
    if (hostKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = hostKey;
  }
});

test("committed config refreshes model discovery and new runs from stable snapshots", async () => {
  let applyLiveConfig = false;
  const { fake, setConfig: updateConfig } = setup({
    duringRunStart: () => {
      if (applyLiveConfig) updateConfig({ providers: { fixture: { apiKey: "private-key", models: ["two"] } } });
    },
  });
  updateConfig({ providers: { fixture: { apiKey: "private-key", models: ["one"] } } });
  fake.setResponses([reply("first snapshot"), reply("reloaded snapshot")]);
  expect((await scope.listModels(call)).map(model => model.id)).toEqual(["fixture/one"]);

  applyLiveConfig = true;
  expect((await scope.run(call, req)).text).toBe("first snapshot");
  expect((await scope.listModels(call)).map(model => model.id)).toEqual(["fixture/two"]);
  expect((await scope.run(call, { ...req, model: "fixture/two" })).text).toBe("reloaded snapshot");
});

test("provider settings are live but stay out of editable client config", async () => {
  const manifest = await Bun.file(new URL("../windline.json", import.meta.url)).json();
  const providerField = manifest.config.properties.providers;
  expect(providerField["x-windline"].live).toBe(true);
  expect(providerField["x-windline"].editable).not.toBe(true);
  expect(Object.keys(plugin.config ?? {})).toEqual(["validate"]);
});

test("rejects malformed schemas, attachments and native tools before invoking Pi", async () => {
  const { fake, hooks } = setup();
  const badRequests: InferenceRunRequest[] = [
    { ...req, outputSchema: { type: "invalid" } },
    { ...req, allowNativeTools: true },
    { ...req, messages: [{ id: "q", role: "user", parts: [{ type: "image", mimeType: "image/png", data: "?" }] }] },
  ];
  for (const input of badRequests) expect((await scope.run(call, input)).error?.code).toBe("invalid_request");
  expect(hooks).toHaveLength(0);
  expect(fake.state.callCount).toBe(0);
});

test("mid-stream cancellation keeps partial text and suppresses later deltas", async () => {
  const { fake, events, onEvent } = setup();
  const controller = new AbortController();
  fake.setResponses([reply("An answer that arrives in several chunks.")]);
  const result = await scope.run(call, req, {
    signal: controller.signal,
    onEvent(e) {
      onEvent(e);
      if (e.type === "text_delta") controller.abort();
    },
  });
  expect(result.reason).toBe("cancelled");
  expect(result.text.length).toBeGreaterThan(0);
  expect(events).toEqual([{ type: "text_delta", text: result.text }, { type: "finish", reason: "cancelled" }]);
});

test("invalid tool arguments stay inside Pi, and bridge failures return safely to the loop", async () => {
  const { fake, onEvent, events } = setup();
  const requests: string[] = [];
  fake.setResponses([
    reply(fauxToolCall("lookup", {}), { stopReason: "toolUse" }),
    reply(fauxToolCall("lookup", { value: "valid" }), { stopReason: "toolUse" }),
    ctx => { requests.push(JSON.stringify(ctx)); return reply("done"); },
  ]);
  let calls = 0;
  const result = await scope.run(call, req, {
    tools: { list: () => [spec], call: async () => { calls++; throw new Error("sensitive details"); } }, onEvent,
  });
  expect(calls).toBe(1);
  expect(result.text).toBe("done");
  expect(events.filter(e => e.type === "tool_call_end")).toMatchObject([{ result: { isError: true } }]);
  expect(requests[0]).toContain("Windline tool execution failed");
  expect(JSON.stringify([events, requests, result])).not.toContain("sensitive details");
});
