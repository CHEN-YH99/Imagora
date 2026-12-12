"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch, type ImageModelCatalog } from "../../../lib/api";
import {
  getImageChannelSession,
  IMAGE_CHANNEL_CATALOG_CHANGED_EVENT,
  IMAGE_CHANNEL_CATALOG_REVISION_KEY,
  IMAGE_CHANNEL_SESSION_CLEARED_EVENT
} from "../../../lib/imageChannelSession";

const pending = new Map<string, Promise<ImageModelCatalog>>();
const preferenceKey = "imagora.image-model";
const channelPreferenceKey = "imagora.image-channel";
function stored(key: string): string {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}
function fetchCatalog(channel: string, force = false): Promise<ImageModelCatalog> {
  const requestKey = (getImageChannelSession()?.leaseId ?? "") + ":" + channel;
  const current = pending.get(requestKey);
  if (current && !force) return current;
  let request: Promise<ImageModelCatalog>;
  request = apiFetch<ImageModelCatalog>(
    "/api/generation/models" + (channel ? "?channel=" + encodeURIComponent(channel) : "")
  ).then(
    (catalog) => {
      if (pending.get(requestKey) === request) pending.delete(requestKey);
      return catalog;
    },
    (error: unknown) => {
      if (pending.get(requestKey) === request) pending.delete(requestKey);
      throw error;
    }
  );
  // 配置变更后的请求不能复用变更前仍在进行的旧目录请求。
  pending.set(requestKey, request);
  return request;
}

