import { aspectRatios, resolveImageProtocolUrl, type AspectRatio, type ImageGenerationSnapshot } from "@imagora/shared";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { assertSafeImageChannelBaseUrl, resolveImageChannels, type ImageChannelConfig } from "./channels.js";
import {
  isGpt4kModel,
  publicImageModel,
  resolveModelChannels,
  publishImageModelConfigs,
  readConfiguredImageModels,
  resolveImageAspectRatios,
  type ProviderModelConfig
} from "./models.js";

type ModelEntry = { id: string; supported_endpoint_types?: string[]; supported_aspect_ratios?: AspectRatio[] };
type ChannelCatalog = { fingerprint: string; models: ModelEntry[]; updatedAt: string };
type DiscoveryTarget = { name: string; baseUrl: string; fingerprint: string; temporary: boolean };
type DirectoryFailure = { fingerprint: string; message: string; unavailable?: boolean };

class ModelDirectoryError extends Error {
  constructor(
    message: string,
    readonly unavailable = false
  ) {
    super(message);
  }
}
export interface ImageModelDiscoveryStatus {
  enabled: boolean;
  primaryChannel: string | null;
  refreshing: boolean;
  updatedAt: string | null;
  channels: Array<{ name: string; updatedAt: string | null; error: string | null }>;
}

function fingerprint(channel: ImageChannelConfig): string {
  const identity = [channel.name, channel.baseUrl, channel.apiKey];
  if (channel.manualModel) identity.push(channel.manualModel);
  if (channel.protocol) identity.push(JSON.stringify(channel.protocol));
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

const MAX_MODEL_DIRECTORY_BYTES = 2_000_000;
const MAX_MODEL_DIRECTORY_ERROR_BYTES = 64 * 1024;

async function readResponseTextWithLimit(response: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ModelDirectoryError("模型目录超过大小限制");
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new ModelDirectoryError("模型目录超过大小限制");
    }
    return text;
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
        throw new ModelDirectoryError("模型目录超过大小限制");
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

async function modelDirectoryHttpError(response: Response): Promise<ModelDirectoryError> {
  // 只识别已确认的错误码；上游 message、正文及任何凭据都不能进入公开错误。
  const payload: unknown = await readResponseTextWithLimit(response, MAX_MODEL_DIRECTORY_ERROR_BYTES)
    .then((text) => (text ? (JSON.parse(text) as unknown) : undefined))
    .catch(() => undefined);
  const error = payload && typeof payload === "object" && "error" in payload ? payload.error : undefined;
  if (error && typeof error === "object" && "code" in error && error.code === "key_expired") {
    return new ModelDirectoryError("模型目录鉴权失败：API Key 已过期，请在服务商后台更换有效 Key。");
  }
  if (response.status === 401) {
    return new ModelDirectoryError("模型目录鉴权失败：API Key 无效，请检查后重新填写。");
  }
  if (response.status === 403) {
    return new ModelDirectoryError("模型目录鉴权失败：API Key 无权访问，请检查服务商权限。");
  }
  if (response.status === 404) {
    return new ModelDirectoryError("模型目录接口不存在，请检查 Base URL 是否包含正确的 API 路径。", true);
  }
  return new ModelDirectoryError("模型目录 HTTP " + response.status, response.status >= 500 && response.status < 600);
}

function family(id: string): string {
  if (/^gpt[-_ ]image/i.test(id)) return "GPT Image";
  if (/(?:nano[-_ ]?banana|banana|gemini[-_ ].*image)/i.test(id)) return "Nano Banana";
  if (/^grok(?:[-_ ].*)?(?:image|imagine)/i.test(id)) return "Grok";
  return "其他";
}

function isImageModel(entry: ModelEntry): boolean {
  if (entry.supported_endpoint_types) return entry.supported_endpoint_types.includes("image-generation");
  // 没有能力元数据时，只接受名称明确指向图像生成的型号；不能把通用聊天模型混入。
  return (
    family(entry.id) !== "其他" ||
    /(?:image|imagine|banana|dall-e|flux|ideogram|stable[-_ ]diffusion|sdxl)/i.test(entry.id)
  );
}

export function parseImageModelDirectory(payload: unknown): ModelEntry[] {
  if (!payload || typeof payload !== "object" || !Array.isArray((payload as { data?: unknown }).data)) {
    throw new Error("模型目录不是有效的 JSON data 数组");
  }
  const result = new Map<string, ModelEntry>();
  for (const value of (payload as { data: unknown[] }).data) {
    if (!value || typeof value !== "object") throw new Error("模型目录包含无效条目");
    const entry = value as Record<string, unknown>;
    if (
      typeof entry.id !== "string" ||
      !entry.id.trim() ||
      entry.id.length > 160 ||
      /[\r\n]/.test(entry.id) ||
      entry.id.includes(String.fromCharCode(0))
    ) {
      throw new Error("模型目录包含无效型号");
    }
    if (
      entry.supported_endpoint_types !== undefined &&
      (!Array.isArray(entry.supported_endpoint_types) ||
        entry.supported_endpoint_types.some((x) => typeof x !== "string"))
    ) {
      throw new Error("模型目录包含无效能力信息");
    }
    const declaredRatios = entry.supported_aspect_ratios ?? entry.aspect_ratios;
    if (
      declaredRatios !== undefined &&
      (!Array.isArray(declaredRatios) || declaredRatios.some((ratio) => typeof ratio !== "string"))
    ) {
      throw new Error("模型目录包含无效比例信息");
    }
    const model: ModelEntry = {
      id: entry.id,
      ...(declaredRatios === undefined
        ? {}
        : {
            supported_aspect_ratios: aspectRatios.filter((ratio) => (declaredRatios as string[]).includes(ratio))
          }),
      ...(entry.supported_endpoint_types
        ? { supported_endpoint_types: entry.supported_endpoint_types as string[] }
        : {})
    };
    if (isImageModel(model)) result.set(model.id, model);
  }
  return [...result.values()];
}

function internalId(id: string): string {
  if (/^gpt-image-[a-z0-9.-]+$/i.test(id)) return "openai:" + id;
  if (/^grok-imagine-image[a-z0-9.-]*$/i.test(id)) return "xai:" + id;
  const slug =
    id
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 45) || "model";
  return "image:" + slug + "-" + createHash("sha256").update(id).digest("hex").slice(0, 10);
}

