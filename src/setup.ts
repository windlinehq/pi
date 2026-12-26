import type { ConfigPatch, ConfigRecord, PluginCliHost, PluginContext } from "@windline/sdk";
import { apiKey, catalog, models, validateConfig } from "./models.js";

async function checkProvider(context: PluginContext, cli: PluginCliHost, provider: string) {
  const entries = [...catalog(context).values()].filter(({ model }) => model.provider === provider);
  const first = entries[0];
  if (!first) {
    cli.io.out("No models are configured for this provider.");
    return;
  }
  try {
    await apiKey(context, first.config, AbortSignal.timeout(10_000));
    cli.io.out("A credential is available to this CLI process.");
  } catch {
    cli.io.out("The credential is unavailable. Check the environment variable or secret access.");
  }
  cli.io.out(`${entries.length} model(s) are configured. Run windline plugin pi models to see their IDs.`);
}

export async function setupPi(
  context: PluginContext,
  cli: PluginCliHost,
  setupConfig?: { patch(input: ConfigPatch): Promise<void> },
): Promise<number> {
  const { prompts, io } = cli;
  const task = await prompts.select("Pi setup", [
    { value: "configure", label: "Configure a provider" },
    { value: "check", label: "Check an existing provider" },
    { value: "exit", label: "Exit" },
  ]);
  if (task === "exit") return 0;
  if (task === "configure" && !setupConfig) {
    io.err("Update Windline Core to save provider settings here, or set apiKeyEnv or apiKeySecret under windline-pi.providers in config.toml.");
    return 1;
  }

  const config = context.config.get();
  const providers = (config.providers ?? {}) as Record<string, ConfigRecord>;
  const choices = models.getProviders().flatMap(({ id, name, auth }) => {
    if (!auth.apiKey || !models.getModels(id).length) return [];
    const configured = Object.hasOwn(providers, id);
    if (task === "check" && !configured) return [];
    return [{ value: id, label: `${name} (${id})`, ...(configured && { hint: "Configured" }) }];
  });
  if (!choices.length) {
    io.out("No Pi providers are configured. Choose Configure a provider in setup.");
    return 0;
  }
  const id = await prompts.select("Pi provider", choices, true);
  if (!choices.some(({ value }) => value === id)) throw new Error("Invalid Pi provider.");
  if (task === "check") {
    await checkProvider(context, cli, id);
    return 0;
  }
  if (Object.entries(providers).some(([other, entry]) => other !== id && Object.hasOwn(entry, "apiKey"))) {
    io.err("Another provider uses a literal key. Edit this provider's reference directly in config.toml.");
    return 1;
  }
  const previous = Object.hasOwn(providers, id) ? providers[id] : undefined;
  const source = await prompts.select("Where should Windline get the key?", [
    { value: "apiKeyEnv", label: "Environment variable name", ...(previous?.apiKeyEnv && { hint: "Current source" }) },
    { value: "apiKeySecret", label: "Windline secret reference", ...(previous?.apiKeySecret && { hint: "Current source" }) },
  ] as const);
  const validate = (value: string) => source === "apiKeyEnv"
    ? (/^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? undefined : "Enter a variable name.")
    : (/^secret:[^:\s]+(?::[^:\s]+)?$/.test(value) ? undefined : "Use secret:<id> or secret:<id>:<secret-provider>.");
  const reference = await prompts.text(source === "apiKeyEnv" ? "Environment variable name" : "Windline secret reference", { validate });
  if (validate(reference)) throw new Error("Invalid Pi credential reference.");
  const available = models.getModels(id);
  const modelScope = await prompts.select("Which models should Windline list?", [
    ...(previous ? [{ value: "keep", label: "Keep the current model selection" }] : []),
    { value: "all", label: "All bundled models for this provider" },
    { value: "restrict", label: "Select specific models" },
  ]);
  const selected = modelScope === "keep" ? previous?.models
    : modelScope === "restrict" ? await prompts.multiselect("Pi models", available.map(({ id, name }) => ({ value: id, label: `${name} (${id})` })), {
      required: true,
      ...(Array.isArray(previous?.models) && { initialValues: available.filter(m => (previous.models as readonly unknown[]).includes(m.id)).map(m => m.id) }),
    }) : undefined;
  if (modelScope === "restrict" && (!Array.isArray(selected) || !selected.length)) throw new Error("Choose at least one Pi model.");
  const { baseURL } = previous ?? {};
  const entry = { [source]: reference, ...(baseURL !== undefined && { baseURL }), ...(selected !== undefined && { models: selected }) };
  const next = { ...providers, [id]: entry };
  validateConfig({ providers: next });
  const alternate = source === "apiKeyEnv" ? "apiKeySecret" : "apiKeyEnv";
  if (previous?.[source] === reference && previous[alternate] === undefined && previous.apiKey === undefined &&
      JSON.stringify(previous.models) === JSON.stringify(selected)) {
    io.out("These settings are already saved.");
  } else {
    const edit = previous ? "Update" : "Save";
    if (!await prompts.confirm(`${edit} provider settings for ${id}?`, false)) return 0;
    await setupConfig!.patch({ providers: next });
    io.out("Saved Pi provider settings.");
    if (source === "apiKeyEnv") io.out("Make the variable available to the runtime process.");
    else io.out("Grant the Pi plugin access to the referenced secret.");
    io.out("If the running runtime still shows the old catalog, use windline plugin reload pi. If it is stopped, start it with windline runtime.");
  }
  await checkProvider(context, cli, id);
  return 0;
}
