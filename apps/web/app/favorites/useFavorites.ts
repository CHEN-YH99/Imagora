"use client";

import { useEffect, useState } from "react";
import { useImagePages } from "../../components/useImagePages";
import { apiFetch, type ImageProject } from "../../lib/api";

export function useFavorites(project: string, search: string, sort: string) {
  const gallery = useImagePages(project, search, sort, true);
  const [projects, setProjects] = useState<ImageProject[]>([]);
  const [projectError, setProjectError] = useState("");
  const [revision, setRevision] = useState(0);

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

  return {
    ...gallery,
    projects,
    projectError,
    retryProjects: () => setRevision((value) => value + 1)
  };
}
