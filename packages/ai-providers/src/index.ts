import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import type { Readable, Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import {
  aspectRatioDimensions,
  buildImageProtocolBody,
  generationFailure,
  readImageProtocolValues,
  resolveImageProtocolUrl,
  resolveImageEditPath,
  type ImageChannelProtocol,
  type AspectRatio,
  type ModelId,
  type Quality,
  type StyleId,
  type ImageGenerationSnapshot,
  type ImageSize
} from "@imagora/shared";
import {
  createChannelHealthStore,
  createResilientChannelHealthStore,
  type ChannelHealthStore
} from "./channel-health.js";
import {
  assertRelayHost,
  hasConfiguredImageChannel,
  isPublicAddress,
  normalizeHostname,
  resolveImageChannels,
  type ImageChannelConfig
} from "./channels.js";
import {
  publicImageModel,
  hasDiscoveredImageModels,
  readImageModelConfigs,
  resolveModelChannels,
  type ProviderModelConfig,
  type PublicImageModel
} from "./models.js";

export {
  readImageModelConfigs,
  resolveModelChannels,
  type ProviderModelConfig,
  type PublicImageModel
} from "./models.js";

export {
  createChannelHealthStore,
  createResilientChannelHealthStore,
  DEFAULT_CHANNEL_COOLDOWN_MS,
  DEFAULT_CHANNEL_FAILURE_THRESHOLD,
  DEFAULT_CHANNEL_FAILURE_WINDOW_MS,
  readChannelHealthSettings,
  resolveChannelHealthProvider,
  type ChannelHealthProvider,
  type ChannelHealthSettings,
  type ChannelHealthState,
  type ChannelHealthStore,
  type ChannelHealthStoreOptions
} from "./channel-health.js";
export {
  assertSafeImageChannelBaseUrl,
  hasConfiguredImageChannel,
  isPublicAddress,
  parseImageChannels,
  resolveAllImageChannels,
  resolveImageChannels,
  setManagedImageChannels,
  withManagedImageChannelScope,
  type ImageChannelConfig
} from "./channels.js";

export {
  ImageModelDiscovery,
  parseImageModelDirectory,
  buildDiscoveredImageModels,
  type ImageModelDiscoveryStatus
} from "./model-discovery.js";
export { publishImageModelConfigs } from "./models.js";

export const DEFAULT_OPENAI_MODEL = "gpt-image-2" as const;
export const MOCK_MODEL = "mock" as const;
export const DEFAULT_OPENAI_MODEL_ID = "openai:gpt-image-2" as const;
export const MOCK_MODEL_ID = "mock:default" as const;
export const SUPPORTED_IMAGE_MODELS = [DEFAULT_OPENAI_MODEL_ID, MOCK_MODEL_ID] as const;
export const DEFAULT_OPENAI_TIMEOUT_MS = 300_000 as const;
export const DEFAULT_OPENAI_MAX_RETRIES = 1 as const;
export const DEFAULT_OPENAI_IMAGE_CONCURRENCY = 4 as const;
export const DEFAULT_OPENAI_IMAGE_STAGGER_MS = 0 as const;
const MAX_OPENAI_RATE_LIMIT_RETRIES = 2;
const MAX_RETRY_AFTER_MS = 15_000;
export const MIN_PRODUCTION_OPENAI_TIMEOUT_MS = 300_000 as const;
export const MAX_PRODUCTION_OPENAI_MAX_RETRIES = 1 as const;
export const FIXED_CREDITS_PER_IMAGE = 10 as const;
const DEFAULT_OPENAI_REMOTE_IMAGE_TIMEOUT_MS = 60_000;
const MAX_OPENAI_REMOTE_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_OPENAI_JSON_RESPONSE_BYTES = 64 * 1024 * 1024;

type SupportedImageModel = ModelId;
type SupportedProviderName = "mock" | "openai";
type OpenAiImageSize = `${number}x${number}`;
type OpenAiImageQuality = "low" | "medium" | "high";

export interface GenerateImageInput {
  taskId: string;
  prompt: string;
  negativePrompt?: string | null;
  style: StyleId;
  aspectRatio: AspectRatio;
  width: number;
  height: number;
  quantity: number;
  quality: Quality;
  model?: ModelId;
  modelSnapshot?: ImageGenerationSnapshot;
  referenceImageUrl?: string | null;
  referenceImage?: { bytes: string; mimeType: "image/png" | "image/jpeg" | "image/webp"; fileName: string };
  /** 进度回调仅作通知，不等待异步完成；回调自行记录持久化错误。 */
  onStage?: (event: { stage: "GENERATING" | "RECEIVING"; imageIndex: number }) => void | Promise<void>;
  /** 仅在收到完整图片数据后上报，重试和等待不增加完成数；同样不等待回调完成。 */
  onProgress?: (progress: { completedImages: number; totalImages: number }) => void | Promise<void>;
  /** 每张完整图片收到后立即交付；等待该张处理完成，不阻塞其他图片请求。 */
  onImage?: (image: ProviderImage) => void | Promise<void>;
  /** 上游接纳异步任务后先持久化句柄，再开始查询；失败不得重新提交。 */
  onUpstreamTask?: (task: { imageIndex: number; channelName: string; taskId: string }) => void | Promise<void>;
}

export interface ProviderImage {
  bytes: string;
  mimeType: "image/svg+xml" | "image/png" | "image/jpeg" | "image/webp";
  width: number;
  height: number;
  index: number;
}

export interface GenerateImageResult {
  providerRequestId: string;
  images: ProviderImage[];
  /**
   * 本次实际发生的供应商成本（分）。多渠道下各站定价不同，由 provider 按命中渠道汇总；
   * 未提供时调用方回落到模型配置的估算值。
   */
  providerCostCents?: number;
  /** 本次每张图实际命中的渠道名，按图片顺序 */
  channels?: string[];
  /** 部分请求失败时保留成功图片，供调用方按实际交付数量结算。 */
  failures?: Array<{ index: number; code: ProviderErrorCode; message: string }>;
  raw?: unknown;
}

export interface OpenAiImageGenerationProviderOptions {
  channels?: ImageChannelConfig[];
  resolveChannels?: () => Promise<ImageChannelConfig[]> | ImageChannelConfig[];
  healthStore?: ChannelHealthStore;
  /**
   * 超时是否参与渠道切换。默认 false：超时后上游可能仍在出图，
   * 换渠道重发会双份计费、双份出图。
   */
  failoverOnTimeout?: boolean;
  /** 单次多图任务允许同时在飞的上游生图请求数（默认 2，防打爆上游并发限流）。 */
  maxConcurrency?: number;
  /** 多图并发启动时的错峰间隔（毫秒，默认 350ms）。 */
  staggerDelayMs?: number;
  onChannelEvent?: (event: ImageChannelEvent) => void;
}

export type ImageChannelEvent =
  | {
      type: "channel_succeeded";
      channel: string;
      taskId: string;
      imageIndex: number;
    }
  | {
      type: "channel_failed";
      channel: string;
      taskId: string;
      imageIndex: number;
      code: ProviderErrorCode;
      statusCode?: number;
      message: string;
      tripped: boolean;
      willFailover: boolean;
    }
  | {
      type: "health_store_degraded";
      operation: string;
      message: string;
    };

export interface ImageChannelHealthReport {
  provider: "memory" | "redis";
  channels: Array<{
    name: string;
    baseUrl: string;
    priority: number;
    tripped: boolean;
    failures: number;
  }>;
}

interface ChannelAttemptOutcome {
  channel: ImageChannelConfig;
  image: { bytes: string; mimeType: ProviderImage["mimeType"] };
  requestId?: string;
}

type OpenAiGenerationRequestBody = Record<string, unknown>;

export interface ImageGenerationProvider {
  name: SupportedProviderName;
  modelName: SupportedImageModel | string;
  generateImage(input: GenerateImageInput): Promise<GenerateImageResult>;
}

export type ProviderErrorCode =
  | "PROVIDER_TIMEOUT"
  | "PROVIDER_RATE_LIMITED"
  | "PROVIDER_CONTENT_BLOCKED"
  | "PROVIDER_EMPTY_RESULT"
  | "PROVIDER_BAD_RESPONSE"
  | "PROVIDER_AUTH_FAILED"
  | "PROVIDER_FAILED";

// 本地能力校验只允许这些固定文案；任意上游或异常原文仍按错误码降级。
const safeProviderValidationMessages = new Set([
  "该型号的可用画面比例尚未确认，请选择其他模型。",
  "所选模型不支持当前画质，请重新选择。",
  "所选模型不支持当前画面比例，请重新选择。",
  ...[1, 2, 3, 4].map((quantity) => `所选模型每次最多生成 ${quantity} 张图片。`),
  "当前供应商不支持所选模型。",
  "所选模型暂无可用的生图通道，请联系管理员。",
  "所选模型的计费配置无效，请联系管理员。",
  "所选 API 线路已失效，请重新连接后重试。",
  "图生图需要读取真实参考图片文件，请重新上传。",
  "所选模型或线路尚未配置图生图接口，请更换支持图生图的线路。"
]);

export class ProviderError extends Error {
  readonly name = "ProviderError";
  readonly code: ProviderErrorCode;
  readonly options: {
    retryable: boolean;
    provider: SupportedProviderName;
    statusCode?: number;
    details?: unknown;
  };

  constructor(code: ProviderErrorCode, message: string, options: ProviderError["options"]) {
    const failure = generationFailure(code);
    super(safeProviderValidationMessages.has(message) ? message : failure.message);
    this.code = failure.code as ProviderErrorCode;
    // 不保留上游正文、headers、URL、cause 或原始异常；只复制控制流程所需的安全标志。
    const details = isRecord(options.details) ? options.details : undefined;
    const safeDetails = {
      ...(details?.acceptedTask === true ? { acceptedTask: true } : {}),
      ...(details?.name === "AbortError" || details?.name === "TimeoutError" ? { name: details.name } : {})
    };
    this.options = {
      retryable: options.retryable === true,
      provider: options.provider === "mock" ? "mock" : "openai",
      ...(typeof options.statusCode === "number" &&
      Number.isInteger(options.statusCode) &&
      options.statusCode >= 100 &&
      options.statusCode <= 599
        ? { statusCode: options.statusCode }
        : {}),
      ...(Object.keys(safeDetails).length ? { details: safeDetails } : {})
    };
  }

  get retryable(): boolean {
    return this.options.retryable;
  }

  get provider(): SupportedProviderName {
    return this.options.provider;
  }

  get statusCode(): number | undefined {
    return this.options.statusCode;
  }

  get details(): unknown {
    return this.options.details;
  }
}

export interface ProviderMetadata {
  name: SupportedProviderName;
  modelName: SupportedImageModel | string;
}

/**
 * 该错误是否应该切换到下一个渠道重发。
 *
 * PROVIDER_TIMEOUT 刻意不在其中：请求已发出但等不到响应时，上游任务可能仍在执行，
 * 换渠道重发等于重复付费且两边都可能出图。超时仍会计入熔断（见 isChannelHealthSignal），
 * 后续任务自动绕开摆烂渠道，但当前这张图直接失败退积分。
 *
 * PROVIDER_CONTENT_BLOCKED 同样不切：内容审查在任何渠道都会拦，重发纯属浪费。
 */
export function shouldFailoverToNextChannel(error: ProviderError): boolean {
  switch (error.code) {
    case "PROVIDER_AUTH_FAILED":
    case "PROVIDER_RATE_LIMITED":
    case "PROVIDER_BAD_RESPONSE":
    case "PROVIDER_EMPTY_RESULT":
      return true;
    case "PROVIDER_FAILED":
      // 5xx 与「请求未送达」（连接失败/DNS/TLS）都归到这里，上游没有产生计费副作用。
      return true;
    case "PROVIDER_TIMEOUT":
    case "PROVIDER_CONTENT_BLOCKED":
      return false;
  }
}

/**
 * 该错误是否说明「渠道本身有问题」，需要计入熔断计数。
 * 超时不切换但要计数：摆烂的站只会让第一个用户倒霉，后续请求自动绕开。
 * 内容审查是用户提示词的问题，不能算渠道的账。
 */
export function isChannelHealthSignal(error: ProviderError): boolean {
  return error.code !== "PROVIDER_CONTENT_BLOCKED";
}

export interface QuoteImageGenerationInput {
  style: StyleId;
  quality: Quality;
  quantity: number;
  aspectRatio: AspectRatio;
  model?: ModelId;
  modelSnapshot?: ImageGenerationSnapshot;
  provider?: string;
}

export interface ImageGenerationQuote {
  provider: SupportedProviderName;
  model: SupportedImageModel;
  creditCost: number;
  providerCostCents: number;
  width: number;
  height: number;
  size: OpenAiImageSize;
  quality: OpenAiImageQuality;
}

export interface OpenAiGenerationRuntimeConfig {
  timeoutMs: number;
  maxRetries: number;
  initialBackoffMs: number;
}

interface OpenAiImageResponse {
  id?: string;
  data?: unknown;
  images?: unknown;
  output?: unknown;
  result?: unknown;
  b64_json?: unknown;
  image_base64?: unknown;
  image?: unknown;
  error?: {
    message?: string;
    code?: string;
    type?: string;
    param?: string | null;
  };
}

interface OpenAiImageItem {
  b64_json?: string;
  url?: string;
  mimeType?: ProviderImage["mimeType"];
}

type NormalizedOpenAiImageResponse = OpenAiImageResponse & {
  data: OpenAiImageItem[];
};

interface OpenAiRemoteImageFetchOptions {
  timeoutMs: number;
  allowInsecureLocalhost: boolean;
}

const modelAliases: Record<string, SupportedImageModel> = {
  [DEFAULT_OPENAI_MODEL]: DEFAULT_OPENAI_MODEL_ID,
  [DEFAULT_OPENAI_MODEL_ID]: DEFAULT_OPENAI_MODEL_ID,
  [MOCK_MODEL]: MOCK_MODEL_ID,
  [MOCK_MODEL_ID]: MOCK_MODEL_ID
};

export class MockImageGenerationProvider implements ImageGenerationProvider {
  readonly name = "mock";
  readonly modelName = MOCK_MODEL_ID;

  async generateImage(input: GenerateImageInput): Promise<GenerateImageResult> {
    if (/\bfail\b/i.test(input.prompt)) {
      throw new ProviderError("PROVIDER_FAILED", "生成服务返回失败，请调整提示词后重试。", {
        retryable: false,
        provider: this.name
      });
    }

    if (/\bempty\b/i.test(input.prompt)) {
      throw new ProviderError("PROVIDER_EMPTY_RESULT", "生成服务未返回图片，请稍后重试。", {
        retryable: false,
        provider: this.name
      });
    }

    if (/\bblocked\b/i.test(input.prompt)) {
      throw new ProviderError("PROVIDER_CONTENT_BLOCKED", "提示词触发供应商内容限制，未生成图片。", {
        retryable: false,
        provider: this.name
      });
    }

    const images: ProviderImage[] = [];
    for (let index = 0; index < input.quantity; index += 1) {
      notifyGenerationProgress(() => input.onStage?.({ stage: "GENERATING", imageIndex: index }));
      notifyGenerationProgress(() => input.onStage?.({ stage: "RECEIVING", imageIndex: index }));
      images.push({
        bytes: createSvg(input, index),
        mimeType: "image/svg+xml",
        width: input.width,
        height: input.height,
        index
      });
      notifyGenerationProgress(() =>
        input.onProgress?.({ completedImages: images.length, totalImages: input.quantity })
      );
      await input.onImage?.(images[images.length - 1]);
    }
    return {
      providerRequestId: `mock_${input.taskId}`,
      images,
      raw: { provider: this.name, model: this.modelName }
    };
  }
}

export class OpenAiImageGenerationProvider implements ImageGenerationProvider {
  readonly name = "openai";
  readonly modelName: ModelId;
  private readonly channels: ImageChannelConfig[];
  private readonly resolveChannels?: OpenAiImageGenerationProviderOptions["resolveChannels"];
  private readonly healthStore: ChannelHealthStore;
  private readonly failoverOnTimeout: boolean;
  private readonly onChannelEvent?: (event: ImageChannelEvent) => void;
  private readonly runtimeConfig = readOpenAiGenerationRuntimeConfig();
  private readonly timeoutMs = this.runtimeConfig.timeoutMs;
  private readonly maxRetries = this.runtimeConfig.maxRetries;
  private readonly initialBackoffMs = this.runtimeConfig.initialBackoffMs;
  private readonly maxConcurrency: number;
  private readonly staggerDelayMs: number;

  constructor(options: OpenAiImageGenerationProviderOptions = {}) {
    this.resolveChannels = options.resolveChannels;
    // 动态线路凭据仅在当前请求中使用，不能缓存到长生命周期的 provider 实例。
    this.channels = this.resolveChannels ? [] : (options.channels ?? resolveImageChannels());
    this.modelName = this.resolveChannels ? DEFAULT_OPENAI_MODEL_ID : resolveDefaultImageModel(this.name);
    if (!this.resolveChannels && !this.channels.length) {
      throw new Error("OPENAI_API_KEY is required (or configure IMAGE_CHANNELS with at least one enabled channel)");
    }
    this.failoverOnTimeout = options.failoverOnTimeout ?? envBool("IMAGE_CHANNEL_FAILOVER_ON_TIMEOUT", false);
    this.maxConcurrency = Math.max(
      1,
      Math.trunc(options.maxConcurrency ?? envNumber("OPENAI_IMAGE_CONCURRENCY", DEFAULT_OPENAI_IMAGE_CONCURRENCY))
    );
    this.staggerDelayMs = Math.max(
      0,
      Math.trunc(options.staggerDelayMs ?? envNumber("OPENAI_IMAGE_STAGGER_MS", DEFAULT_OPENAI_IMAGE_STAGGER_MS, true))
    );
    this.onChannelEvent = options.onChannelEvent;
    this.healthStore =
      options.healthStore ??
      createResilientChannelHealthStore(createChannelHealthStore(), (_error, operation) => {
        this.onChannelEvent?.({
          type: "health_store_degraded",
          operation,
          message: "渠道健康状态存储暂不可用，已切换到备用存储。"
        });
      });
  }

  async generateImage(input: GenerateImageInput): Promise<GenerateImageResult> {
    const modelConfig = input.modelSnapshot
      ? modelFromSnapshot(input.modelSnapshot, input.model)
      : getImageModelConfig(resolveProviderModel(input.model, this.name));
    const model = modelConfig.modelId;
    validateImageModelOptions(modelConfig, input);
    if (modelConfig.provider !== this.name) {
      throw new ProviderError("PROVIDER_BAD_RESPONSE", `OpenAI provider does not support model "${model}"`, {
        retryable: false,
        provider: this.name
      });
    }
    if (input.referenceImageUrl?.trim() && !input.referenceImage) {
      throw new ProviderError("PROVIDER_BAD_RESPONSE", "图生图需要读取真实参考图片文件，请重新上传。", {
        retryable: false,
        provider: this.name
      });
    }

    const size = imageRequestSize(modelConfig, input.aspectRatio);
    const quality = openAiQuality(input.quality);
    const images: ProviderImage[] = [];
    const requestIds = new Set<string>();
    const usedChannels: string[] = [];
    let providerCostCents = 0;
    let completedImages = 0;

    // 受控并发 + 错峰启动：避免多张图同一毫秒齐射打爆上游单 Key 并发限流，成功图片立即交付。
    const outcomes: Array<PromiseSettledResult<void>> = new Array(input.quantity);
    const workerCount = Math.min(input.quantity, this.maxConcurrency);
    let nextIndex = 0;

    await Promise.all(
      Array.from({ length: workerCount }, async (_, slot) => {
        if (slot > 0 && this.staggerDelayMs > 0) {
          await sleep(slot * this.staggerDelayMs);
        }
        while (nextIndex < input.quantity) {
          const index = nextIndex;
          nextIndex += 1;
          try {
            const attempt = await this.generateSingleImage(input, index, modelConfig, size, quality);
            if (attempt.requestId) {
              requestIds.add(attempt.requestId);
            }
            usedChannels[index] = attempt.channel.name;
            providerCostCents += channelCostCentsPerImage(
              attempt.channel,
              modelConfig,
              input.quality,
              openAiSize(input.width, input.height)
            );
            const image: ProviderImage = {
              bytes: attempt.image.bytes,
              mimeType: attempt.image.mimeType,
              width: input.width,
              height: input.height,
              index
            };
            completedImages += 1;
            notifyGenerationProgress(() => input.onProgress?.({ completedImages, totalImages: input.quantity }));
            await input.onImage?.(image);
            images.push(image);
            outcomes[index] = { status: "fulfilled", value: undefined };
          } catch (reason) {
            outcomes[index] = { status: "rejected", reason };
          }
        }
      })
    );

    const failures = outcomes.flatMap((outcome, index) => {
      if (outcome.status === "fulfilled") return [];
      const error = normalizeProviderError(outcome.reason, this.name);
      return [{ index, code: error.code, message: error.message }];
    });

    if (!images.length) {
      const failure = outcomes.find((outcome) => outcome.status === "rejected");
      if (failure?.status === "rejected") throw normalizeProviderError(failure.reason, this.name);
      throw new ProviderError("PROVIDER_EMPTY_RESULT", "OpenAI 未返回任何图片。", {
        retryable: false,
        provider: this.name
      });
    }

    images.sort((a, b) => a.index - b.index);

    return {
      providerRequestId: requestIds.size === 1 ? [...requestIds][0] : `openai_${input.taskId}`,
      images,
      // 命中哪个渠道就按哪个渠道记账，避免多渠道定价不同导致毛利报表失真
      providerCostCents: Math.round(providerCostCents),
      channels: images.map((image) => usedChannels[image.index]),
      ...(failures.length ? { failures } : {}),
      raw: {
        provider: this.name,
        model,
        upstreamModel: modelConfig.upstreamModel,
        requestIds: [...requestIds],
        responseImageCount: images.length,
        channels: usedChannels
      }
    };
  }

  /** 运维查看渠道池与熔断状态 */
  async channelHealth(): Promise<ImageChannelHealthReport> {
    const channels = this.resolveChannels ? await this.resolveChannels() : this.channels;
    const states = await this.healthStore.snapshot(channels.map((channel) => channel.name));
    return {
      provider: this.healthStore.provider,
      channels: channels.map((channel, index) => ({
        name: channel.name,
        baseUrl: channel.baseUrl,
        priority: channel.priority,
        tripped: states[index]?.tripped ?? false,
        failures: states[index]?.failures ?? 0
      }))
    };
  }

  async close(): Promise<void> {
    await this.healthStore.close();
  }

  private async generateSingleImage(
    input: GenerateImageInput,
    imageIndex: number,
    modelConfig: ProviderModelConfig,
    size: OpenAiImageSize,
    quality: OpenAiImageQuality
  ): Promise<ChannelAttemptOutcome> {
    const candidates = (await this.orderCandidateChannels(modelConfig, input.modelSnapshot)).filter(
      (channel) =>
        (channel.aspectRatios ?? modelConfig.aspectRatios).includes(input.aspectRatio) &&
        (!input.referenceImage ||
          Boolean(resolveImageEditPath(channel.upstreamModel ?? modelConfig.upstreamModel, channel.protocol)))
    );
    if (!candidates.length) {
      throw new ProviderError(
        "PROVIDER_FAILED",
        input.referenceImage
          ? "所选模型或线路尚未配置图生图接口，请更换支持图生图的线路。"
          : "所选模型暂无可用的生图通道，请联系管理员。",
        {
          retryable: false,
          provider: this.name
        }
      );
    }
    let lastError: ProviderError | null = null;

    for (let position = 0; position < candidates.length; position += 1) {
      const channel = candidates[position];
      const hasRemainingChannel = position < candidates.length - 1;
      try {
        const outcome = await this.requestChannelImage(channel, input, modelConfig, size, quality, imageIndex);
        await this.healthStore.recordSuccess(channel.name);
        this.onChannelEvent?.({
          type: "channel_succeeded",
          channel: channel.name,
          taskId: input.taskId,
          imageIndex
        });
        return outcome;
      } catch (error) {
        const providerError = normalizeProviderError(error, this.name);

        if (
          channel.protocol?.polling ||
          (isRecord(providerError.details) && providerError.details.acceptedTask === true)
        )
          throw providerError;

        // 内容拦截换渠道也一样被拦，直接失败，别浪费额度和时间
        if (!isChannelFailureSignal(providerError)) {
          throw providerError;
        }

        // 超时代表请求已发出、上游可能仍在出图，换渠道重发会双份计费。
        // 但仍记入熔断：后续任务自动绕开这个摆烂的渠道。
        const canFailover = providerError.code !== "PROVIDER_TIMEOUT" || this.failoverOnTimeout;
        const tripped = await this.healthStore.recordFailure(channel.name);
        this.onChannelEvent?.({
          type: "channel_failed",
          channel: channel.name,
          taskId: input.taskId,
          imageIndex,
          code: providerError.code,
          statusCode: providerError.statusCode,
          message: providerError.message,
          tripped,
          willFailover: canFailover && hasRemainingChannel
        });

        if (!canFailover) {
          throw providerError;
        }
        lastError = providerError;
      }
    }

    throw (
      lastError ??
      new ProviderError("PROVIDER_FAILED", "所有图像渠道均不可用，请稍后重试。", {
        retryable: true,
        provider: this.name
      })
    );
  }

  /**
   * 健康渠道优先，冷却中的渠道降级到队尾而不是直接剔除：
   * 全部渠道都在冷却时仍要尝试出图，熔断不能变成全站停摆。
   */
  private async orderCandidateChannels(
    modelConfig: ProviderModelConfig,
    snapshot?: ImageGenerationSnapshot
  ): Promise<ImageChannelConfig[]> {
    const channels = this.resolveChannels ? await this.resolveChannels() : this.channels;
    const healthy: ImageChannelConfig[] = [];
    const cooling: ImageChannelConfig[] = [];
    const candidates = snapshot
      ? snapshot.channels.flatMap((saved) => {
          const current = channels.find(
            (channel) => channel.name === saved.name && channel.baseUrl === saved.baseUrl && channel.enabled
          );
          return current ? [{ ...current, ...saved, protocol: saved.protocol }] : [];
        })
      : resolveModelChannels(modelConfig, channels);
    for (const channel of candidates) {
      if (await this.healthStore.isTripped(channel.name)) {
        cooling.push(channel);
      } else {
        healthy.push(channel);
      }
    }
    return [...healthy, ...cooling];
  }

  private async requestChannelImage(
    channel: ImageChannelConfig,
    input: GenerateImageInput,
    modelConfig: ProviderModelConfig,
    size: OpenAiImageSize,
    quality: OpenAiImageQuality,
    imageIndex: number
  ): Promise<ChannelAttemptOutcome> {
    const protocol = channel.protocol;
    const editPath = input.referenceImage
      ? resolveImageEditPath(channel.upstreamModel ?? modelConfig.upstreamModel, protocol)
      : undefined;
    if (input.referenceImage && !editPath) {
      throw new ProviderError("PROVIDER_BAD_RESPONSE", "所选模型或线路尚未配置图生图接口，请更换支持图生图的线路。", {
        retryable: false,
        provider: this.name
      });
    }
    const signal = protocol?.polling
      ? AbortSignal.timeout(protocol.polling.timeoutMs ?? this.resolveRequestTimeoutMs(1))
      : undefined;
    const body = buildImageProtocolBody(
      {
        model: channel.upstreamModel ?? modelConfig.upstreamModel,
        prompt: buildPrompt(input),
        n: 1,
        response_format: protocol?.responseFormat ?? "b64_json",
        ...(modelConfig.apiFormat === "grok-image" ? { aspect_ratio: input.aspectRatio } : { size }),
        ...(modelConfig.apiFormat === "gpt-image" ? { quality, output_format: "png" } : {})
      },
      protocol
    );
    let payload = await this.requestGeneration(
      channel,
      body,
      1,
      (stage) => input.onStage?.({ stage, imageIndex }),
      signal,
      input.referenceImage ? { path: editPath!, image: input.referenceImage } : undefined
    );
    const requestId = payload.id;
    try {
      if (protocol?.polling && signal) {
        const upstreamTaskId = readImageProtocolValues(payload, protocol.polling.taskIdPath)[0];
        if (
          (typeof upstreamTaskId !== "string" && typeof upstreamTaskId !== "number") ||
          !String(upstreamTaskId).trim() ||
          String(upstreamTaskId).length > 200
        ) {
          throw new ProviderError("PROVIDER_BAD_RESPONSE", "异步接口未返回有效任务 ID，请检查任务 ID 字段配置。", {
            retryable: false,
            provider: this.name
          });
        }
        await input.onUpstreamTask?.({ imageIndex, channelName: channel.name, taskId: String(upstreamTaskId) });
        payload = await this.pollImageTask(channel, payload, protocol, signal);
        notifyGenerationProgress(() => input.onStage?.({ stage: "RECEIVING", imageIndex }));
      }
      const normalized = protocol?.result
        ? normalizeConfiguredImageResult(payload, protocol)
        : normalizeOpenAiSuccessPayload(payload, 200);
      const image = await extractOpenAiImage(normalized.data[0], normalized, {
        timeoutMs: Math.min(this.resolveRequestTimeoutMs(1), DEFAULT_OPENAI_REMOTE_IMAGE_TIMEOUT_MS),
        allowInsecureLocalhost: isLocalHttpUrl(channel.baseUrl)
      });
      if (!image.bytes) {
        throw new ProviderError("PROVIDER_EMPTY_RESULT", "OpenAI 未返回图片数据。", {
          retryable: false,
          provider: this.name
        });
      }
      return { channel, image, ...(requestId ? { requestId } : {}) };
    } catch (error) {
      if (!protocol?.polling) throw error;
      const failure = normalizeProviderError(error, this.name);
      throw new ProviderError(failure.code, failure.message, {
        retryable: false,
        provider: this.name,
        statusCode: failure.statusCode,
        details: { acceptedTask: true }
      });
    }
  }

  private async pollImageTask(
    channel: ImageChannelConfig,
    initial: OpenAiImageResponse,
    protocol: ImageChannelProtocol,
    signal: AbortSignal
  ): Promise<OpenAiImageResponse> {
    const poll = protocol.polling!;
    const taskId = readImageProtocolValues(initial, poll.taskIdPath)[0];
    if (
      (typeof taskId !== "string" && typeof taskId !== "number") ||
      !String(taskId).trim() ||
      String(taskId).length > 200
    ) {
      throw new ProviderError("PROVIDER_BAD_RESPONSE", "异步接口未返回有效任务 ID，请检查任务 ID 字段配置。", {
        retryable: false,
        provider: this.name
      });
    }
    // 上游已经接纳，查询失败只能停止查询，不能重新提交或换渠道重复生成。
    try {
      for (;;) {
        signal.throwIfAborted();
        await abortableImageDelay(poll.intervalMs ?? 2_000, signal);
        const payload = await this.performRequest(channel, undefined, 1, undefined, signal, poll.path, String(taskId));
        const status = readImageProtocolValues(payload, poll.statusPath)[0];
        if (typeof status !== "string") throw new Error("异步接口未返回任务状态，请检查状态字段配置。");
        if (poll.successStatuses.includes(status)) return payload;
        if (poll.failureStatuses.includes(status)) {
          throw new Error("上游异步生图任务失败。");
        }
        if (!poll.pendingStatuses.includes(status)) throw new Error("上游返回了未配置的任务状态。");
      }
    } catch (error) {
      if (signal.aborted) {
        throw new ProviderError("PROVIDER_TIMEOUT", "上游异步任务查询超时，未重新提交生成请求。", {
          retryable: false,
          provider: this.name,
          details: { acceptedTask: true }
        });
      }
      const message = isProviderError(error)
        ? "上游任务查询失败，请稍后查看服务商任务记录。"
        : error instanceof Error
          ? error.message
          : "上游任务查询失败。";
      throw new ProviderError("PROVIDER_BAD_RESPONSE", message, {
        retryable: false,
        provider: this.name,
        details: { acceptedTask: true }
      });
    }
  }
  private async requestGeneration(
    channel: ImageChannelConfig,
    body: OpenAiGenerationRequestBody,
    quantity: number,
    onStage?: (stage: "GENERATING" | "RECEIVING") => void | Promise<void>,
    signal?: AbortSignal,
    edit?: { path: string; image: NonNullable<GenerateImageInput["referenceImage"]> }
  ): Promise<OpenAiImageResponse> {
    let attempt = 0;
    while (true) {
      try {
        return await this.performRequest(channel, body, quantity, onStage, signal, undefined, undefined, edit);
      } catch (error) {
        const providerError = normalizeProviderError(error, this.name);
        const allowedRetries =
          providerError.code === "PROVIDER_RATE_LIMITED" && this.maxRetries > 0
            ? Math.max(this.maxRetries, MAX_OPENAI_RATE_LIMIT_RETRIES)
            : this.maxRetries;
        if (channel.protocol?.polling || !shouldRetryOpenAiRequest(providerError) || attempt >= allowedRetries) {
          throw providerError;
        }
        attempt += 1;
        await sleep(this.resolveRetryDelayMs(providerError, attempt));
      }
    }
  }

  private resolveRetryDelayMs(error: ProviderError, attempt: number): number {
    if (error.code === "PROVIDER_RATE_LIMITED") {
      const retryAfterMs =
        isRecord(error.details) && typeof error.details.retryAfterMs === "number"
          ? error.details.retryAfterMs
          : undefined;
      if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
        return Math.min(retryAfterMs, MAX_RETRY_AFTER_MS);
      }
      const baseMs = this.initialBackoffMs >= 100 ? Math.max(this.initialBackoffMs, 1500) : this.initialBackoffMs;
      const jitterMs = this.initialBackoffMs >= 100 ? Math.floor(Math.random() * 400) : 0;
      return Math.min(baseMs * 2 ** (attempt - 1) + jitterMs, MAX_RETRY_AFTER_MS);
    }
    return this.initialBackoffMs * 2 ** (attempt - 1);
  }

  private async performRequest(
    channel: ImageChannelConfig,
    body: OpenAiGenerationRequestBody | undefined,
    quantity: number,
    onStage?: (stage: "GENERATING" | "RECEIVING") => void | Promise<void>,
    requestSignal?: AbortSignal,
    queryPath?: string,
    taskId?: string,
    edit?: { path: string; image: NonNullable<GenerateImageInput["referenceImage"]> }
  ): Promise<OpenAiImageResponse> {
    // 每张图片以及重试真正发出前检查租约，关闭页面不取消已发送请求，但禁止后续新请求。
    const activeChannel = this.resolveChannels
      ? (await this.resolveChannels()).find(
          (current) => current.name === channel.name && current.baseUrl === channel.baseUrl && current.enabled
        )
      : channel;
    if (!activeChannel) {
      throw new ProviderError("PROVIDER_FAILED", "所选 API 线路已失效，请重新连接后重试。", {
        retryable: false,
        provider: this.name
      });
    }
    notifyGenerationProgress(() => onStage?.("GENERATING"));
    const signal = requestSignal ?? AbortSignal.timeout(this.resolveRequestTimeoutMs(quantity));
    let response: Response;
    try {
      const path = queryPath ?? edit?.path ?? channel.protocol?.generationPath ?? "/images/generations";
      const form = channel.protocol?.requestEncoding === "form";
      const multipart = edit && body !== undefined ? new FormData() : undefined;
      if (multipart && edit && body) {
        for (const [name, value] of Object.entries(body)) {
          multipart.append(name, typeof value === "object" ? JSON.stringify(value) : String(value));
        }
        multipart.append(
          "image",
          new Blob([new Uint8Array(Buffer.from(edit.image.bytes, "base64"))], { type: edit.image.mimeType }),
          edit.image.fileName
        );
      }
      const encodedBody =
        multipart ??
        (body === undefined
          ? undefined
          : form
            ? new URLSearchParams(
                Object.entries(body).map(([name, value]) => [
                  name,
                  typeof value === "object" ? JSON.stringify(value) : String(value)
                ])
              )
            : JSON.stringify(body));
      const endpoint = resolveImageProtocolUrl(activeChannel.baseUrl, path, taskId);
      assertRelayHost(new URL(endpoint));
      response = await fetch(endpoint, {
        method: queryPath ? "GET" : "POST",
        signal,
        redirect: "error",
        headers: {
          Authorization: `Bearer ${activeChannel.apiKey}`,
          ...(multipart ? {} : { "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json" })
        },
        body: encodedBody
      });
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        throw openAiTimeoutError(error);
      }
      throw new ProviderError("PROVIDER_FAILED", "连接 OpenAI 失败，请稍后重试。", {
        retryable: true,
        provider: this.name,
        details: error
      });
    }

    // 先启动正文读取。进度持久化不能占用图片接收的剩余超时预算，且按流式字节上限防止 OOM。
    const maxJsonBytes = resolveMaxOpenAiJsonResponseBytes();
    const payloadPromise = readWebResponseBytesWithLimit(response, maxJsonBytes, "OpenAI 响应正文过大。", {
      statusCode: response.status
    }).then((bytes) => (bytes.length ? (JSON.parse(bytes.toString("utf8")) as unknown) : {}));
    if (response.ok && !channel.protocol?.polling) notifyGenerationProgress(() => onStage?.("RECEIVING"));
    let payload: OpenAiImageResponse;
    try {
      const parsed: unknown = await payloadPromise;
      payload = isRecord(parsed) ? parsed : {};
    } catch (error) {
      if (error instanceof ProviderError) {
        throw error;
      }
      if (signal.aborted || isAbortError(error)) {
        throw openAiTimeoutError(error);
      }
      if (!(error instanceof SyntaxError)) {
        throw new ProviderError("PROVIDER_BAD_RESPONSE", "OpenAI 响应正文读取失败，请稍后重试。", {
          retryable: false,
          provider: this.name,
          statusCode: response.status,
          details: error
        });
      }
      // 非 JSON 响应仍按 HTTP 状态映射；成功状态下则报告格式异常。
      payload = {};
    }
    if (!response.ok) {
      throw mapOpenAiError(response.status, payload, this.name, parseRetryAfterMs(response.headers.get("retry-after")));
    }

    return payload;
  }

  private resolveRequestTimeoutMs(quantity: number): number {
    return this.timeoutMs * Math.max(1, Math.trunc(quantity));
  }
}

