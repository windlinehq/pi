import { describe, expect, it } from "bun:test";
import type { CliPrompts, ConfigPatch, ConfigRecord, PluginCliHost, PluginContext } from "@windline/sdk";
import { createPluginCliHost } from "@windline/core";
import { runPiCli } from "../src/cli.js";

describe("Pi CLI", () => {
  it("saves only references after confirmation and preserves other provider settings", async () => {
    let config: ConfigRecord = { providers: { anthropic: { apiKeyEnv: "OTHER_FIXTURE" } } };
    const context = { config: { get: () => config } } as unknown as PluginContext;
    const args = ["setup"];
    const lines: string[] = [];
    let confirmed = false;
    let writes = 0;
    const keys = ["configure", "openai", "apiKeyEnv", "all"];
    const prompts: CliPrompts = {
      async select<T extends string>(_message: string, options: readonly { value: T }[]) {
        const value = keys.shift();
        const choice = options.find((option) => option.value === value);
        if (!choice) throw new Error("Unexpected selection");
        return choice.value;
      },
      async text() { return "WINDLINE_PI_FIXTURE_KEY"; },
      async multiselect() { throw new Error("Unexpected model prompt"); },
      async password() { throw new Error("Unexpected password prompt"); },
      async confirm(_message, initial) { expect(initial).toBe(false); return confirmed; },
    };
    const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
    const cli = createPluginCliHost({ interactive: true, io, prompts });
    const piped = createPluginCliHost({ interactive: false, io, prompts });
    const invocation = { userId: "root", setupConfig: { async patch(input: ConfigPatch) {
      config = { ...config, ...input };
      writes++;
    } } };
    expect(await runPiCli(context, ["setup", "--help"], cli, invocation)).toBe(0);
    expect(await runPiCli(context, ["setup", "--json"], cli, invocation)).toBe(2);
    expect(await runPiCli(context, args, piped, invocation)).toBe(2);
    expect(await runPiCli(context, args, cli, invocation)).toBe(0);
    expect(writes).toBe(0);
    confirmed = true;
    keys.push("configure", "openai", "apiKeyEnv", "all");
    expect(await runPiCli(context, args, cli, invocation)).toBe(0);
    expect(config).toEqual({ providers: { anthropic: { apiKeyEnv: "OTHER_FIXTURE" }, openai: { apiKeyEnv: "WINDLINE_PI_FIXTURE_KEY" } } });
    expect(lines.join("\n")).toContain("windline plugin reload pi");
    expect(writes).toBe(1);
    keys.push("configure", "openai", "apiKeyEnv", "keep");
    expect(await runPiCli(context, args, cli, invocation)).toBe(0);
    expect(writes).toBe(1);
    expect(lines.join("\n")).toContain("These settings are already saved.");
  });

  it("guards older Core and never submits a legacy literal key with other provider settings", async () => {
    const literal = "private-legacy-pi-fixture";
    let reads = 0;
    const context = { config: { get() {
      reads++;
      return { providers: { anthropic: { apiKey: literal } } };
    } } } as unknown as PluginContext;
    const lines: string[] = [];
    const prompts: CliPrompts = {
      async select<T extends string>(message: string) { return (message === "Pi setup" ? "configure" : "openai") as T; },
      async text() { throw new Error("Unexpected text prompt"); },
      async password() { throw new Error("Unexpected password prompt"); },
      async multiselect() { throw new Error("Unexpected model prompt"); },
      async confirm() { throw new Error("Unexpected confirmation"); },
    };
    const cli = createPluginCliHost({ interactive: true, prompts, io: { out: (line) => lines.push(line), err: (line) => lines.push(line) } });
    expect(await runPiCli(context, ["setup"], cli, { userId: "root" })).toBe(1);
    expect(reads).toBe(0);
    let patches = 0;
    expect(await runPiCli(context, ["setup"], cli, { userId: "root", setupConfig: { async patch() { patches++; } } })).toBe(1);
    expect(patches).toBe(0);
    expect(lines.join("\n")).not.toContain(literal);
    expect(lines.join("\n")).toContain("Edit this provider's reference directly");
  });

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