export function useImageModelCatalog(initialChannel?: string | null) {
  const [requestedChannel, setRequestedChannel] = useState(initialChannel ?? "");
  const [state, setState] = useState<{
    requestKey: string;
    catalog: ImageModelCatalog;
    loading: boolean;
    error: string | null;
  }>({ requestKey: initialChannel ?? "", catalog: { models: [], defaultModel: null }, loading: true, error: null });
  const [preferredModel, setPreferredModel] = useState("");
  const [refreshVersion, setRefreshVersion] = useState(0);
  const refresh = useCallback(() => {
    setState((previous) => ({ ...previous, loading: true, error: null }));
    setRefreshVersion((value) => value + 1);
  }, []);
  const selectedChannel = requestedChannel || state.catalog.channel || "";

  const selectionRef = useRef(selectedChannel);
  selectionRef.current = selectedChannel;

  const selectChannel = useCallback((channel: string) => {
    if (channel === selectionRef.current) return;
    selectionRef.current = channel;
    setRequestedChannel(channel);
    setPreferredModel("");
    setState((previous) => ({
      requestKey: channel,
      catalog: { ...previous.catalog, models: [], defaultModel: null, channel },
      loading: true,
      error: null
    }));
    if (channel.startsWith("admin-custom-")) return;
    try {
      localStorage.setItem(channelPreferenceKey, channel);
    } catch {
      /* 本次选择仍有效。 */
    }
  }, []);

  const rememberModel = useCallback(
    (model: string) => {
      setPreferredModel(model);
      if (selectedChannel.startsWith("admin-custom-")) return;
      try {
        localStorage.setItem(preferenceKey + ":" + selectedChannel, model);
        localStorage.setItem(preferenceKey, model);
      } catch {
        /* 隐私模式仍允许本次选择。 */
      }
    },
    [selectedChannel]
  );

  useEffect(() => {
    const storedChannel = stored(channelPreferenceKey);
    const channel = initialChannel || (storedChannel.startsWith("admin-custom-") ? "" : storedChannel);
    if (channel) selectChannel(channel);
  }, [initialChannel, selectChannel]);

  useEffect(() => {
    let canceled = false;
    let requestSequence = 0;
    const applyCatalog = (channel: string, catalog: ImageModelCatalog) => {
      const saved =
        stored(preferenceKey + ":" + (catalog.channel ?? "")) ||
        (catalog.channel === catalog.defaultChannel ? stored(preferenceKey) : "");
      setPreferredModel(catalog.models.some((model) => model.id === saved) ? saved : "");
      setState({ requestKey: channel, catalog, loading: false, error: catalog.error ?? null });
    };
    const showLoadError = (channel: string, message: string) => {
      setState((previous) => {
        const sameChannel = previous.requestKey === channel;
        return {
          requestKey: channel,
          catalog: sameChannel
            ? previous.catalog
            : { ...previous.catalog, channel, models: [], defaultModel: null },
          loading: false,
          error:
            sameChannel && previous.catalog.models.length && message === "该线路模型列表加载失败，请重试。"
              ? "该线路模型目录暂时无法更新，正在使用上次结果。"
              : message
        };
      });
    };
    const refreshAvailableChannels = async () => {
      const sequence = ++requestSequence;
      const channel = requestedChannel;
      setState((previous) => ({
        requestKey: channel,
        catalog: { ...previous.catalog, channel, models: [], defaultModel: null },
        loading: true,
        error: null
      }));
      try {
        const defaultCatalog = await fetchCatalog("", true);
        if (canceled || sequence !== requestSequence) return;
        if (channel && defaultCatalog.channels && !defaultCatalog.channels.some((item) => item.id === channel)) {
          selectionRef.current = "";
          setRequestedChannel("");
          setPreferredModel("");
          try {
            localStorage.removeItem(channelPreferenceKey);
          } catch {
            /* 清理失败不影响本次回退。 */
          }
          setState({ requestKey: "", catalog: defaultCatalog, loading: false, error: defaultCatalog.error ?? null });
          return;
        }
        const catalog = channel ? await fetchCatalog(channel, true) : defaultCatalog;
        if (canceled || sequence !== requestSequence) return;
        applyCatalog(channel, catalog);
      } catch {
        if (canceled || sequence !== requestSequence) return;
        showLoadError(channel, "线路列表刷新失败，请重试。");
      }
    };
    const recoverMissingChannel = async () => {
      const sequence = ++requestSequence;
      const channel = requestedChannel;
      try {
        const defaultCatalog = await fetchCatalog("", true);
        if (canceled || sequence !== requestSequence) return;
        if (channel && defaultCatalog.channels && !defaultCatalog.channels.some((item) => item.id === channel)) {
          selectionRef.current = "";
          setRequestedChannel("");
          setPreferredModel("");
          try {
            localStorage.removeItem(channelPreferenceKey);
          } catch {
            /* 清理失败不影响本次回退。 */
          }
          setState({ requestKey: "", catalog: defaultCatalog, loading: false, error: defaultCatalog.error ?? null });
          return;
        }
        showLoadError(channel, "该线路模型列表加载失败，请重试。");
      } catch {
        if (!canceled && sequence === requestSequence) {
          showLoadError(channel, "该线路模型列表加载失败，请重试。");
        }
      }
    };
    const update = (force = false) => {
      const sequence = ++requestSequence;
      void fetchCatalog(requestedChannel, force)
        .then((catalog) => {
          if (canceled || sequence !== requestSequence) return;
          applyCatalog(requestedChannel, catalog);
        })
        .catch(() => {
          if (canceled || sequence !== requestSequence) return;
          if (requestedChannel) void recoverMissingChannel();
          else showLoadError(requestedChannel, "该线路模型列表加载失败，请重试。");
        });
    };
    const onFocus = () => {
      if (document.visibilityState === "visible") update();
    };
    const onTemporaryChannelCleared = () => {
      void refreshAvailableChannels();
    };
    const onCatalogChanged = () => void refreshAvailableChannels();
    const onStorage = (event: StorageEvent) => {
      if (event.key === IMAGE_CHANNEL_CATALOG_REVISION_KEY) void refreshAvailableChannels();
    };
    update(refreshVersion > 0);
    window.addEventListener("focus", onFocus);
    window.addEventListener(IMAGE_CHANNEL_SESSION_CLEARED_EVENT, onTemporaryChannelCleared);
    window.addEventListener(IMAGE_CHANNEL_CATALOG_CHANGED_EVENT, onCatalogChanged);
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", onFocus);
    const timer = window.setInterval(onFocus, 60_000);
    return () => {
      canceled = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener(IMAGE_CHANNEL_SESSION_CLEARED_EVENT, onTemporaryChannelCleared);
      window.removeEventListener(IMAGE_CHANNEL_CATALOG_CHANGED_EVENT, onCatalogChanged);
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [refreshVersion, requestedChannel]);

  // 切换后、旧请求完成前也不能显示或提交上一条 API 的型号。
  const current =
    state.requestKey === requestedChannel
      ? state
      : {
          ...state,
          loading: true,
          error: null,
          catalog: { ...state.catalog, models: [], defaultModel: null, channel: requestedChannel }
        };
  return { ...current, selectedChannel, selectChannel, preferredModel, rememberModel, refresh };
}
