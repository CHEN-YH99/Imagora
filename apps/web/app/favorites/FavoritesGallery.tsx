"use client";

import { useEffect, useRef, useState } from "react";
import { Download, Heart, ImageOff } from "lucide-react";
import { resolveImageSrc, type GeneratedImage, type ImageProject } from "../../lib/api";

export function FavoritesGallery({
  images,
  projects,
  density,
  onOpen,
  onDownload,
  onRemove,
  busyId
}: {
  images: GeneratedImage[];
  projects: ImageProject[];
  density: "comfortable" | "compact";
  onOpen: (image: GeneratedImage) => void;
  onDownload: (image: GeneratedImage) => void;
  onRemove: (image: GeneratedImage) => void;
  busyId: string | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const gap = width < 500 ? 12 : 20;
  const columns = width < 500 ? 2 : Math.max(2, Math.floor((width + gap) / (density === "compact" ? 220 : 285)));
  const cardWidth = (width - (columns - 1) * gap) / columns;
  const heights = Array<number>(columns).fill(0);
  const positions = images.map((image) => {
    const column = heights.indexOf(Math.min(...heights));
    const ratio = image.width > 0 && image.height > 0 ? image.width / image.height : 1;
    const pictureHeight = cardWidth / Math.max(0.55, Math.min(2, ratio));
    const position = { left: column * (cardWidth + gap), top: heights[column], width: cardWidth, pictureHeight };
    heights[column] += pictureHeight + 76 + gap;
    return position;
  });
  return (
    <div
      ref={ref}
      className="favorites-gallery"
      role="list"
      aria-label="收藏图片"
      style={{ height: Math.max(...heights, 0) }}
    >
      {width > 0 &&
        images.map((image, index) => {
          const position = positions[index];
          const project = projects.find((item) => item.id === image.projectId);
          return (
            <article
              key={image.id}
              role="listitem"
              className="favorite-card"
              style={{ left: position.left, top: position.top, width: position.width }}
            >
              <div className="favorite-card-picture" style={{ height: position.pictureHeight }}>
                <button
                  className="favorite-card-open"
                  aria-haspopup="dialog"
                  aria-label={`查看收藏第 ${index + 1} 张图片详情`}
                  onClick={() => onOpen(image)}
                >
                  <FavoriteThumbnail key={image.thumbnailUrl || image.publicUrl} image={image} />
                </button>
                <div className="favorite-card-tools">
                  <button aria-label="取消收藏" title="取消收藏" onClick={() => onRemove(image)}>
                    <Heart size={16} fill="currentColor" />
                  </button>
                  <button
                    aria-label="下载图片"
                    title="下载图片"
                    disabled={busyId === image.id}
                    onClick={() => onDownload(image)}
                  >
                    <Download size={16} />
                  </button>
                </div>
                <span className="favorite-card-ratio">
                  {image.generationMetadata.aspectRatio || `${image.width} × ${image.height}`}
                </span>
              </div>
              <div className="favorite-card-caption">
                <button onClick={() => onOpen(image)} title={image.generationMetadata.prompt}>
                  {image.generationMetadata.prompt || "未命名创作"}
                </button>
                <div>
                  <span>{project?.name ?? "未分组"}</span>
                  <time dateTime={image.createdAt}>{shortDate(image.createdAt)}</time>
                </div>
              </div>
            </article>
          );
        })}
    </div>
  );
}

function FavoriteThumbnail({ image }: { image: GeneratedImage }) {
  const source = resolveImageSrc(image.thumbnailUrl, image.publicUrl);
  const [failed, setFailed] = useState(false);
  return source && !failed ? (
    <img
      src={source}
      alt={image.generationMetadata.prompt || "收藏图片"}
      width={image.width}
      height={image.height}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
    />
  ) : (
    <span className="favorite-image-unavailable">
      <ImageOff size={22} />
      预览暂不可用
    </span>
  );
}

function shortDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" }).format(date);
}
