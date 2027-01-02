import {
  assertProductionOpenAiGenerationConfig,
  readOpenAiGenerationRuntimeConfig,
  resolveDefaultImageModel,
  resolveDefaultImageProvider,
  resolveImageChannels
} from "@imagora/ai-providers";
import { maxQuantity } from "@imagora/shared";
import { envBool } from "./runtime.js";
import { assertProductionTurnstileConfig } from "./turnstile-runtime.js";

interface ProductionConfigOptions {
  allowBearerSessionAuth: () => boolean;
  isProduction: boolean;
  requireEmailVerification: () => boolean;
}

export function validateProductionConfig(options: ProductionConfigOptions): void {
  if (!options.isProduction) {
    return;
  }

  requireProductionValue("WEB_ORIGIN");
  rejectLocalhostProductionValue("WEB_ORIGIN");
  validateProductionImagoraSsoConfig();
  assertProductionTurnstileConfig();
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
  if (paymentsEnabled(true)) {
    requireProductionSetting("PAYMENT_PROVIDER", "stripe");
    requireProductionValue("STRIPE_SECRET_KEY");
    requireProductionValue("STRIPE_WEBHOOK_SECRET");
    requireProductionValue("STRIPE_SUCCESS_URL");
    requireProductionValue("STRIPE_CANCEL_URL");
  }
  if (requireProductionSetting("SAFETY_PROVIDER", "http", "local") === "http") {
    requireProductionValue("SAFETY_TEXT_ENDPOINT");
    requireProductionValue("SAFETY_IMAGE_ENDPOINT");
  }
  requireProductionSetting("MAILER_PROVIDER", "smtp", "resend");
  if (process.env.MAILER_PROVIDER === "resend") {
    requireProductionValue("RESEND_API_KEY");
    requireProductionValue("RESEND_FROM");
  } else {
    requireProductionValue("SMTP_HOST");
    requireProductionValue("SMTP_USER");
    requireProductionValue("SMTP_PASSWORD");
    requireProductionValue("SMTP_FROM");
  }
  if (!options.requireEmailVerification()) {
    throw new Error("Unsafe production config: REQUIRE_EMAIL_VERIFICATION must not be disabled in production");
  }
  requireProductionValue("GENERATION_RUNNING_TIMEOUT_MS");
  requireProductionSetting("DATA_STORE", "prisma");
  requireProductionSetting("QUEUE_PROVIDER", "bullmq");
  requireProductionImageProvider("openai");
  requireProductionImageModel();
  assertProductionOpenAiGenerationConfig();
  requireProductionGenerationRunningTimeout();
  requireProductionSetting("STORAGE_PROVIDER", "s3", "r2");
  requireProductionSetting("RATE_LIMIT_PROVIDER", "redis");
  requireProductionRuntimeStateProvider();
  if (options.allowBearerSessionAuth()) {
    throw new Error("Unsafe production config: bearer session auth must be disabled");
  }
  if (!envBool("SESSION_COOKIE_SECURE", false)) {
    throw new Error("Unsafe production config: SESSION_COOKIE_SECURE must be true");
  }
  requireProductionSessionCookieSameSite();
  if (!process.env.ALERT_WEBHOOK_URL?.trim() && !process.env.ALERT_EMAIL_TO?.trim()) {
    throw new Error(
      "Unsafe production config: at least one alert channel is required (set ALERT_WEBHOOK_URL or ALERT_EMAIL_TO)"
    );
  }
}

export function paymentsEnabled(isProduction: boolean): boolean {
  const flag = process.env.FEATURE_PAYMENTS_ENABLED?.trim().toLowerCase();
  return flag === undefined ? !isProduction : ["true", "1", "yes", "on", "enabled"].includes(flag);
}

export function validateProductionImageChannels(isProduction: boolean): void {
  if (isProduction) requireProductionImageChannels();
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
      "Unsafe production config: at least one enabled image channel is required (set OPENAI_API_KEY, IMAGE_CHANNELS, or configure a persistent channel)"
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

function requireProductionRuntimeStateProvider(): void {
  const provider = process.env.RUNTIME_STATE_PROVIDER?.trim() || "redis";
  if (provider !== "redis") {
    throw new Error("Unsafe production config: RUNTIME_STATE_PROVIDER must be redis");
  }
}

export function requireProductionSessionCookieSameSite(): void {
  const sameSite = requireProductionValue("SESSION_COOKIE_SAMESITE").toLowerCase();
  if (sameSite === "strict") {
    return;
  }
  if (sameSite === "lax" && isImagoraSsoConfigured()) {
    return;
  }
  throw new Error(
    "Unsafe production config: SESSION_COOKIE_SAMESITE must be Strict, or Lax with complete Imagora SSO config"
  );
}

function isImagoraSsoConfigured(): boolean {
  return Boolean(
    process.env.IMAGORA_SSO_CLIENT_ID?.trim() &&
    (process.env.IMAGORA_SSO_CLIENT_SECRET?.trim().length ?? 0) >= 32 &&
    process.env.IMAGORA_SSO_CALLBACK_URL?.trim() &&
    process.env.WEB_ORIGIN?.trim()
  );
}

function validateProductionImagoraSsoConfig(): void {
  const names = ["IMAGORA_SSO_CLIENT_ID", "IMAGORA_SSO_CLIENT_SECRET", "IMAGORA_SSO_CALLBACK_URL"];
  if (!names.some((name) => process.env[name]?.trim())) {
    return;
  }
  for (const name of names) {
    requireProductionValue(name);
  }
  if (
    (process.env.IMAGORA_SSO_CLIENT_SECRET?.trim().length ?? 0) < 32 ||
    process.env.IMAGORA_SSO_CLIENT_SECRET?.trim().startsWith("replace-with-")
  ) {
    throw new Error("Unsafe production config: IMAGORA_SSO_CLIENT_SECRET must contain at least 32 characters");
  }
  for (const name of ["IMAGORA_SSO_CALLBACK_URL", "WEB_ORIGIN"]) {
    const value = requireProductionValue(name);
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error(`Unsafe production config: ${name} must be a valid URL`);
    }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash) {
      throw new Error(`Unsafe production config: ${name} must be an HTTPS URL without credentials or fragments`);
    }
  }
}

function rejectLocalhostProductionValue(name: string): void {
  const value = requireProductionValue(name);
  if (/localhost|127\.0\.0\.1|0\.0\.0\.0/i.test(value)) {
    throw new Error(`Unsafe production config: ${name} must not point at localhost`);
  }
}
