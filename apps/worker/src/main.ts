import { createHash, randomUUID } from "node:crypto";
import pino from "pino";
import sharp from "sharp";
import {
  assertSafeImageChannelBaseUrl,
  assertProductionOpenAiGenerationConfig,
  createImageGenerationProvider,
  OpenAiImageGenerationProvider,
  isProviderError,
  quoteImageGeneration,
  readOpenAiGenerationRuntimeConfig,
  resolveDefaultImageModel,
  resolveDefaultImageProvider,
  resolveImageChannels,
  setManagedImageChannels
} from "@imagora/ai-providers";
import {
  createImageChannelConfigStore,
  createStore,
  createGenerationMaintenanceRunner,
  type StoreScope
} from "@imagora/database";
import { startGenerationWorker, type GenerationQueueJob, type GenerationWorkerHandle } from "@imagora/queue";
import { createSafetyProvider } from "@imagora/safety";
import { createObjectStorage, readStoredImage } from "@imagora/storage";
import {
  DEFAULT_PENDING_TASK_TIMEOUT_MS,
  DEFAULT_RUNNING_TASK_TIMEOUT_MS,
  createGenerationProgress,
  advanceGenerationProgress,
  generationFailure,
  generationMetadataFromTask,
  getInternalGenerationIntegration,
  signInternalPayload,
  maxQuantity,
  refundTaskCredits,
  type InternalGenerationCallbackPayload,
  type GeneratedImage,
  type GenerationTask,
  type ReferenceImage,
  type StoreData
} from "@imagora/shared";
import { createWorkerMaintenanceGate } from "./maintenance-runtime.js";
import { createReferenceImageCleanupRunner } from "./reference-image-maintenance-runtime.js";
import { createWorkerShutdownController } from "./shutdown-runtime.js";
import { createGenerationProgressReporter, type ReportGenerationProgress } from "./generation-progress-runtime.js";

const isProduction = process.env.NODE_ENV === "production";

// 与 API 对齐的结构化日志：生产输出 JSON，开发用 pino-pretty
const logger = pino({
  level: process.env.LOG_LEVEL ?? (isProduction ? "info" : "debug"),
  base: { service: "imagora-worker" },
  ...(isProduction
    ? {}
    : {
        transport: {
          target: "pino-pretty",
          options: { colorize: true, translateTime: "SYS:standard", ignore: "pid,hostname" }
        }
      })
});

validateProductionConfig();

const store = createStore();
const imageChannelConfigStore = createImageChannelConfigStore();
setManagedImageChannels(await imageChannelConfigStore.read());
if (isProduction) requireProductionImageChannels();
const imageChannelCleanupTimer = setInterval(() => {
  void imageChannelConfigStore
    .read()
    .then(setManagedImageChannels)
    .catch(() => {
      // 清理失败时拒绝继续使用旧临时凭据，下一次任务会重新读取存储。
      setManagedImageChannels([]);
      logger.warn("temporary image channel cleanup failed");
    });
}, 15_000);
imageChannelCleanupTimer.unref();
const generationMaintenanceRunner = createGenerationMaintenanceRunner(store);
const openAiProvider = new OpenAiImageGenerationProvider({
  async resolveChannels() {
    const checkedChannels = (await imageChannelConfigStore.read())
      .filter((channel) => channel.enabled)
      .map(({ name, baseUrl }) => ({ name, baseUrl }));
    await Promise.all(checkedChannels.map((channel) => assertSafeImageChannelBaseUrl(channel.baseUrl)));
    // DNS 检查期间页面可能已经关闭，发出请求前只使用仍存活且地址未变化的线路。
    const activeChannels = (await imageChannelConfigStore.read()).filter((channel) =>
      checkedChannels.some((checked) => checked.name === channel.name && checked.baseUrl === channel.baseUrl)
    );
    setManagedImageChannels(activeChannels);
    return resolveImageChannels();
  },
  onChannelEvent(event) {
    switch (event.type) {
      case "channel_succeeded":
        logger.debug({ ...event }, "image channel succeeded");
        return;
      case "channel_failed":
        logger.warn({ ...event }, "image channel failed");
        return;
      case "health_store_degraded":
        logger.error({ ...event }, "image channel health store degraded");
        return;
    }
  }
});
const mockProvider = createImageGenerationProvider("mock");
const storage = createObjectStorage();
const referenceImageCleanupRunner = createReferenceImageCleanupRunner(
  store,
  (storageKey) => storage.deleteObject(storageKey),
  (imageId, phase, error) => logger.warn({ imageId, phase, err: error }, "expired reference image cleanup failed")
);
const safety = createSafetyProvider();
const queueProvider = process.env.QUEUE_PROVIDER ?? "inline";
const pollIntervalMs = Number(process.env.WORKER_POLL_INTERVAL_MS ?? 2500);
const workerMaintenanceGate = createWorkerMaintenanceGate(envNumber("WORKER_MAINTENANCE_INTERVAL_MS", 60_000));
let inlineTickPromise: Promise<void> | null = null;
let inlineTimer: NodeJS.Timeout | null = null;
let maintenanceTimer: NodeJS.Timeout | null = null;
let generationWorker: GenerationWorkerHandle | null = null;
const shutdownController = createWorkerShutdownController({
  stopAcceptingWork() {
    clearInterval(imageChannelCleanupTimer);
    if (inlineTimer) {
      clearInterval(inlineTimer);
      inlineTimer = null;
    }
    if (maintenanceTimer) {
      clearInterval(maintenanceTimer);
      maintenanceTimer = null;
    }
  },
  async closeGenerationWorker() {
    const activeWorker = generationWorker;
    generationWorker = null;
    if (activeWorker) {
      await activeWorker.close();
    }
  },
  async waitForInlineWork() {
    const activeTick = inlineTickPromise;
    if (activeTick) {
      await activeTick;
    }
    await openAiProvider.close();
    await imageChannelConfigStore.close();
  },
  onStarted(signal) {
    logger.info({ signal }, "worker shutdown started");
  },
  onCompleted(signal) {
    logger.info({ signal }, "worker shutdown completed");
    process.exitCode = 0;
  },
  onFailed(error, signal) {
    logger.error({ ...mapProviderFailure(error), signal }, "worker shutdown failed");
    process.exitCode = 1;
  }
});

