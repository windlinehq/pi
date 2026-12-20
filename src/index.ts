import {
  INFERENCE_EDITABLE_FIELDS, inferencePermissions,
  type CallInfo, type InferenceRunEndSummary, type InferenceRunResult, type InferenceRunStartEvent,
  type InferenceScopeProvider, type InferenceStreamEvent, type PluginContext, type PluginDefinition,
} from "@windline/sdk";
import { PiError, publicError } from "./errors.js";
import { apiKey, catalog, describe, PROVIDER, resolveConfiguredModel, validateConfig } from "./models.js";
import { runPi } from "./run.js";
import { compileSchemas, readToolSpecs, validateEditableFields, validateRequest } from "./validation.js";

const inferenceEventSchemas = {
  "inference@1:RunStart": {
    type: "object",
    properties: {
      provider: { type: "string", const: PROVIDER },
      runId: { type: "string", minLength: 1 },
      caller: { type: "string", minLength: 1 },
      ownerUserId: { type: "string", minLength: 1 },
      model: { type: "string", minLength: 1 },
      effort: { enum: ["low", "medium", "high", "xhigh", "max"] },
      fast: { type: "boolean" },
      maxOutputTokens: { type: "integer", minimum: 1 },
      messageCount: { type: "integer", minimum: 0 },
      hasSystemPrompt: { type: "boolean" },
      hasTools: { type: "boolean" },
      hasOutputSchema: { type: "boolean" },
      allowNativeTools: { type: "boolean" },
    },
    required: ["provider", "caller", "model", "messageCount", "hasSystemPrompt", "hasTools", "hasOutputSchema", "allowNativeTools"],
    additionalProperties: false,
  },
} as const;

let state: { context: PluginContext; shutdown: AbortController } | undefined;

function ready() {
  if (!state) throw new PiError("provider_unavailable", "Pi is unavailable.");
  return state;
}

function authorize(call: CallInfo, permissions: string[], delegation?: string) {
  const runtime = ready();
  const { context } = runtime;
  try {
    if (delegation !== undefined) context.tokens.verifyDelegation(delegation, { expectedPlugin: PROVIDER });
    for (const permission of permissions) {
      const decision = context.permissions.check(delegation !== undefined
        ? { permission, delegation, caller: call.caller }
        : { permission, principal: call.caller });
      if (!decision.allowed) throw new Error();
    }
  } catch {
    throw new PiError("permission_denied", "Pi inference permission denied.");
  }
  return runtime;
}

function summary({ reason, effortUsed, usage, error }: InferenceRunResult): InferenceRunEndSummary {
  return {
    reason, ...(effortUsed && { effortUsed }), ...(usage && { usage }),
    ...(error && { error: { code: error.code, retryable: error.retryable } }),
  };
}

