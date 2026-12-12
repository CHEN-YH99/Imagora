export const IMAGE_CHANNEL_SESSION_CLEARED_EVENT = "imagora:image-channel-cleared";
export const IMAGE_CHANNEL_CATALOG_CHANGED_EVENT = "imagora:image-channel-catalog-changed";
export const IMAGE_CHANNEL_CATALOG_REVISION_KEY = "imagora.image-channel-catalog-revision";
export const IMAGE_CHANNEL_LEASE_TTL_MS = 120_000;

export function notifyImageChannelCatalogChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(IMAGE_CHANNEL_CATALOG_CHANGED_EVENT));
  try {
    window.localStorage.setItem(IMAGE_CHANNEL_CATALOG_REVISION_KEY, `${Date.now()}:${Math.random()}`);
  } catch {
    // 同文档事件仍可刷新；禁用本地存储时不影响保存线路。
  }
}

type ImageChannelSession = {
  leaseId: string;
  confirmedAt: number | null;
};

// 仅当前文档内存持有；刷新、新标签页和浏览器重启都不能恢复。
let currentSession: ImageChannelSession | null = null;

export function getImageChannelSession(): Readonly<ImageChannelSession> | null {
  return currentSession;
}

export function beginImageChannelSession(): string {
  const leaseId = crypto.randomUUID();
  currentSession = { leaseId, confirmedAt: null };
  return leaseId;
}

export function confirmImageChannelSession(leaseId: string): boolean {
  if (currentSession?.leaseId !== leaseId) return false;
  currentSession = { leaseId, confirmedAt: Date.now() };
  return true;
}

export function clearImageChannelSession(reason: string, expectedLeaseId?: string): string | null {
  if (expectedLeaseId && currentSession?.leaseId !== expectedLeaseId) return null;
  const leaseId = currentSession?.leaseId ?? null;
  currentSession = null;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(IMAGE_CHANNEL_SESSION_CLEARED_EVENT, { detail: { reason } }));
  }
  return leaseId;
}
