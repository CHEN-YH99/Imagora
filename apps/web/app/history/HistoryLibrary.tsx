"use client";

import Link from "next/link";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { Archive, ArrowUpRight, ChevronDown, Copy, Download, FolderPlus, Heart, RefreshCw, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { ConfirmDialog, EmptyState, InlineNotice, Panel, StatusPill } from "../../components/AppFrame";
import { ImageSearch } from "../../components/ImageSearch";
import { ImageMasonryGrid } from "../../components/ImageMasonryGrid";
import { useImagePages, matchesProject } from "../../components/useImagePages";
import { InfiniteScrollTrigger } from "../../components/InfiniteScrollTrigger";
import { ImageActionSheet, DeleteImageDialog } from "../../components/ImageActionSheet";
import { GeneratedImageLightbox, GeneratedImagePreviewButton } from "../../components/GeneratedImagePreview";
import {
  apiFetch,
  downloadGeneratedImage,
  formatCredits,
  formatQualityLabel,
  formatStyleLabel,
  resolveSelectableImageModel,
  type GeneratedImage,
  type ImageProject,
  type PageInfo,
  type Task
} from "../../lib/api";
import { buildGeneratePath, saveGenerationDraft } from "../../lib/generateDrafts";

type TaskDetail = {
  task: Task;
  images: GeneratedImage[];
};

const historyTaskPollIntervalMs = 2_000;
const historyPageSize = 50;

export default function HistoryLibrary() {
  const router = useRouter();
  const [tasks, setTasks] = useState<Task[]>([]);
  const [taskPageInfo, setTaskPageInfo] = useState<PageInfo | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [message, setMessage] = useState("");
  const [view, setView] = useState<"images" | "tasks">("images");
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [actionId, setActionId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const viewButton = useRef<HTMLButtonElement>(null);
  const [pendingDeleteImage, setPendingDeleteImage] = useState<GeneratedImage | null>(null);
  const [projects, setProjects] = useState<ImageProject[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [newProjectName, setNewProjectName] = useState("");
  const [creatingProject, setCreatingProject] = useState(false);
  const [pendingArchiveProject, setPendingArchiveProject] = useState<ImageProject | null>(null);
  const [archivingProject, setArchivingProject] = useState(false);
  const [loadingMoreTasks, setLoadingMoreTasks] = useState(false);
  const [taskPageError, setTaskPageError] = useState("");
  const [onlyFavorites, setOnlyFavorites] = useState(false);
  const [imageSearch, setImageSearch] = useState("");
  const [imageSort, setImageSort] = useState<"newest" | "oldest">("newest");

  const gallery = useImagePages(selectedProjectId, imageSearch, imageSort, onlyFavorites);
  const { images, pageInfo: imagePageInfo } = gallery;
  const [historyRevision, setHistoryRevision] = useState(0);
  const readSequence = useRef(0);
  const reads = useRef(new Map<string, { sequence: number; controller: AbortController }>());
  const historyLoading = useRef(false);
  const currentProjectId = useRef<string | null>(selectedProjectId);
  const currentTaskId = useRef<string | null>(selectedTaskId);

  function cancelRead(scope: string) {
    reads.current.get(scope)?.controller.abort();
    reads.current.delete(scope);
  }

  function cancelReads() {
    for (const entry of reads.current.values()) entry.controller.abort();
    reads.current.clear();
  }

  function beginRead(scope: string) {
    cancelRead(scope);
    const controller = new AbortController();
    const sequence = ++readSequence.current;
    reads.current.set(scope, { sequence, controller });
    const isCurrent = () => !controller.signal.aborted && reads.current.get(scope)?.sequence === sequence;
    return {
      signal: controller.signal,
      isCurrent,
      finish: () => {
        if (isCurrent()) reads.current.delete(scope);
      }
    };
  }

  function selectProject(projectId: string | null) {
    if (currentProjectId.current === projectId) return;
    currentProjectId.current = projectId;
    setSelectedProjectId(projectId);
  }

  function selectTask(taskId: string | null) {
    if (currentTaskId.current === taskId) return;
    currentTaskId.current = taskId;
    cancelRead("detail");
    setDetail(null);
    setSelectedTaskId(taskId);
  }

  useEffect(() => {
    // 等挂载稳定后再请求，避免同一轮卸载又挂载时重复加载首页。
    let disposed = false;
    queueMicrotask(() => {
      if (!disposed) void loadHistory();
    });
    return () => {
      disposed = true;
      cancelReads();
    };
  }, []);

  useEffect(() => {
    if (view !== "tasks" || !selectedTaskId || historyLoading.current) return;
    void loadTaskDetail(selectedTaskId);
    return () => cancelRead("detail");
  }, [view, selectedTaskId, historyRevision]);

  const selectedTask = useMemo(
    () =>
      tasks.find((task) => task.id === selectedTaskId) ??
      (detail?.task.id === selectedTaskId ? detail.task : null) ??
      tasks[0] ??
      null,
    [detail?.task, selectedTaskId, tasks]
  );
  const selectedTaskImages = useMemo(() => {
    if (view !== "tasks") return [];
    const byId = new Map(images.map((image) => [image.id, image]));
    // 任务接口不包含收藏标记，优先使用资产列表中已更新的同一张图。
    const taskImages =
      detail && detail.task.id === selectedTask?.id
        ? detail.images.map((image) => byId.get(image.id) ?? image)
        : images.filter((image) => image.taskId === selectedTask?.id);
    return taskImages.filter((image) => matchesProject(image, selectedProjectId));
  }, [detail, images, selectedTask?.id, selectedProjectId, view]);
  const galleryImages = view === "images" ? images : selectedTaskImages;
  const selectedPreviewImage = previewId ? (galleryImages.find((image) => image.id === previewId) ?? null) : null;
  const actionImage = actionId && galleryImages.find((image) => image.id === actionId);

  function openPreview(image: GeneratedImage) {
    setMessage("");
    setPreviewId(image.id);
  }

  function openActions(image: GeneratedImage) {
    setMessage("");
    setActionId(image.id);
  }

  const activeTaskIds = useMemo(
    () => tasks.filter((task) => isActiveTaskStatus(task.status)).map((task) => task.id),
    [tasks]
  );
  const activeTaskIdsKey = activeTaskIds.join("|");
  const hasFilters = !!(imageSearch || selectedProjectId || onlyFavorites);
  const scopeName =
    selectedProjectId === "ungrouped"
      ? "未分组"
      : (projects.find((item) => item.id === selectedProjectId)?.name ?? "全部资产");
  const imageCount = Math.max(images.length, imagePageInfo?.total ?? images.length);

  const mergePolledImages = useEffectEvent((incoming: GeneratedImage[], updatedTasks: Task[]) => {
    // 轮询不带收藏标记，仅补入符合当前项目和关键词的新图。
    if (!incoming.length || onlyFavorites) return;
    const keyword = imageSearch.toLowerCase();
    const prompts = new Map(updatedTasks.map((task) => [task.id, task.prompt]));
    gallery.mergeNewImages(
      incoming.filter(
        (image) =>
          !image.deletedAt &&
          image.visibility !== "HIDDEN" &&
          matchesProject(image, selectedProjectId) &&
          (!keyword ||
            image.generationMetadata.prompt.toLowerCase().includes(keyword) ||
            prompts.get(image.taskId)?.toLowerCase().includes(keyword))
      )
    );
  });

  useEffect(() => {
    if (activeTaskIds.length === 0) return;
    let disposed = false;
    let running = false;
    let resumeRequested = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const refreshActiveTasks = async () => {
      if (disposed || running || document.hidden) return;
      if (historyLoading.current) {
        timer = setTimeout(() => void refreshActiveTasks(), historyTaskPollIntervalMs);
        return;
      }
      running = true;
      resumeRequested = false;
      const read = beginRead("poll");
      try {
        // 已加载多页时按 100 个 ID 分批，分批串行，整轮完成后才启动下次计时。
        for (let offset = 0; offset < activeTaskIds.length; offset += 100) {
          const ids = activeTaskIds.slice(offset, offset + 100);
          const result = await apiFetch<{ tasks: Task[]; images: GeneratedImage[] }>(
            `/api/generation/tasks/batch?ids=${ids.map(encodeURIComponent).join(",")}`,
            { signal: read.signal }
          );
          if (!read.isCurrent() || disposed) return;
          setTasks((items) => result.tasks.reduce(mergeTaskIntoList, items));
          const selected = result.tasks.find((task) => task.id === currentTaskId.current);
          if (selected) {
            updateDetail({ task: selected, images: result.images.filter((image) => image.taskId === selected.id) });
          }
          mergePolledImages(result.images, result.tasks);
        }
      } catch {
        // 单轮失败保留现有结果，下一轮自动恢复；主动取消不显示错误。
      } finally {
        read.finish();
        running = false;
        if (!disposed && !document.hidden) {
          timer = setTimeout(() => void refreshActiveTasks(), resumeRequested ? 0 : historyTaskPollIntervalMs);
        }
      }
    };
    const visibilityChanged = () => {
      clearTimeout(timer);
      if (document.hidden) {
        cancelRead("poll");
      } else if (running) {
        resumeRequested = true;
      } else {
        void refreshActiveTasks();
      }
    };
    document.addEventListener("visibilitychange", visibilityChanged);
    void refreshActiveTasks();
    return () => {
      disposed = true;
      clearTimeout(timer);
      cancelRead("poll");
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [activeTaskIdsKey, historyRevision]);

  async function loadHistory(options: { append?: boolean } = {}) {
    if (options.append) {
      if (historyLoading.current || reads.current.has("moreTasks") || !taskPageInfo?.hasMore) return;
      const read = beginRead("moreTasks");
      setTaskPageError("");
      setLoadingMoreTasks(true);
      try {
        const taskResult = await apiFetch<{ tasks: Task[]; pageInfo: PageInfo }>(
          `/api/generation/tasks?limit=${historyPageSize}&offset=${tasks.length}`,
          { signal: read.signal }
        );
        if (!read.isCurrent()) return;
        setTasks((current) => mergeTasks(current, taskResult.tasks));
        setTaskPageInfo(taskResult.pageInfo);
      } catch (error) {
        if (read.isCurrent())
          setTaskPageError(error instanceof Error ? error.message : "更多生成任务加载失败，请稍后重试。");
      } finally {
        if (read.isCurrent()) setLoadingMoreTasks(false);
        read.finish();
      }
      return;
    }
    cancelReads();
    historyLoading.current = true;
    setLoadingMoreTasks(false);
    setTaskPageError("");
    const read = beginRead("history");
    setMessage("");
    try {
      const [taskResult, projectResult] = await Promise.all([
        apiFetch<{ tasks: Task[]; pageInfo: PageInfo }>(`/api/generation/tasks?limit=${historyPageSize}&offset=0`, {
          signal: read.signal
        }),
        apiFetch<{ projects: ImageProject[] }>("/api/image-projects", { signal: read.signal })
      ]);
      if (!read.isCurrent()) return;
      const projectId = currentProjectId.current;
      if (
        projectId &&
        projectId !== "ungrouped" &&
        !projectResult.projects.some((project) => project.id === projectId)
      ) {
        selectProject(null);
      }
      setTasks(taskResult.tasks);
      setTaskPageInfo(taskResult.pageInfo);
      setProjects(projectResult.projects);
      selectTask(
        taskResult.tasks.some((task) => task.id === currentTaskId.current)
          ? currentTaskId.current
          : (taskResult.tasks[0]?.id ?? null)
      );
    } catch (error) {
      if (read.isCurrent()) {
        setMessage(error instanceof Error ? error.message : "生成历史加载失败，请稍后重试。");
      }
    } finally {
      if (read.isCurrent()) {
        historyLoading.current = false;
        setHistoryRevision((revision) => revision + 1);
      }
      read.finish();
    }
  }

  function refreshLibrary() {
    gallery.reload();
    void loadHistory();
  }

  function updateDetail(result: TaskDetail) {
    setDetail((previous) => {
      if (previous?.task.id === result.task.id && isOlderTask(result.task, previous.task)) return previous;
      return {
        task: result.task,
        images: result.images.map((image) => ({
          ...image,
          favorite: image.favorite ?? previous?.images.find((item) => item.id === image.id)?.favorite
        }))
      };
    });
  }

  async function loadTaskDetail(taskId: string): Promise<void> {
    const read = beginRead("detail");
    try {
      const result = await apiFetch<TaskDetail>(`/api/generation/tasks/${encodeURIComponent(taskId)}`, {
        signal: read.signal
      });
      if (!read.isCurrent() || currentTaskId.current !== taskId) return;
      updateDetail(result);
      setTasks((items) => mergeTaskIntoList(items, result.task));
    } catch (error) {
      if (read.isCurrent()) setMessage(error instanceof Error ? error.message : "任务详情加载失败，请稍后重试。");
    } finally {
      read.finish();
    }
  }

  async function copyPrompt(prompt: string) {
    try {
      await navigator.clipboard.writeText(prompt);
      setMessage("提示词已复制。");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "复制失败，请手动选择提示词后复制。");
    }
  }

  async function toggleFavorite(image: GeneratedImage) {
    if (busyId) return;
    setBusyId(image.id);
    try {
      const result = await apiFetch<{ imageId: string; favorite: boolean }>(`/api/images/${image.id}/favorite`, {
        method: image.favorite ? "DELETE" : "POST"
      });
      if (onlyFavorites && !result.favorite) removeFromGallery(image);
      else if (onlyFavorites && result.favorite) gallery.reload();
      else gallery.updateImage({ ...image, favorite: result.favorite });
      setDetail((value) =>
        value
          ? {
              ...value,
              images: value.images.map((item) => (item.id === image.id ? { ...item, favorite: result.favorite } : item))
            }
          : value
      );
      setMessage(result.favorite ? "图片已收藏。" : "图片已取消收藏。");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "收藏状态更新失败，请稍后重试。");
    } finally {
      setBusyId(null);
    }
  }

  async function downloadImage(image: GeneratedImage) {
    if (busyId) return;
    setBusyId(image.id);
    try {
      const fileName = await downloadGeneratedImage(image.id);
      setMessage(`已开始下载 ${fileName}`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "下载失败，请稍后重试。");
    } finally {
      setBusyId(null);
    }
  }

  function removeFromGallery(image: GeneratedImage) {
    gallery.removeImage(image.id);
    setPreviewId(null);
    setActionId(null);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body || document.activeElement?.matches(".chat-library-dialog")) {
        viewButton.current?.focus({ preventScroll: true });
      }
    });
  }

  function imageDeleted(image: GeneratedImage) {
    removeFromGallery(image);
    setDetail((value) => value && { ...value, images: value.images.filter((item) => item.id !== image.id) });
    setPendingDeleteImage(null);
    setMessage("图片已删除。");
    void loadProjectsQuietly();
  }

  async function createProject() {
    const name = newProjectName.trim();
    if (!name) {
      setMessage("请输入项目名称。");
      return;
    }
    setCreatingProject(true);
    try {
      const result = await apiFetch<{ project: ImageProject }>("/api/image-projects", {
        method: "POST",
        body: { name, description: "从历史资产工作台创建" }
      });
      setProjects((items) => [result.project, ...items]);
      selectProject(result.project.id);
      setNewProjectName("");
      setMessage("项目已创建。");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "项目创建失败，请稍后重试。");
    } finally {
      setCreatingProject(false);
    }
  }

  async function assignImageProject(image: GeneratedImage, projectId: string | null) {
    try {
      const result = await apiFetch<{ image: GeneratedImage }>(`/api/images/${image.id}/project`, {
        method: "POST",
        body: { projectId }
      });
      if (currentProjectId.current !== selectedProjectId) return;
      if (!matchesProject(result.image, selectedProjectId)) removeFromGallery(image);
      else gallery.updateImage(result.image);
      setDetail((value) =>
        value
          ? {
              ...value,
              images: value.images.map((item) => (item.id === image.id ? result.image : item))
            }
          : value
      );
      await loadProjectsQuietly();
      setMessage(projectId ? "图片已保存到项目。" : "图片已移出项目。");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "项目移动失败，请稍后重试。");
    }
  }

  async function loadProjectsQuietly() {
    const read = beginRead("projects");
    try {
      const result = await apiFetch<{ projects: ImageProject[] }>("/api/image-projects", { signal: read.signal });
      if (!read.isCurrent()) return;
      setProjects(result.projects);
    } catch {
      // 项目计数刷新失败不应覆盖刚完成的图片操作提示。
    } finally {
      read.finish();
    }
  }

  async function confirmArchiveProject() {
    if (!pendingArchiveProject) {
      return;
    }
    setArchivingProject(true);
    try {
      await apiFetch<{ projectId: string; archived: boolean }>(`/api/image-projects/${pendingArchiveProject.id}`, {
        method: "DELETE"
      });
      setProjects((items) => items.filter((project) => project.id !== pendingArchiveProject.id));
      if (currentProjectId.current === pendingArchiveProject.id) {
        selectProject(null);
      } else {
        gallery.reload();
        setDetail(null);
        setHistoryRevision((revision) => revision + 1);
      }
      setPendingArchiveProject(null);
      setMessage("项目已归档，图片已回到未分组状态。");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "项目归档失败，请稍后重试。");
    } finally {
      setArchivingProject(false);
    }
  }

  function regenerateTask(task: Task | GeneratedImage["generationMetadata"]) {
    try {
      saveGenerationDraft({
        prompt: task.prompt,
        negativePrompt: task.negativePrompt ?? undefined,
        style: task.style,
        aspectRatio: task.aspectRatio,
        quality: task.quality,
        quantity: task.quantity,
        model: resolveSelectableImageModel(task.modelName),
        channel: task.channel,
        mode: "reuse"
      });
      router.push(
        buildGeneratePath({
          style: task.style,
          aspectRatio: task.aspectRatio,
          quality: task.quality,
          quantity: task.quantity,
          model: resolveSelectableImageModel(task.modelName),
          channel: task.channel
        })
      );
    } catch {
      setMessage("保存生成参数失败，请手动复制提示词。");
    }
  }

  return (
    <div className="chat-library-body">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div role="group" aria-label="图片库视图" className="flex rounded-xl bg-black/30 p-1 text-sm text-white/65">
          {(["images", "tasks"] as const).map((mode) => (
            <button
              type="button"
              key={mode}
              ref={view === mode ? viewButton : undefined}
              aria-pressed={view === mode}
              className="focus-ring min-h-11 rounded-lg px-5 aria-pressed:bg-[#304239] aria-pressed:text-white"
              onClick={() => setView(mode)}
            >
              {mode === "images" ? "图片" : "任务"}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="focus-ring flex min-h-11 items-center gap-2 rounded-xl px-3 text-sm text-white/75 hover:bg-white/10"
          onClick={refreshLibrary}
        >
          <RefreshCw size={15} aria-hidden="true" />
          刷新
        </button>
      </div>
      {message && !selectedPreviewImage ? (
        <div className="mb-5">
          <InlineNotice tone={message.includes("失败") ? "danger" : "success"}>
            {message}{" "}
            {message.includes("失败") ? (
              <button className="underline underline-offset-4" onClick={() => void loadHistory()} type="button">
                重新加载历史
              </button>
            ) : null}
          </InlineNotice>
        </div>
      ) : null}
      <details className="group/projects mb-4 rounded-xl border border-white/10 bg-white/[0.025] px-3 sm:px-4">
        <summary className="focus-ring flex min-h-12 cursor-pointer list-none items-center gap-2 text-sm [&::-webkit-details-marker]:hidden">
          <h2 className="shrink-0 font-medium">项目工作台</h2>
          <span className="ml-auto truncate text-xs text-white/65">{scopeName}</span>
          <ChevronDown size={16} className="shrink-0 text-white/60 group-open/projects:rotate-180" aria-hidden="true" />
        </summary>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-3">
          <p className="text-sm text-white/60">按项目整理图片</p>
          <div className="flex w-full min-w-0 flex-col gap-2 sm:w-auto sm:min-w-72">
            <div className="flex gap-2">
              <input
                className="focus-ring min-w-0 flex-1 rounded-2xl border border-white/12 bg-black/28 px-3 py-2 text-sm text-white"
                value={newProjectName}
                onChange={(event) => setNewProjectName(event.target.value)}
                aria-label="新项目名称"
                placeholder="新项目名称"
              />
              <button
                className="focus-ring inline-flex items-center gap-2 rounded-full bg-mint px-3 py-2 text-sm font-semibold text-ink hover:bg-volt disabled:opacity-60"
                type="button"
                disabled={creatingProject || !newProjectName.trim()}
                onClick={() => void createProject()}
              >
                <FolderPlus className="size-4" aria-hidden="true" />
                创建
              </button>
            </div>
          </div>
        </div>
        <div className="my-3 flex flex-wrap gap-2">
          <button
            className={`focus-ring rounded-full border px-3 py-2 text-sm transition-colors duration-200 ${
              selectedProjectId === null
                ? "border-mint/70 bg-mint/10 text-white"
                : "border-white/12 text-white/68 hover:bg-white/10"
            }`}
            type="button"
            aria-pressed={selectedProjectId === null}
            onClick={() => selectProject(null)}
          >
            全部资产
          </button>
          <button
            type="button"
            aria-pressed={selectedProjectId === "ungrouped"}
            className="focus-ring min-h-11 rounded-full border border-white/12 px-3 text-sm text-white/70 aria-pressed:border-mint/70 aria-pressed:bg-mint/10 aria-pressed:text-white"
            onClick={() => selectProject("ungrouped")}
          >
            未分组
          </button>
          {projects.map((project) => (
            <span
              key={project.id}
              className="inline-flex max-w-full items-center gap-1 rounded-full border border-white/12"
            >
              <button
                className={`focus-ring min-h-11 truncate rounded-l-full px-3 py-2 text-sm transition-colors duration-200 ${
                  selectedProjectId === project.id ? "bg-mint/10 text-white" : "text-white/68 hover:bg-white/10"
                }`}
                type="button"
                aria-pressed={selectedProjectId === project.id}
                onClick={() => selectProject(project.id)}
              >
                {project.name} · {project.imageCount ?? 0}
              </button>
              <button
                className="focus-ring grid size-11 shrink-0 place-items-center rounded-r-full px-2 py-2 text-white/48 transition-colors hover:bg-white/10 hover:text-white"
                type="button"
                aria-label={`归档项目 ${project.name}`}
                title="归档项目"
                onClick={() => setPendingArchiveProject(project)}
              >
                <Archive className="size-3.5" aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      </details>
      {view === "images" ? (
        <>
          <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center">
            <ImageSearch value={imageSearch} onSearch={setImageSearch} />
            <div className="flex items-center gap-2">
              <button
                type="button"
                aria-pressed={onlyFavorites}
                className="focus-ring flex min-h-11 shrink-0 items-center gap-1.5 rounded-xl border border-white/12 px-3 text-sm text-white/75 aria-pressed:border-mint/50 aria-pressed:bg-mint/10 aria-pressed:text-mint"
                onClick={() => setOnlyFavorites((active) => !active)}
              >
                <Heart size={15} aria-hidden="true" fill={onlyFavorites ? "currentColor" : "none"} />
                只看收藏
              </button>
              <select
                className="focus-ring min-h-11 min-w-0 rounded-xl border border-white/12 bg-[#131815] px-2 text-sm text-white/75"
                aria-label="历史图片排序"
                value={imageSort}
                onChange={(event) => setImageSort(event.target.value === "oldest" ? "oldest" : "newest")}
              >
                <option value="newest">最近生成</option>
                <option value="oldest">最早生成</option>
              </select>
              <span role="status" className="ml-auto shrink-0 text-xs tabular-nums text-white/65">
                {imagePageInfo && (
                  <>
                    <span className="sr-only">已显示 {images.length} 张，共 </span>
                    {imageCount} 张
                  </>
                )}
              </span>
            </div>
          </div>
          {images.length ? (
            <ImageMasonryGrid
              label="历史"
              images={images}
              projects={projects}
              busyId={busyId}
              onPreview={openPreview}
              onMore={openActions}
              onFavorite={toggleFavorite}
              onDownload={downloadImage}
              renderTitle={(image) => (
                <Link
                  prefetch={false}
                  href={`/images/${image.id}`}
                  aria-label="详情"
                  title={image.generationMetadata.prompt}
                >
                  {image.generationMetadata.prompt || "未命名创作"}
                </Link>
              )}
            />
          ) : imagePageInfo && hasFilters ? (
            <EmptyState
              title="没有匹配的图片"
              description="试试其他关键词，或清除筛选查看全部图片。"
              actionLabel="清除筛选"
              onAction={() => {
                selectProject(null);
                setOnlyFavorites(false);
                setImageSearch("");
              }}
            />
          ) : imagePageInfo ? (
            <EmptyState
              title="暂无生成图片"
              description={activeTaskIds.length ? "图片正在生成，完成后会自动显示。" : "完成创作后，图片会显示在这里。"}
              actionLabel="去生成图片"
              actionHref="/chat"
            />
          ) : gallery.error ? (
            <InlineNotice tone="danger">
              {gallery.error}{" "}
              <button type="button" className="min-h-11 underline" onClick={gallery.reload}>
                重新加载图片
              </button>
            </InlineNotice>
          ) : (
            <p className="py-10 text-center text-sm text-white/70" role="status">
              正在加载图片…
            </p>
          )}
          <InfiniteScrollTrigger
            hasMore={!!imagePageInfo?.hasMore}
            loadingMore={gallery.loadingMore}
            error={gallery.error}
            onLoadMore={gallery.loadMore}
            className="mt-4 text-center"
            label={`加载更多资产（已载入 ${images.length}/${imageCount}）`}
          />
        </>
      ) : (
        <div className="grid gap-5 [overflow-wrap:anywhere] xl:grid-cols-[0.85fr_1.15fr] [&>section]:min-w-0">
          <Panel>
            <h2 className="mb-4 text-xl font-semibold">任务列表</h2>
            <div className="space-y-3">
              {tasks.map((task) => (
                <button
                  key={task.id}
                  className={`focus-ring w-full rounded-2xl border p-4 text-left transition-colors duration-200 ${
                    selectedTask?.id === task.id
                      ? "border-mint/70 bg-mint/10"
                      : "border-white/10 bg-black/20 hover:bg-white/8"
                  }`}
                  type="button"
                  onClick={() => selectTask(task.id)}
                >
                  <div className="flex items-start justify-between gap-4">
                    <p className="min-w-0 flex-1 line-clamp-2 text-sm leading-6 text-white/74">{task.prompt}</p>
                    <StatusPill className="min-w-[4.75rem]">{task.status}</StatusPill>
                  </div>
                  <p className="mt-3 text-xs text-white/46">
                    {formatStyleLabel(task.style)} · {task.aspectRatio} · {task.quantity} 张 ·{" "}
                    {formatCredits(task.creditCost)}
                  </p>
                </button>
              ))}
              <InfiniteScrollTrigger
                hasMore={!!taskPageInfo?.hasMore}
                error={taskPageError}
                loadingMore={loadingMoreTasks}
                onLoadMore={() => void loadHistory({ append: true })}
                className="mt-3"
                label={`加载更多任务（已显示 ${tasks.length}/${taskPageInfo?.total ?? tasks.length}）`}
              />
              {tasks.length === 0 ? (
                <EmptyState
                  title="暂无生成任务"
                  description="提交图片生成后，任务状态、消耗积分和提示词会显示在这里。"
                  actionLabel="去生成图片"
                  actionHref="/generate"
                />
              ) : null}
            </div>
          </Panel>

          <Panel>
            <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-xl font-semibold">任务详情</h2>
                <p className="mt-1 text-sm text-white/50">{selectedTask?.id ?? "未选择任务"}</p>
              </div>
              {selectedTask ? <StatusPill className="min-w-[4.75rem]">{selectedTask.status}</StatusPill> : null}
            </div>

            {selectedTask ? (
              <div className="mb-5 rounded-2xl border border-white/10 bg-black/20 p-4">
                <p className="text-sm leading-6 text-white/76">{selectedTask.prompt}</p>
                <div className="mt-4 flex flex-wrap gap-2">
                  <button
                    className="focus-ring inline-flex items-center gap-2 rounded-full border border-white/10 px-3 py-2 text-sm text-white/70 hover:bg-white/10"
                    type="button"
                    onClick={() => void copyPrompt(selectedTask.prompt)}
                  >
                    <Copy className="size-4" aria-hidden="true" />
                    复制提示词
                  </button>
                  <button
                    className="focus-ring inline-flex items-center gap-2 rounded-full bg-mint px-3 py-2 text-sm font-semibold text-ink hover:bg-volt"
                    onClick={() => regenerateTask(selectedTask)}
                    type="button"
                  >
                    <RefreshCw className="size-4" aria-hidden="true" />
                    再次生成
                  </button>
                </div>
                <dl className="mt-4 grid gap-3 text-xs text-white/52 sm:grid-cols-2 lg:grid-cols-4">
                  <div>
                    <dt>风格</dt>
                    <dd className="mt-1 text-white/80">{formatStyleLabel(selectedTask.style)}</dd>
                  </div>
                  <div>
                    <dt>比例</dt>
                    <dd className="mt-1 text-white/80">{selectedTask.aspectRatio}</dd>
                  </div>
                  <div>
                    <dt>质量</dt>
                    <dd className="mt-1 text-white/80">{formatQualityLabel(selectedTask.quality)}</dd>
                  </div>
                  <div>
                    <dt>积分</dt>
                    <dd className="mt-1 text-white/80">{formatCredits(selectedTask.creditCost)}</dd>
                  </div>
                  <div>
                    <dt>创建时间</dt>
                    <dd className="mt-1 text-white/80">{formatTaskTimestamp(selectedTask.createdAt)}</dd>
                  </div>
                  <div>
                    <dt>开始时间</dt>
                    <dd className="mt-1 text-white/80">{formatTaskTimestamp(selectedTask.startedAt)}</dd>
                  </div>
                  <div>
                    <dt>完成时间</dt>
                    <dd className="mt-1 text-white/80">{formatTaskTimestamp(selectedTask.completedAt)}</dd>
                  </div>
                  <div>
                    <dt>更新时间</dt>
                    <dd className="mt-1 text-white/80">{formatTaskTimestamp(selectedTask.updatedAt)}</dd>
                  </div>
                </dl>
              </div>
            ) : null}

            <div className="grid gap-3 sm:grid-cols-2">
              {selectedTaskImages.map((image, index) => (
                <article key={image.id} className="overflow-hidden rounded-2xl border border-white/12 bg-black/20">
                  <GeneratedImagePreviewButton
                    alt="历史生成图片"
                    ariaLabel={`预览历史第 ${index + 1} 张生成图片`}
                    className="rounded-none border-0 border-b border-white/10 bg-transparent hover:translate-y-0 hover:border-b-mint/60"
                    image={image}
                    onOpen={() => openPreview(image)}
                  />
                  <div className="flex flex-wrap gap-2 p-3">
                    <Link
                      className="focus-ring inline-flex items-center gap-1.5 rounded-full border border-white/12 px-3 py-2 text-xs text-white/68 transition-colors duration-200 hover:bg-white/10 hover:text-white"
                      href={`/images/${image.id}`}
                    >
                      <ArrowUpRight className="size-3.5" aria-hidden="true" />
                      详情
                    </Link>
                    <button
                      className="icon-action"
                      type="button"
                      onClick={() => void toggleFavorite(image)}
                      aria-label="切换收藏"
                      aria-pressed={!!image.favorite}
                      disabled={!!busyId}
                    >
                      <Heart
                        className={`size-4 ${image.favorite ? "fill-current text-ember" : ""}`}
                        aria-hidden="true"
                      />
                    </button>
                    <button
                      className="icon-action"
                      type="button"
                      onClick={() => void downloadImage(image)}
                      aria-label="下载图片"
                      disabled={!!busyId}
                    >
                      <Download className="size-4" aria-hidden="true" />
                    </button>
                    <label className="min-w-36 flex-1 text-xs text-white/50">
                      项目
                      <select
                        className="focus-ring mt-1 w-full rounded-full border border-white/12 bg-black px-3 py-2 text-xs text-white/72"
                        value={image.projectId ?? ""}
                        onChange={(event) => void assignImageProject(image, event.target.value || null)}
                      >
                        <option value="">未分组</option>
                        {projects.map((project) => (
                          <option key={project.id} value={project.id}>
                            {project.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button
                      className="icon-action"
                      type="button"
                      onClick={() => setPendingDeleteImage(image)}
                      aria-label="删除图片"
                    >
                      <Trash2 className="size-4" aria-hidden="true" />
                    </button>
                  </div>
                </article>
              ))}
            </div>
          </Panel>
        </div>
      )}
      <ConfirmDialog
        open={Boolean(pendingArchiveProject)}
        title="确认归档项目？"
        description="归档后项目会从工作台隐藏，项目内图片不会删除，会回到未分组状态。"
        confirmLabel="归档项目"
        loading={archivingProject}
        onCancel={() => setPendingArchiveProject(null)}
        onConfirm={() => void confirmArchiveProject()}
      />
      <GeneratedImageLightbox
        image={selectedPreviewImage}
        onClose={() => setPreviewId(null)}
        gallery={{
          images: galleryImages,
          onChange: openPreview,
          onFavorite: toggleFavorite,
          onDownload: downloadImage,
          onMore: openActions,
          busy: !!busyId,
          notice: message
        }}
      />
      {actionImage && (
        <ImageActionSheet
          image={actionImage}
          projects={projects}
          busy={!!busyId}
          onClose={() => setActionId(null)}
          onFavorite={toggleFavorite}
          onDownload={downloadImage}
          onAssign={assignImageProject}
          onReuse={(image) => regenerateTask(image.generationMetadata)}
          onDelete={setPendingDeleteImage}
        />
      )}
      {pendingDeleteImage && (
        <DeleteImageDialog
          image={pendingDeleteImage}
          onCancel={() => setPendingDeleteImage(null)}
          onDeleted={imageDeleted}
        />
      )}
    </div>
  );
}

function isActiveTaskStatus(status: Task["status"]): boolean {
  return status === "PENDING" || status === "RUNNING";
}

function mergeTaskIntoList(tasks: Task[], task: Task): Task[] {
  if (!tasks.some((item) => item.id === task.id)) {
    return [task, ...tasks];
  }
  return tasks.map((item) => (item.id === task.id && !isOlderTask(task, item) ? task : item));
}

function isOlderTask(incoming: Task, current: Task): boolean {
  return Date.parse(incoming.updatedAt) < Date.parse(current.updatedAt);
}

function mergeTasks(current: Task[], next: Task[]): Task[] {
  const currentIds = new Set(current.map((task) => task.id));
  return [...current, ...next.filter((task) => !currentIds.has(task.id))];
}

function formatTaskTimestamp(value: string | null | undefined): string {
  if (!value) {
    return "-";
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "-";
  }

  const datePart = [date.getFullYear(), padTimestampPart(date.getMonth() + 1), padTimestampPart(date.getDate())].join(
    "-"
  );
  const timePart = [
    padTimestampPart(date.getHours()),
    padTimestampPart(date.getMinutes()),
    padTimestampPart(date.getSeconds())
  ].join(":");
  return `${datePart} ${timePart}`;
}

function padTimestampPart(value: number): string {
  return value.toString().padStart(2, "0");
}
