import { RequestFailure, type TextResponse } from "../net/http.js";

export function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

export function parseJson(response: TextResponse): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(response.body);
  } catch {
    throw new Error("response was not valid JSON");
  }
  const object = record(value);
  if (!object) throw new Error("unexpected JSON response");
  return object;
}

export function requireSuccess({ status }: TextResponse): void {
  if (status < 200 || status >= 300) throw new Error("HTTP " + status);
}

export function reasonFor(error: unknown): string {
  if (error instanceof RequestFailure) return error.reason;
  if (error instanceof Error && error.message === "unresolved: not in recording") return "not in recording";
  return error instanceof Error ? error.message : "unexpected error";
}
