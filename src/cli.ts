import type { CliDocSpec, PluginCliHost, PluginContext } from "@windline/sdk";
import { catalog, describe } from "./models.js";

export const piCliDoc: CliDocSpec = {
  title: "Windline Pi",
  command: "windline plugin pi",
  sections: [{ title: "Catalog", commands: [
    { name: "models", hint: "List available Pi models", args: "[--json]" },
  ] }],
};

export function runPiCli(context: PluginContext, args: readonly string[], cli?: PluginCliHost): number | Promise<number> {
  const topic = cli ? cli.parseHelpTopic(args, piCliDoc)
    : args[0] === "help" ? args.slice(1)
      : args.length === 1 && ["--help", "-h"].includes(args[0]!) ? []
        : args.length === 2 && ["--help", "-h"].includes(args[1]!) ? [args[0]!] : undefined;
  if (topic) {
    if (cli) {
      const rendered = cli.renderHelp(piCliDoc, topic);
      if (rendered) { cli.io.out(rendered); return 0; }
      return cli.printUsageError("Unknown help topic.", piCliDoc, []);
    }
    console.log("Usage: windline plugin pi models [--json]"); return 0;
  }
  if (!args.length && cli?.interactive) {
    return cli.browseMenu(piCliDoc).then((selected) => selected ? runPiCli(context, selected, cli) : 0)
      .catch((error) => cli.isCancelled(error) ? cli.printError(error) : cli.printError(error));
  }
  if (args[0] !== "models" || args.length > 2 || (args[1] && args[1] !== "--json")) {
    if (cli?.interactive) return cli.printUsageError("Use models with an optional --json flag.", piCliDoc, ["models"]);
    console.log("Usage: windline plugin pi models [--json]");
    return !args.length || args[0] === "--help" ? 0 : 2;
  }
  const list = Array.from(catalog(context), ([id, { model }]) => describe(id, model));
  if (args[1]) {
    const text = JSON.stringify(list);
    if (cli) cli.io.out(text); else console.log(text);
  }
  else if (!list.length) {
    const line = cli?.ui.color ? cli.emptyHint("No models returned.") : "No models returned.";
    if (cli) cli.io.out(line); else console.log(line);
  } else if (cli?.ui.color) {
    cli.io.out(cli.table(["ID", "Label"], list.map((model) => [model.id, model.label])));
  } else {
    const text = list.map((model) => model.id).join("\n");
    if (cli) cli.io.out(text); else console.log(text);
  }
  return 0;
}
