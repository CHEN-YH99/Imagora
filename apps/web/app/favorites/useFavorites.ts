"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch, type GeneratedImage, type ImageProject, type PageInfo } from "../../lib/api";

const favoritesPageSize = 50;

export function useFavorites(project: string, search: string, sort: string) {
  const [images, setImages] = useState<GeneratedImage[]>([]);
  const [projects, setProjects] = useState<ImageProject[]>([]);
  const [pageInfo, setPageInfo] = useState<PageInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [projectError, setProjectError] = useState("");
  const [revision, setRevision] = useState(0);
  const request = useRef<AbortController | null>(null);
  const current = useRef({ images, pageInfo });
  current.current = { images, pageInfo };
  const query = new URLSearchParams();
  if (project === "ungrouped") query.set("ungrouped", "true");
  else if (project) query.set("projectId", project);
  if (search) query.set("search", search);
  query.set("sort", sort);
  const filter = query.toString();
  const filterRef = useRef(filter);
  filterRef.current = filter;

  const load = useCallback(
    async (append = false) => {
      if (append && (request.current || !current.current.pageInfo?.hasMore)) return;
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      setError("");
      setLoading(!append);
      setLoadingMore(append);
      if (!append) {
        setImages([]);
        setPageInfo(null);
      }
      try {
        const offset = append ? current.current.images.length : 0;
        const result = await apiFetch<{ images: GeneratedImage[]; pageInfo: PageInfo }>(
          `/api/images?favorite=true&limit=${favoritesPageSize}&offset=${offset}&${filter}`,
          { signal: controller.signal }
        );
        if (controller.signal.aborted || filterRef.current !== filter) return;
        setImages((previous) =>
          append
            ? [...previous, ...result.images.filter((image) => !previous.some((item) => item.id === image.id))]
            : result.images
        );
        setPageInfo(result.pageInfo);
      } catch (cause) {
        if (!controller.signal.aborted && filterRef.current === filter)
          setError(cause instanceof Error ? cause.message : "收藏加载失败，请稍后重试。");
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
    void load();
    return () => request.current?.abort();
  }, [load, revision]);

  useEffect(() => {
    const controller = new AbortController();
    setProjectError("");
    apiFetch<{ projects: ImageProject[] }>("/api/image-projects", { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setProjects(result.projects);
      })
      .catch(() => {
        if (!controller.signal.aborted) setProjectError("项目暂时无法加载");
      });
    return () => controller.abort();
  }, [revision]);

  function updateImage(image: GeneratedImage) {
    request.current?.abort();
    request.current = null;
    setLoadingMore(false);
    const stays = !project || (project === "ungrouped" ? !image.projectId : image.projectId === project);
    if (stays) setImages((previous) => previous.map((item) => (item.id === image.id ? image : item)));
    else removeImage(image.id);
  }

  function removeImage(id: string) {
    request.current?.abort();
    request.current = null;
    setLoadingMore(false);
    const length = current.current.images.filter((image) => image.id !== id).length;
    setImages((previous) => previous.filter((image) => image.id !== id));
    setPageInfo((previous) =>
      previous
        ? {
            ...previous,
            total: Math.max(0, previous.total - 1),
            hasMore: length < Math.max(0, previous.total - 1)
          }
        : previous
    );
  }

  return {
    images,
    projects,
    pageInfo,
    loading,
    loadingMore,
    error,
    projectError,
    reload: () => setRevision((value) => value + 1),
    loadMore: () => load(true),
    updateImage,
    removeImage
  };
}