/**
 * 判定失败是否属于「这个渠道不行」的信号：
 * 鉴权失败（key 挂了/余额清零）、限流、5xx、连接失败、返回格式垃圾都算，
 * 内容拦截不算（换渠道同样被拦）。
 */
function isChannelFailureSignal(error: ProviderError): boolean {
  switch (error.code) {
    case "PROVIDER_CONTENT_BLOCKED":
      return false;
    case "PROVIDER_AUTH_FAILED":
    case "PROVIDER_RATE_LIMITED":
    case "PROVIDER_TIMEOUT":
    case "PROVIDER_EMPTY_RESULT":
    case "PROVIDER_FAILED":
      return true;
    case "PROVIDER_BAD_RESPONSE":
      // 4xx 参数错误换渠道也一样错；5xx 与格式异常才是渠道问题
      return error.statusCode === undefined || error.statusCode >= 500;
  }
}

function channelCostCentsPerImage(
  channel: ImageChannelConfig,
  modelConfig: ProviderModelConfig,
  quality: Quality,
  size: ImageSize
): number {
  const baseCost = channel.costCentsPerImage ?? modelConfig.costCentsPerImage;
  return baseCost * modelConfig.qualityMultiplier[quality] * modelConfig.sizeMultiplier[size];
}

export function resolveDefaultImageProvider(): SupportedProviderName {
  const configuredProvider = firstNonEmptyEnv("IMAGE_PROVIDER_DEFAULT", "AI_PROVIDER");
  if (configuredProvider) {
    return normalizeProviderName(configuredProvider);
  }
  return hasConfiguredImageChannel() ? "openai" : "mock";
}

