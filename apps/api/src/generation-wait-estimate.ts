import type { GenerationWaitSnapshot } from "@imagora/database";

export const GENERATION_WAIT_HISTORY_MS = 30 * 24 * 60 * 60 * 1000;
export const GENERATION_WAIT_SAMPLE_LIMIT = 200;
export const GENERATION_WAIT_MIN_SAMPLES = 20;

export interface PublicGenerationWaitEstimate {
  queuePosition: number | null;
  sampleCount: number;
  remainingWaitMinutes: { typical: number; slower: number } | null;
}

export function resolveGenerationWaitEstimate(
  snapshot: GenerationWaitSnapshot,
  now = Date.now()
): PublicGenerationWaitEstimate {
  if (!snapshot.task || snapshot.task.status !== "PENDING") {
    return { queuePosition: null, sampleCount: 0, remainingWaitMinutes: null };
  }

  const queuePosition = snapshot.pendingAheadCount === null ? null : snapshot.pendingAheadCount + 1;
  const createdAt = Date.parse(snapshot.task.createdAt);
  if (!Number.isFinite(createdAt)) {
    return { queuePosition, sampleCount: 0, remainingWaitMinutes: null };
  }

  const elapsedMs = Math.max(0, now - createdAt);
  const remainingSamples = snapshot.sampleWaitMs
    .filter((duration) => Number.isFinite(duration) && duration >= elapsedMs)
    .map((duration) => duration - elapsedMs)
    .sort((left, right) => left - right);
  if (remainingSamples.length < GENERATION_WAIT_MIN_SAMPLES) {
    return { queuePosition, sampleCount: remainingSamples.length, remainingWaitMinutes: null };
  }

  const nearestRank = (percentile: number) => remainingSamples[Math.ceil(remainingSamples.length * percentile) - 1];
  const toMinutes = (duration: number) => Math.max(1, Math.ceil(duration / 60_000));
  return {
    queuePosition,
    sampleCount: remainingSamples.length,
    remainingWaitMinutes: {
      typical: toMinutes(nearestRank(0.5)),
      slower: toMinutes(nearestRank(0.9))
    }
  };
}
