import { describe, expect, it } from "bun:test";
import type { CliPrompts, PluginCliHost, PluginContext } from "@windline/sdk";
import { createPluginCliHost } from "@windline/core";
import { runPiCli } from "../src/cli.js";

describe("Pi CLI", () => {
  it("uses the injected menu and lists models in plain terminal mode", async () => {
    const output: string[] = [];
    const prompts: CliPrompts = {
      async select<T extends string>(_message: string, options: readonly { value: T }[]) {
        expect(options.map((option) => String(option.value))).toContain("models");
        return "models" as T;
      },
      async multiselect() { return []; }, async text() { return ""; },
      async password() { return ""; }, async confirm() { return false; },
    };
    const cli = createPluginCliHost({ interactive: true, io: { out: (line) => output.push(line), err: () => {} }, prompts });
    const context = { config: { get: () => ({ providers: { openai: { apiKey: "fixture", models: ["gpt-5.4-mini"] } } }) } } as unknown as PluginContext;
    expect(await runPiCli(context, [], cli)).toBe(0);
    expect(output.join("\n")).toContain("openai/gpt-5.4-mini");
    expect(await runPiCli(context, ["models", "--json"])).toBe(0);
  });

  it("exits a cancelled menu before reading provider configuration", async () => {
    let reads = 0;
    const context = { config: { get: () => { reads++; return {}; } } } as unknown as PluginContext;
    const base = createPluginCliHost({ interactive: true, io: { out: () => {}, err: () => {} } });
    const cli = { ...base, async browseMenu() { return undefined; } } as PluginCliHost;
    expect(await runPiCli(context, [], cli)).toBe(0);
    expect(reads).toBe(0);
  });
});