export function readOpenAiGenerationRuntimeConfig(): OpenAiGenerationRuntimeConfig {
  return {
    timeoutMs: envNumber("OPENAI_TIMEOUT_MS", DEFAULT_OPENAI_TIMEOUT_MS),
    maxRetries: envNumber("OPENAI_MAX_RETRIES", DEFAULT_OPENAI_MAX_RETRIES, true),
    initialBackoffMs: envNumber("OPENAI_RETRY_BASE_MS", 600)
  };
}

export function assertProductionOpenAiGenerationConfig(): void {
  const config = readOpenAiGenerationRuntimeConfig();
  if (config.timeoutMs < MIN_PRODUCTION_OPENAI_TIMEOUT_MS) {
    throw new Error(`Unsafe production config: OPENAI_TIMEOUT_MS must be at least ${MIN_PRODUCTION_OPENAI_TIMEOUT_MS}`);
  }
  if (config.maxRetries > MAX_PRODUCTION_OPENAI_MAX_RETRIES) {
    throw new Error(
      `Unsafe production config: OPENAI_MAX_RETRIES must be ${MAX_PRODUCTION_OPENAI_MAX_RETRIES} or less`
    );
  }
}

export function resolveDefaultImageModel(providerName = resolveDefaultImageProvider()): SupportedImageModel {
  const provider = normalizeProviderName(providerName);
  const configuredModel = process.env.IMAGE_MODEL_DEFAULT?.trim();
  if (
    configuredModel &&
    hasDiscoveredImageModels() &&
    !readImageModelConfigs().some(
      (model) =>
        model.enabled &&
        model.provider === provider &&
        model.modelId === (modelAliases[configuredModel] ?? configuredModel)
    )
  ) {
    return (
      readImageModelConfigs().find(
        (model) => model.provider === provider && model.enabled && model.modelId === DEFAULT_OPENAI_MODEL_ID
      )?.modelId ??
      readImageModelConfigs().find((model) => model.provider === provider && model.enabled)?.modelId ??
      DEFAULT_OPENAI_MODEL_ID
    );
  }
  if (configuredModel) {
    const resolvedModel = normalizeModelId(configuredModel);
    const config = getImageModelConfig(resolvedModel);
    if (config.provider !== provider || !config.enabled) {
      throw new Error(`IMAGE_MODEL_DEFAULT "${configuredModel}" does not match provider "${provider}"`);
    }
    return resolvedModel;
  }

  if (provider === "mock") {
    return MOCK_MODEL_ID;
  }

  return resolveConfiguredOpenAiModel();
}

