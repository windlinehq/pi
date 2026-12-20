import { getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { REASONING_EFFORTS, type ConfigRecord, type ModelInfo, type PluginContext, type ReasoningEffort } from "@windline/sdk";
import { PiError } from "./errors.js";

export const PROVIDER = "windline-pi";
export type PiModel = Model<Api>;

interface ProviderConfig {
  apiKey?: string;
  apiKeyEnv?: string;
  apiKeySecret?: string;
  baseURL?: string;
  models?: string[];
}

// Only explicitly configured credentials can open a provider to Windline callers.
export const models = builtinModels({
  authContext: { env: async () => undefined, fileExists: async () => false },
});

function endpoint(value: string): string {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new Error("Pi baseURL requires HTTPS or loopback HTTP without credentials, query, or fragment.");
  }
  return url.href.replace(/\/$/, "");
}

function catalogFromConfig(values: ConfigRecord) {
  const entries = new Map<string, { model: PiModel; config: ProviderConfig }>();
  const providers = values.providers as Record<string, ProviderConfig> | undefined;
  for (const [id, config] of Object.entries(providers ?? {})) {
    if (!models.getProvider(id)?.auth.apiKey) throw new Error(`Pi requires a built-in API key provider. Check provider ${id}.`);
    const baseUrl = config.baseURL && endpoint(config.baseURL);
    const available = models.getModels(id);
    const selected = config.models ?? available.map(model => model.id);
    for (const name of selected) {
      const model = models.getModel(id, name);
      if (!model) throw new Error(`Unknown Pi model ${id}/${name}.`);
      entries.set(`${id}/${name}`, { model: baseUrl ? { ...model, baseUrl } : model, config });
    }
  }
  return entries;
}

export function resolveConfiguredModel(
  values: ConfigRecord,
  modelId: string,
): { model: PiModel; config: ProviderConfig } | undefined {
  const providers = values.providers as Record<string, ProviderConfig> | undefined;
  if (!providers) return undefined;
  const slash = modelId.indexOf("/");
  let providerId: string | undefined;
  let name: string | undefined;
  if (slash > 0 && Object.hasOwn(providers, modelId.slice(0, slash))) {
    providerId = modelId.slice(0, slash);
    name = modelId.slice(slash + 1);
  } else {
    for (const id of Object.keys(providers)) {
      if (modelId.startsWith(`${id}/`)) {
        providerId = id;
        name = modelId.slice(id.length + 1);
        break;
      }
    }
  }
  if (!providerId || !name) return undefined;
  const config = providers[providerId];
  if (!config) return undefined;
  if (!models.getProvider(providerId)?.auth.apiKey) {
    throw new Error(`Pi requires a built-in API key provider. Check provider ${providerId}.`);
  }
  const baseUrl = config.baseURL && endpoint(config.baseURL);
  if (config.models !== undefined && !config.models.includes(name)) return undefined;
  const model = models.getModel(providerId, name);
  if (!model) {
    if (config.models !== undefined) throw new Error(`Unknown Pi model ${providerId}/${name}.`);
    return undefined;
  }
  return { model: baseUrl ? { ...model, baseUrl } : model, config };
}

export function catalog(context: PluginContext) {
  return catalogFromConfig(context.config.get());
}

export function validateConfig(config: ConfigRecord): void {
  catalogFromConfig(config);
}

function efforts(model: PiModel) {
  const levels = getSupportedThinkingLevels(model);
  return REASONING_EFFORTS.filter(level => levels.includes(level));
}

export function describe(id: string, model: PiModel): ModelInfo {
  return {
    provider: PROVIDER, id, label: `${model.name} (${model.provider})`,
    supportsTools: true, supportsStreaming: true, supportsImages: model.input.includes("image"),
    supportsStructuredOutput: true, supportsFast: false,
    contextWindow: model.contextWindow, maxOutputTokens: model.maxTokens,
    efforts: efforts(model),
  };
}

export function effortFor(model: PiModel, requested?: ReasoningEffort) {
  if (!requested) return undefined;
  const supported = efforts(model);
  return supported.find(level => REASONING_EFFORTS.indexOf(level) >= REASONING_EFFORTS.indexOf(requested)) ?? supported.at(-1);
}

export async function apiKey(context: PluginContext, config: ProviderConfig, signal: AbortSignal): Promise<string> {
  let key = config.apiKeyEnv ? process.env[config.apiKeyEnv] : config.apiKey;
  if (config.apiKeySecret) {
    const [, id, selected] = config.apiKeySecret.split(":");
    for (const provider of context.scopes.providers("secret@1")) {
      if (selected && selected !== provider) continue;
      signal.throwIfAborted();
      try {
        const result = await context.scopes.call("secret@1", provider, "get", { id }) as { value?: string };
        if (result?.value) { key = result.value; break; }
      } catch { /* Keep secret provider failures private. */ }
    }
  }
  if (typeof key !== "string" || !key.trim() || /[\x00-\x1f\x7f]/.test(key)) {
    throw new PiError("auth", "The configured Pi API key is unavailable.");
  }
  return key;
}