const inference = {
  async getCapabilities(call) {
    authorize(call, [inferencePermissions.modelsRead]);
    return {
      provider: PROVIDER, label: "Pi", supportsStreaming: true, supportsTools: true,
      supportsStructuredOutput: true, supportsImages: true, canDisableNativeTools: true,
      nativeToolsDisabled: true, unmediatedNativeTools: [], triggersOwnCompaction: false,
      exposesCompactionBoundary: false, supportsNativeCompaction: false,
    };
  },
  async listModels(call) {
    const { context } = authorize(call, [inferencePermissions.modelsRead]);
    const entries = catalog(context);
    return Array.from(entries, ([id, { model }]) => describe(id, model));
  },
  async run(call, req, opts = {}) {
    const result: InferenceRunResult = { reason: "cancelled", text: "" };
    const send = (event: InferenceStreamEvent) => {
      try { opts.onEvent?.(event); } catch { /* Consumers cannot interrupt settlement. */ }
    };
    let signal = opts.signal;
    const fail = (error: unknown) => {
      if (signal?.aborted) return;
      result.reason = "error";
      result.error = publicError(error);
    };
    try {
      signal?.throwIfAborted();
      const { context, shutdown } = authorize(call,
        [inferencePermissions.run, inferencePermissions.providerRun(PROVIDER)], req?.delegation);
      const configSnapshot = context.config.get();
      const active = signal ? AbortSignal.any([shutdown.signal, signal]) : shutdown.signal;
      signal = active;
      const specs = readToolSpecs(opts.tools);
      validateRequest(req, opts, specs);
      if (req.allowNativeTools) throw new PiError("invalid_request", "Pi only runs Windline tools.");
      const schemas = compileSchemas(specs, req.outputSchema);
      const input = req.messages ?? req.handoff!.entries;
      const event: InferenceRunStartEvent = {
        provider: PROVIDER, caller: call.caller, model: req.model,
        ...(req.runId && { runId: req.runId }), ...(req.ownerUserId && { ownerUserId: req.ownerUserId }),
        ...(req.effort && { effort: req.effort }), ...(req.fast !== undefined && { fast: req.fast }),
        ...(req.maxOutputTokens && { maxOutputTokens: req.maxOutputTokens }),
        messageCount: input.length, hasTools: !!specs.length, hasOutputSchema: !!req.outputSchema,
        hasSystemPrompt: !!req.systemPrompt || !!req.messages?.some(m => m.role === "system" && !m.untrusted),
        allowNativeTools: false,
      };
      active.throwIfAborted();
      const emitted = context.emit("inference@1", "RunStart", event, async ({ data }) => {
        try {
          active.throwIfAborted();
          const { model, effort, fast, maxOutputTokens } = data;
          validateEditableFields({ model, effort, fast, maxOutputTokens });
          const effective = { ...req, model, effort, fast, maxOutputTokens };
          const selected = resolveConfiguredModel(configSnapshot, model);
          if (!selected) throw new PiError("model_not_found", "This model is not configured for Pi.");
          if (fast) throw new PiError("invalid_request", "Pi does not support fast mode.");
          const key = await apiKey(context, selected.config, active);
          await runPi(effective, opts, selected.model, key, schemas, active, event => {
            if (!active.aborted) send(event);
          }, result);
        } catch (error) { fail(error); }
        return summary(result);
      });
      // A hook, attachment resolver or bridge may ignore cancellation.
      const { promise: cancelled, resolve: cancel } = Promise.withResolvers<void>();
      const onAbort = () => cancel();
      active.addEventListener("abort", onAbort, { once: true });
      try {
        const outcome = await Promise.race([emitted, active.aborted ? undefined : cancelled]);
        if (outcome?.cancelled) fail(new PiError("permission_denied", "Inference blocked by a Windline hook."));
      } finally {
        active.removeEventListener("abort", onAbort);
      }
    } catch (error) { fail(error); }
    if (signal?.aborted) {
      result.reason = "cancelled";
      delete result.error;
      delete result.structuredOutput;
    }
    const { text, reasoning, ...finish } = result;
    send({ type: "finish", ...finish });
    return result;
  },
} satisfies InferenceScopeProvider;

export default {
  config: { validate: validateConfig },
  scopes: { "inference@1": inference },
  eventSchemas: inferenceEventSchemas,
  editableFields: { "inference@1:RunStart": INFERENCE_EDITABLE_FIELDS["inference@1:RunStart"] },
  init(context) {
    validateConfig(context.config.get());
    state = { context, shutdown: new AbortController() };
  },
  unload() {
    state?.shutdown.abort();
    state = undefined;
  },
  run({ args }) {
    if (args[0] !== "models" || args.length > 2 || (args[1] && args[1] !== "--json")) {
      console.log("Usage: windline plugin pi models [--json]");
      return !args.length || args[0] === "--help" ? 0 : 2;
    }
    const list = Array.from(catalog(ready().context), ([id, { model }]) => describe(id, model));
    console.log(args[1] ? JSON.stringify(list) : list.map(m => m.id).join("\n"));
    return 0;
  },
} satisfies PluginDefinition;