interface ClaimedTask {
  task: GenerationTask;
  referenceImage: ReferenceImage | null;
}

type TaskExecutionResult =
  | {
      kind: "succeeded";
      createdImages: GeneratedImage[];
      deliveredIndexes: number[];
      imageFailures: ImageDeliveryFailure[];
      providerCostCents: number;
      creditDifference: number;
    }
  | {
      kind: "blocked";
      imageIndex: number;
      status: "BLOCKED" | "REVIEW_REQUIRED";
      reasonCode: string;
      reasonMessage: string;
      providerName: string;
    }
  | {
      kind: "failed";
      code: string;
      message: string;
    };

logger.info(
  {
    queueProvider,
    provider: resolveDefaultImageProvider(),
    modelName: resolveDefaultImageModel(resolveDefaultImageProvider())
  },
  "worker started"
);

process.on("SIGINT", () => {
  void shutdownController.shutdown("SIGINT");
});
process.on("SIGTERM", () => {
  void shutdownController.shutdown("SIGTERM");
});

function scheduleWorkerMaintenance(): void {
  if (!workerMaintenanceGate.shouldRun()) return;
  void runWorkerMaintenance().catch((error) => {
    logger.warn(mapProviderFailure(error), "worker maintenance failed");
  });
}

maintenanceTimer = setInterval(scheduleWorkerMaintenance, 15_000);
maintenanceTimer.unref();
scheduleWorkerMaintenance();

if (queueProvider === "bullmq") {
  generationWorker = startGenerationWorker(processQueuedJob);
} else {
  logger.info({ pollIntervalMs }, "worker polling enabled");
  await runInlineTick();
  if (!shutdownController.isShuttingDown()) {
    inlineTimer = setInterval(() => {
      runInlineTick().catch((error) => {
        logger.error(mapProviderFailure(error), "worker tick failed");
      });
    }, pollIntervalMs);
  }
}

function runInlineTick(): Promise<void> {
  if (shutdownController.isShuttingDown() && !inlineTickPromise) {
    return Promise.resolve();
  }
  if (inlineTickPromise) {
    return inlineTickPromise;
  }
  inlineTickPromise = tick().finally(() => {
    inlineTickPromise = null;
  });
  return inlineTickPromise;
}

async function tick(): Promise<void> {
  const claimedTask = await claimNextPendingTask();
  if (!claimedTask) {
    return;
  }
  await processClaimedTask(claimedTask);
}

async function processQueuedJob(job: GenerationQueueJob): Promise<void> {
  const claimedTask = await claimTaskById(job.taskId);
  if (!claimedTask) {
    return;
  }
  await processClaimedTask(claimedTask);
}

async function claimNextPendingTask(): Promise<ClaimedTask | null> {
  return claimTask({ nextPending: true });
}

async function claimTaskById(taskId: string): Promise<ClaimedTask | null> {
  return claimTask({ ids: [taskId] });
}

