import Ajv2020 from "ajv/dist/2020.js";
import { REASONING_EFFORTS as EFFORTS, TOOL_ERROR_CODES } from "@windline/sdk";
import type {
  ToolResult,
  InferenceMessageRole,
  InferenceRunOptions,
  InferenceRunRequest,
  InferenceToolSpec,
} from "@windline/sdk";
import { PiError } from "./errors.js";

const ROLES = new Set<InferenceMessageRole>(["user", "assistant", "system", "tool"]);
const MIME_TYPE = /^[\w.+-]+\/[\w.+-]+$/;
const BASE64_CHAR = new Uint8Array(128);
for (let c = 65; c <= 90; c++) BASE64_CHAR[c] = 1; // A-Z
for (let c = 97; c <= 122; c++) BASE64_CHAR[c] = 1; // a-z
for (let c = 48; c <= 57; c++) BASE64_CHAR[c] = 1; // 0-9
BASE64_CHAR[43] = 1; // +
BASE64_CHAR[47] = 1; // /

const sharedAjv = new Ajv2020({ strict: false, validateFormats: false, addUsedSchema: false });
const MAX_SCHEMA_CACHE_ENTRIES = 512;
const schemaValidatorCache = new Map<string, (candidate: unknown) => boolean>();

function invalidRequest(): never {
  throw new PiError("invalid_request", "The inference request is malformed.");
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isBase64(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const len = value.length;
  if (len === 0 || (len & 3) !== 0) return false;
  let end = len;
  if (value.charCodeAt(len - 1) === 61) {
    end = len - 1;
    if (value.charCodeAt(len - 2) === 61) end = len - 2;
  }
  for (let i = 0; i < end; i++) {
    const code = value.charCodeAt(i);
    if (code >= 128 || BASE64_CHAR[code] !== 1) return false;
  }
  return true;
}

export function base64ByteLength(value: string): number {
  const len = value.length;
  let padding = 0;
  if (len > 0 && value.charCodeAt(len - 1) === 61) {
    padding = value.charCodeAt(len - 2) === 61 ? 2 : 1;
  }
  return (len / 4) * 3 - padding;
}

function isMimeType(value: unknown): value is string {
  return typeof value === "string" && MIME_TYPE.test(value);
}

function requireString(value: unknown): asserts value is string {
  if (!isString(value)) invalidRequest();
}

function requireBoolean(value: unknown): void {
  if (typeof value !== "boolean") invalidRequest();
}

function validateToolResultPart(value: unknown): void {
  if (!isObject(value) || typeof value.type !== "string") invalidRequest();
  if (value.type === "text") {
    if (typeof value.text !== "string") invalidRequest();
  } else if (value.type === "image") {
    if (!isBase64(value.data) || !isMimeType(value.mimeType)) invalidRequest();
  } else if (value.type === "resource") {
    if (!isString(value.uri)) invalidRequest();
    if (value.text !== undefined && typeof value.text !== "string") invalidRequest();
    if (value.mimeType !== undefined && !isMimeType(value.mimeType)) invalidRequest();
  } else invalidRequest();
}

function validateCompactionPart(value: Record<string, unknown>): void {
  if (value.owner !== "plugin" && value.owner !== "harness") invalidRequest();
  if (value.owner === "harness") requireString(value.provider);
  if (value.ownerPluginId !== undefined) requireString(value.ownerPluginId);
  if (value.summary !== undefined && value.summary !== null && typeof value.summary !== "string") invalidRequest();
  requireString(value.coversThroughMessageId);
}

function validateMessagePart(value: unknown, handoff: boolean): void {
  if (!isObject(value) || typeof value.type !== "string") invalidRequest();
  switch (value.type) {
    case "text":
    case "reasoning":
      if (typeof value.text !== "string") invalidRequest();
      return;
    case "image":
    case "file":
      if (handoff || !isBase64(value.data) || !isMimeType(value.mimeType)) invalidRequest();
      if (value.name !== undefined && typeof value.name !== "string") invalidRequest();
      if (value.type === "image" && !String(value.mimeType).startsWith("image/")) invalidRequest();
      return;
    case "attachment_ref":
      if (!handoff || !isString(value.attachmentId) || (value.kind !== "image" && value.kind !== "file") ||
          !isMimeType(value.mimeType) || typeof value.sizeBytes !== "number" || !Number.isFinite(value.sizeBytes) || value.sizeBytes < 0) invalidRequest();
      if (value.name !== undefined && typeof value.name !== "string") invalidRequest();
      if ((value.kind === "image") !== (value.mimeType as string).toLowerCase().startsWith("image/")) invalidRequest();
      return;
    case "tool_call":
      requireString(value.callId);
      requireString(value.name);
      if (value.mediation !== undefined && value.mediation !== "windline" && value.mediation !== "native") invalidRequest();
      return;
    case "tool_result":
      requireString(value.callId);
      requireString(value.name);
      validateToolResult(value);
      return;
    case "compaction":
      validateCompactionPart(value);
      return;
    default:
      invalidRequest();
  }
}

function validateToolSpecs(value: unknown): asserts value is InferenceToolSpec[] {
  if (!Array.isArray(value)) invalidRequest();
  const names = new Set<string>();
  for (const spec of value) {
    if (!isObject(spec) || !isString(spec.name) || spec.name.trim() !== spec.name || spec.name.length > 256 || /[\u0000-\u001f\u007f]/.test(spec.name) || names.has(spec.name) || typeof spec.description !== "string" || !isObject(spec.inputSchema)) invalidRequest();
    names.add(spec.name);
  }
}

/** Read and validate a caller supplied tool registry before invoking it elsewhere. */
export function readToolSpecs(value: unknown): InferenceToolSpec[] {
  if (value === undefined) return [];
  if (!isObject(value) || typeof value.list !== "function" || typeof value.call !== "function") invalidRequest();
  let specs: unknown;
  try {
    specs = value.list.call(value);
  } catch {
    invalidRequest();
  }
  if (!isJsonValue(specs)) invalidRequest();
  validateToolSpecs(specs);
  return structuredClone(specs);
}

function isJsonValue(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  const valid = Array.isArray(value)
    ? value.every((item) => isJsonValue(item, seen))
    : (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
      Object.values(value as Record<string, unknown>).every((item) => isJsonValue(item, seen));
  seen.delete(value);
  return valid;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sameToolSpecs(left: readonly InferenceToolSpec[], right: readonly InferenceToolSpec[]): boolean {
  if (left.length !== right.length) return false;
  const canonical = (specs: readonly InferenceToolSpec[]) => specs
    .map((spec) => canonicalJson({ name: spec.name, description: spec.description, inputSchema: spec.inputSchema }))
    .sort();
  const leftCanonical = canonical(left);
  const rightCanonical = canonical(right);
  return leftCanonical.every((spec, index) => spec === rightCanonical[index]);
}

function validateHandoff(
  value: unknown,
  options: InferenceRunOptions,
  toolSpecs: readonly InferenceToolSpec[],
): void {
  if (!isObject(value) || value.version !== 1 || !isString(value.sessionId) || !Array.isArray(value.entries) || !Array.isArray(value.tools)) invalidRequest();
  if (!isObject(value.target) || !isString(value.target.provider) || !isString(value.target.model)) invalidRequest();
  if (value.target.effort !== undefined && !EFFORTS.includes(value.target.effort as (typeof EFFORTS)[number])) invalidRequest();
  if (value.target.fast !== undefined && typeof value.target.fast !== "boolean") invalidRequest();
  if (value.runId !== undefined && !isString(value.runId)) invalidRequest();
  if (value.systemPromptHash !== undefined && typeof value.systemPromptHash !== "string") invalidRequest();
  if (value.previous !== undefined) {
    if (!isObject(value.previous) || !isString(value.previous.provider) || !isString(value.previous.model) ||
        !isString(value.previous.lastEntryId) || typeof value.previous.providerChanged !== "boolean" || typeof value.previous.modelChanged !== "boolean") invalidRequest();
    if (value.previous.runId !== undefined && !isString(value.previous.runId)) invalidRequest();
  }
  if (value.estimates !== undefined) {
    if (!isObject(value.estimates) || Object.values(value.estimates).some((estimate) => typeof estimate !== "number" || !Number.isFinite(estimate) || estimate < 0)) invalidRequest();
  }
  validateToolSpecs(value.tools);

  if (!isObject(value.input) || !isString(value.input.fromEntryId)) invalidRequest();
  const ids = new Set<string>();
  let previousSeq = -Infinity;
  let attachmentRefs = false;
  for (const [index, entry] of value.entries.entries()) {
    if (!isObject(entry) || !isString(entry.id) || ids.has(entry.id) || !Number.isSafeInteger(entry.seq) || (entry.seq as number) < 0 || (entry.seq as number) <= previousSeq ||
        typeof entry.role !== "string" || !ROLES.has(entry.role as InferenceMessageRole) ||
        (entry.kind !== "message" && entry.kind !== "compaction") ||
        (entry.status !== "completed" && entry.status !== "interrupted" && entry.status !== "cancelled") ||
        !Array.isArray(entry.parts) || !isString(entry.hash) || typeof entry.createdAt !== "number" || !Number.isFinite(entry.createdAt) || entry.createdAt < 0) invalidRequest();
    if (entry.untrusted !== undefined && typeof entry.untrusted !== "boolean") invalidRequest();
    if (entry.origin !== undefined) {
      if (!isObject(entry.origin) || !isString(entry.origin.provider) || !isString(entry.origin.model)) invalidRequest();
      if (entry.origin.runId !== undefined && !isString(entry.origin.runId)) invalidRequest();
    }
    if (entry.kind === "compaction" && index !== 0) invalidRequest();
    for (const part of entry.parts) {
      validateMessagePart(part, true);
      if (isObject(part) && part.type === "attachment_ref") attachmentRefs = true;
    }
    ids.add(entry.id);
    previousSeq = entry.seq as number;
  }
  if (!ids.has(value.input.fromEntryId)) invalidRequest();
  if (attachmentRefs && typeof options.attachments?.read !== "function") invalidRequest();
  if (!isJsonValue(value.tools) || !sameToolSpecs(value.tools, toolSpecs)) invalidRequest();
}

function validatePlainMessages(value: unknown): void {
  if (!Array.isArray(value) || value.length === 0) invalidRequest();
  const ids = new Set<string>();
  for (const message of value) {
    if (!isObject(message) || !isString(message.id) || ids.has(message.id) || typeof message.role !== "string" || !ROLES.has(message.role as InferenceMessageRole) || !Array.isArray(message.parts)) invalidRequest();
    if (message.untrusted !== undefined && typeof message.untrusted !== "boolean") invalidRequest();
    if (message.providerHint !== undefined) {
      if (!isObject(message.providerHint) || !isString(message.providerHint.provider) || !isString(message.providerHint.model)) invalidRequest();
    }
    for (const part of message.parts) validateMessagePart(part, false);
    ids.add(message.id);
  }
}

export function validateRequest(
  value: unknown,
  options: InferenceRunOptions,
  toolSpecs: readonly InferenceToolSpec[],
): asserts value is InferenceRunRequest {
  if (!isObject(value) || !isString(value.model) || !value.model.trim()) invalidRequest();
  if ((value.messages === undefined) === (value.handoff === undefined)) invalidRequest();
  if (value.effort !== undefined && !EFFORTS.includes(value.effort as (typeof EFFORTS)[number])) invalidRequest();
  if (value.maxOutputTokens !== undefined && (!Number.isSafeInteger(value.maxOutputTokens) || (value.maxOutputTokens as number) < 1)) invalidRequest();
  for (const field of ["runId", "ownerUserId", "delegation", "cacheKey", "workspaceDir", "systemPrompt"] as const) {
    if (value[field] !== undefined && typeof value[field] !== "string") invalidRequest();
  }
  if (value.workspaceDir !== undefined && !(value.workspaceDir as string).trim()) invalidRequest();
  for (const field of ["fast", "allowNativeTools"] as const) {
    if (value[field] !== undefined && typeof value[field] !== "boolean") invalidRequest();
  }
  if (options.attachments !== undefined && typeof options.attachments?.read !== "function") invalidRequest();
  if (value.messages !== undefined) validatePlainMessages(value.messages);
  if (value.handoff !== undefined) validateHandoff(value.handoff, options, toolSpecs);
  if (value.outputSchema !== undefined && !isObject(value.outputSchema)) invalidRequest();
}

export function validateEditableFields(value: {
  model?: unknown;
  effort?: unknown;
  fast?: unknown;
  maxOutputTokens?: unknown;
}): void {
  if (!isString(value.model) || !value.model.trim()) invalidRequest();
  if (value.effort !== undefined && !EFFORTS.includes(value.effort as (typeof EFFORTS)[number])) invalidRequest();
  if (value.maxOutputTokens !== undefined && (!Number.isSafeInteger(value.maxOutputTokens) || (value.maxOutputTokens as number) < 1)) invalidRequest();
  if (value.fast !== undefined && typeof value.fast !== "boolean") invalidRequest();
}

export function validateToolResult(result: unknown): asserts result is ToolResult {
  if (!isObject(result) || !Array.isArray(result.content)) invalidRequest();
  for (const part of result.content) validateToolResultPart(part);
  if (result.isError !== undefined) requireBoolean(result.isError);
  if (result.cancelled !== undefined) requireBoolean(result.cancelled);
  if (result.errorCode !== undefined && (!isString(result.errorCode) || !Object.hasOwn(TOOL_ERROR_CODES, result.errorCode))) invalidRequest();
}

function compileSchema(schema: Record<string, unknown>): (candidate: unknown) => boolean {
  let key: string | undefined;
  try {
    key = JSON.stringify(schema);
  } catch {
    key = undefined;
  }
  if (key !== undefined) {
    const cached = schemaValidatorCache.get(key);
    if (cached !== undefined) {
      schemaValidatorCache.delete(key);
      schemaValidatorCache.set(key, cached);
      return cached;
    }
  }
  const isolated = key === undefined || key.includes('"$id"') || key.includes('"$dynamicAnchor"');
  const ajv = isolated ? new Ajv2020({ strict: false, validateFormats: false, addUsedSchema: false }) : sharedAjv;
  try {
    const validator = ajv.compile(schema);
    if ("$async" in validator) invalidRequest();
    if (key !== undefined) {
      if (schemaValidatorCache.size >= MAX_SCHEMA_CACHE_ENTRIES) {
        const oldest = schemaValidatorCache.keys().next().value;
        if (oldest !== undefined) schemaValidatorCache.delete(oldest);
      }
      schemaValidatorCache.set(key, validator);
    }
    return validator;
  } catch {
    throw new PiError("invalid_request", "The supplied JSON Schema 2020-12 document is invalid.");
  }
}

export function compileSchemas(specs: InferenceToolSpec[], output?: Record<string, unknown>) {
  return {
    tools: specs.map(spec => ({ ...spec, validate: compileSchema(spec.inputSchema) })),
    output: output && compileSchema(output),
  };
}

export type Schemas = ReturnType<typeof compileSchemas>;
