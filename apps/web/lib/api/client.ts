import { ApiRequestError } from "./errors";
import { clearImageChannelSession, getImageChannelSession } from "../imageChannelSession";

const defaultApiBaseUrl = "http://127.0.0.1:4100";
const defaultRequestTimeoutMs = 15_000;

export const apiBaseUrl = resolveApiBaseUrl();
export const SESSION_EXPIRED_EVENT = "imagora:session-expired";

export async function apiFetch<T>(
  path: string,
  options: {
    method?: "GET" | "POST" | "PATCH" | "DELETE";
    body?: unknown;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {}
): Promise<T> {
  options.signal?.throwIfAborted();
  const controller = new AbortController();
  const cancel = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", cancel, { once: true });
  const timeoutId = setTimeout(() => controller.abort(), options.timeoutMs ?? defaultRequestTimeoutMs);
  const imageChannelLeaseId = getImageChannelSession()?.leaseId;

  try {
    const response = await fetch(`${resolveApiBaseUrl()}${path}`, {
      method: options.method ?? "GET",
      credentials: "include",
      cache: path === "/api/auth/me" || path === "/api/users/me" ? "no-store" : undefined,
      headers: {
        "Content-Type": "application/json",
        ...(imageChannelLeaseId ? { "X-Image-Channel-Lease": imageChannelLeaseId } : {})
      },
      signal: controller.signal,
      body: options.body === undefined ? undefined : JSON.stringify(options.body)
    });
    const payload = await readApiPayload<T>(response);
    controller.signal.throwIfAborted();
    if (!response.ok || !payload.data) {
      if (response.status === 401 && payload.error?.code === "UNAUTHORIZED" && !isAuthEndpoint(path)) {
        notifySessionExpired();
      }
      throw new ApiRequestError(payload.error?.code, payload.error?.message, response.status, payload.error?.details);
    }
    return payload.data;
  } catch (error) {
    // 导航、筛选切换等主动取消应保留 AbortError，不能显示成网络超时。
    if (options.signal?.aborted) throw options.signal.reason;
    if (isAbortError(error)) {
      throw new Error("请求超时，请检查网络后重试。");
    }
    if (error instanceof TypeError) {
      throw new Error("网络连接失败，请检查网络后重试。");
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
    options.signal?.removeEventListener("abort", cancel);
  }
}

export async function closeImageChannelLease(reason: string, expectedLeaseId?: string): Promise<void> {
  const leaseId = clearImageChannelSession(reason, expectedLeaseId);
  if (!leaseId) return;
  try {
    await fetch(`${resolveApiBaseUrl()}/api/admin/generation/channel/close`, {
      method: "POST",
      credentials: "include",
      keepalive: true,
      signal: AbortSignal.timeout(5_000),
      headers: { "Content-Type": "application/json", "X-Image-Channel-Lease": leaseId },
      body: JSON.stringify({ leaseId })
    });
  } catch {
    // 关闭通知无法送达时，服务端通过短租约过期清理凭据。
  }
}

export function resolveApiBaseUrl(): string {
  const configured = normalizeApiBaseUrl(process.env.NEXT_PUBLIC_API_BASE_URL);
  if (typeof window === "undefined") {
    return configured ?? defaultApiBaseUrl;
  }
  if (!isLocalHostname(window.location.hostname)) {
    return configured ?? defaultApiBaseUrl;
  }
  if (!configured) {
    return `${window.location.protocol}//${window.location.hostname}:4100`;
  }
  try {
    const url = new URL(configured);
    if (!isLocalHostname(url.hostname)) {
      return configured;
    }
    return `${url.protocol}//${window.location.hostname}:${url.port || "4100"}`;
  } catch {
    return configured;
  }
}

function isAuthEndpoint(path: string): boolean {
  return path.startsWith("/api/auth/");
}

function notifySessionExpired(): void {
  if (typeof window === "undefined") {
    return;
  }
  window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT));
}

function normalizeApiBaseUrl(value: string | undefined): string | null {
  const normalized = value?.trim().replace(/\/$/, "");
  return normalized || null;
}

function isLocalHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

async function readApiPayload<T>(
  response: Response
): Promise<{ data?: T; error?: { code?: string; message: string; details?: unknown } }> {
  const text = await response.text();
  if (!text) {
    return response.ok ? {} : { error: { message: response.statusText || "Request failed" } };
  }
  try {
    return JSON.parse(text) as { data?: T; error?: { code?: string; message: string; details?: unknown } };
  } catch {
    return { error: { message: response.ok ? "Invalid JSON response" : response.statusText || "Request failed" } };
  }
}

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}
