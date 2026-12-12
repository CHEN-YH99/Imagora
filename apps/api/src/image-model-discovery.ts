import { ImageModelDiscovery, setManagedImageChannels, withManagedImageChannelScope } from "@imagora/ai-providers";
import { createImageChannelConfigStore } from "@imagora/database";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolve, dirname } from "node:path";
import type { FastifyRequest } from "fastify";
import { z } from "zod";

export const IMAGE_CHANNEL_LEASE_TTL_MS = 120_000;
export const imageChannelLeaseSchema = z.object({ leaseId: z.string().uuid() }).strict();

export function imageChannelLeaseOwner(userId: string, leaseId: string): string {
  return createHash("sha256")
    .update(JSON.stringify([userId, leaseId]))
    .digest("hex");
}

export function temporaryImageChannelName(owner: string): string {
  return "admin-custom-" + owner.slice(0, 32);
}

export function withRequestImageChannels<T>(request: FastifyRequest, userId: string | undefined, action: () => T): T {
  const leaseId = z.string().uuid().safeParse(request.headers["x-image-channel-lease"]);
  const names =
    userId && leaseId.success ? [temporaryImageChannelName(imageChannelLeaseOwner(userId, leaseId.data))] : [];
  return withManagedImageChannelScope(names, action);
}

const workspaceRoot = fileURLToPath(new URL("../../../", import.meta.url));
// 与 JsonStore 一致：相对路径以工作区根目录为准，不能随 API 的启动目录变化。
const storePath = resolve(workspaceRoot, process.env.IMAGORA_STORE_PATH ?? "data/imagora-store.json");
export const imageModelDiscovery = new ImageModelDiscovery({
  cachePath: process.env.IMAGE_MODEL_CATALOG_CACHE_PATH
    ? resolve(workspaceRoot, process.env.IMAGE_MODEL_CATALOG_CACHE_PATH)
    : resolve(dirname(storePath), "image-model-catalog.json")
});

export const imageChannelConfigStore = createImageChannelConfigStore();
let discoveredChannelFingerprint = "";
let refreshPending: Promise<Awaited<ReturnType<typeof imageChannelConfigStore.read>>> | undefined;

export async function refreshManagedImageChannels(options: { syncDiscovery?: boolean } = {}) {
  // 同步目录与清理不得在某个标签页的请求作用域里执行，否则会影响其他标签页。
  const channels = await loadManagedImageChannels();
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(channels.map(({ leaseId: _leaseId, expiresAt: _expiresAt, ...channel }) => channel)))
    .digest("hex");
  if (fingerprint !== discoveredChannelFingerprint && options.syncDiscovery !== false) {
    await imageModelDiscovery.refresh();
    discoveredChannelFingerprint = fingerprint;
  }
  return channels;
}

async function loadManagedImageChannels() {
  // 关闭/过期清理只等待存储读取，不等待上游模型探测完成。
  while (refreshPending) await refreshPending;
  const pending = imageChannelConfigStore.read();
  refreshPending = pending;
  try {
    const channels = await pending;
    setManagedImageChannels(channels);
    return channels;
  } catch (error) {
    // 存储或解密异常时清空进程内凭据，避免继续使用上次成功加载的 Key。
    discoveredChannelFingerprint = "";
    setManagedImageChannels([]);
    throw error;
  } finally {
    if (refreshPending === pending) refreshPending = undefined;
  }
}