export function getImageModelConfig(modelId: ModelId): ProviderModelConfig {
  const normalized = normalizeModelId(modelId);
  const config = readImageModelConfigs().find((model) => model.modelId === normalized);
  if (!config) {
    throw new ProviderError("PROVIDER_BAD_RESPONSE", `Unsupported image model "${normalized}".`, {
      retryable: false,
      provider: "openai"
    });
  }
  return config;
}

export function createImageGenerationProvider(
  name: string = resolveDefaultImageProvider(),
  options: OpenAiImageGenerationProviderOptions = {}
): ImageGenerationProvider {
  switch (normalizeProviderName(name)) {
    case "mock":
      return new MockImageGenerationProvider();
    case "openai":
      return new OpenAiImageGenerationProvider(options);
  }
}

export function getActiveProviderMetadata(name = resolveDefaultImageProvider()): ProviderMetadata {
  const normalized = normalizeProviderName(name);
  return {
    name: normalized,
    modelName: resolveDefaultImageModel(normalized)
  };
}

export function listSupportedModels(name?: string): SupportedImageModel[] {
  const provider = name ? normalizeProviderName(name) : undefined;
  return readImageModelConfigs()
    .filter((model) => model.enabled && (!provider || model.provider === provider))
    .map((model) => model.modelId);
}

