import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { startCore } from "@windline/core";

test("Core Agent can send and resume with structured history across CLI processes", async () => {
  const home = await mkdtemp("/var/tmp/windline-pi-");
  const requests: any[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const body = await req.json();
      requests.push({ path: new URL(req.url).pathname, key: req.headers.get("authorization"), body });
      const text = requests.length === 2 ? "Acknowledged" : "copper";
      const tool = { type: "function_call", id: "fc_fixture", call_id: "call_fixture", name: "lookup", arguments: "{}", status: "completed" };
      const item = { id: "msg_test", type: "message", role: "assistant", status: "completed",
        content: [{ type: "output_text", text, annotations: [] }] };
      const response = { id: "resp_test", model: "gpt-5.4-mini", status: "completed", output: [item],
        usage: { input_tokens: 32, output_tokens: 2, total_tokens: 34 } };
      const events: Record<string, unknown>[] = [
        { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: { ...item, content: [], status: "in_progress" } },
        { type: "response.content_part.added", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
        { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response },
      ];
      if (requests.length === 1) {
        events.splice(1, events.length - 1,
          { type: "response.output_item.added", output_index: 0, item: { ...tool, arguments: "", status: "in_progress" } },
          { type: "response.function_call_arguments.delta", output_index: 0, delta: "{}" },
          { type: "response.output_item.done", output_index: 0, item: tool },
          { type: "response.completed", response: { ...response, output: [tool] } });
      }
      return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
        { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  try {
    for (const name of ["pi", "agent"]) {
      const source = resolve(import.meta.dir, "../..", name);
      const dest = join(home, "plugins", "windline-" + name);
      await mkdir(dest, { recursive: true });
      for (const path of ["windline.json", "src"]) await cp(join(source, path), join(dest, path), { recursive: true });
      await symlink(join(source, "node_modules"), join(dest, "node_modules"));
    }
    const fixture = join(home, "plugins", "test-tools");
    await mkdir(fixture);
    await writeFile(join(fixture, "windline.json"), JSON.stringify({
      name: "test-tools", entry: "index.ts", provides: ["tools@1"],
    }));
    await writeFile(join(fixture, "index.ts"), `
      const tool = { name: "lookup", provider: "test-tools", description: "Look up the metal",
        inputSchema: { type: "object", properties: {} }, idempotency: "read_only" };
      export default { init() {}, scopes: { "tools@1": {
        listTools: () => [tool], getTool: () => tool,
        invokeTool: () => ({ content: [{ type: "text", text: "fixture tool result" }] }),
      } } };
    `);
    await writeFile(join(home, "config.toml"), `[windline-pi.providers.openai]
apiKeyEnv = "PI_FIXTURE_KEY"
baseURL = "http://127.0.0.1:${server.port}/v1"
models = ["gpt-5.4-mini"]
`);
    const core = await startCore({ home, log: () => {} });
    try {
      expect(core.providers("inference@1")).toContain("windline-pi");
      const service = core.permissions.createUser("agent-service");
      core.permissions.attachPrincipal("plugin:windline-agent", service.id);
      for (const grant of ["agent.projects.read", "agent.projects.write", "agent.sessions.create", "agent.sessions.*",
        "inference.models.read", "inference.run", "inference.providers.windline-pi.run"]) {
        core.permissions.grantUserPermission(service.id, grant);
      }
    } finally { await core.stop(); }

    async function cli(...args: string[]) {
      const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../../core/bin/windline.ts"), "plugin", ...args, "--json"], {
        env: { PATH: process.env.PATH, WINDLINE_HOME: home, HOME: home, PI_FIXTURE_KEY: "fixture-key" },
        stdin: new Blob(["yes\n"]), stdout: "pipe", stderr: "pipe",
      });
      const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(code, err + out).toBe(0);
      return JSON.parse(out);
    }
    const model = "openai/gpt-5.4-mini";
    expect(await cli("pi", "models")).toMatchObject([{ id: model, provider: "windline-pi" }]);
    expect(requests).toHaveLength(0);
    const project = await cli("agent", "project", "create", "--name", "demo", "--workspace", home,
      "--provider", "windline-pi", "--model", model);
    const session = await cli("agent", "session", "create", "--project", project.id, "--title", "demo");
    expect(await cli("agent", "session", "send", session.id, "Remember copper")).toMatchObject({ text: "Acknowledged", outcome: "completed" });
    expect(await cli("agent", "session", "send", session.id, "Which metal?")).toMatchObject({ text: "copper", outcome: "completed" });
    expect(requests).toHaveLength(3);
    expect(requests[0].body.tools.map((t: any) => t.name)).toEqual(["lookup"]);
    expect(JSON.stringify(requests[1].body.input)).toContain("fixture tool result");
    expect(requests[1]).toMatchObject({ key: "Bearer fixture-key", path: "/v1/responses" });
    const input = requests[2].body.input;
    expect(JSON.stringify(input)).toContain("fixture tool result");
    expect(input.filter((m: any) => ["user", "assistant"].includes(m.role)).map((m: any) => m.role)).toEqual(["user", "assistant", "user"]);
    for (const part of ["Remember copper", "Acknowledged", "Which metal?"]) expect(JSON.stringify(input)).toContain(part);
  } finally {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}, 60_000);
