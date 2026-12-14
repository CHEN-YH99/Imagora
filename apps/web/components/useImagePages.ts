"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch, appendImages, imageListFilters, type GeneratedImage, type PageInfo } from "../lib/api";

const pageSize = 50;
type ImagePage = { images: GeneratedImage[]; pageInfo: PageInfo };

export function useImagePages(project: string | null, search: string, sort: string, favorite: boolean) {
  const filter = imageListFilters(project, search, sort, favorite);
  const [page, setPage] = useState<ImagePage | null>(null);
  const pageInfo = page?.pageInfo;
  const images = page?.images ?? [];
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const request = useRef<AbortController | null>(null);
  const nextOffset = useRef(0);

  const load = useCallback(
    async (append: boolean) => {
      if (append && request.current) return;
      const controller = new AbortController();
      request.current = controller;
      setError("");
      setLoadingMore(append);
      if (!append) {
        setLoading(true);
        setPage(null);
      }
      try {
        const offset = append ? nextOffset.current : 0;
        const result = await apiFetch<ImagePage>(`/api/images?${filter}&limit=${pageSize}&offset=${offset}`, {
          signal: controller.signal
        });
        if (controller.signal.aborted) return;
        // 使用服务端实际返回的行数推进游标，轮询补入或跨页重复的图片不改变它。
        nextOffset.current = result.pageInfo.offset + result.images.length;
        if (result.pageInfo.hasMore && !result.images.length) throw new Error("未收到下一页图片，请重试。");
        setPage((previous) =>
          append && previous ? { ...result, images: appendImages(previous.images, result.images) } : result
        );
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "图片加载失败，请重试。");
      } finally {
        if (request.current === controller) {
          request.current = null;
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [filter]
  );

  useEffect(() => {
    let disposed = false;
    queueMicrotask(() => {
      if (!disposed) void load(false);
    });
    return () => {
      disposed = true;
      request.current?.abort();
      request.current = null;
    };
  }, [load, revision]);

  function removeImage(id: string) {
    if (!images.some((image) => image.id === id)) return;
    request.current?.abort();
    request.current = null;
    setLoadingMore(false);
    nextOffset.current = Math.max(0, nextOffset.current - 1);
    setPage(
      (previous) =>
        previous && {
          images: previous.images.filter((image) => image.id !== id),
          pageInfo: { ...previous.pageInfo, total: Math.max(0, previous.pageInfo.total - 1) }
        }
    );
  }

  function updateImage(image: GeneratedImage) {
    if ((favorite && image.favorite === false) || !matchesProject(image, project)) {
      removeImage(image.id);
      return;
    }
    setPage(
      (previous) =>
        previous && {
          ...previous,
          images: previous.images.map((item) => (item.id === image.id ? image : item))
        }
    );
  }

  function mergeNewImages(incoming: GeneratedImage[]) {
    if (!incoming.length || favorite) return;
    setPage((previous) => {
      if (!previous) return previous;
      // 最早优先时，新图属于末页，交给后续翻页读取，避免插入中间页。
      if (sort === "oldest" && previous.pageInfo.hasMore) return previous;
      const merged = appendImages(previous.images, incoming);
      if (merged === previous.images) return previous;
      const direction = sort === "oldest" ? 1 : -1;
      merged.sort((a, b) => direction * (a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)));
      return {
        images: merged,
        pageInfo: { ...previous.pageInfo, total: previous.pageInfo.total + merged.length - previous.images.length }
      };
    });
  }

  return {
    images,
    mergeNewImages,
    pageInfo,
    loading,
    loadingMore,
    error,
    updateImage,
    removeImage,
    reload: () => setRevision((value) => value + 1),
    loadMore: () => {
      if (!loading && pageInfo?.hasMore) void load(true);
    }
  };
}

export function matchesProject(image: GeneratedImage, project: string | null) {
  return !project || (project === "ungrouped" ? !image.projectId : image.projectId === project);
}