async function claimTask(taskScope: NonNullable<StoreScope["generationTasks"]>): Promise<ClaimedTask | null> {
  // 候选任务与过期用户分批轮转；维护和领取都不加载完整 Store。
  if (workerMaintenanceGate.shouldRun()) {
    await runWorkerMaintenance();
  }
  return store.updateScoped({ generationTasks: taskScope, referenceImages: { loadedTasks: true } }, (data) => {
    const task = data.generationTasks.find((item) => item.status === "PENDING");
    if (!task) {
      return null;
    }
    const now = new Date().toISOString();
    task.status = "RUNNING";
    task.progress = createGenerationProgress("GENERATING", now);
    task.startedAt = now;
    task.completedAt = null;
    task.failureCode = null;
    task.failureMessage = null;
    task.updatedAt = now;
    return {
      task: { ...task },
      referenceImage: task.referenceImageId
        ? (data.referenceImages.find(
            (image) =>
              image.id === task.referenceImageId &&
              image.userId === task.userId &&
              !image.deletedAt &&
              image.safetyStatus === "PASSED"
          ) ?? null)
        : null
    };
  });
}

async function processClaimedTask(claimedTask: ClaimedTask): Promise<void> {
  const reporter = createGenerationProgressReporter(store, claimedTask.task, (error) => {
    logger.warn(
      { ...mapProviderFailure(error), taskId: claimedTask.task.id },
      "generation progress persistence failed"
    );
  });
  let outcome: TaskExecutionResult;
  try {
    outcome = await executeTask(claimedTask, reporter.report, reporter.recordUpstreamTask);
  } finally {
    await reporter.close();
  }
  await persistTaskOutcome(claimedTask.task, outcome);
}

interface ImageDeliveryFailure {
  index: number;
  code: string;
  message: string;
  safetyStatus?: "BLOCKED" | "REVIEW_REQUIRED";
  provider?: string;
}

async function executeTask(
  { task, referenceImage }: ClaimedTask,
  reportProgress: ReportGenerationProgress,
  recordUpstreamTask: (task: { imageIndex: number; channelName: string; taskId: string }) => Promise<void>
): Promise<TaskExecutionResult> {
  const createdImages: GeneratedImage[] = [];
  const imageFailures: ImageDeliveryFailure[] = [];
  const deliveredIndexes = new Set<number>();
  let reviewedImages = 0;
  try {
    if (task.referenceImageId && !referenceImage) throw new Error("Reference image is unavailable");
    const referenceBytes = referenceImage
      ? await readStoredImage(storage, referenceImage, envNumber("UPLOAD_MAX_BYTES", 5 * 1024 * 1024))
      : undefined;
    if (referenceBytes && createHash("sha256").update(referenceBytes).digest("hex") !== referenceImage!.contentHash) {
      throw new Error("Reference image integrity check failed");
    }
    const providerName = task.modelSnapshot?.model.provider ?? task.modelProvider;
    if (providerName !== "openai" && providerName !== "mock") {
      throw new Error(`Unsupported task image provider: ${providerName}`);
    }
    const provider = providerName === "openai" ? openAiProvider : mockProvider;
    const result = await provider.generateImage({
      taskId: task.id,
      prompt: task.prompt,
      negativePrompt: task.negativePrompt,
      style: task.style,
      aspectRatio: task.aspectRatio,
      width: task.width,
      height: task.height,
      quantity: task.quantity,
      quality: task.quality,
      model: task.modelName || undefined,
      modelSnapshot: task.modelSnapshot ?? undefined,
      referenceImage:
        referenceBytes && referenceImage
          ? {
              bytes: referenceBytes.toString("base64"),
              mimeType: referenceImage.mimeType,
              fileName: referenceImage.originalFileName
            }
          : undefined,
      onStage: ({ stage, imageIndex }) =>
        reportProgress({ stage }, { index: imageIndex, step: stage === "GENERATING" ? 1 : 2 }),
      onProgress: ({ completedImages }) => reportProgress({ generatedImages: completedImages }),
      onUpstreamTask: recordUpstreamTask,
      async onImage(image) {
        let createdImage: GeneratedImage | undefined;
        try {
          reportProgress({ stage: "REVIEWING" }, { index: image.index, step: 3 });
          const review = await safety.checkImage({ mimeType: image.mimeType, bytes: image.bytes });
          if (review.status === "BLOCKED" || review.status === "REVIEW_REQUIRED") {
            imageFailures.push({
              index: image.index,
              ...generationFailure(review.reasonCode),
              safetyStatus: review.status,
              provider: review.provider
            });
            return;
          }
          reviewedImages += 1;
          reportProgress({ reviewedImages });
          reportProgress({ stage: "SAVING" }, { index: image.index, step: 4 });
          createdImage = await createImage(task, image.index, image.bytes, image.mimeType);
          await persistDeliveredImage(task, createdImage);
          createdImages.push(createdImage);
          deliveredIndexes.add(image.index);
          reportProgress({ savedImages: createdImages.length }, { index: image.index, step: 5 });
        } catch (error) {
          if (createdImage) await cleanupCreatedImages([createdImage]);
          imageFailures.push({ index: image.index, ...mapProviderFailure(error) });
        }
      }
    });
    for (const failure of result.failures ?? []) {
      imageFailures.push({
        index: failure.index,
        ...generationFailure(failure.code),
        ...(failure.code === "PROVIDER_CONTENT_BLOCKED"
          ? { safetyStatus: "BLOCKED" as const, provider: provider.name }
          : {})
      });
    }
    logger.info(
      {
        taskId: task.id,
        provider: provider.name,
        failedImages: imageFailures
      },
      "provider request completed"
    );

    if (createdImages.length === 0) {
      const failure = imageFailures.find((item) => item.safetyStatus) ?? imageFailures[0];
      if (failure?.safetyStatus) {
        return {
          kind: "blocked",
          imageIndex: failure.index,
          status: failure.safetyStatus,
          reasonCode: failure.code,
          reasonMessage: failure.message,
          providerName: failure.provider ?? provider.name
        };
      }
      return {
        kind: "failed",
        code: failure?.code ?? "NO_IMAGES_DELIVERED",
        message: failure?.message ?? "模型服务未返回可用图片，本次扣除的积分已自动返还。"
      };
    }
    const deliveredQuote = quoteImageGeneration({
      style: task.style,
      quality: task.quality,
      quantity: createdImages.length,
      aspectRatio: task.aspectRatio,
      model: task.modelName || undefined,
      modelSnapshot: task.modelSnapshot ?? undefined
    });
    return {
      kind: "succeeded",
      createdImages,
      deliveredIndexes: [...deliveredIndexes],
      imageFailures,
      providerCostCents: result.providerCostCents ?? deliveredQuote.providerCostCents,
      creditDifference: task.creditCost - deliveredQuote.creditCost
    };
  } catch (error) {
    await cleanupPublishedImages(createdImages);
    if (isProviderError(error) && error.code === "PROVIDER_CONTENT_BLOCKED") {
      return {
        kind: "blocked",
        imageIndex: 0,
        status: "BLOCKED",
        reasonCode: error.code,
        reasonMessage: error.message,
        providerName: error.provider
      };
    }
    const failure = mapProviderFailure(error);
    return { kind: "failed", code: failure.code, message: failure.message };
  }
}

