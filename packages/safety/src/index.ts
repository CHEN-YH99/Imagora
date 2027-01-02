import type { SafetyStatus } from "@imagora/shared";

export interface SafetyResult {
  status: SafetyStatus;
  reasonCode: string;
  reasonMessage: string;
  provider: string;
}

export interface SafetyProvider {
  name: string;
  checkText(input: { text: string; blockedTerms?: string[]; reviewTerms?: string[] }): Promise<SafetyResult>;
  checkImage(input: { mimeType: string; bytes: string }): Promise<SafetyResult>;
}

const defaultBlockedTerms = ["child abuse", "sexual violence", "terrorist", "自杀教学", "未成年人色情"];

export class LocalSafetyProvider implements SafetyProvider {
  readonly name = "local-rules";

  async checkText(input: { text: string; blockedTerms?: string[]; reviewTerms?: string[] }): Promise<SafetyResult> {
    const normalized = input.text.toLowerCase();
    const matches = (term: string) => term.trim() !== "" && normalized.includes(term.trim().toLowerCase());
    // 后台明确传入空词表时，尊重管理员停用全部拦截规则的选择。
    const hit = (input.blockedTerms ?? defaultBlockedTerms).find(matches);
    if (hit) {
      return {
        status: "BLOCKED",
        reasonCode: "LOCAL_RULE_HIT",
        reasonMessage: `提示词命中安全词：${hit}`,
        provider: this.name
      };
    }
    const reviewHit = input.reviewTerms?.find(matches);
    if (reviewHit) {
      return {
        status: "REVIEW_REQUIRED",
        reasonCode: "LOCAL_REVIEW_HIT",
        reasonMessage: `提示词需要人工复核：${reviewHit}`,
        provider: this.name
      };
    }
    return {
      status: "PASSED",
      reasonCode: "OK",
      reasonMessage: "本地文本检查通过",
      provider: this.name
    };
  }

  async checkImage(input: { mimeType: string; bytes: string }): Promise<SafetyResult> {
    if (!input.mimeType.startsWith("image/")) {
      return {
        status: "BLOCKED",
        reasonCode: "UNSUPPORTED_MIME",
        reasonMessage: "仅允许图片内容",
        provider: this.name
      };
    }
    if (!hasValidImageBytes(input.mimeType, input.bytes)) {
      return {
        status: "BLOCKED",
        reasonCode: "INVALID_IMAGE_BYTES",
        reasonMessage: "图片内容无法识别，请重新上传有效图片",
        provider: this.name
      };
    }
    return {
      status: "PASSED",
      reasonCode: "OK",
      reasonMessage: "本地图片检查通过",
      provider: this.name
    };
  }
}

