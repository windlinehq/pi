import { isContextOverflow, type AssistantMessage } from "@earendil-works/pi-ai";
import type { InferenceError, InferenceErrorCode } from "@windline/sdk";

export class PiError extends Error {
  constructor(readonly code: InferenceErrorCode, message: string) {
    super(message);
  }
}

export function publicError(error: unknown): InferenceError {
  const { code, message } = error instanceof PiError ? error : new PiError("provider_error", "Pi inference failed.");
  return { code, message, retryable: code === "rate_limit" || code === "provider_unavailable" };
}

// Raw upstream errors can contain credentials, request bodies, and response text.
export function checkResponse(message: AssistantMessage, contextWindow: number): void {
  if (isContextOverflow(message, contextWindow)) throw new PiError("context_overflow", "The model context window is full.");
  if (message.stopReason !== "error") return;
  const detail = message.errorMessage ?? "";
  if (/\b429\b|rate.limit|too many requests/i.test(detail)) throw new PiError("rate_limit", "Pi provider rate limit reached.");
  if (/\b(401|403)\b|api.key|unauthori[sz]ed|authentication/i.test(detail)) throw new PiError("auth", "Pi provider authentication failed.");
  if (/model.not.found|unknown model/i.test(detail)) throw new PiError("model_not_found", "The upstream model is unavailable.");
  if (/\b50[0234]\b|timed? ?out|econn|fetch failed/i.test(detail)) throw new PiError("provider_unavailable", "Pi provider is unavailable.");
  throw new PiError("provider_error", "Pi provider returned an error.");
}
