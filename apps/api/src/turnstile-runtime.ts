import { createHash } from "node:crypto";
import { AppError } from "@imagora/shared";
import { envString } from "./runtime.js";
import { runtimeState } from "./runtime-state.js";

/**
 * 验证码提供方切换。
 *
 * - `builtin`：仓库自带的 SVG 点选验证码（多轮），可被脚本 100% 破解，仅供本地开发/测试兜底。
 * - `turnstile`：Cloudflare Turnstile，前端渲染 widget 拿 token，后端调 siteverify 校验。
 *
 * 生产强制 `turnstile`（见 production-config.ts）。默认 builtin，保证无 key 的本地/CI 环境照常跑。
 */
export type CaptchaMode = "builtin" | "turnstile";

export function captchaMode(): CaptchaMode {
  const value = (process.env.CAPTCHA_PROVIDER ?? "builtin").trim().toLowerCase();
  if (process.env.NODE_ENV === "production" && value !== "turnstile") {
    throw new Error("Unsafe production config: CAPTCHA_PROVIDER must be turnstile");
  }
  return value === "turnstile" ? "turnstile" : "builtin";
}

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TOKEN_TTL_MS = 300_000;
const testKeys = new Set([
  "1x00000000000000000000AA",
  "2x00000000000000000000AB",
  "1x00000000000000000000BB",
  "2x00000000000000000000BB",
  "3x00000000000000000000FF",
  "1x0000000000000000000000000000000AA",
  "2x0000000000000000000000000000000AA",
  "3x0000000000000000000000000000000AA"
]);

export function assertProductionTurnstileConfig(): void {
  if (process.env.CAPTCHA_PROVIDER?.trim().toLowerCase() !== "turnstile") {
    throw new Error("Unsafe production config: CAPTCHA_PROVIDER must be turnstile");
  }
  for (const name of ["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY"]) {
    const value = process.env[name]?.trim();
    if (!value) {
      throw new Error(`Unsafe production config: ${name} is required`);
    }
    if (
      testKeys.has(value) ||
      /replace|placeholder|change[_-]?me|your[_-]/i.test(value) ||
      !/^[A-Za-z0-9_-]{20,256}$/.test(value)
    ) {
      throw new Error(`Unsafe production config: ${name} must be a real Turnstile key`);
    }
  }
  turnstileTimeoutMs();
  productionHostname();
}

function turnstileTimeoutMs(): number {
  const value = Number(process.env.TURNSTILE_TIMEOUT_MS ?? 10_000);
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
    throw new Error("Unsafe Turnstile config: TURNSTILE_TIMEOUT_MS must be a positive integer at most 2147483647");
  }
  return value;
}

function productionHostname(): string {
  try {
    const origin = new URL(process.env.WEB_ORIGIN ?? "");
    if (origin.protocol === "https:" && origin.hostname && !origin.username && !origin.password) {
      return origin.hostname;
    }
  } catch {
    // Report the setting name only; never echo configured values.
  }
  throw new Error("Unsafe production config: WEB_ORIGIN must be a valid HTTPS origin");
}

function captchaUnavailable(): AppError {
  return new AppError("CAPTCHA_UNAVAILABLE", "Human verification is temporarily unavailable. Please try again.", 503);
}

interface TurnstileVerifyResponse {
  success?: boolean;
  "error-codes"?: string[];
  action?: string;
  hostname?: string;
}

/**
 * 向 Cloudflare 校验一个 Turnstile token。
 *
 * 无效/过期/重放返回 CAPTCHA_INVALID；服务不可用返回受控的 CAPTCHA_UNAVAILABLE。
 * 生产校验 hostname 和 action，成功后在共享状态中一次性消费 token 摘要。
 *
 * @param remoteIp 可选，透传客户端 IP 给 Cloudflare 做风控（拿不到就不传）。
 */
export async function verifyTurnstileToken(token: string | undefined, remoteIp?: string | null): Promise<void> {
  if (!token || token.trim().length === 0) {
    throw new AppError("CAPTCHA_REQUIRED", "Turnstile verification is required", 400);
  }
  if (token.length > 2048) {
    throw new AppError("CAPTCHA_INVALID", "Human verification is invalid or expired", 400);
  }
  const secret = envString("TURNSTILE_SECRET_KEY", "").trim();
  if (!secret) {
    throw captchaUnavailable();
  }

  const body = new URLSearchParams({ secret, response: token.trim() });
  if (remoteIp) {
    body.set("remoteip", remoteIp);
  }

  let payload: TurnstileVerifyResponse | null;
  try {
    const response = await fetch(SITEVERIFY_URL, {
      method: "POST",
      signal: AbortSignal.timeout(turnstileTimeoutMs()),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body
    });
    if (!response.ok) {
      throw captchaUnavailable();
    }
    payload = (await response.json()) as TurnstileVerifyResponse | null;
  } catch {
    throw captchaUnavailable();
  }

  if (payload?.success !== true) {
    if (
      Array.isArray(payload?.["error-codes"]) &&
      payload["error-codes"].some((code) =>
        ["internal-error", "missing-input-secret", "invalid-input-secret"].includes(code)
      )
    ) {
      throw captchaUnavailable();
    }
    throw new AppError("CAPTCHA_INVALID", "Human verification is invalid or expired", 400);
  }
  if (
    process.env.NODE_ENV === "production" &&
    (payload.hostname !== productionHostname() || payload.action !== "auth")
  ) {
    throw new AppError("CAPTCHA_INVALID", "Human verification is invalid or expired", 400);
  }

  let consumed: boolean;
  try {
    const digest = createHash("sha256").update(token.trim()).digest("hex");
    consumed = await runtimeState.consumeTurnstileToken(digest, TOKEN_TTL_MS);
  } catch {
    throw captchaUnavailable();
  }
  if (!consumed) {
    throw new AppError("CAPTCHA_INVALID", "Human verification is invalid or expired", 400);
  }
}

/**
 * 下发给前端的 Turnstile 客户端配置。
 *
 * siteKey 是公开值（本来就要嵌进前端页面），可安全下发；secret 只在服务端用。
 * builtin 模式返回 enabled:false，仅供非生产环境使用。
 */
export function turnstileConfigForClient(): { enabled: boolean; siteKey: string } {
  if (captchaMode() !== "turnstile") {
    return { enabled: false, siteKey: "" };
  }
  const siteKey = envString("TURNSTILE_SITE_KEY", "").trim();
  if (!siteKey) {
    throw captchaUnavailable();
  }
  return { enabled: true, siteKey };
}