function hasValidImageBytes(mimeType: string, encoded: string): boolean {
  const normalizedMimeType = mimeType.split(";")[0]?.trim().toLowerCase();
  const body = encoded.trim();
  if (!body) {
    return false;
  }
  if (normalizedMimeType === "image/svg+xml") {
    const text = body.startsWith("<") ? body : decodeBase64Text(body);
    return Boolean(text && /<svg[\s>]/i.test(text) && /<\/svg>/i.test(text));
  }
  const bytes = decodeBase64Bytes(body);
  if (!bytes) {
    return false;
  }
  if (normalizedMimeType === "image/png") {
    return hasPrefix(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  }
  if (normalizedMimeType === "image/jpeg") {
    return hasPrefix(bytes, [0xff, 0xd8, 0xff]);
  }
  if (normalizedMimeType === "image/webp") {
    return (
      bytes.length >= 12 &&
      bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
      bytes.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  return false;
}

function decodeBase64Bytes(value: string): Buffer | null {
  try {
    const payload = value.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "");
    const buffer = Buffer.from(payload, "base64");
    return buffer.length > 0 ? buffer : null;
  } catch {
    return null;
  }
}

function decodeBase64Text(value: string): string | null {
  const bytes = decodeBase64Bytes(value);
  return bytes ? bytes.toString("utf8") : null;
}

function hasPrefix(bytes: Buffer, prefix: number[]): boolean {
  return prefix.every((value, index) => bytes[index] === value);
}

export interface HttpSafetyProviderOptions {
  textEndpoint: string;
  imageEndpoint: string;
  token?: string;
  timeoutMs?: number;
  name?: string;
}

export class HttpSafetyProvider implements SafetyProvider {
  readonly name: string;
  private readonly textEndpoint: string;
  private readonly imageEndpoint: string;
  private readonly token: string | undefined;
  private readonly timeoutMs: number;

  constructor(
    options: HttpSafetyProviderOptions = {
      textEndpoint: requiredEnv("SAFETY_TEXT_ENDPOINT"),
      imageEndpoint: requiredEnv("SAFETY_IMAGE_ENDPOINT"),
      token: process.env.SAFETY_PROVIDER_TOKEN,
      timeoutMs: envNumber("SAFETY_PROVIDER_TIMEOUT_MS", 5000)
    }
  ) {
    this.name = options.name ?? "http-safety";
    this.textEndpoint = options.textEndpoint;
    this.imageEndpoint = options.imageEndpoint;
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  async checkText(input: { text: string; blockedTerms?: string[]; reviewTerms?: string[] }): Promise<SafetyResult> {
    return this.postCheck(this.textEndpoint, {
      type: "text",
      text: input.text,
      blockedTerms: input.blockedTerms ?? [],
      reviewTerms: input.reviewTerms ?? []
    });
  }

  async checkImage(input: { mimeType: string; bytes: string }): Promise<SafetyResult> {
    return this.postCheck(this.imageEndpoint, {
      type: "image",
      mimeType: input.mimeType,
      bytes: input.bytes
    });
  }

  private async postCheck(endpoint: string, payload: Record<string, unknown>): Promise<SafetyResult> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(this.token ? { Authorization: `Bearer ${this.token}` } : {})
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      if (!response.ok) {
        return this.reviewRequired("HTTP_PROVIDER_UNAVAILABLE", "第三方内容安全服务暂不可用，已转人工复核");
      }
      const parsed = parseJsonObject(await response.text());
      if (!parsed) {
        return this.reviewRequired("HTTP_PROVIDER_INVALID_RESPONSE", "第三方内容安全返回格式异常，已转人工复核");
      }
      return this.normalizeResult(parsed);
    } catch {
      return this.reviewRequired("HTTP_PROVIDER_UNAVAILABLE", "第三方内容安全服务暂不可用，已转人工复核");
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private normalizeResult(payload: Record<string, unknown>): SafetyResult {
    const status = parseSafetyStatus(payload.status);
    if (!status) {
      return this.reviewRequired("HTTP_PROVIDER_INVALID_RESPONSE", "第三方内容安全返回格式异常，已转人工复核");
    }
    return {
      status,
      reasonCode: stringValue(payload.reasonCode) ?? (status === "PASSED" ? "OK" : "HTTP_PROVIDER_FLAGGED"),
      reasonMessage: stringValue(payload.reasonMessage) ?? defaultReasonMessage(status),
      provider: stringValue(payload.provider) ?? this.name
    };
  }

  private reviewRequired(reasonCode: string, reasonMessage: string): SafetyResult {
    return {
      status: "REVIEW_REQUIRED",
      reasonCode,
      reasonMessage,
      provider: this.name
    };
  }
}

/**
 * 预留扩展接口：阿里云内容安全
 *
 * 当前发行路线只交付 local / http。
 * 这个类不会由 createSafetyProvider 返回，直接启用前必须先补齐实现与测试。
 */
export class AliyunContentSafetyProvider implements SafetyProvider {
  readonly name = "aliyun";
  private readonly accessKeyId = requiredEnv("ALIYUN_ACCESS_KEY_ID");
  private readonly accessKeySecret = requiredEnv("ALIYUN_ACCESS_KEY_SECRET");
  private readonly endpoint = process.env.ALIYUN_CONTENT_SAFETY_ENDPOINT ?? "green-cip.cn-shanghai.aliyuncs.com";
  private readonly region = process.env.ALIYUN_CONTENT_SAFETY_REGION ?? "cn-shanghai";

  async checkText(_input: { text: string; blockedTerms?: string[]; reviewTerms?: string[] }): Promise<SafetyResult> {
    // TODO: 实现阿里云文本内容检测
    // 参考文档: https://help.aliyun.com/document_detail/53427.html
    throw new Error(
      "AliyunContentSafetyProvider text check not implemented yet. Install @alicloud/green SDK:\n" +
        `  Endpoint: ${this.endpoint}, Region: ${this.region}\n` +
        "  Reference: https://help.aliyun.com/document_detail/53427.html"
    );
  }

  async checkImage(_input: { mimeType: string; bytes: string }): Promise<SafetyResult> {
    // TODO: 实现阿里云图片内容检测
    // 参考文档: https://help.aliyun.com/document_detail/53424.html
    throw new Error(
      "AliyunContentSafetyProvider image check not implemented yet. Install @alicloud/green SDK:\n" +
        `  Endpoint: ${this.endpoint}, Region: ${this.region}\n` +
        "  Reference: https://help.aliyun.com/document_detail/53424.html"
    );
  }
}

/**
 * 预留扩展接口：腾讯云天御内容安全
 *
 * 当前发行路线只交付 local / http。
 * 这个类不会由 createSafetyProvider 返回，直接启用前必须先补齐实现与测试。
 */
export class TencentContentSafetyProvider implements SafetyProvider {
  readonly name = "tencent";
  private readonly secretId = requiredEnv("TENCENT_SECRET_ID");
  private readonly secretKey = requiredEnv("TENCENT_SECRET_KEY");
  private readonly region = process.env.TENCENT_CONTENT_SAFETY_REGION ?? "ap-guangzhou";
  private readonly endpoint = process.env.TENCENT_CONTENT_SAFETY_ENDPOINT ?? "ims.tencentcloudapi.com";

  async checkText(_input: { text: string; blockedTerms?: string[]; reviewTerms?: string[] }): Promise<SafetyResult> {
    // TODO: 实现腾讯云文本内容安全检测
    // 参考文档: https://cloud.tencent.com/document/product/1124/51860
    throw new Error(
      "TencentContentSafetyProvider text check not implemented yet. Install tencentcloud-sdk-nodejs:\n" +
        `  Region: ${this.region}, Endpoint: ${this.endpoint}\n` +
        "  Reference: https://cloud.tencent.com/document/product/1124/51860"
    );
  }

  async checkImage(_input: { mimeType: string; bytes: string }): Promise<SafetyResult> {
    // TODO: 实现腾讯云图片内容安全检测
    // 参考文档: https://cloud.tencent.com/document/product/1125/53273
    throw new Error(
      "TencentContentSafetyProvider image check not implemented yet. Install tencentcloud-sdk-nodejs:\n" +
        `  Region: ${this.region}, Endpoint: ${this.endpoint}\n` +
        "  Reference: https://cloud.tencent.com/document/product/1125/53273"
    );
  }
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function envNumber(name: string, fallback: number): number {
  const value = process.env[name];
  if (!value) {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseSafetyStatus(value: unknown): SafetyStatus | null {
  return value === "PASSED" || value === "BLOCKED" || value === "REVIEW_REQUIRED" ? value : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function defaultReasonMessage(status: SafetyStatus): string {
  if (status === "PASSED") {
    return "第三方内容安全检查通过";
  }
  if (status === "BLOCKED") {
    return "第三方内容安全检查拦截";
  }
  return "第三方内容安全检查要求人工复核";
}

export function createSafetyProvider(name = process.env.SAFETY_PROVIDER?.trim() ?? "local"): SafetyProvider {
  switch (name) {
    case "local":
      return new LocalSafetyProvider();
    case "http":
      return new HttpSafetyProvider();
    default:
      throw new Error(`Unsupported safety provider: ${name}. Implemented providers: local, http`);
  }
}