async function persistDeliveredImage(taskSnapshot: GenerationTask, image: GeneratedImage): Promise<void> {
  await store.updateScoped({ generationTasks: { ids: [taskSnapshot.id] }, generatedImages: "append" }, (data) => {
    const task = data.generationTasks.find((item) => item.id === taskSnapshot.id);
    if (!task || task.status !== "RUNNING" || task.startedAt !== taskSnapshot.startedAt) {
      throw new Error("Generation task is no longer running");
    }
    data.generatedImages.push(image);
    // 图片与任务版本一起提交，SSE 的增量读取才能立即发现已交付图片。
    task.updatedAt = new Date().toISOString();
  });
}

async function cleanupPublishedImages(images: GeneratedImage[]): Promise<void> {
  if (!images.length) return;
  const ids = new Set(images.map((image) => image.id));
  await store.updateScoped({ generatedImages: { ids: [...ids] } }, (data) => {
    const now = new Date().toISOString();
    for (const image of data.generatedImages) {
      if (ids.has(image.id)) {
        image.visibility = "HIDDEN";
        image.deletedAt = now;
      }
    }
  });
  await cleanupCreatedImages(images);
}
async function persistTaskOutcome(taskSnapshot: GenerationTask, outcome: TaskExecutionResult): Promise<void> {
  const createdImages = outcome.kind === "succeeded" ? outcome.createdImages : [];
  let persistResult: { finalized: boolean; status: GenerationTask["status"] | null } = {
    finalized: false,
    status: null
  };

  try {
    // 只加载本任务、账户、本任务流水与未关闭故障；退款所需的已扣/已退/幂等键都在本任务流水里。
    const scope = {
      generationTasks: { ids: [taskSnapshot.id] },
      creditAccounts: { userIds: [taskSnapshot.userId] },
      creditLedgerEntries: "loadedTasks",
      safetyEvents: "append",
      operationalIncidents: { openTaskIds: [taskSnapshot.id] }
    } satisfies StoreScope;
    persistResult = await store.updateScoped(scope, (data) => {
      const task = data.generationTasks.find((item) => item.id === taskSnapshot.id);
      if (!task || task.status !== "RUNNING" || task.startedAt !== taskSnapshot.startedAt) {
        return { finalized: false as const, status: task?.status ?? null };
      }

      if (outcome.kind === "succeeded") {
        for (const failure of outcome.imageFailures) {
          recordOperationalIncident(data, task, failure.code, "warning", failure.index);
          if (failure.safetyStatus) {
            recordSafetyEvent(
              data,
              task,
              failure.index,
              failure.safetyStatus,
              failure.code,
              failure.message,
              failure.provider ?? task.modelProvider
            );
          }
        }
        task.providerCostCents = outcome.providerCostCents;
        if (outcome.createdImages.length < task.quantity) {
          task.failureCode = "PARTIAL_IMAGE_FAILURE";
          task.failureMessage = `已交付 ${outcome.createdImages.length} / ${task.quantity} 张图片，未交付部分的积分已自动返还。`;
        }
        if (outcome.createdImages.length < task.quantity && outcome.creditDifference > 0) {
          refundTaskCredits(data, task, outcome.creditDifference, "未交付图片的积分自动返还");
        }
        task.status = "SUCCEEDED";
        task.completedAt = new Date().toISOString();
        task.updatedAt = task.completedAt;
        task.progress = advanceGenerationProgress(
          task.progress ?? createGenerationProgress(),
          {
            stage: "COMPLETED",
            imageSteps: Array.from({ length: task.quantity }, (_, index) =>
              outcome.deliveredIndexes.includes(index) ? 5 : (task.progress?.imageSteps?.[index] ?? 0)
            ),
            savedImages: outcome.createdImages.length
          },
          task.completedAt
        );
        return { finalized: true as const, status: task.status };
      }

      if (outcome.kind === "blocked") {
        recordSafetyEvent(
          data,
          task,
          outcome.imageIndex,
          outcome.status,
          outcome.reasonCode,
          outcome.reasonMessage,
          outcome.providerName
        );
        failTask(data, task, outcome.reasonCode, outcome.reasonMessage, "BLOCKED");
        return { finalized: true as const, status: task.status };
      }

      failTask(data, task, outcome.code, outcome.message);
      return { finalized: true as const, status: task.status };
    });
  } catch (error) {
    if (createdImages.length > 0) {
      await cleanupPublishedImages(createdImages);
    }
    throw error;
  }

  if (!persistResult.finalized) {
    if (createdImages.length > 0) {
      await cleanupPublishedImages(createdImages);
    }
    logger.warn(
      { taskId: taskSnapshot.id, status: persistResult.status },
      "task finalize skipped because task state changed"
    );
    return;
  }

  if (outcome.kind === "succeeded") {
    logger.info({ taskId: taskSnapshot.id, quantity: outcome.createdImages.length }, "task completed");
  }
  await deliverInternalWebhook(taskSnapshot, persistResult.status, createdImages, outcome);
}

