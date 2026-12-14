"use client";

import Link from "next/link";
import { Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowUpRight, Folder, FolderOpen, Grid2X2, Heart, LayoutGrid, SlidersHorizontal, X } from "lucide-react";
import { AppFrame } from "../../components/AppFrame";
import { DeleteImageDialog, ImageActionSheet } from "../../components/ImageActionSheet";
import { GeneratedImageLightbox } from "../../components/GeneratedImagePreview";
import { ImageSearch } from "../../components/ImageSearch";
import { InfiniteScrollTrigger } from "../../components/InfiniteScrollTrigger";
import { apiFetch, downloadGeneratedImage, type GeneratedImage } from "../../lib/api";
import { buildGeneratePath, saveGenerationDraft } from "../../lib/generateDrafts";
import { FavoriteDetails } from "./FavoriteDetails";
import { FavoritesGallery } from "./FavoritesGallery";
import { useFavorites } from "./useFavorites";
import "./favorites.css";

export default function FavoritesPage() {
  return (
    <Suspense
      fallback={
        <div className="favorites-loading" role="status">
          正在加载收藏…
        </div>
      }
    >
      <FavoritesWorkspace />
    </Suspense>
  );
}

function FavoritesWorkspace() {
  const router = useRouter();
  const params = useSearchParams();
  const project = params.get("project") ?? "";
  const search = (params.get("q") ?? "").slice(0, 200).trim();
  const sort = params.get("sort") === "oldest" ? "oldest" : "newest";
  const favorites = useFavorites(project, search, sort);
  const { images, projects, pageInfo, loading, loadingMore, error } = favorites;
  const [density, setDensity] = useState<"comfortable" | "compact">("comfortable");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [actionId, setActionId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<GeneratedImage | null>(null);
  const preview = previewId && images.find((item) => item.id === previewId);
  const actionImage = actionId && images.find((item) => item.id === actionId);
  const [pendingRemove, setPendingRemove] = useState<GeneratedImage | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const selectedIndex = selectedId ? images.findIndex((image) => image.id === selectedId) : -1;
  const selected = images[selectedIndex];
  const projectName = projects.find((item) => item.id === project)?.name;
  const scopeName = project === "ungrouped" ? "未分组" : (projectName ?? "全部收藏");
  const filterKey = params.toString();
  const filterRef = useRef(filterKey);
  const searchRef = useRef<HTMLInputElement>(null);
  filterRef.current = filterKey;

  useEffect(() => {
    setSelectedId(null);
    setPreviewId(null);
    setActionId(null);
    setPendingDelete(null);
    setPendingRemove(null);
    setNotice(null);
  }, [search, project, sort]);
  useEffect(() => {
    if (!notice || notice.error) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  function updateFilter(name: string, value: string) {
    const next = new URLSearchParams(window.location.search);
    if (value) next.set(name, value);
    else next.delete(name);
    window.history.replaceState(null, "", next.size ? `/favorites?${next}` : "/favorites");
  }

  function restoreGalleryFocus() {
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) searchRef.current?.focus({ preventScroll: true });
    });
  }

  async function download(image: GeneratedImage) {
    if (busyId) return;
    setBusyId(image.id);
    setNotice(null);
    try {
      await downloadGeneratedImage(image.id);
      setNotice({ text: "图片已开始下载。" });
    } catch (cause) {
      setNotice({ text: cause instanceof Error ? cause.message : "下载失败，请重试。", error: true });
    } finally {
      setBusyId(null);
    }
  }

  function openPreview(image: GeneratedImage) {
    setPreviewId(image.id);
    setNotice(null);
  }

  function openActions(image: GeneratedImage) {
    setNotice(null);
    setActionId(image.id);
  }

  function requestRemove(image: GeneratedImage) {
    setRemoveError("");
    setPendingRemove(image);
  }
  async function confirmRemoveFavorite() {
    if (!pendingRemove || removing) return;
    setRemoving(true);
    setRemoveError("");
    const originalFilter = filterKey;
    try {
      await apiFetch(`/api/images/${pendingRemove.id}/favorite`, { method: "DELETE" });
      if (filterRef.current === originalFilter) favorites.removeImage(pendingRemove.id);
      else favorites.reload();
      setPendingRemove(null);
      setPreviewId(null);
      setSelectedId(null);
      setNotice({ text: "已取消收藏。" });
      restoreGalleryFocus();
    } catch (cause) {
      setRemoveError(cause instanceof Error ? cause.message : "取消收藏失败，请重试。");
    } finally {
      setRemoving(false);
    }
  }

  async function assignProject(image: GeneratedImage, projectId: string | null) {
    setNotice(null);
    const originalFilter = filterKey;
    try {
      const result = await apiFetch<{ image: GeneratedImage }>(`/api/images/${image.id}/project`, {
        method: "POST",
        body: { projectId }
      });
      if (filterRef.current === originalFilter) favorites.updateImage(result.image);
      else favorites.reload();
      setNotice({ text: projectId ? "图片已移入项目。" : "图片已移回未分组。" });
      restoreGalleryFocus();
    } catch (cause) {
      setNotice({ text: cause instanceof Error ? cause.message : "项目移动失败，请重试。", error: true });
    }
  }

  function reuse(image: GeneratedImage) {
    const metadata = image.generationMetadata;
    try {
      saveGenerationDraft({
        prompt: metadata.prompt,
        style: metadata.style,
        negativePrompt: metadata.negativePrompt ?? undefined,
        aspectRatio: metadata.aspectRatio,
        quantity: metadata.quantity,
        quality: metadata.quality,
        model: metadata.modelName,
        channel: metadata.channel,
        mode: "reuse"
      });
      router.push(
        buildGeneratePath({
          style: metadata.style,
          aspectRatio: metadata.aspectRatio,
          quantity: metadata.quantity,
          quality: metadata.quality,
          model: metadata.modelName,
          channel: metadata.channel
        })
      );
    } catch {
      setNotice({ text: "浏览器无法保存描述，请复制后前往创作页。", error: true });
    }
  }

  return (
    <AppFrame title="我的收藏" subtitle="" compact>
      <div className="favorites-shell">
        <aside className="favorites-sidebar" aria-label="收藏项目导航">
          <div className="favorites-sidebar-title">
            <Heart size={18} />
            <span>收藏空间</span>
          </div>
          <nav aria-label="收藏分类">
            <button aria-current={!project ? "page" : undefined} onClick={() => updateFilter("project", "")}>
              <LayoutGrid size={16} />
              全部收藏
            </button>
            <button
              aria-current={project === "ungrouped" ? "page" : undefined}
              onClick={() => updateFilter("project", "ungrouped")}
            >
              <FolderOpen size={16} />
              未分组
            </button>
            <h2>我的项目</h2>
            {projects.map((item) => (
              <button
                key={item.id}
                aria-current={project === item.id ? "page" : undefined}
                onClick={() => updateFilter("project", item.id)}
              >
                <Folder size={16} />
                <span>{item.name}</span>
              </button>
            ))}
            {favorites.projectError ? (
              <button className="favorites-project-retry" onClick={favorites.retryProjects}>
                {favorites.projectError}，重试
              </button>
            ) : (
              !projects.length && (
                <p className="favorites-sidebar-note">在创作页的图片库中建立项目，即可在这里分类浏览。</p>
              )
            )}
          </nav>
        </aside>
        <div className="favorites-main">
          <header className="favorites-heading">
            <h1>我的收藏</h1>
            <Link className="favorites-create" href="/chat">
              去创作
              <ArrowUpRight size={16} />
            </Link>
          </header>
          <div className="favorites-toolbar">
            <ImageSearch favorites inputRef={searchRef} value={search} onSearch={(value) => updateFilter("q", value)} />
            <label className="favorites-mobile-project">
              <SlidersHorizontal size={16} />
              <select
                aria-label="筛选收藏项目"
                id="favorites-project-mobile"
                name="project"
                value={project}
                onChange={(event) => updateFilter("project", event.target.value)}
              >
                <option value="">全部收藏</option>
                <option value="ungrouped">未分组</option>
                {projects.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <select
              className="favorites-sort"
              aria-label="收藏排序"
              id="favorites-sort"
              name="sort"
              value={sort}
              onChange={(event) => updateFilter("sort", event.target.value)}
            >
              <option value="newest">最近生成</option>
              <option value="oldest">最早生成</option>
            </select>
            <div className="favorites-density" role="group" aria-label="图片排列密度">
              <button
                aria-label="舒适布局"
                aria-pressed={density === "comfortable"}
                onClick={() => setDensity("comfortable")}
              >
                <Grid2X2 size={17} />
              </button>
              <button aria-label="紧凑布局" aria-pressed={density === "compact"} onClick={() => setDensity("compact")}>
                <LayoutGrid size={17} />
              </button>
            </div>
          </div>
          <div className="favorites-results-heading">
            <h2>
              {scopeName}
              {search && <span> · “{search}”</span>}
            </h2>
            <span role="status">
              {loading ? "正在加载…" : pageInfo && `${images.length} / ${pageInfo.total} 张图片`}
            </span>
          </div>
          {error && !pageInfo && (
            <div className="favorites-error" role="alert">
              <span>{error}</span>
              <button onClick={favorites.reload}>重新加载收藏</button>
            </div>
          )}
          {loading ? (
            <div className="favorites-skeleton" role="status" aria-label="正在加载收藏">
              {Array.from({ length: 8 }, (_, index) => (
                <div key={index} />
              ))}
            </div>
          ) : images.length ? (
            <FavoritesGallery
              images={images}
              projects={projects}
              density={density}
              onOpen={(image) => setSelectedId(image.id)}
              onPreview={openPreview}
              onMore={openActions}
              onDownload={(image) => void download(image)}
              onRemove={requestRemove}
              busyId={busyId}
            />
          ) : (
            !error && (
              <div className="favorites-empty">
                <Heart size={28} />
                <h2>{search || project ? "没有匹配的收藏" : "暂无收藏"}</h2>
                <p>{search || project ? "试试其他描述或项目。" : "在创作会话或图片库中收藏图片。"}</p>
                {search || project ? (
                  <button onClick={() => window.history.replaceState(null, "", "/favorites")}>查看全部收藏</button>
                ) : (
                  <Link href="/chat">
                    去创作第一张图片
                    <ArrowUpRight size={16} />
                  </Link>
                )}
              </div>
            )
          )}
          <InfiniteScrollTrigger
            hasMore={!!pageInfo?.hasMore}
            loadingMore={loadingMore}
            error={error}
            onLoadMore={favorites.loadMore}
            className="favorites-pagination"
            label={`加载更多（已显示 ${images.length}/${pageInfo?.total ?? images.length}）`}
          />
        </div>
      </div>
      {!preview && !selected && notice && <FavoriteNotice notice={notice} onDismiss={() => setNotice(null)} />}
      {selected && (
        <FavoriteDetails
          image={selected}
          projects={projects}
          index={selectedIndex}
          total={images.length}
          busy={busyId === selected.id}
          onClose={() => setSelectedId(null)}
          onNavigate={(direction) => {
            setSelectedId(images[selectedIndex + direction]?.id ?? selected.id);
            setNotice(null);
          }}
          onPreview={(trigger) => {
            trigger.focus({ preventScroll: true });
            openPreview(selected);
          }}
          onDownload={() => void download(selected)}
          onRemove={() => requestRemove(selected)}
          onAssign={(projectId) => assignProject(selected, projectId)}
          onReuse={() => reuse(selected)}
          notice={!preview && notice && <FavoriteNotice notice={notice} onDismiss={() => setNotice(null)} />}
        />
      )}
      {preview && (
        <GeneratedImageLightbox
          image={preview}
          alt={preview.generationMetadata.prompt || "收藏原图"}
          ariaLabel="收藏原图预览"
          onClose={() => setPreviewId(null)}
          gallery={{
            images,
            onChange: openPreview,
            onMore: openActions,
            onFavorite: requestRemove,
            onDownload: download,
            busy: !!busyId,
            notice: notice?.text
          }}
        />
      )}
      {actionImage && (
        <ImageActionSheet
          image={actionImage}
          projects={projects}
          busy={!!busyId}
          onClose={() => setActionId(null)}
          onFavorite={requestRemove}
          onDownload={download}
          onAssign={assignProject}
          onReuse={reuse}
          onDelete={setPendingDelete}
        />
      )}
      {pendingDelete && (
        <DeleteImageDialog
          image={pendingDelete}
          onCancel={() => setPendingDelete(null)}
          onDeleted={(image) => {
            favorites.removeImage(image.id);
            setPendingDelete(null);
            setPreviewId(null);
            setSelectedId(null);
            setNotice({ text: "图片已删除。" });
            restoreGalleryFocus();
          }}
        />
      )}
      {pendingRemove && (
        <FavoriteConfirmDialog
          error={removeError}
          loading={removing}
          onCancel={() => setPendingRemove(null)}
          onConfirm={() => void confirmRemoveFavorite()}
        />
      )}
    </AppFrame>
  );
}

function FavoriteNotice({ notice, onDismiss }: { notice: { text: string; error?: boolean }; onDismiss: () => void }) {
  return (
    <div className={`favorites-toast ${notice.error ? "is-error" : ""}`} role={notice.error ? "alert" : "status"}>
      <span>{notice.text}</span>
      <button aria-label="关闭提示" onClick={onDismiss}>
        <X size={15} />
      </button>
    </div>
  );
}

function FavoriteConfirmDialog({
  error,
  loading,
  onCancel,
  onConfirm
}: {
  error: string;
  loading: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="image-dialog favorite-confirm-dialog"
      aria-labelledby="favorite-confirm-title"
      aria-describedby="favorite-confirm-description"
      onCancel={(event) => {
        event.preventDefault();
        if (!loading) onCancel();
      }}
    >
      <h2 id="favorite-confirm-title">确认取消收藏？</h2>
      <p id="favorite-confirm-description">图片仍保留在创作会话和图片库中。</p>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button disabled={loading} onClick={onCancel}>
          保留收藏
        </button>
        <button disabled={loading} onClick={onConfirm}>
          {loading ? "正在取消…" : "取消收藏"}
        </button>
      </footer>
    </dialog>
  );
}
