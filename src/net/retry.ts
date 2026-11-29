import { setTimeout as delay } from "node:timers/promises";

export const maxRetries = 3;

export function retryableProviderStatus(status: number | undefined): boolean {
  return status !== undefined && [429, 500, 502, 503, 504].includes(status);
}

export function retryWaitMs(attempt: number, serverDelayMs = 0): number {
  const backoff = 1_000 * 2 ** attempt;
  return Math.max(Math.ceil(serverDelayMs), backoff + Math.floor(Math.random() * backoff / 4));
}

export async function waitForRetry(milliseconds: number, signal?: AbortSignal): Promise<void> {
  while (milliseconds > 0) {
    const interval = Math.min(Math.ceil(milliseconds), 2_147_483_647);
    await delay(interval, undefined, { signal });
    milliseconds -= interval;
  }
}