async function deliverInternalWebhook(
  task: GenerationTask,
  status: GenerationTask["status"] | null,
  images: GeneratedImage[],
  outcome: TaskExecutionResult
): Promise<void> {
  const integration = getInternalGenerationIntegration(task);
  if (!integration || !["SUCCEEDED", "FAILED", "BLOCKED"].includes(status ?? "")) return;
  const secret = process.env.IMAGORA_INTERNAL_HMAC_SECRET?.trim();
  if (!secret) {
    logger.warn({ taskId: task.id }, "internal webhook skipped because HMAC secret is not configured");
    return;
  }

  const failure =
    outcome.kind === "blocked"
      ? { code: outcome.reasonCode, message: outcome.reasonMessage }
      : outcome.kind === "failed"
        ? { code: outcome.code, message: outcome.message }
        : { code: null, message: null };
  const payload: InternalGenerationCallbackPayload = {
    taskId: task.id,
    promptId: integration.promptId,
    status: status as InternalGenerationCallbackPayload["status"],
    images: images.map((image) => ({
      imageId: image.id,
      previewUrl: image.publicUrl,
      thumbnailUrl: image.thumbnailUrl,
      width: image.width,
      height: image.height,
      fileSize: image.fileSize,
      mimeType: image.mimeType
    })),
    imageId: images[0]?.id ?? null,
    previewUrl: images[0]?.publicUrl ?? null,
    thumbnailUrl: images[0]?.thumbnailUrl ?? null,
    failureCode: failure.code,
    failureMessage: failure.message
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const timestamp = String(Date.now());
    try {
      const response = await fetch(integration.webhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-imagora-timestamp": timestamp,
          "x-imagora-signature": signInternalPayload(payload, timestamp, secret)
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000)
      });
      if (response.ok) {
        logger.info({ taskId: task.id, status: payload.status }, "internal webhook delivered");
        return;
      }
      logger.warn({ taskId: task.id, statusCode: response.status, attempt: attempt + 1 }, "internal webhook rejected");
    } catch (error) {
      logger.warn(
        { taskId: task.id, attempt: attempt + 1, error: error instanceof Error ? error.message : String(error) },
        "internal webhook request failed"
      );
    }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
  }
}

