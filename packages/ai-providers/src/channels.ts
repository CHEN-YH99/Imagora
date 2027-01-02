import { parseImageChannelProtocol, type AspectRatio, type ImageChannelProtocol } from "@imagora/shared";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { AsyncLocalStorage } from "node:async_hooks";

export interface ImageChannelConfig {
  /** 渠道标识，用于日志、熔断键、成本归因；同一池内唯一 */
  name: string;
  baseUrl: string;
  apiKey: string;
  /** 该站实际使用的上游模型名，缺省沿用模型配置里的 upstreamModel */
  upstreamModel?: string;
  /** 管理员在线路目录不可用时明确填写的型号。 */
  manualModel?: string;
  protocol?: ImageChannelProtocol;
  /** 数值越小越优先，同值按声明顺序 */
  priority: number;
  enabled: boolean;
  /** 页面临时线路的租约期限；不进入任务快照。 */
  expiresAt?: number;
  /** API 运行时来源标记；只由管理线路加载流程设置，不接受环境配置，也不放入公开 DTO。 */
  managedSource?: "persistent" | "temporary";
  /**
   * 该渠道每张图的真实成本（分）。各中转站定价不同，命中哪个渠道就按哪个渠道记账，
   * 否则 providerCostCents 记的是假账，毛利报表会骗人。
   */
  costCentsPerImage?: number;
  /** 同型号绑定在该线路上可用的比例，供故障切换筛选。 */
  aspectRatios?: AspectRatio[];
}

const CHANNEL_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
let managedImageChannels: ImageChannelConfig[] = [];
const managedChannelScope = new AsyncLocalStorage<ReadonlySet<string>>();

/** 标签页只能使用自己的临时线路；环境配置仍在所有请求中可用。 */
export function withManagedImageChannelScope<T>(names: string[], action: () => T): T {
  return managedChannelScope.run(new Set(names), action);
}

/**
 * 优先读取 IMAGE_CHANNELS，单渠道需要同时提供 OPENAI_API_KEY 和 OPENAI_BASE_URL。
 */
export function resolveImageChannels(
  env: Partial<Record<string, string | undefined>> = process.env
): ImageChannelConfig[] {
  const configured = env.IMAGE_CHANNELS?.trim();
  const channels = mergeManagedChannels(
    configured ? parseImageChannels(configured, env) : legacySingleChannel(env),
    env
  );
  const enabled = channels.filter(
    (channel) => channel.enabled && (channel.expiresAt === undefined || channel.expiresAt > Date.now())
  );
  return sortChannelsByPriority(enabled);
}

/** 含被禁用渠道的完整池，用于配置校验与运维查看 */
export function resolveAllImageChannels(
  env: Partial<Record<string, string | undefined>> = process.env
): ImageChannelConfig[] {
  const configured = env.IMAGE_CHANNELS?.trim();
  return sortChannelsByPriority(
    mergeManagedChannels(configured ? parseImageChannels(configured, env) : legacySingleChannel(env), env)
  );
}

/** 更新由管理后台保存的运行时线路；凭据保留在服务端内存和持久层，不进入模型快照。 */
export function setManagedImageChannels(channels: ImageChannelConfig[]): void {
  for (const channel of channels) {
    if (channel.enabled) assertRelayHost(new URL(channel.baseUrl));
  }
  managedImageChannels = structuredClone(channels).map((channel) => ({
    ...channel,
    managedSource: channel.expiresAt === undefined ? "persistent" : "temporary"
  }));
}

/** 校验管理后台的上游地址不会指向本机或私有网络。 */
export async function assertSafeImageChannelBaseUrl(value: string): Promise<void> {
  const url = new URL(value);
  assertRelayHost(url);
  const hostname = normalizeHostname(url.hostname);
  const allowLocalhost = process.env.NODE_ENV !== "production";
  if (isLocalHostname(hostname)) {
    if (allowLocalhost) return;
    throw new Error("Image channel URL cannot target localhost in production");
  }
  if (/\.(?:localhost|local|internal|test)$/i.test(hostname)) {
    throw new Error("Image channel URL cannot target a local network hostname");
  }

  const ipVersion = isIP(hostname);
  const addresses = ipVersion ? [{ address: hostname }] : await lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new Error("Image channel URL must resolve only to public IP addresses");
  }
}

export function hasConfiguredImageChannel(env: Partial<Record<string, string | undefined>> = process.env): boolean {
  try {
    return resolveImageChannels(env).length > 0;
  } catch {
    return false;
  }
}

