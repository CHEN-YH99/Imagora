export const IMAGE_CHANNEL_URL_HISTORY_KEY = "imagora:image-channel-url-history";

export function normalizeImageChannelHistoryUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 400) return null;
  try {
    const url = new URL(value.trim());
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) return null;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function normalizeImageChannelUrlHistory(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return [
    ...new Set(values.map(normalizeImageChannelHistoryUrl).filter((value): value is string => value !== null))
  ].slice(0, 10);
}

export function readImageChannelUrlHistory(): string[] {
  if (typeof window === "undefined") return [];
  try {
    return normalizeImageChannelUrlHistory(
      JSON.parse(window.localStorage.getItem(IMAGE_CHANNEL_URL_HISTORY_KEY) ?? "[]")
    );
  } catch {
    return [];
  }
}

export function rememberImageChannelUrl(value: string): string[] {
  const history = normalizeImageChannelUrlHistory([value, ...readImageChannelUrlHistory()]);
  try {
    window.localStorage.setItem(IMAGE_CHANNEL_URL_HISTORY_KEY, JSON.stringify(history));
  } catch {
    // 浏览器禁用本地存储时仍允许临时使用线路。
  }
  return history;
}
