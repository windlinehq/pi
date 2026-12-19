import { runAgentLoopContinue, type AgentTool } from "@earendil-works/pi-agent-core";
import { normalizeContext, toToolDeclaration, type AssistantMessage, type Usage } from "@earendil-works/pi-ai";
import type {
  InferenceRunOptions, InferenceRunRequest, InferenceRunResult, InferenceStreamEvent,
  TokenUsage, ToolResult,
} from "@windline/sdk";
import { checkResponse, PiError } from "./errors.js";
import { toolContent, transcript } from "./messages.js";
import { effortFor, models, type PiModel } from "./models.js";
import { type Schemas, validateToolResult } from "./validation.js";

type Emit = (event: InferenceStreamEvent) => void;

function bridgeTool(spec: Schemas["tools"][number], opts: InferenceRunOptions, model: PiModel, emit: Emit, signal: AbortSignal): AgentTool {
  const { name, description, inputSchema, validate } = spec;
  return {
    name, label: name, description, parameters: inputSchema,
    async execute(callId, input) {
      signal.throwIfAborted();
      if (!validate(input)) throw new Error("Invalid tool arguments.");
      emit({ type: "tool_call_start", callId, name, input, mediation: "windline" });
      signal.throwIfAborted();
      let result: ToolResult;
      try {
        result = await opts.tools!.call(callId, name, input, signal);
        validateToolResult(result);
      } catch {
        result = { content: [{ type: "text", text: "Windline tool execution failed." }], isError: true, errorCode: "TOOL_EXECUTION_ERROR" };
      }
      emit({ type: "tool_call_end", callId, name, result, mediation: "windline" });
      return {
        content: toolContent(result.content, model), details: null,
        isError: Boolean(result.isError || result.cancelled || result.errorCode),
      };
    },
  };
}

function addUsage(total: TokenUsage | undefined, next: Usage, contextWindow: number): TokenUsage {
  return {
    inputTokens: (total?.inputTokens ?? 0) + next.input,
    outputTokens: (total?.outputTokens ?? 0) + next.output,
    cacheReadTokens: (total?.cacheReadTokens ?? 0) + next.cacheRead,
    cacheWriteTokens: (total?.cacheWriteTokens ?? 0) + next.cacheWrite,
    ...(next.reasoning === undefined && total?.reasoningTokens === undefined ? {} :
      { reasoningTokens: (total?.reasoningTokens ?? 0) + (next.reasoning ?? 0) }),
    contextTokens: next.totalTokens, contextWindow,
  };
}

export async function runPi(
  req: InferenceRunRequest, opts: InferenceRunOptions, model: PiModel, key: string,
  schemas: Schemas, signal: AbortSignal, emit: Emit, result: InferenceRunResult,
): Promise<void> {
  signal.throwIfAborted();
  const tools = schemas.tools.map(spec => bridgeTool(spec, opts, model, emit, signal));
  const validate = schemas.output;
  const history = await transcript(req, opts, model, signal);
  signal.throwIfAborted();
  const { messages } = normalizeContext({ ...history, tools: tools.map(toToolDeclaration) });
  const effort = effortFor(model, req.effort);
  if (effort) result.effortUsed = effort;
  let final: AssistantMessage | undefined;
  await runAgentLoopContinue({ messages, tools }, {
    model, apiKey: key, reasoning: effort, maxTokens: req.maxOutputTokens,
    convertToLlm: messages => messages, toolExecution: "sequential",
    finishTurn: ({ message }) => {
      if (signal.aborted || message.stopReason === "length") return { action: "end" };
    },
  }, event => {
    if (signal.aborted) return;
    if (event.type === "message_update") {
      const delta = event.assistantMessageEvent;
      if (delta.type === "text_delta") {
        result.text += delta.delta;
        emit({ type: "text_delta", text: delta.delta });
      } else if (delta.type === "thinking_delta") {
        result.reasoning = (result.reasoning ?? "") + delta.delta;
        emit({ type: "reasoning_delta", text: delta.delta });
      }
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      final = event.message;
      result.usage = addUsage(result.usage, final.usage, model.contextWindow);
      emit({ type: "usage", usage: { ...result.usage } });
    }
  }, signal, models.streamSimple.bind(models));
  signal.throwIfAborted();
  if (!final) throw new PiError("provider_error", "Pi returned no response.");
  checkResponse(final, model.contextWindow);
  if (final.stopReason === "aborted") { result.reason = "cancelled"; return; }
  if (final.stopReason === "length") { result.reason = "length"; return; }
  if (final.stopReason !== "stop") throw new PiError("provider_error", "Pi did not finish the turn.");
  if (validate) {
    const reply = final.content.filter(part => part.type === "text").map(part => part.text).join("");
    try {
      const parsed = JSON.parse(reply);
      if (!validate(parsed)) throw new Error();
      result.structuredOutput = parsed;
    } catch {
      throw new PiError("provider_error", "Pi's final reply did not match the output schema.");
    }
  }
  result.reason = "stop";
}