export function getImageModelCatalog(name = resolveDefaultImageProvider()): {
  models: PublicImageModel[];
  defaultModel: string | null;
} {
  const provider = normalizeProviderName(name);
  const channels = provider === "openai" ? resolveImageChannels() : [];
  const models = readImageModelConfigs()
    .filter((model) => model.enabled && model.provider === provider)
    .filter((model) => provider === "mock" || resolveModelChannels(model, channels).length > 0)
    .map((model) => publicImageModel(model, resolveModelChannels(model, channels)));
  if (!models.length) return { models, defaultModel: null };
  const preferred = resolveDefaultImageModel(provider);
  return { models, defaultModel: models.find((model) => model.id === preferred)?.id ?? models[0].id };
}

export function resolveProviderModel(
  inputModel?: ModelId,
  providerName = resolveDefaultImageProvider()
): SupportedImageModel {
  const provider = normalizeProviderName(providerName);
  const requestedModel = inputModel ? normalizeModelId(inputModel) : resolveDefaultImageModel(provider);

  const config = readImageModelConfigs().find((model) => model.modelId === requestedModel);
  if (!config || !config.enabled || config.provider !== provider) {
    throw new ProviderError("PROVIDER_BAD_RESPONSE", "当前供应商不支持所选模型。", {
      retryable: false,
      provider
    });
  }

  if (config.channels && !resolveModelChannels(config, resolveImageChannels()).length) {
    throw new ProviderError("PROVIDER_BAD_RESPONSE", "所选模型暂无可用的生图通道，请联系管理员。", {
      retryable: false,
      provider
    });
  }

  return requestedModel;
}

export function quoteImageGeneration(input: QuoteImageGenerationInput): ImageGenerationQuote {
  const provider = normalizeProviderName(
    input.modelSnapshot?.model.provider ?? input.provider ?? resolveDefaultImageProvider()
  );
  const config = input.modelSnapshot
    ? modelFromSnapshot(input.modelSnapshot, input.model)
    : getImageModelConfig(resolveProviderModel(input.model, provider));
  const model = config.modelId;
  validateImageModelOptions(config, input);
  const dimension = aspectRatioDimensions[input.aspectRatio];
  const size = openAiSize(dimension.width, dimension.height);
  const quality = openAiQuality(input.quality);
  // 供应商成本随质量/尺寸缩放，便于后续毛利核算；用户积分统一按张数固定 10 积分/张计费。
  const providerCostPerImage =
    config.costCentsPerImage * config.qualityMultiplier[input.quality] * config.sizeMultiplier[size];
  const creditCost = input.quantity * FIXED_CREDITS_PER_IMAGE;
  const providerCostCents = Math.round(providerCostPerImage * input.quantity);
  if (!Number.isSafeInteger(creditCost) || creditCost < 1 || !Number.isSafeInteger(providerCostCents)) {
    throw new ProviderError("PROVIDER_BAD_RESPONSE", "所选模型的计费配置无效，请联系管理员。", {
      retryable: false,
      provider
    });
  }
  return {
    provider,
    model,
    creditCost,
    providerCostCents,
    ...imageDimensions(config, input.aspectRatio),
    size: imageRequestSize(config, input.aspectRatio),
    quality
  };
}

export function isProviderError(error: unknown): error is ProviderError {
  return error instanceof ProviderError;
}

function normalizeProviderName(name: string): SupportedProviderName {
  const normalized = name.trim().toLowerCase();
  if (normalized === "mock" || normalized === "openai") {
    return normalized;
  }
  throw new Error(`Unsupported AI provider: ${name}`);
}

function firstNonEmptyEnv(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) {
      return value;
    }
  }
  return undefined;
}

function normalizeModelId(modelId: ModelId): SupportedImageModel {
  const normalized = modelId.trim();
  const resolved = modelAliases[normalized] ?? normalized;
  if (readImageModelConfigs().some((model) => model.modelId === resolved)) {
    return resolved;
  }
  throw new Error(`Unsupported image model: ${modelId}`);
}

function resolveConfiguredOpenAiModel(): SupportedImageModel {
  const value = process.env.OPENAI_IMAGE_MODEL?.trim();
  if (!value) {
    return (
      readImageModelConfigs().find((model) => model.provider === "openai" && model.enabled)?.modelId ??
      DEFAULT_OPENAI_MODEL_ID
    );
  }
  const modelId = normalizeModelId(value);
  const config = getImageModelConfig(modelId);
  if (config.provider !== "openai" || !config.enabled) {
    throw new Error(`Unsupported OPENAI_IMAGE_MODEL: ${value}`);
  }
  return modelId;
}

function validateImageModelOptions(
  model: ProviderModelConfig,
  input: Pick<GenerateImageInput, "quality" | "aspectRatio" | "quantity">
): void {
  let message: string | undefined;
  if (!model.aspectRatios.length) message = "该型号的可用画面比例尚未确认，请选择其他模型。";
  else if (!model.qualities.includes(input.quality)) message = "所选模型不支持当前画质，请重新选择。";
  else if (!model.aspectRatios.includes(input.aspectRatio)) message = "所选模型不支持当前画面比例，请重新选择。";
  else if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > model.maxQuantity) {
    message = `所选模型每次最多生成 ${model.maxQuantity} 张图片。`;
  }
  if (message)
    throw new ProviderError("PROVIDER_BAD_RESPONSE", message, { retryable: false, provider: model.provider });
}

function notifyGenerationProgress(callback: () => void | Promise<void>): void {
  try {
    void Promise.resolve(callback()).catch(() => undefined);
  } catch {
    // 通知失败不能丢弃已生成图片，也不能触发重试或渠道切换。
  }
}

function openAiTimeoutError(error: unknown): ProviderError {
  return new ProviderError("PROVIDER_TIMEOUT", "OpenAI 图片生成超时，请稍后重试。", {
    retryable: true,
    provider: "openai",
    details: error
  });
}

function normalizeProviderError(error: unknown, provider: SupportedProviderName): ProviderError {
  if (error instanceof ProviderError) {
    return error;
  }
  if (isAbortError(error)) {
    return new ProviderError("PROVIDER_TIMEOUT", "供应商请求超时。", {
      retryable: true,
      provider
    });
  }
  return new ProviderError("PROVIDER_FAILED", "供应商请求失败。", {
    retryable: true,
    provider
  });
}

function shouldRetryOpenAiRequest(error: ProviderError): boolean {
  // 图片生成超时后上游任务可能仍在执行，自动重试会放大重复计费/重复扣模型额度风险。
  return error.retryable && error.code !== "PROVIDER_TIMEOUT";
}

function normalizeConfiguredImageResult(
  payload: OpenAiImageResponse,
  protocol: ImageChannelProtocol
): NormalizedOpenAiImageResponse {
  const mapping = protocol.result!;
  const values = readImageProtocolValues(payload, mapping.path).flatMap((value) =>
    Array.isArray(value) ? value : [value]
  );
  const mimeType = mapping.mimeTypePath ? readImageProtocolValues(payload, mapping.mimeTypePath)[0] : undefined;
  if (!values.length || values.some((value) => typeof value !== "string" || !value.trim())) {
    throw new ProviderError("PROVIDER_EMPTY_RESULT", "接口未返回配置字段中的图片，请检查结果字段路径。", {
      retryable: false,
      provider: "openai"
    });
  }
  return {
    ...payload,
    data: values.map((value) => ({
      ...(mapping.format === "url" ? { url: value as string } : { b64_json: value as string }),
      ...(typeof mimeType === "string" ? { mimeType: normalizeGeneratedImageMimeType(mimeType) } : {})
    }))
  };
}

function abortableImageDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeOpenAiSuccessPayload(
  payload: OpenAiImageResponse,
  statusCode: number
): NormalizedOpenAiImageResponse {
  const normalizedItems = extractOpenAiImageItems(payload);
  if (!normalizedItems) {
    throw new ProviderError("PROVIDER_BAD_RESPONSE", "OpenAI 返回格式异常。", {
      retryable: false,
      provider: "openai",
      statusCode,
      details: payload
    });
  }

  return {
    ...payload,
    data: normalizedItems
  };
}

async function extractOpenAiImage(
  item: OpenAiImageItem | undefined,
  payload: OpenAiImageResponse,
  remoteImageOptions: OpenAiRemoteImageFetchOptions
): Promise<{
  bytes: string;
  mimeType: ProviderImage["mimeType"];
}> {
  const rawImagePayload = item?.b64_json?.trim();
  const imageData = looksLikeRemoteImageUrl(rawImagePayload) ? null : normalizeBase64ImagePayload(rawImagePayload);
  if (imageData) {
    return {
      bytes: imageData.bytes,
      mimeType: imageData.mimeType ?? item?.mimeType ?? "image/png"
    };
  }

  const remoteImageUrl = firstRemoteImageUrl(rawImagePayload, item?.url);
  if (remoteImageUrl) {
    return fetchOpenAiRemoteImage(remoteImageUrl, remoteImageOptions, payload);
  }

  throw new ProviderError("PROVIDER_EMPTY_RESULT", "OpenAI 未返回图片数据。", {
    retryable: false,
    provider: "openai",
    details: payload
  });
}

function extractOpenAiImageItems(payload: OpenAiImageResponse): OpenAiImageItem[] | null {
  const sources = [payload.data, payload.images, payload.output];
  for (const source of sources) {
    const normalized = normalizeOpenAiImageItems(source, true);
    if (normalized) {
      return normalized;
    }
  }

  const directItem = normalizeOpenAiImageItem(payload);
  if (directItem) {
    return [directItem];
  }

  return null;
}

function normalizeOpenAiImageItems(source: unknown, preserveEmptyRecord: boolean): OpenAiImageItem[] | null {
  if (Array.isArray(source)) {
    return source.map((item) => normalizeOpenAiImageItem(item, preserveEmptyRecord) ?? {});
  }
  if (source && typeof source === "object") {
    return [normalizeOpenAiImageItem(source, preserveEmptyRecord) ?? {}];
  }
  if (typeof source === "string") {
    const directItem = normalizeOpenAiImageItem(source, preserveEmptyRecord);
    return directItem ? [directItem] : preserveEmptyRecord ? [{}] : null;
  }
  return null;
}

function normalizeOpenAiImageItem(source: unknown, preserveEmptyRecord = false): OpenAiImageItem | null {
  if (typeof source === "string") {
    const normalized = source.trim();
    if (!normalized) {
      return preserveEmptyRecord ? {} : null;
    }
    return { b64_json: normalized };
  }

  if (!isRecord(source)) {
    return preserveEmptyRecord ? {} : null;
  }

  const nestedImage = isRecord(source.image) ? source.image : undefined;
  const b64Json = firstNonEmptyString(
    source.b64_json,
    source.image_base64,
    source.image,
    source.base64,
    source.result,
    nestedImage?.b64_json,
    nestedImage?.image_base64,
    nestedImage?.image,
    nestedImage?.base64,
    nestedImage?.result
  );
  const url = firstNonEmptyString(source.url, nestedImage?.url);
  const mimeType = normalizeGeneratedImageMimeType(
    firstNonEmptyString(
      source.mime_type,
      source.mimeType,
      source.content_type,
      source.contentType,
      nestedImage?.mime_type,
      nestedImage?.mimeType,
      nestedImage?.content_type,
      nestedImage?.contentType
    )
  );

  if (b64Json || url || mimeType) {
    return {
      ...(b64Json ? { b64_json: b64Json } : {}),
      ...(url ? { url } : {}),
      ...(mimeType ? { mimeType } : {})
    };
  }

  const nestedItem = pickResolvedOpenAiImageItem([
    ...(normalizeOpenAiImageItems(source.content, false) ?? []),
    ...(normalizeOpenAiImageItems(source.result, false) ?? []),
    ...(normalizeOpenAiImageItems(source.data, false) ?? [])
  ]);
  if (nestedItem) {
    return nestedItem;
  }

  if (preserveEmptyRecord) {
    return {};
  }

  return null;
}

function pickResolvedOpenAiImageItem(items: OpenAiImageItem[]): OpenAiImageItem | null {
  const imageItem = items.find((item) => item.b64_json || item.url);
  if (imageItem) {
    return imageItem;
  }

  const mimeOnlyItem = items.find((item) => item.mimeType);
  return mimeOnlyItem ?? null;
}

function normalizeBase64ImagePayload(
  value: string | undefined
): { bytes: string; mimeType?: ProviderImage["mimeType"] } | null {
  const normalized = value?.trim();
  if (!normalized) {
    return null;
  }

  const dataUrlMatch = normalized.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
  if (!dataUrlMatch) {
    return { bytes: normalized };
  }

  return {
    bytes: dataUrlMatch[2].trim(),
    mimeType: normalizeGeneratedImageMimeType(dataUrlMatch[1])
  };
}

function normalizeGeneratedImageMimeType(value: string | undefined): ProviderImage["mimeType"] | undefined {
  const normalized = value?.split(";")[0]?.trim().toLowerCase();
  if (
    normalized === "image/png" ||
    normalized === "image/jpeg" ||
    normalized === "image/webp" ||
    normalized === "image/svg+xml"
  ) {
    return normalized;
  }
  return undefined;
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string") {
      const normalized = value.trim();
      if (normalized) {
        return normalized;
      }
    }
  }
  return undefined;
}

function looksLikeRemoteImageUrl(value: string | undefined): boolean {
  return /^(https?:)?\/\//i.test(value?.trim() ?? "");
}

function firstRemoteImageUrl(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const normalized = value?.trim();
    if (normalized && looksLikeRemoteImageUrl(normalized)) {
      return normalized.startsWith("//") ? `https:${normalized}` : normalized;
    }
  }
  return undefined;
}

export interface SafeRemoteImageTarget {
  url: URL;
  address: string;
  family: 4 | 6;
}

export type RemoteImageDnsLookup = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export interface SafeRemoteImageValidationOptions {
  allowInsecureLocalhost?: boolean;
  allowedHosts?: string[];
  lookup?: RemoteImageDnsLookup;
}

function resolveMaxOpenAiJsonResponseBytes(): number {
  const configured = Number(process.env.OPENAI_MAX_JSON_RESPONSE_BYTES);
  if (Number.isFinite(configured) && configured > 0) {
    return Math.trunc(configured);
  }
  return MAX_OPENAI_JSON_RESPONSE_BYTES;
}

function resolveMaxOpenAiRemoteImageBytes(): number {
  const configured = Number(process.env.OPENAI_MAX_REMOTE_IMAGE_BYTES);
  if (Number.isFinite(configured) && configured > 0) {
    return Math.trunc(configured);
  }
  return MAX_OPENAI_REMOTE_IMAGE_BYTES;
}

function readAllowedRemoteImageHosts(): string[] {
  const raw = process.env.OPENAI_IMAGE_ALLOWED_HOSTS?.trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => normalizeHostname(item.trim()))
    .filter(Boolean);
}

function matchesAllowedRemoteImageHost(hostname: string, allowedHosts: string[]): boolean {
  if (!allowedHosts.length) return true;
  return allowedHosts.some((allowed) => hostname === allowed || hostname.endsWith(`.${allowed}`));
}

async function readWebResponseBytesWithLimit(
  response: Response,
  maxBytes: number,
  tooLargeMessage: string,
  extraDetails?: Record<string, unknown>
): Promise<Buffer> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ProviderError("PROVIDER_BAD_RESPONSE", tooLargeMessage, {
      retryable: false,
      provider: "openai",
      details: {
        ...extraDetails,
        contentLength,
        maxBytes
      }
    });
  }

  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new ProviderError("PROVIDER_BAD_RESPONSE", tooLargeMessage, {
        retryable: false,
        provider: "openai",
        details: {
          ...extraDetails,
          byteLength: buffer.byteLength,
          maxBytes
        }
      });
    }
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ProviderError("PROVIDER_BAD_RESPONSE", tooLargeMessage, {
          retryable: false,
          provider: "openai",
          details: {
            ...extraDetails,
            byteLength: totalBytes,
            maxBytes
          }
        });
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes);
}

async function readNodeStreamBytesWithLimit(
  stream: Readable,
  maxBytes: number,
  abortStream: () => void,
  tooLargeMessage: string,
  extraDetails?: Record<string, unknown>
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    for await (const rawChunk of stream) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        abortStream();
        throw new ProviderError("PROVIDER_BAD_RESPONSE", tooLargeMessage, {
          retryable: false,
          provider: "openai",
          details: {
            ...extraDetails,
            byteLength: totalBytes,
            maxBytes
          }
        });
      }
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof ProviderError) {
      throw error;
    }
    abortStream();
    throw error;
  }
  return Buffer.concat(chunks, totalBytes);
}

function wrapDecodedNodeStream(response: http.IncomingMessage): { stream: Readable; destroy: () => void } {
  const encoding = (response.headers["content-encoding"] ?? "").toLowerCase().trim();
  if (!encoding || encoding === "identity") {
    return { stream: response, destroy: () => response.destroy() };
  }
  let decoder: Transform;
  if (encoding === "gzip" || encoding === "x-gzip") {
    decoder = createGunzip();
  } else if (encoding === "deflate") {
    decoder = createInflate();
  } else if (encoding === "br") {
    decoder = createBrotliDecompress();
  } else {
    throw new ProviderError("PROVIDER_BAD_RESPONSE", "OpenAI-compatible 图像网关返回了不受支持的响应编码。", {
      retryable: false,
      provider: "openai",
      details: { contentEncoding: encoding }
    });
  }
  response.pipe(decoder);
  response.on("error", (error) => decoder.destroy(error));
  return {
    stream: decoder,
    destroy: () => {
      response.unpipe(decoder);
      decoder.on("error", () => undefined);
      response.on("error", () => undefined);
      decoder.destroy();
      response.destroy();
    }
  };
}

