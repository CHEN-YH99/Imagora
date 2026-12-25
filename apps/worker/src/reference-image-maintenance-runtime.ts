import type { Store } from "@imagora/database";
import type { ReferenceImage } from "@imagora/shared";

type CleanupStore = Pick<Store, "readExpiredReferenceImageCandidates" | "updateScoped">;

export interface ReferenceImageCleanupOptions {
  now: string;
  batchSize?: number;
}

export interface ReferenceImageCleanupResult {
  scanned: number;
  deleted: number;
  deferred: number;
  failed: number;
}

export interface ReferenceImageCleanupRunner {
  run(options: ReferenceImageCleanupOptions): Promise<ReferenceImageCleanupResult>;
}

export function createReferenceImageCleanupRunner(
  store: CleanupStore,
  deleteObject: (storageKey: string) => Promise<void>,
  onFailure: (imageId: string, phase: "reserve" | "storage" | "record", error: unknown) => void = () => {}
): ReferenceImageCleanupRunner {
  let cursor: string | undefined;
  let inFlight: Promise<ReferenceImageCleanupResult> | null = null;

  async function execute(options: ReferenceImageCleanupOptions): Promise<ReferenceImageCleanupResult> {
    const batchSize = options.batchSize ?? 100;
    const nowMs = Date.parse(options.now);
    if (!Number.isFinite(nowMs)) throw new RangeError("Reference image cleanup time must be a valid date");
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
      throw new RangeError("Reference image cleanup batch limit must be an integer between 1 and 1000");
    }

    let candidates = await store.readExpiredReferenceImageCandidates({
      now: options.now,
      afterId: cursor,
      limit: batchSize
    });
    if (!candidates.length && cursor !== undefined) {
      cursor = undefined;
      candidates = await store.readExpiredReferenceImageCandidates({ now: options.now, limit: batchSize });
    }
    if (!candidates.length) return { scanned: 0, deleted: 0, deferred: 0, failed: 0 };
    cursor = candidates.at(-1)?.id;

    const result: ReferenceImageCleanupResult = {
      scanned: candidates.length,
      deleted: 0,
      deferred: 0,
      failed: 0
    };
    for (const candidate of candidates) {
      let reserved: ReferenceImage | null;
      try {
        reserved = await store.updateScoped(
          {
            referenceImages: { ids: [candidate.id] },
            generationTasks: { referenceImageIds: [candidate.id], activeReferenceImagesOnly: true }
          },
          (data) => {
            const image = data.referenceImages.find((item) => item.id === candidate.id);
            if (!image || Date.parse(image.expiresAt) > nowMs) return null;
            if (
              data.generationTasks.some(
                (task) => task.referenceImageId === image.id && (task.status === "PENDING" || task.status === "RUNNING")
              )
            ) {
              return null;
            }
            image.deletedAt ??= options.now;
            return { ...image };
          }
        );
      } catch (error) {
        result.failed += 1;
        onFailure(candidate.id, "reserve", error);
        continue;
      }
      if (!reserved) {
        result.deferred += 1;
        continue;
      }

      try {
        await deleteObject(reserved.storageKey);
      } catch (error) {
        result.failed += 1;
        onFailure(candidate.id, "storage", error);
        continue;
      }

      try {
        const removed = await store.updateScoped({ referenceImages: { ids: [candidate.id] } }, (data) => {
          const index = data.referenceImages.findIndex(
            (item) =>
              item.id === candidate.id &&
              item.storageKey === reserved.storageKey &&
              item.deletedAt !== null &&
              Date.parse(item.expiresAt) <= nowMs
          );
          if (index < 0) return false;
          data.referenceImages.splice(index, 1);
          return true;
        });
        if (removed) result.deleted += 1;
        else result.deferred += 1;
      } catch (error) {
        result.failed += 1;
        onFailure(candidate.id, "record", error);
      }
    }
    return result;
  }

  return {
    run(options) {
      if (inFlight) return inFlight;
      inFlight = execute({ ...options }).finally(() => {
        inFlight = null;
      });
      return inFlight;
    }
  };
}