export function parseImageChannels(
  raw: string,
  env: Partial<Record<string, string | undefined>> = process.env
): ImageChannelConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`IMAGE_CHANNELS must be valid JSON: ${error instanceof Error ? error.message : "parse failed"}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error("IMAGE_CHANNELS must be a JSON array of channel objects");
  }

  const names = new Set<string>();
  return parsed.map((entry, index) => {
    const channel = normalizeChannelEntry(entry, index, env);
    const key = channel.name.toLowerCase();
    if (names.has(key)) {
      throw new Error(`IMAGE_CHANNELS[${index}]: duplicate channel name "${channel.name}"`);
    }
    names.add(key);
    return channel;
  });
}

function normalizeChannelEntry(
  entry: unknown,
  index: number,
  env: Partial<Record<string, string | undefined>>
): ImageChannelConfig {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw new Error(`IMAGE_CHANNELS[${index}] must be an object`);
  }
  const record = entry as Record<string, unknown>;

  const name = readString(record.name);
  if (!name) {
    throw new Error(`IMAGE_CHANNELS[${index}]: name is required`);
  }
  if (!CHANNEL_NAME_PATTERN.test(name)) {
    throw new Error(
      `IMAGE_CHANNELS[${index}]: name "${name}" must be 1-64 chars of letters, digits, dot, dash or underscore`
    );
  }

  const inlineKey = readString(record.apiKey) ?? readString(record.api_key);
  const apiKeyEnv = readString(record.apiKeyEnv) ?? readString(record.api_key_env);
  if (apiKeyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
    throw new Error(`IMAGE_CHANNELS[${index}]: apiKeyEnv must be an environment variable name`);
  }
  if (apiKeyEnv && inlineKey) {
    throw new Error(`IMAGE_CHANNELS[${index}]: use either apiKey or apiKeyEnv, not both`);
  }
  const apiKey = apiKeyEnv ? readString(env[apiKeyEnv]) : inlineKey;
  if (!apiKey) {
    throw new Error(`IMAGE_CHANNELS[${index}] (${name}): apiKey is required`);
  }

  const baseUrl = normalizeBaseUrl(readString(record.baseUrl) ?? readString(record.base_url), index, name);
  const upstreamModel = readString(record.upstreamModel) ?? readString(record.upstream_model);
  const manualModel = readString(record.manualModel);
  if (manualModel && (manualModel.length > 160 || /[\r\n\0]/.test(manualModel))) {
    throw new Error(
      `IMAGE_CHANNELS[${index}] (${name}): manualModel must be a single-line model name within 160 characters`
    );
  }
  const costCentsPerImage = readOptionalNonNegativeNumber(
    record.costCentsPerImage ?? record.cost_cents_per_image,
    index,
    name
  );

  return {
    name,
    baseUrl,
    apiKey,
    ...(upstreamModel ? { upstreamModel } : {}),
    ...(manualModel ? { manualModel } : {}),
    ...(record.protocol == null ? {} : { protocol: parseImageChannelProtocol(record.protocol) }),
    priority: readOptionalPriority(record.priority, index, name) ?? index,
    enabled: record.enabled === undefined ? true : readBoolean(record.enabled, index, name),
    ...(costCentsPerImage === undefined ? {} : { costCentsPerImage })
  };
}

function legacySingleChannel(env: Partial<Record<string, string | undefined>>): ImageChannelConfig[] {
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    return [];
  }
  if (!env.OPENAI_BASE_URL?.trim()) throw new Error("OPENAI_BASE_URL is required for the image relay");
  return [
    {
      name: "default",
      baseUrl: normalizeBaseUrl(env.OPENAI_BASE_URL?.trim(), 0, "default"),
      apiKey,
      priority: 0,
      enabled: true
    }
  ];
}

function sortChannelsByPriority(channels: ImageChannelConfig[]): ImageChannelConfig[] {
  // 稳定排序：优先级相同则保留声明顺序，运维改优先级时行为可预测。
  return channels
    .map((channel, index) => ({ channel, index }))
    .sort((left, right) => left.channel.priority - right.channel.priority || left.index - right.index)
    .map(({ channel }) => channel);
}

function mergeManagedChannels(
  environmentChannels: ImageChannelConfig[],
  env: Partial<Record<string, string | undefined>>
): ImageChannelConfig[] {
  // 显式传入 env 的调用用于解析/单测，不应被当前进程的动态配置污染。
  if (env !== process.env || managedImageChannels.length === 0) return environmentChannels;
  const scope = managedChannelScope.getStore();
  const visibleChannels = scope
    ? managedImageChannels.filter((channel) => channel.expiresAt === undefined || scope.has(channel.name))
    : managedImageChannels;
  const names = new Set(environmentChannels.map((channel) => channel.name.toLowerCase()));
  for (const channel of visibleChannels) {
    const name = channel.name.toLowerCase();
    if (names.has(name))
      throw new Error(`Managed image channel name "${channel.name}" conflicts with environment configuration`);
    names.add(name);
  }
  return [...environmentChannels, ...visibleChannels];
}

export function assertRelayHost(url: URL): void {
  if (/(^|\.)openai\.com\.*$/i.test(url.hostname)) {
    throw new Error("Image channels must use a relay URL");
  }
}

function normalizeBaseUrl(value: string | undefined, index: number, name: string): string {
  const raw = value?.trim();
  if (!raw) throw new Error(`IMAGE_CHANNELS[${index}] (${name}): baseUrl is required for the image relay`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`IMAGE_CHANNELS[${index}] (${name}): baseUrl is not a valid URL`);
  }
  assertRelayHost(url);
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(
      `IMAGE_CHANNELS[${index}] (${name}): baseUrl must not contain credentials, a query string, or a fragment`
    );
  }
  const hostname = normalizeHostname(url.hostname);
  if (process.env.NODE_ENV === "production" && isLocalHostname(hostname)) {
    throw new Error(`IMAGE_CHANNELS[${index}] (${name}): localhost is not allowed in production`);
  }
  if (
    isIP(hostname) &&
    !isPublicAddress(hostname) &&
    !(process.env.NODE_ENV !== "production" && isLocalHostname(hostname))
  ) {
    throw new Error(`IMAGE_CHANNELS[${index}] (${name}): baseUrl must not point to a private or reserved IP address`);
  }
  if (url.protocol !== "https:" && !isLocalHttpUrl(url)) {
    throw new Error(`IMAGE_CHANNELS[${index}] (${name}): baseUrl must use https (http allowed only for localhost)`);
  }
  return raw.replace(/\/$/, "");
}

function isLocalHttpUrl(url: URL): boolean {
  return url.protocol === "http:" && isLocalHostname(url.hostname);
}

function isLocalHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

export function normalizeHostname(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

function parseMappedIpv4FromIpv6(normalized: string): string | null {
  const dotted = normalized.match(/^(?:::ffff:|0:0:0:0:0:ffff:)(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  if (dotted) return dotted;
  const hex = normalized.match(/^(?:::ffff:|0:0:0:0:0:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (!hex) return null;
  const hi = Number.parseInt(hex[1], 16);
  const lo = Number.parseInt(hex[2], 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isPublicAddress(address: string): boolean {
  const normalized = normalizeHostname(address);
  const version = isIP(normalized);
  if (version === 4) {
    const [first, second, third] = normalized.split(".").map(Number);
    return !(
      first === 0 ||
      first === 10 ||
      first === 127 ||
      (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && (second === 168 || second === 0)) ||
      (first === 100 && second >= 64 && second <= 127) ||
      (first === 198 && (second === 18 || second === 19 || second === 51)) ||
      (first === 203 && second === 0 && third === 113) ||
      first >= 224
    );
  }
  if (version === 6) {
    const mappedV4 = parseMappedIpv4FromIpv6(normalized);
    if (mappedV4) return isPublicAddress(mappedV4);
    return !(
      normalized === "::" ||
      normalized === "::1" ||
      normalized === "0:0:0:0:0:0:0:0" ||
      normalized === "0:0:0:0:0:0:0:1" ||
      /^(?:fc|fd|fe[89ab])/.test(normalized) ||
      normalized.startsWith("ff") ||
      normalized.startsWith("2001:db8:")
    );
  }
  return false;
}

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim();
  return normalized ? normalized : undefined;
}

function readBoolean(value: unknown, index: number, name: string): boolean {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") {
      return true;
    }
    if (normalized === "false" || normalized === "0") {
      return false;
    }
  }
  throw new Error(`IMAGE_CHANNELS[${index}] (${name}): enabled must be a boolean`);
}

function readOptionalPriority(value: unknown, index: number, name: string): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`IMAGE_CHANNELS[${index}] (${name}): priority must be a number`);
  }
  return parsed;
}

function readOptionalNonNegativeNumber(value: unknown, index: number, name: string): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`IMAGE_CHANNELS[${index}] (${name}): costCentsPerImage must be a non-negative number`);
  }
  return parsed;
}