export async function assertSafeOpenAiRemoteImageUrl(
  urlValue: string,
  options: SafeRemoteImageValidationOptions = {},
  payload?: OpenAiImageResponse
): Promise<SafeRemoteImageTarget> {
  const allowInsecureLocalhost = Boolean(options.allowInsecureLocalhost);
  const url = normalizeFetchableOpenAiImageUrl(urlValue, allowInsecureLocalhost, options.allowedHosts, payload);
  assertRelayHost(url);
  const hostname = normalizeHostname(url.hostname);
  const allowLocalTarget = allowInsecureLocalhost && isLocalHostname(hostname);

  const ipVersion = isIP(hostname);
  if (ipVersion) {
    if (!allowLocalTarget && !isPublicAddress(hostname)) {
      throw new ProviderError("PROVIDER_BAD_RESPONSE", "OpenAI-compatible 图像网关返回了私网或保留图片地址。", {
        retryable: false,
        provider: "openai",
        details: {
          url: redactImageUrl(url),
          ...(payload ? { responseShape: summarizeOpenAiImageResponse(payload) } : {})
        }
      });
    }
    return { url, address: hostname, family: ipVersion as 4 | 6 };
  }

  let resolved: Array<{ address: string; family: number }>;
  try {
    const resolveDns = options.lookup ?? ((host: string) => dnsLookup(host, { all: true, verbatim: true }));
    resolved = await resolveDns(hostname);
  } catch (error) {
    throw new ProviderError("PROVIDER_FAILED", "OpenAI-compatible 图像网关图片域名解析失败。", {
      retryable: true,
      provider: "openai",
      details: {
        url: redactImageUrl(url),
        error: error instanceof Error ? error.message : String(error)
      }
    });
  }

  if (
    !resolved.length ||
    resolved.some(({ address }) => {
      const normalizedAddress = normalizeHostname(address);
      if (allowLocalTarget && isLocalHostname(normalizedAddress)) {
        return false;
      }
      return !isPublicAddress(normalizedAddress);
    })
  ) {
    throw new ProviderError("PROVIDER_BAD_RESPONSE", "OpenAI-compatible 图像网关图片域名解析到了非公网地址。", {
      retryable: false,
      provider: "openai",
      details: {
        url: redactImageUrl(url),
        ...(payload ? { responseShape: summarizeOpenAiImageResponse(payload) } : {})
      }
    });
  }

  const primary = resolved[0]!;
  const address = normalizeHostname(primary.address);
  const family: 4 | 6 = primary.family === 6 || isIP(address) === 6 ? 6 : 4;
  return { url, address, family };
}

async function openPinnedRemoteImageResponse(
  target: SafeRemoteImageTarget,
  timeoutMs: number
): Promise<{ request: http.ClientRequest; response: http.IncomingMessage }> {
  const { url, address, family } = target;
  const hostname = normalizeHostname(url.hostname);
  const transport = url.protocol === "https:" ? https : http;
  const signal = AbortSignal.timeout(timeoutMs);

  return new Promise((resolve, reject) => {
    const requestOptions: https.RequestOptions = {
      protocol: url.protocol,
      hostname,
      port: url.port ? Number(url.port) : undefined,
      path: `${url.pathname}${url.search}`,
      method: "GET",
      signal,
      headers: {
        Host: url.host,
        "Accept-Encoding": "identity"
      },
      // 绑定本次校验通过的解析 IP，避免建连阶段再次 DNS 解析触发 DNS Rebinding。
      lookup: (_host, lookupOptions, callback) => {
        if (typeof lookupOptions === "object" && lookupOptions !== null && lookupOptions.all) {
          callback(null, [{ address, family }]);
          return;
        }
        callback(null, address, family);
      },
      ...(url.protocol === "https:" && !isIP(hostname) ? { servername: hostname } : {})
    };

    const req = transport.request(requestOptions, (res) => {
      req.off("error", reject);
      req.on("error", (error) => {
        if (!res.destroyed) {
          res.destroy(error);
        }
      });
      resolve({ request: req, response: res });
    });
    req.once("error", reject);
    req.end();
  });
}

async function fetchOpenAiRemoteImage(
  urlValue: string,
  options: OpenAiRemoteImageFetchOptions,
  payload: OpenAiImageResponse
): Promise<{
  bytes: string;
  mimeType: ProviderImage["mimeType"];
}> {
  const target = await assertSafeOpenAiRemoteImageUrl(
    urlValue,
    { allowInsecureLocalhost: options.allowInsecureLocalhost },
    payload
  );
  const { url } = target;
  const maxBytes = resolveMaxOpenAiRemoteImageBytes();

  let clientRequest: http.ClientRequest;
  let response: http.IncomingMessage;
  try {
    const opened = await openPinnedRemoteImageResponse(target, options.timeoutMs);
    clientRequest = opened.request;
    response = opened.response;
  } catch (error) {
    throw new ProviderError("PROVIDER_FAILED", "OpenAI-compatible 图像网关返回了 URL 图片，但后端下载图片失败。", {
      retryable: true,
      provider: "openai",
      details: {
        url: redactImageUrl(url),
        error: error instanceof Error ? error.message : String(error)
      }
    });
  }

  const statusCode = response.statusCode ?? 0;
  if (statusCode < 200 || statusCode >= 300) {
    response.destroy();
    clientRequest.destroy();
    throw new ProviderError(
      "PROVIDER_BAD_RESPONSE",
      "OpenAI-compatible 图像网关返回了 URL 图片，但图片地址不可读取。",
      {
        retryable: false,
        provider: "openai",
        statusCode,
        details: {
          url: redactImageUrl(url),
          statusText: response.statusMessage ?? ""
        }
      }
    );
  }

  const contentLengthHeader = Array.isArray(response.headers["content-length"])
    ? response.headers["content-length"][0]
    : response.headers["content-length"];
  const contentLength = Number(contentLengthHeader);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    response.destroy();
    clientRequest.destroy();
    throw new ProviderError("PROVIDER_BAD_RESPONSE", "OpenAI-compatible 图像网关返回的 URL 图片过大。", {
      retryable: false,
      provider: "openai",
      details: {
        url: redactImageUrl(url),
        contentLength,
        maxBytes
      }
    });
  }

  const contentTypeHeader = Array.isArray(response.headers["content-type"])
    ? response.headers["content-type"][0]
    : response.headers["content-type"];
  const mimeType = normalizeGeneratedImageMimeType(contentTypeHeader);
  if (!mimeType) {
    response.destroy();
    clientRequest.destroy();
    throw new ProviderError(
      "PROVIDER_BAD_RESPONSE",
      "OpenAI-compatible 图像网关返回的 URL 图片不是受支持的图片类型。",
      {
        retryable: false,
        provider: "openai",
        details: {
          url: redactImageUrl(url),
          contentType: contentTypeHeader ?? null
        }
      }
    );
  }

  let decoded: { stream: Readable; destroy: () => void };
  try {
    decoded = wrapDecodedNodeStream(response);
  } catch (error) {
    response.destroy();
    clientRequest.destroy();
    throw error;
  }

  let bytes: Buffer;
  try {
    bytes = await readNodeStreamBytesWithLimit(
      decoded.stream,
      maxBytes,
      () => {
        decoded.destroy();
        clientRequest.destroy();
      },
      "OpenAI-compatible 图像网关返回的 URL 图片过大。",
      { url: redactImageUrl(url) }
    );
  } catch (error) {
    if (error instanceof ProviderError) {
      throw error;
    }
    throw new ProviderError("PROVIDER_FAILED", "OpenAI-compatible 图像网关返回了 URL 图片，但后端下载图片失败。", {
      retryable: true,
      provider: "openai",
      details: {
        url: redactImageUrl(url),
        error: error instanceof Error ? error.message : String(error)
      }
    });
  }

  if (!bytes.length) {
    throw new ProviderError("PROVIDER_EMPTY_RESULT", "OpenAI-compatible 图像网关返回的 URL 图片为空。", {
      retryable: false,
      provider: "openai",
      details: {
        url: redactImageUrl(url)
      }
    });
  }

  return {
    bytes: bytes.toString("base64"),
    mimeType
  };
}

function normalizeFetchableOpenAiImageUrl(
  urlValue: string,
  allowInsecureLocalhost: boolean,
  allowedHosts?: string[],
  payload?: OpenAiImageResponse
): URL {
  let url: URL;
  try {
    url = new URL(urlValue);
  } catch {
    throw new ProviderError("PROVIDER_BAD_RESPONSE", "OpenAI-compatible 图像网关返回了无效图片 URL。", {
      retryable: false,
      provider: "openai",
      details: payload ? { responseShape: summarizeOpenAiImageResponse(payload) } : undefined
    });
  }

  if (url.username || url.password) {
    throw new ProviderError("PROVIDER_BAD_RESPONSE", "OpenAI-compatible 图像网关返回的图片 URL 包含不安全凭据。", {
      retryable: false,
      provider: "openai",
      details: {
        url: redactImageUrl(url),
        ...(payload ? { responseShape: summarizeOpenAiImageResponse(payload) } : {})
      }
    });
  }

  const hostname = normalizeHostname(url.hostname);
  const isLocalTarget = isLocalHostname(hostname);
  const allowLocalTarget = allowInsecureLocalhost && isLocalTarget;

  if (!allowLocalTarget) {
    if (isLocalTarget || /\.(?:localhost|local|internal|test)$/i.test(hostname)) {
      throw new ProviderError("PROVIDER_BAD_RESPONSE", "OpenAI-compatible 图像网关返回了不可下载的本地图片 URL。", {
        retryable: false,
        provider: "openai",
        details: {
          url: redactImageUrl(url),
          ...(payload ? { responseShape: summarizeOpenAiImageResponse(payload) } : {})
        }
      });
    }
    const isAllowedPort = url.port === "" || url.port === "443";
    if (url.protocol !== "https:" || !isAllowedPort) {
      throw new ProviderError("PROVIDER_BAD_RESPONSE", "OpenAI-compatible 图像网关返回了不可下载的图片 URL。", {
        retryable: false,
        provider: "openai",
        details: {
          url: redactImageUrl(url),
          ...(payload ? { responseShape: summarizeOpenAiImageResponse(payload) } : {})
        }
      });
    }
    const effectiveAllowedHosts = allowedHosts ?? readAllowedRemoteImageHosts();
    if (!matchesAllowedRemoteImageHost(hostname, effectiveAllowedHosts)) {
      throw new ProviderError("PROVIDER_BAD_RESPONSE", "OpenAI-compatible 图像网关返回了未授权域名的图片 URL。", {
        retryable: false,
        provider: "openai",
        details: {
          url: redactImageUrl(url),
          ...(payload ? { responseShape: summarizeOpenAiImageResponse(payload) } : {})
        }
      });
    }
  } else if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ProviderError("PROVIDER_BAD_RESPONSE", "OpenAI-compatible 图像网关返回了不可下载的图片 URL。", {
      retryable: false,
      provider: "openai",
      details: {
        url: redactImageUrl(url),
        ...(payload ? { responseShape: summarizeOpenAiImageResponse(payload) } : {})
      }
    });
  }

  return url;
}