export function buildDiscoveredImageModels(
  primary: ImageChannelConfig,
  directories: Map<string, ModelEntry[]>,
  configured: ProviderModelConfig[],
  channels: ImageChannelConfig[]
): ProviderModelConfig[] {
  const base =
    configured.find((x) => x.apiFormat === "gpt-image" && !isGpt4kModel(x.upstreamModel)) ??
    readConfiguredImageModels({})[0];
  const grokBase = configured.find((x) => x.apiFormat === "grok-image") ?? base;
  const result = (directories.get(primary.name) ?? []).map((entry): ProviderModelConfig => {
    const override = configured.find((model) => {
      const binding = model.channels?.find((entry) => entry.name === primary.name);
      return (
        model.provider === "openai" &&
        (!model.channels || binding) &&
        (binding?.upstreamModel ?? model.upstreamModel) === entry.id
      );
    });
    const group = family(override?.upstreamModel ?? entry.id);
    const fourK = isGpt4kModel(override?.upstreamModel ?? entry.id);
    const template = override ?? (group === "Grok" ? grokBase : base);
    const apiFormat =
      override?.apiFormat ?? (group === "GPT Image" ? "gpt-image" : group === "Grok" ? "grok-image" : "openai-images");
    const ratioCapabilities = resolveImageAspectRatios();
    const bindings = [
      {
        name: primary.name,
        aspectRatios: ratioCapabilities.aspectRatios,
        upstreamModel: entry.id,
        costCentsPerImage:
          override?.channels?.find((x) => x.name === primary.name)?.costCentsPerImage ?? template.costCentsPerImage
      },
      ...channels
        .filter((channel) => channel.name !== primary.name)
        .flatMap((channel) => {
          const explicit = override?.channels?.find((binding) => binding.name === channel.name);
          // 管理员的明确同型号映射，或备用目录中精确相同的型号，才能成为候选线路。
          const target = explicit?.upstreamModel ?? override?.upstreamModel ?? entry.id;
          const directoryEntry = directories.get(channel.name)?.find((model) => model.id === target);
          const capability = resolveImageAspectRatios();
          if (explicit) return [{ ...explicit, upstreamModel: target, aspectRatios: capability.aspectRatios }];
          if (directoryEntry) {
            return [
              {
                name: channel.name,
                upstreamModel: entry.id,
                aspectRatios: capability.aspectRatios,
                costCentsPerImage: channel.costCentsPerImage ?? template.costCentsPerImage
              }
            ];
          }
          return [];
        })
    ];
    return {
      ...structuredClone(template),
      ...ratioCapabilities,
      modelId: override?.modelId ?? internalId(entry.id),
      upstreamModel: entry.id,
      label: override?.label ?? entry.id,
      provider: "openai",
      enabled: override?.enabled ?? true,
      apiFormat,
      channels: bindings,
      qualities: override?.qualities ?? (apiFormat === "gpt-image" ? base.qualities : ["standard"]),
      resolution: fourK ? "4k" : "standard",
      creditMultiplier: fourK ? 2 : 1,
      group,
      primaryChannel: primary.name
    };
  });
  return [...result, ...configured.filter((model) => model.provider === "mock")];
}