async function cleanupCreatedImages(images: GeneratedImage[]): Promise<void> {
  await Promise.allSettled(
    images.flatMap((image) => [storage.deleteObject(image.storageKey), storage.deleteObject(image.thumbnailKey)])
  );
}

function recordSafetyEvent(
  data: StoreData,
  task: GenerationTask,
  imageIndex: number,
  status: "BLOCKED" | "REVIEW_REQUIRED",
  reasonCode: string,
  _reasonMessage: string,
  providerName: string
): void {
  const failure = generationFailure(reasonCode);
  data.safetyEvents.push({
    id: randomUUID(),
    userId: task.userId,
    targetType: "GENERATED_IMAGE",
    targetId: `${task.id}:${imageIndex}`,
    status,
    reasonCode: failure.code,
    reasonMessage: failure.message,
    provider: providerName,
    createdAt: new Date().toISOString()
  });
}

function mapProviderFailure(error: unknown): { code: string; message: string } {
  return generationFailure(isProviderError(error) ? error.code : "PROVIDER_FAILED");
}

function failTask(
  data: StoreData,
  task: GenerationTask,
  code: string,
  _message: string,
  status: GenerationTask["status"] = "FAILED"
): void {
  const now = new Date().toISOString();
  const failure = generationFailure(code);
  task.status = status;
  if (task.progress) task.progress = { ...task.progress, savedImages: 0, updatedAt: now };
  task.failureCode = failure.code;
  task.failureMessage = failure.message;
  task.completedAt = now;
  task.updatedAt = now;
  refundTaskCredits(data, task, task.creditCost, "Task failed before image delivery");
  recordOperationalIncident(data, task, failure.code, status === "BLOCKED" ? "warning" : "critical");
  logger.warn({ taskId: task.id, status, code: failure.code }, "task failed and refunded");
}

function recordOperationalIncident(
  data: StoreData,
  task: GenerationTask,
  errorCode: string,
  severity: "warning" | "critical",
  imageIndex?: number
): void {
  const failure = generationFailure(errorCode);
  const message =
    typeof imageIndex === "number" && Number.isInteger(imageIndex) && imageIndex >= 0 && imageIndex < task.quantity
      ? `第 ${imageIndex + 1} 张图片未交付：${failure.message}`
      : failure.message;
  data.operationalIncidents ??= [];
  const now = new Date().toISOString();
  const existing = data.operationalIncidents.find(
    (incident) => incident.status === "OPEN" && incident.taskId === task.id && incident.errorCode === failure.code
  );
  if (existing) {
    existing.message = message;
    existing.severity = severity;
    existing.updatedAt = now;
    return;
  }
  data.operationalIncidents.push({
    id: randomUUID(),
    severity,
    area: "generation",
    status: "OPEN",
    message,
    errorCode: failure.code,
    requestId: null,
    userId: task.userId,
    taskId: task.id,
    orderId: null,
    route: "worker:generation",
    createdAt: now,
    updatedAt: now,
    resolvedAt: null
  });
}

function incidentRetentionMax(): number {
  const value = Number(process.env.INCIDENT_RETENTION_MAX ?? 100);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 100;
}

async function runWorkerMaintenance(): Promise<void> {
  await generationMaintenanceRunner.run({
    ...generationMaintenanceOptions(),
    incidentRetentionMax: incidentRetentionMax()
  });
  const referenceImages = await referenceImageCleanupRunner.run({ now: new Date().toISOString() });
  if (referenceImages.deleted > 0) {
    logger.info({ deletedReferenceImages: referenceImages.deleted }, "expired reference images cleaned up");
  }
}

function generationMaintenanceOptions() {
  return {
    pendingTimeoutMs: envNumber("GENERATION_PENDING_TIMEOUT_MS", DEFAULT_PENDING_TASK_TIMEOUT_MS),
    runningTimeoutMs: envNumber("GENERATION_RUNNING_TIMEOUT_MS", DEFAULT_RUNNING_TASK_TIMEOUT_MS)
  };
}