function summarizeOpenAiImageResponse(payload: OpenAiImageResponse): Record<string, boolean> {
  return {
    hasData: payload.data !== undefined,
    hasImages: payload.images !== undefined,
    hasOutput: payload.output !== undefined,
    hasResult: payload.result !== undefined,
    hasDirectImage: payload.image !== undefined,
    hasDirectBase64: payload.b64_json !== undefined || payload.image_base64 !== undefined
  };
}

function redactImageUrl(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

function isLocalHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && isLocalHostname(url.hostname);
  } catch {
    return false;
  }
}

function isLocalHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.round(seconds * 1000), MAX_RETRY_AFTER_MS);
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.min(Math.max(0, timestamp - Date.now()), MAX_RETRY_AFTER_MS);
  }
  return undefined;
}

function mapOpenAiError(
  status: number,
  payload: OpenAiImageResponse,
  provider: SupportedProviderName,
  retryAfterMs?: number
): ProviderError {
  const code = typeof payload.error?.code === "string" ? payload.error.code.toLowerCase() : "";
  const type = typeof payload.error?.type === "string" ? payload.error.type.toLowerCase() : "";
  const statusCode = status;

  if (status === 401 || status === 403) {
    return new ProviderError("PROVIDER_AUTH_FAILED", "图像供应商鉴权失败。", {
      retryable: false,
      provider,
      statusCode
    });
  }

  if (
    status === 400 &&
    (code.includes("content_policy") ||
      code.includes("safety") ||
      code.includes("moderation") ||
      type.includes("content_policy"))
  ) {
    return new ProviderError("PROVIDER_CONTENT_BLOCKED", "提示词触发供应商内容限制。", {
      retryable: false,
      provider,
      statusCode
    });
  }

  if (status === 429) {
    return new ProviderError("PROVIDER_RATE_LIMITED", "图像供应商请求过于频繁。", {
      retryable: true,
      provider,
      statusCode,
      ...(retryAfterMs !== undefined ? { details: { retryAfterMs } } : {})
    });
  }

  if (status >= 500) {
    return new ProviderError("PROVIDER_FAILED", "图像供应商请求失败。", {
      retryable: true,
      provider,
      statusCode
    });
  }

  return new ProviderError("PROVIDER_BAD_RESPONSE", "图像供应商返回异常。", {
    retryable: false,
    provider,
    statusCode
  });
}

function buildPrompt(input: GenerateImageInput): string {
  const parts = [
    input.prompt,
    input.style !== "none" ? `Style: ${input.style.replace(/_/g, " ")}` : null,
    `Aspect ratio: ${input.aspectRatio}`,
    input.negativePrompt ? `Avoid: ${input.negativePrompt}` : null
  ];
  return parts.filter(Boolean).join("\n");
}

function openAiSize(width: number, height: number): ImageSize {
  if (width === height) {
    return "1024x1024";
  }
  return height > width ? "1024x1536" : "1536x1024";
}

function openAiQuality(quality: Quality): OpenAiImageQuality {
  switch (quality) {
    case "draft":
      return "low";
    case "standard":
      return "medium";
    case "high":
      return "high";
  }
}

function envNumber(name: string, fallback: number, allowZero = false): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && (allowZero ? value >= 0 : value > 0) ? value : fallback;
}

function envBool(name: string, fallback: boolean): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  if (value === undefined || value === "") {
    return fallback;
  }
  return value === "true" || value === "1";
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function createSvg(input: GenerateImageInput, index: number): string {
  const palette = stylePalette(input.style);
  const title = escapeXml(styleTitle(input.style));
  const prompt = escapeXml(input.prompt.slice(0, 140));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${input.width}" height="${input.height}" viewBox="0 0 ${input.width} ${input.height}">
  <defs>
    <linearGradient id="bg" x1="0" x2="1" y1="0" y2="1">
      <stop offset="0%" stop-color="${palette[0]}"/>
      <stop offset="54%" stop-color="${palette[1]}"/>
      <stop offset="100%" stop-color="${palette[2]}"/>
    </linearGradient>
    <filter id="glow"><feGaussianBlur stdDeviation="24" result="blur"/><feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
  </defs>
  <rect width="100%" height="100%" fill="url(#bg)"/>
  <circle cx="${input.width * 0.72}" cy="${input.height * 0.28}" r="${Math.min(input.width, input.height) * 0.18}" fill="rgba(255,255,255,0.34)" filter="url(#glow)"/>
  <path d="M0 ${input.height * 0.72} C ${input.width * 0.26} ${input.height * 0.42}, ${input.width * 0.58} ${input.height * 0.98}, ${input.width} ${input.height * 0.58} L ${input.width} ${input.height} L 0 ${input.height} Z" fill="rgba(7,7,10,0.48)"/>
  <g font-family="Noto Sans SC,Microsoft YaHei,Arial,sans-serif" fill="white">
    <text x="7%" y="12%" font-size="${Math.max(28, input.width * 0.042)}" font-weight="800">${title}</text>
    <text x="7%" y="20%" font-size="${Math.max(18, input.width * 0.021)}" opacity="0.78">Imagora 生成预览 ${index + 1}/${input.quantity}</text>
    <foreignObject x="7%" y="72%" width="82%" height="20%">
      <div xmlns="http://www.w3.org/1999/xhtml" style="font: 600 ${Math.max(18, input.width * 0.022)}px Noto Sans SC,Microsoft YaHei,Arial,sans-serif; line-height:1.35; color:white;">${prompt}</div>
    </foreignObject>
  </g>
</svg>`;
}

function styleTitle(style: StyleId): string {
  switch (style) {
    case "none":
      return "自由创作";
    case "realistic":
      return "写实视觉";
    case "illustration":
      return "商业插画";
    case "anime":
      return "动漫插画";
    case "product_photography":
      return "产品摄影";
    case "poster":
      return "海报设计";
  }
}

function stylePalette(style: StyleId): [string, string, string] {
  switch (style) {
    case "none":
      return ["#101116", "#58f0b6", "#f8fbff"];
    case "realistic":
      return ["#101116", "#ff6b35", "#25d8ff"];
    case "illustration":
      return ["#07070a", "#58f0b6", "#d9f85b"];
    case "anime":
      return ["#25d8ff", "#ff4db8", "#5f43ff"];
    case "product_photography":
      return ["#101116", "#58f0b6", "#f8fbff"];
    case "poster":
      return ["#ff6b35", "#d9f85b", "#ff4db8"];
  }
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function createImageGenerationSnapshot(modelId?: ModelId): ImageGenerationSnapshot {
  const model = getImageModelConfig(resolveProviderModel(modelId));
  return {
    version: 1,
    model: structuredClone(model),
    channels: resolveModelChannels(model, resolveImageChannels()).map(
      ({ name, baseUrl, priority, upstreamModel, costCentsPerImage, aspectRatios, protocol }) => ({
        name,
        baseUrl,
        priority,
        upstreamModel,
        costCentsPerImage,
        aspectRatios,
        ...(protocol ? { protocol: structuredClone(protocol) } : {})
      })
    )
  };
}

function modelFromSnapshot(snapshot: ImageGenerationSnapshot, requestedModel?: ModelId): ProviderModelConfig {
  if (snapshot.version !== 1 || (requestedModel && requestedModel !== snapshot.model.modelId)) {
    throw new Error("任务模型快照与所选模型不一致");
  }
  return snapshot.model;
}

const GPT_IMAGE_4K_MAX_EDGE = 4096;
const GPT_IMAGE_ALIGNMENT = 16;

function imageDimensions(config: ProviderModelConfig, ratio: AspectRatio): { width: number; height: number } {
  if (config.resolution !== "4k") return aspectRatioDimensions[ratio];

  const [ratioWidth, ratioHeight] = ratio.split(":").map(Number);
  const edgeScale = GPT_IMAGE_4K_MAX_EDGE / Math.max(ratioWidth, ratioHeight);
  const alignDown = (value: number) => Math.floor(value / GPT_IMAGE_ALIGNMENT) * GPT_IMAGE_ALIGNMENT;
  const dimensions = {
    width: alignDown(ratioWidth * edgeScale),
    height: alignDown(ratioHeight * edgeScale)
  };

  // 第三方 GPT Image 4K 网关按比例使用长边 4096；宽高对齐到 16 像素，避免把 4K 错误限制成只有方形。
  if (
    dimensions.width < GPT_IMAGE_ALIGNMENT ||
    dimensions.height < GPT_IMAGE_ALIGNMENT ||
    Math.max(dimensions.width, dimensions.height) > GPT_IMAGE_4K_MAX_EDGE
  ) {
    throw new ProviderError("PROVIDER_BAD_RESPONSE", `4K 比例 ${ratio} 无法映射到供应商支持的尺寸。`, {
      retryable: false,
      provider: config.provider
    });
  }

  return dimensions;
}
function imageRequestSize(config: ProviderModelConfig, ratio: AspectRatio): OpenAiImageSize {
  const dimensions = imageDimensions(config, ratio);
  return `${dimensions.width}x${dimensions.height}`;
}
