"use client";

import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Download, Ellipsis, Heart, ImageOff, ZoomIn } from "lucide-react";
import { resolveImageSrc, type GeneratedImage, type ImageProject } from "../lib/api";
import { formatImageAspectRatio } from "./GeneratedImagePreview";

type Props = {
  images: GeneratedImage[];
  projects: ImageProject[];
  label: string;
  density?: "comfortable" | "compact";
  busyId?: string | null;
  onPreview: (image: GeneratedImage) => void;
  onFavorite: (image: GeneratedImage) => void;
  onDownload: (image: GeneratedImage) => void;
  onMore: (image: GeneratedImage) => void;
  renderTitle: (image: GeneratedImage, index: number) => ReactNode;
};

const captionHeight = 68;
const dateFormat = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" });

function layoutImages(images: GeneratedImage[], width: number, compact: boolean) {
  const baseColumns = width < 600 ? 2 : width < 840 ? 3 : width < 1080 ? 4 : width < 1320 ? 5 : 6;
  const columns = compact && width >= 600 ? Math.min(6, baseColumns + 1) : baseColumns;
  const gap = width < 600 || compact ? 8 : width < 840 ? 12 : width < 1320 ? 16 : 20;
  const cardWidth = (width - gap * (columns - 1)) / columns;
  const heights = Array<number>(columns).fill(0);
  const cards = images.map((image) => {
    const column = heights.indexOf(Math.min(...heights));
    const ratio = image.width > 0 && image.height > 0 ? image.width / image.height : 1;
    const pictureHeight = cardWidth / Math.max(0.55, Math.min(2, ratio));
    const position = {
      left: column * (cardWidth + gap),
      top: heights[column],
      width: cardWidth,
      height: pictureHeight + captionHeight
    };
    heights[column] += pictureHeight + captionHeight + gap;
    const date = new Date(image.createdAt);
    return {
      image,
      position,
      pictureHeight,
      dateLabel: Number.isFinite(date.getTime()) ? dateFormat.format(date) : ""
    };
  });
  return { cards, height: Math.max(0, Math.max(...heights) - gap) };
}

export function ImageMasonryGrid({
  images,
  projects,
  label,
  density,
  busyId,
  onPreview,
  onFavorite,
  onDownload,
  onMore,
  renderTitle
}: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    // 在首次绘制前保留整页高度，避免触底观察器误判空列表。
    setWidth(element.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const { cards, height } = useMemo(() => layoutImages(images, width, density === "compact"), [images, width, density]);
  const names = useMemo(() => new Map(projects.map((project) => [project.id, project.name])), [projects]);
  return (
    <div ref={ref} role="list" aria-label={`${label}图片`} className="relative w-full" style={{ height }}>
      {width > 0 &&
        cards.map(({ image, position, pictureHeight, dateLabel }, index) => {
          const project = (image.projectId && names.get(image.projectId)) || "未分组";
          const favoriteLabel = image.favorite ? "取消收藏" : "添加收藏";
          return (
            <article
              key={image.id}
              role="listitem"
              className="group absolute min-w-0 [content-visibility:auto]"
              style={position}
            >
              <div className="relative overflow-hidden rounded-xl bg-[#1a211d]" style={{ height: pictureHeight }}>
                <GalleryThumbnail
                  key={image.thumbnailUrl || image.publicUrl}
                  image={image}
                  label={`预览${label}第 ${index + 1} 张生成图片`}
                  onPreview={() => onPreview(image)}
                />
                <div className="absolute right-0 top-0 flex">
                  <button
                    type="button"
                    title="下载图片"
                    aria-label="下载图片"
                    disabled={busyId === image.id}
                    className="hidden size-11 place-items-center opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 md:grid"
                    onClick={() => onDownload(image)}
                  >
                    <Download size={30} className="rounded-full bg-black/60 p-1.5 text-white" />
                  </button>
                  <button
                    type="button"
                    className="grid size-11 place-items-center"
                    aria-pressed={!!image.favorite}
                    aria-label={favoriteLabel}
                    title={favoriteLabel}
                    onClick={() => onFavorite(image)}
                  >
                    <Heart
                      size={30}
                      className={`rounded-full bg-black/60 p-1.5 ${image.favorite ? "fill-current text-rose-300" : "text-white"}`}
                    />
                  </button>
                </div>
                <span className="pointer-events-none absolute bottom-2 left-2 max-w-[70%] truncate rounded bg-black/60 px-1.5 py-0.5 text-[11px] text-white/90">
                  {formatImageAspectRatio(image.width, image.height)}
                </span>
              </div>
              <div className="relative min-w-0 text-[13px] text-[#dfe9e2]" style={{ height: captionHeight }}>
                <div className="mr-10 truncate text-left [&>*]:block [&>*]:w-full [&>*]:truncate [&>*]:text-left [&>*]:leading-[44px]">
                  {renderTitle(image, index)}
                </div>
                <button
                  type="button"
                  className="absolute -right-1 top-0 grid size-11 place-items-center rounded-lg text-white/70 hover:text-white"
                  aria-haspopup="dialog"
                  aria-label={`第 ${index + 1} 张图片的更多操作`}
                  onClick={() => onMore(image)}
                >
                  <Ellipsis size={18} />
                </button>
                <div className="-mt-1 flex justify-between gap-1 text-xs text-[#9daf9f]">
                  <span className="truncate" title={project}>
                    {project}
                  </span>
                  {dateLabel && (
                    <time className="shrink-0 tabular-nums" dateTime={image.createdAt}>
                      {dateLabel}
                    </time>
                  )}
                </div>
              </div>
            </article>
          );
        })}
    </div>
  );
}

function GalleryThumbnail({
  image,
  label,
  onPreview
}: {
  image: GeneratedImage;
  label: string;
  onPreview: () => void;
}) {
  const src = resolveImageSrc(image.thumbnailUrl, image.publicUrl);
  const [failed, setFailed] = useState(false);
  if (!src || failed) {
    return (
      <button
        type="button"
        disabled={!src}
        onClick={() => setFailed(false)}
        className="flex size-full flex-col items-center justify-center gap-1 text-xs text-white/70"
      >
        <ImageOff size={18} aria-hidden="true" />
        {src ? "加载失败，点击重试" : "预览暂不可用"}
      </button>
    );
  }
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-label={label}
      onClick={onPreview}
      className="group/preview block size-full cursor-zoom-in focus-visible:-outline-offset-4"
    >
      <img
        src={src}
        alt={image.generationMetadata.prompt || "生成图片"}
        width={image.width}
        height={image.height}
        className="size-full object-contain"
        loading="lazy"
        decoding="async"
        onError={() => setFailed(true)}
      />
      <span className="pointer-events-none absolute inset-0 grid place-items-center bg-black/20 opacity-0 motion-safe:transition-opacity group-hover/preview:opacity-100 group-focus-visible/preview:opacity-100">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-black/70 px-3 py-2 text-xs text-white">
          <ZoomIn size={16} />
          查看原图
        </span>
      </span>
    </button>
  );
}
