import { apiFetch, apiBaseUrl } from "./client";
import type { GeneratedImage, ReferenceImage } from "./types";

export async function uploadReferenceImage(file: File): Promise<ReferenceImage> {
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type))
    throw new Error("参考图仅支持 JPG、PNG、WebP 格式。");
  if (!file.size || file.size > 5 * 1024 * 1024) throw new Error("参考图大小需在 5 MB 以内，且不能为空。");
  const contentBase64 = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(new Error("读取图片失败，请重新选择。"));
    reader.onabort = () => reject(new Error("读取图片已取消。"));
    reader.readAsDataURL(file);
  });
  return (
    await apiFetch<{ referenceImage: ReferenceImage }>("/api/uploads/reference-images", {
      method: "POST",
      body: { fileName: file.name, mimeType: file.type, contentBase64 }
    })
  ).referenceImage;
}

export async function getReferenceImage(id: string): Promise<ReferenceImage> {
  return (await apiFetch<{ referenceImage: ReferenceImage }>(`/api/uploads/reference-images/${encodeURIComponent(id)}`))
    .referenceImage;
}

export async function createImageReference(id: string): Promise<ReferenceImage> {
  return (
    await apiFetch<{ referenceImage: ReferenceImage }>(`/api/images/${encodeURIComponent(id)}/reference`, {
      method: "POST",
      body: {}
    })
  ).referenceImage;
}

export function imageListFilters(project: string | null, search: string, sort: string, favorite = false) {
  const query = new URLSearchParams();
  if (project === "ungrouped") query.set("ungrouped", "true");
  else if (project) query.set("projectId", project);
  if (search) query.set("search", search);
  if (favorite) query.set("favorite", "true");
  query.set("sort", sort);
  return query.toString();
}

export function appendImages(current: GeneratedImage[], next: GeneratedImage[]) {
  const ids = new Set(current.map((image) => image.id));
  const additions = next.filter(({ id }) => {
    if (ids.has(id)) return false;
    ids.add(id);
    return true;
  });
  return additions.length ? [...current, ...additions] : current;
}

export function resolveImageSrc(...candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    const normalized = candidate?.trim();
    if (normalized) {
      if (normalized.startsWith("/api/files/")) {
        return `${apiBaseUrl}${normalized}`;
      }
      return normalized;
    }
  }
  return null;
}

export async function downloadGeneratedImage(imageId: string): Promise<string> {
  const result = await apiFetch<{ url: string; fileName: string }>(`/api/images/${imageId}/download-url`, {
    method: "POST",
    body: {}
  });
  const downloadSrc = resolveImageSrc(result.url);
  if (!downloadSrc) {
    throw new Error("下载链接无效，请稍后重试。");
  }
  const response = await fetch(downloadSrc);
  if (!response.ok) {
    throw new Error("下载失败，请稍后重试。");
  }
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = result.fileName;
    anchor.rel = "noreferrer";
    anchor.click();
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
  return result.fileName;
}