export class ImageModelDiscovery {
  private readonly catalogs = new Map<string, ChannelCatalog>();
  private readonly errors = new Map<string, DirectoryFailure>();
  private pending?: Promise<ImageModelDiscoveryStatus>;
  private timer?: ReturnType<typeof setInterval>;
  constructor(
    private readonly options: {
      cachePath?: string;
      timeoutMs?: number;
      fetch?: typeof fetch;
      validateBaseUrl?: typeof assertSafeImageChannelBaseUrl;
    } = {}
  ) {}

  /** 检查单条候选线路，不写入共享目录状态，也不要求先启用或持久化。 */
  async probeChannel(channel: ImageChannelConfig): Promise<{ modelIds: string[]; manualModel?: string }> {
    await (this.options.validateBaseUrl ?? assertSafeImageChannelBaseUrl)(channel.baseUrl);
    let text: string;
    try {
      const response = await (this.options.fetch ?? fetch)(
        resolveImageProtocolUrl(channel.baseUrl, channel.protocol?.modelsPath ?? "/models"),
        {
          headers: { Authorization: "Bearer " + channel.apiKey, Accept: "application/json" },
          signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
          redirect: "error"
        }
      );
      if (!response.ok) throw await modelDirectoryHttpError(response);
      text = await readResponseTextWithLimit(response, MAX_MODEL_DIRECTORY_BYTES);
    } catch (error) {
      const failure =
        error instanceof ModelDirectoryError
          ? error
          : new ModelDirectoryError(
              "模型目录同步失败或超时，保留上次成功结果",
              error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)
            );
      if (failure.unavailable && channel.manualModel) return { modelIds: [], manualModel: channel.manualModel };
      throw failure;
    }
    if (text.length > 2_000_000) throw new Error("模型目录超过大小限制");
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      const unavailable = /^\s*(?:<!doctype\s+html\b|<html[\s>])/i.test(text);
      if (unavailable && channel.manualModel) return { modelIds: [], manualModel: channel.manualModel };
      throw new ModelDirectoryError("模型目录返回非 JSON 内容（可能处于维护中）", unavailable);
    }
    const modelIds = parseImageModelDirectory(payload).map((entry) => entry.id);
    return {
      modelIds,
      ...(modelIds.length === 0 && channel.manualModel ? { manualModel: channel.manualModel } : {})
    };
  }

  private configuration() {
    const configured = readConfiguredImageModels();
    const configuredProvider = process.env.IMAGE_PROVIDER_DEFAULT ?? process.env.AI_PROVIDER;
    const available = resolveImageChannels();
    // 本地 mock 模式仍允许页面显式添加临时 API；其他标签页继续使用 mock。
    const channels =
      configuredProvider === "mock" ? available.filter((channel) => channel.expiresAt !== undefined) : available;
    const temporaryChannels = channels.filter((channel) => channel.expiresAt !== undefined);
    const preferred = process.env.IMAGE_MODEL_DISCOVERY_CHANNEL?.trim();
    const gpt = configured.find((x) => x.provider === "openai" && x.apiFormat === "gpt-image" && x.enabled);
    const primary = preferred
      ? (channels.find((x) => x.name === preferred) ?? temporaryChannels[0])
      : (channels.find((x) => x.name === gpt?.channels?.[0]?.name) ?? channels[0]);
    const provider = configuredProvider === "mock" && channels.length ? "openai" : configuredProvider;
    const enabled =
      Boolean(primary) &&
      (temporaryChannels.length > 0 ||
        (process.env.IMAGE_MODEL_DISCOVERY !== "false" &&
          (process.env.NODE_ENV !== "test" || process.env.IMAGE_MODEL_DISCOVERY === "true") &&
          provider !== "mock"));
    return { configured, channels, primary, enabled, provider: provider ?? (channels.length ? "openai" : "mock") };
  }

  status(): ImageModelDiscoveryStatus {
    const { channels, primary, enabled } = this.configuration();
    return {
      enabled,
      primaryChannel: primary?.name ?? null,
      refreshing: Boolean(this.pending),
      updatedAt:
        primary && this.catalogs.get(primary.name)?.fingerprint === fingerprint(primary)
          ? this.catalogs.get(primary.name)!.updatedAt
          : null,
      channels: channels.map((channel) => ({
        name: channel.name,
        updatedAt:
          this.catalogs.get(channel.name)?.fingerprint === fingerprint(channel)
            ? this.catalogs.get(channel.name)!.updatedAt
            : null,
        error: this.directoryFailure(channel)?.message ?? null
      }))
    };
  }

  private channelModels(channelName?: string) {
    const { configured, channels, primary, enabled, provider } = this.configuration();
    if (provider === "mock") {
      if (channelName) throw new Error("当前模式不支持选择 API 线路。");
      return {
        models: configured.filter((model) => model.provider === "mock"),
        channel: null,
        primary,
        channels: [],
        error: null,
        updatedAt: null,
        manualModel: undefined as string | undefined
      };
    }
    const channel = channelName ? channels.find((entry) => entry.name === channelName) : primary;
    if (!channel) {
      if (channelName) throw new Error("所选 API 线路不存在或已停用。");
      return {
        models: [],
        channel: null,
        primary,
        channels,
        error: "暂无可用 API 线路。",
        updatedAt: null,
        manualModel: undefined as string | undefined
      };
    }
    const verifiedDirectory = this.verifiedDirectory(channel);
    const failure = this.directoryFailure(channel);
    const manualModel = !verifiedDirectory && failure?.unavailable ? channel.manualModel : undefined;
    // 手动型号只属于当前临时线路，不能借显式别名或同名模型转到其他线路。
    const directories = manualModel
      ? new Map([[channel.name, [{ id: manualModel }]]])
      : this.modelDirectories(channels);
    const models =
      enabled && (verifiedDirectory || manualModel)
        ? buildDiscoveredImageModels(channel, directories, configured, manualModel ? [channel] : channels)
        : channel.expiresAt !== undefined || (enabled && channel.name !== primary?.name)
          ? []
          : configured.map((model) => ({
              ...model,
              ...(model.provider === "mock" ? {} : resolveImageAspectRatios())
            }));
    const routable = models.filter(
      (model) =>
        model.enabled &&
        model.provider === "openai" &&
        resolveModelChannels(model, channels).some((candidate) => candidate.name === channel.name)
    );
    return {
      models: routable,
      channel,
      primary,
      channels,
      error: enabled ? (failure?.message ?? (!verifiedDirectory ? "尚未获取到该线路的模型目录。" : null)) : null,
      updatedAt: verifiedDirectory?.updatedAt ?? null,
      manualModel
    };
  }

  /** 每次请求独立选择目录，不修改默认线路或其他用户的目录。 */
  catalog(channelName?: string) {
    const selected = this.channelModels(channelName);
    const preferred = process.env.IMAGE_MODEL_DEFAULT?.trim();
    const defaultModel =
      selected.models.find((model) => model.modelId === preferred)?.modelId ??
      selected.models.find((model) => model.modelId === "openai:gpt-image-2")?.modelId ??
      selected.models[0]?.modelId ??
      null;
    return {
      models: selected.models.map((model) =>
        publicImageModel(model, selected.channel ? resolveModelChannels(model, [selected.channel]) : [])
      ),
      defaultModel,
      channel: selected.channel?.name ?? null,
      defaultChannel: selected.primary?.name ?? null,
      channels: [...selected.channels]
        .sort((a, b) => Number(b.name === selected.primary?.name) - Number(a.name === selected.primary?.name))
        .map((channel) => ({
          id: channel.name,
          label: channel.name,
          kind: channel.managedSource ?? (channel.expiresAt === undefined ? "environment" : "temporary"),
          role: channel.name === selected.primary?.name ? "primary" : "backup"
        })),
      updatedAt: selected.updatedAt,
      ...(selected.manualModel ? { manualModel: selected.manualModel } : {}),
      error: selected.error
    };
  }

  snapshot(channelName: string, modelId?: string): ImageGenerationSnapshot {
    const selected = this.channelModels(channelName);
    const requested = modelId === "gpt-image-2" ? "openai:gpt-image-2" : modelId;
    const model = selected.models.find(
      (entry) => entry.modelId === (requested ?? this.catalog(channelName).defaultModel)
    );
    const channel = selected.channel;
    if (!model || !channel) throw new Error("所选 API 不支持该模型或模型目录暂不可用，请重新选择。");
    const snapshotModel = { ...structuredClone(model), primaryChannel: channel.name };
    const allowFailover = !selected.manualModel && channel.name === selected.primary?.name;
    const candidates = resolveModelChannels(snapshotModel, selected.channels).filter(
      (entry) => allowFailover || entry.name === channel.name
    );
    if (!candidates.length) throw new Error("所选 API 线路不可用。");
    return {
      version: 1,
      model: snapshotModel,
      channels: candidates.map(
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

  private publish() {
    const { configured, channels, primary, enabled } = this.configuration();
    if (!enabled || !primary) {
      // 关闭动态发现或切换到无效渠道时，不能继续暴露上一条 API 的模型目录。
      publishImageModelConfigs(undefined);
      return;
    }
    const directories = this.modelDirectories(channels);
    if (directories.has(primary.name)) {
      // 默认注册表只发布主线路目录；显式选线通过 catalog/snapshot 独立解析。
      publishImageModelConfigs(buildDiscoveredImageModels(primary, directories, configured, channels));
    } else {
      // 当前渠道还没有可用目录时，清掉旧渠道快照，避免 API 切换后串出旧模型。
      publishImageModelConfigs(undefined);
    }
  }

  async start(): Promise<void> {
    if (!this.configuration().enabled || this.timer) return;
    if (this.options.cachePath) {
      try {
        const cached: unknown = JSON.parse(await readFile(this.options.cachePath, "utf8"));
        if (cached && typeof cached === "object") {
          for (const [name, value] of Object.entries(cached)) {
            if (!value || typeof value !== "object") continue;
            const record = value as ChannelCatalog;
            if (
              typeof record.fingerprint === "string" &&
              typeof record.updatedAt === "string" &&
              Number.isFinite(Date.parse(record.updatedAt))
            ) {
              this.catalogs.set(name, { ...record, models: parseImageModelDirectory({ data: record.models }) });
            }
          }
        }
        this.publish();
      } catch {
        /* 缓存缺失或损坏时重新同步，不影响静态配置启动。 */
      }
    }
    await this.refresh();
    this.timer = setInterval(() => {
      void this.refresh();
    }, 10 * 60_000);
    this.timer.unref();
  }

  refresh(): Promise<ImageModelDiscoveryStatus> {
    if (this.pending) return this.pending;
    this.pending = this.synchronize().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private synchronizationState() {
    const { channels, enabled } = this.configuration();
    // 异步任务只持有地址与指纹，发送请求时再读取仍有效的凭据。
    const targets = channels.map(
      (channel): DiscoveryTarget => ({
        name: channel.name,
        baseUrl: channel.baseUrl,
        fingerprint: fingerprint(channel),
        temporary: channel.expiresAt !== undefined
      })
    );
    return { enabled, targets, signature: JSON.stringify([enabled, targets]) };
  }

  private currentChannel(target: DiscoveryTarget) {
    const { channels, enabled } = this.configuration();
    if (!enabled) return undefined;
    return channels.find((channel) => channel.name === target.name && fingerprint(channel) === target.fingerprint);
  }

  private requestDirectory(target: DiscoveryTarget) {
    const channel = this.currentChannel(target);
    if (!channel) return undefined;
    return (this.options.fetch ?? fetch)(
      resolveImageProtocolUrl(channel.baseUrl, channel.protocol?.modelsPath ?? "/models"),
      {
        headers: { Authorization: "Bearer " + channel.apiKey, Accept: "application/json" },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
        redirect: "error"
      }
    );
  }

  private pruneCatalogs(targets: DiscoveryTarget[]) {
    const current = new Map(targets.map((target) => [target.name, target.fingerprint]));
    for (const [name, catalog] of this.catalogs) {
      if (current.get(name) !== catalog.fingerprint) this.catalogs.delete(name);
    }
    for (const [name, failure] of this.errors) {
      if (current.get(name) !== failure.fingerprint) this.errors.delete(name);
    }
  }

  private directoryFailure(channel: ImageChannelConfig): DirectoryFailure | undefined {
    const failure = this.errors.get(channel.name);
    return failure?.fingerprint === fingerprint(channel) ? failure : undefined;
  }

  private verifiedDirectory(channel: ImageChannelConfig): ChannelCatalog | undefined {
    const directory = this.catalogs.get(channel.name);
    return directory?.fingerprint === fingerprint(channel) ? directory : undefined;
  }

  private modelDirectories(channels: ImageChannelConfig[]): Map<string, ModelEntry[]> {
    return new Map(
      channels.flatMap((channel) => {
        const saved = this.verifiedDirectory(channel);
        return saved ? [[channel.name, saved.models] as const] : [];
      })
    );
  }

  private async synchronize(): Promise<ImageModelDiscoveryStatus> {
    for (;;) {
      const state = this.synchronizationState();
      this.pruneCatalogs(state.targets);
      await Promise.all(
        (state.enabled ? state.targets : []).map(async (target) => {
          try {
            if (this.options.validateBaseUrl || !this.options.fetch) {
              await (this.options.validateBaseUrl ?? assertSafeImageChannelBaseUrl)(target.baseUrl);
            }
            // DNS 等待期间页面可能关闭或替换 Key，必须在真正发请求前复核。
            let text: string;
            try {
              const pending = this.requestDirectory(target);
              if (!pending) return;
              const response = await pending;
              if (!response.ok) throw await modelDirectoryHttpError(response);
              text = await readResponseTextWithLimit(response, MAX_MODEL_DIRECTORY_BYTES);
            } catch (error) {
              if (error instanceof ModelDirectoryError) throw error;
              throw new ModelDirectoryError(
                "模型目录同步失败或超时，保留上次成功结果",
                error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)
              );
            }
            if (text.length > 2_000_000) throw new Error("模型目录超过大小限制");
            let payload: unknown;
            try {
              payload = JSON.parse(text);
            } catch {
              throw new ModelDirectoryError(
                "模型目录返回非 JSON 内容（可能处于维护中）",
                /^\s*(?:<!doctype\s+html\b|<html[\s>])/i.test(text)
              );
            }
            const models = parseImageModelDirectory(payload);
            const current = this.currentChannel(target);
            if (!current) return;
            if (!models.length && current.manualModel) {
              throw new ModelDirectoryError("模型目录没有返回可用的生图型号，已改用手动型号。", true);
            }
            this.catalogs.set(target.name, {
              fingerprint: target.fingerprint,
              models,
              updatedAt: new Date().toISOString()
            });
            this.errors.delete(target.name);
          } catch (error) {
            if (!this.currentChannel(target)) return;
            // 不记录上游响应正文、URL或凭据；失败保留上一份成功目录。
            const safe =
              error instanceof Error && /^(模型目录|模型目录包含)/.test(error.message)
                ? error.message
                : "模型目录同步失败或超时，保留上次成功结果";
            this.errors.set(target.name, {
              fingerprint: target.fingerprint,
              message: safe,
              unavailable: error instanceof ModelDirectoryError && error.unavailable
            });
          }
        })
      );
      this.pruneCatalogs(this.synchronizationState().targets);
      this.publish();
      await this.persistCache();
      // refresh() 的并发调用共享任务；配置中途变化必须在同一任务内同步新渠道。
      if (state.signature === this.synchronizationState().signature) {
        return { ...this.status(), refreshing: false };
      }
    }
  }

  private async persistCache(): Promise<void> {
    if (this.options.cachePath) {
      try {
        await mkdir(dirname(this.options.cachePath), { recursive: true });
        const targets = this.synchronizationState().targets;
        this.pruneCatalogs(targets);
        // 页面临时目录及其 Key 指纹不落盘；最后一个渠道关闭时也覆盖旧缓存。
        const persistentNames = new Set(targets.filter((target) => !target.temporary).map((target) => target.name));
        const catalogs = [...this.catalogs].filter(([name]) => persistentNames.has(name));
        const temporary = this.options.cachePath + "." + process.pid + ".tmp";
        await writeFile(temporary, JSON.stringify(Object.fromEntries(catalogs)), { mode: 0o600 });
        await rename(temporary, this.options.cachePath);
      } catch {
        const primary = this.configuration().primary;
        if (primary && !this.directoryFailure(primary)) {
          this.errors.set(primary.name, {
            fingerprint: fingerprint(primary),
            message: "目录已同步，但持久缓存写入失败"
          });
        }
      }
    }
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.pending;
  }
}