function envNumber(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

async function createImage(
  task: GenerationTask,
  index: number,
  body: string,
  mimeType: string
): Promise<GeneratedImage> {
  const id = randomUUID();
  const now = new Date().toISOString();
  const metadata = isBase64Mime(mimeType)
    ? await sharp(Buffer.from(body, "base64")).metadata()
    : { width: task.width, height: task.height };
  if (!metadata.width || !metadata.height) throw new Error("图片尺寸无法识别，积分已返还。");
  if (task.modelSnapshot?.model.resolution === "4k" && Math.max(metadata.width, metadata.height) < 4096) {
    throw new Error("4K 模型返回的图片未达到 4K 分辨率，积分已返还。");
  }
  const extension = extensionForMimeType(mimeType);
  const imageKey = `generated/${task.userId}/${task.id}/${id}.${extension}`;
  const stored = await storage.putObject({
    key: imageKey,
    body,
    bodyEncoding: isBase64Mime(mimeType) ? "base64" : "utf8",
    mimeType
  });
  let thumbnailKey = "";
  let thumbnailUrl = "";
  try {
    const thumbnail = await thumbnailObject(task, body, mimeType);
    thumbnailKey = `generated/${task.userId}/${task.id}/${id}-thumb.${thumbnail.extension}`;
    const storedThumbnail = await storage.putObject({
      key: thumbnailKey,
      body: thumbnail.body,
      bodyEncoding: thumbnail.bodyEncoding,
      mimeType: thumbnail.mimeType
    });
    thumbnailUrl = storedThumbnail.publicUrl;
  } catch (error) {
    await cleanupStorageKeys([stored.key, thumbnailKey]);
    throw error;
  }
  return {
    id,
    taskId: task.id,
    userId: task.userId,
    projectId: null,
    storageKey: stored.key,
    thumbnailKey,
    thumbnailUrl,
    publicUrl: stored.publicUrl,
    width: metadata.width,
    height: metadata.height,
    fileSize: stored.fileSize,
    mimeType,
    safetyStatus: "PASSED",
    visibility: "PRIVATE",
    generationMetadata: generationMetadataFromTask(task),
    deletedAt: null,
    createdAt: now
  };
}

async function cleanupStorageKeys(keys: string[]): Promise<void> {
  const targets = keys.filter(Boolean);
  await Promise.allSettled(targets.map((key) => storage.deleteObject(key)));
}

interface ThumbnailObject {
  body: string;
  bodyEncoding: "utf8" | "base64";
  mimeType: string;
  extension: string;
}

async function thumbnailObject(task: GenerationTask, body: string, mimeType: string): Promise<ThumbnailObject> {
  if (mimeType === "image/svg+xml") {
    return {
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320" viewBox="0 0 ${task.width} ${task.height}">${body
        .replace(/^<svg[^>]*>/, "")
        .replace(/<\/svg>$/, "")}</svg>`,
      bodyEncoding: "utf8",
      mimeType,
      extension: "svg"
    };
  }

  if (isBase64Mime(mimeType)) {
    try {
      const buffer = Buffer.from(body, "base64");
      const thumbnailBuffer = await sharp(buffer)
        .resize(320, 320, {
          fit: "inside",
          withoutEnlargement: true
        })
        .jpeg({ quality: 80 })
        .toBuffer();
      return {
        body: thumbnailBuffer.toString("base64"),
        bodyEncoding: "base64",
        mimeType: "image/jpeg",
        extension: "jpg"
      };
    } catch {
      logger.error({ code: "THUMBNAIL_FAILED", taskId: task.id }, "thumbnail generation failed, using original image");
    }
  }

  return {
    body,
    bodyEncoding: isBase64Mime(mimeType) ? "base64" : "utf8",
    mimeType,
    extension: extensionForMimeType(mimeType)
  };
}

function isBase64Mime(mimeType: string): boolean {
  return mimeType === "image/png" || mimeType === "image/jpeg" || mimeType === "image/webp";
}

function extensionForMimeType(mimeType: string): string {
  switch (mimeType) {
    case "image/jpeg":
      return "jpg";
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/svg+xml":
      return "svg";
    default:
      return "bin";
  }
}

function validateProductionConfig(): void {
  if (!isProduction) {
    return;
  }

  requireProductionValue("DATABASE_URL");
  requireProductionValue("REDIS_URL");
  requireProductionImageChannelEncryptionKey();
  requireProductionValue("OPENAI_TIMEOUT_MS");
  requireProductionValue("OPENAI_MAX_RETRIES");
  requireProductionValue("S3_ENDPOINT");
  requireProductionValue("S3_BUCKET");
  requireProductionValue("S3_ACCESS_KEY_ID");
  requireProductionValue("S3_SECRET_ACCESS_KEY");
  requireProductionValue("S3_PUBLIC_BASE_URL");
  if (requireProductionSetting("SAFETY_PROVIDER", "http", "local") === "http") {
    requireProductionValue("SAFETY_TEXT_ENDPOINT");
    requireProductionValue("SAFETY_IMAGE_ENDPOINT");
  }
  requireProductionValue("GENERATION_RUNNING_TIMEOUT_MS");
  requireProductionSetting("DATA_STORE", "prisma");
  requireProductionSetting("QUEUE_PROVIDER", "bullmq");
  requireProductionImageProvider("openai");
  requireProductionImageModel();
  assertProductionOpenAiGenerationConfig();
  requireProductionGenerationRunningTimeout();
  requireProductionSetting("STORAGE_PROVIDER", "s3", "r2");
}

function requireProductionValue(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Unsafe production config: ${name} is required`);
  }
  return value;
}

function requireProductionSetting(name: string, ...allowedValues: string[]): string {
  const value = requireProductionValue(name);
  if (!allowedValues.includes(value)) {
    throw new Error(`Unsafe production config: ${name} must be ${allowedValues.join(" or ")}`);
  }
  return value;
}

function requireProductionNumber(name: string): number {
  const value = Number(requireProductionValue(name));
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Unsafe production config: ${name} must be a positive number`);
  }
  return value;
}

// 多渠道模式下不再强制单一 OPENAI_API_KEY：要求渠道池里至少有一个启用渠道。
// 同时提前引爆 IMAGE_CHANNELS 的 JSON / URL 格式错误，避免运行时才发现。
function requireProductionImageChannels(): void {
  let channels: ReturnType<typeof resolveImageChannels>;
  try {
    channels = resolveImageChannels();
  } catch (error) {
    throw new Error(
      `Unsafe production config: ${error instanceof Error ? error.message : "IMAGE_CHANNELS is invalid"}`
    );
  }
  if (!channels.length) {
    throw new Error(
      "Unsafe production config: at least one enabled image channel is required (set OPENAI_API_KEY or IMAGE_CHANNELS)"
    );
  }
}

function requireProductionImageChannelEncryptionKey(): void {
  const currentKey = requireProductionValue("IMAGE_CHANNEL_CONFIG_KEY");
  if (currentKey.length < 32) {
    throw new Error("Unsafe production config: IMAGE_CHANNEL_CONFIG_KEY must contain at least 32 characters");
  }
  const previousKey = process.env.IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS?.trim();
  if (!previousKey) return;
  if (previousKey.length < 32) {
    throw new Error("Unsafe production config: IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS must contain at least 32 characters");
  }
  const currentVersion = process.env.IMAGE_CHANNEL_CONFIG_KEY_VERSION?.trim() || "v1";
  const previousVersion = process.env.IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS_VERSION?.trim() || "v0";
  if (currentVersion === previousVersion) {
    throw new Error(
      "Unsafe production config: IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS_VERSION must differ from current version"
    );
  }
}

function requireProductionImageProvider(...allowedValues: string[]): void {
  let value: string;
  try {
    value = resolveDefaultImageProvider();
  } catch (error) {
    throw new Error(
      `Unsafe production config: ${error instanceof Error ? error.message : "image provider is not configured"}`
    );
  }
  if (!allowedValues.includes(value)) {
    throw new Error(
      `Unsafe production config: IMAGE_PROVIDER_DEFAULT (or legacy AI_PROVIDER) must be ${allowedValues.join(" or ")}`
    );
  }
}

function requireProductionImageModel(): void {
  try {
    resolveDefaultImageModel(resolveDefaultImageProvider());
  } catch (error) {
    throw new Error(
      `Unsafe production config: ${error instanceof Error ? error.message : "image model is not configured"}`
    );
  }
}

function requireProductionGenerationRunningTimeout(): void {
  const runningTimeoutMs = requireProductionNumber("GENERATION_RUNNING_TIMEOUT_MS");
  const openAiTimeoutMs = readOpenAiGenerationRuntimeConfig().timeoutMs;
  const minimum = openAiTimeoutMs * maxQuantity + 5 * 60 * 1000;
  if (runningTimeoutMs < minimum) {
    throw new Error(
      `Unsafe production config: GENERATION_RUNNING_TIMEOUT_MS must be at least ${minimum} when OPENAI_TIMEOUT_MS=${openAiTimeoutMs} and max quantity is ${maxQuantity}`
    );
  }
}
