"use client";

import Link from "next/link";
import { ImageDialog } from "./ImageDialog";
import { usePreviewGestures } from "./usePreviewGestures";
import { ChevronLeft, ChevronRight, Download, Ellipsis, Heart, Info, Sparkles, X, ZoomIn, ZoomOut } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type DragEventHandler,
  type Ref
} from "react";
import { apiFetch, resolveImageSrc, type GeneratedImage } from "../lib/api";

export function GeneratedImagePreviewButton({
  image,
  alt,
  ariaLabel,
  onOpen,
  draggable = false,
  onDragStart,
  title,
  buttonRef,
  className = "",
  imageClassName = "object-cover"
}: {
  image: GeneratedImage;
  alt: string;
  ariaLabel: string;
  onOpen: () => void;
  draggable?: boolean;
  onDragStart?: DragEventHandler<HTMLImageElement>;
  title?: string;
  buttonRef?: Ref<HTMLButtonElement>;
  className?: string;
  imageClassName?: string;
}) {
  const thumbnailSrc = resolveImageSrc(image.thumbnailUrl, image.publicUrl);

  return (
    <button
      aria-haspopup="dialog"
      aria-label={ariaLabel}
      title={title}
      ref={buttonRef}
      className={`focus-ring group relative w-full cursor-zoom-in overflow-hidden rounded-2xl border border-white/12 bg-black/28 text-left motion-reduce:transform-none motion-reduce:transition-none transition duration-200 hover:-translate-y-0.5 hover:border-mint/60 hover:shadow-glow ${className}`}
      disabled={!thumbnailSrc}
      onClick={thumbnailSrc ? onOpen : undefined}
      style={{ aspectRatio: `${image.width} / ${image.height}`, cursor: draggable ? "grab" : undefined }}
      type="button"
    >
      {thumbnailSrc ? (
        <img
          alt={alt}
          className={`h-full w-full motion-reduce:transform-none motion-reduce:transition-none transition duration-300 group-hover:scale-[1.025] ${imageClassName}`}
          decoding="async"
          draggable={draggable}
          height={image.height}
          loading="lazy"
          onDragStart={onDragStart}
          src={thumbnailSrc}
          width={image.width}
        />
      ) : (
        <span
          aria-label={alt}
          className="flex h-full w-full items-center justify-center bg-black/30 px-4 text-center text-sm text-white/45"
          role="img"
        >
          预览暂不可用
        </span>
      )}
      {thumbnailSrc ? (
        <>
          <span className="pointer-events-none absolute inset-0 bg-gradient-to-t from-ink/84 via-ink/24 to-transparent opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-visible:opacity-100" />
          <span className="pointer-events-none absolute inset-x-0 top-1/2 flex -translate-y-1/2 justify-center px-4 opacity-0 transition duration-200 group-hover:opacity-100 group-focus-visible:opacity-100">
            <span className="inline-flex items-center gap-2 rounded-full border border-cyanx/32 bg-ink/78 px-3 py-2 text-sm font-medium text-white shadow-glow backdrop-blur-md">
              <Sparkles className="size-4 text-mint" aria-hidden="true" />
              查看原图
            </span>
          </span>
        </>
      ) : null}
      <span className="pointer-events-none absolute bottom-3 left-3 rounded-full border border-white/12 bg-ink/78 px-2.5 py-1 text-[11px] font-medium text-white/74 backdrop-blur-md">
        比例 {formatImageAspectRatio(image.width, image.height)}
      </span>
    </button>
  );
}

type GalleryControls = {
  images: GeneratedImage[];
  onChange: (image: GeneratedImage) => void;
  onMore: (image: GeneratedImage) => void;
  onFavorite: (image: GeneratedImage) => void;
  onDownload: (image: GeneratedImage) => void;
  busy?: boolean;
  notice?: string;
};

const iconButton =
  "focus-ring grid size-11 shrink-0 place-items-center rounded-full bg-black/50 text-white hover:bg-white/20 disabled:opacity-35";

export function GeneratedImageLightbox({
  image,
  alt = "生成图片大图预览",
  ariaLabel = "生成图片大图预览",
  onClose,
  insideDialog = false,
  gallery
}: {
  image: GeneratedImage | null;
  alt?: string;
  ariaLabel?: string;
  onClose: () => void;
  insideDialog?: boolean;
  gallery?: GalleryControls;
}) {
  if (!image) return null;
  const content = <PreviewContent image={image} alt={alt} gallery={gallery} onClose={onClose} />;
  return insideDialog ? (
    content
  ) : (
    <ImageDialog label={ariaLabel} onClose={onClose}>
      {content}
    </ImageDialog>
  );
}

function PreviewContent({
  image,
  alt,
  gallery,
  onClose
}: {
  image: GeneratedImage;
  alt: string;
  gallery?: GalleryControls;
  onClose: () => void;
}) {
  const index = gallery?.images.findIndex((item) => item.id === image.id) ?? -1;
  const closeRef = useRef<HTMLButtonElement>(null);
  const previous = gallery?.images[index - 1];
  const next = gallery?.images[index + 1];
  const onPrevious = previous ? () => gallery?.onChange(previous) : undefined;
  const onNext = next ? () => gallery?.onChange(next) : undefined;
  const { controls, setControls, view, toggleZoom, frame, stageProps } = usePreviewGestures(
    image.id,
    onPrevious,
    onNext
  );
  const favoriteLabel = image.favorite ? "取消收藏" : "添加收藏";

  useLayoutEffect(() => {
    // 在父弹窗调用 showModal() 前设置原生 autofocus，避免焦点先落到手势区。
    if (closeRef.current) closeRef.current.autofocus = true;
  }, []);

  return (
    <div
      className="absolute inset-0 select-none overflow-hidden overscroll-none bg-[#080a09] text-white"
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          if (event.key === "ArrowLeft") onPrevious?.();
          else onNext?.();
        }
      }}
    >
      <div
        {...stageProps}
        role="region"
        aria-label="图片预览，滑动切换，双击缩放"
        tabIndex={0}
        onPointerDown={(event) => {
          stageProps.onPointerDown(event);
          event.currentTarget.focus({ preventScroll: true });
        }}
        onKeyDown={(event) => {
          if (event.key === "Tab" && !controls) {
            event.preventDefault();
            setControls(true);
            requestAnimationFrame(() => closeRef.current?.focus({ preventScroll: true }));
          } else if ((event.key === "Enter" || event.key === " ") && controls) {
            event.preventDefault();
            toggleZoom();
          }
        }}
        className={`absolute inset-0 flex touch-none items-center justify-center ${view.scale > 1 ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in"}`}
      >
        <div
          ref={frame}
          className="pointer-events-none relative shrink-0"
          style={{ transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})` }}
        >
          <PreviewImage key={image.id} image={image} alt={alt} />
        </div>
      </div>
      <div className={controls ? "" : "invisible"} aria-hidden={!controls} inert={!controls}>
        <div className="absolute inset-x-0 top-0 flex items-center justify-between bg-gradient-to-b from-black/80 to-transparent px-3 pb-5 pt-[max(12px,env(safe-area-inset-top))]">
          <button type="button" aria-label="关闭大图预览" className={iconButton} ref={closeRef} onClick={onClose}>
            <X size={21} />
          </button>
          {gallery && (
            <span role="status" className="text-sm tabular-nums">
              {index + 1} / {gallery.images.length}
            </span>
          )}
          <div className="flex items-center gap-1">
            <button
              type="button"
              className={iconButton}
              aria-label={view.scale > 1 ? "恢复原始大小" : "放大图片"}
              onClick={() => toggleZoom()}
            >
              {view.scale > 1 ? <ZoomOut size={20} /> : <ZoomIn size={20} />}
            </button>
            {gallery && (
              <button
                type="button"
                aria-label="更多操作"
                aria-haspopup="dialog"
                className={iconButton}
                onClick={() => gallery.onMore(image)}
              >
                <Ellipsis size={21} />
              </button>
            )}
          </div>
        </div>
        {gallery && gallery.images.length > 1 && (
          <div className="pointer-events-none absolute inset-x-2 top-1/2 flex -translate-y-1/2 justify-between sm:inset-x-5">
            <button
              type="button"
              className={`${iconButton} pointer-events-auto`}
              aria-label="上一张"
              disabled={!previous}
              onClick={onPrevious}
            >
              <ChevronLeft />
            </button>
            <button
              type="button"
              className={`${iconButton} pointer-events-auto`}
              aria-label="下一张"
              disabled={!next}
              onClick={onNext}
            >
              <ChevronRight />
            </button>
          </div>
        )}
        <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black via-black/75 to-transparent pb-[max(12px,env(safe-area-inset-bottom))] pt-8 text-center">
          {gallery?.notice && (
            <p role="status" className="mb-2 px-3 text-sm">
              {gallery.notice}
            </p>
          )}
          <div className="flex items-center justify-center gap-3 text-xs text-white/85">
            <span>
              {image.width} × {image.height}
            </span>
            <span>比例 {formatImageAspectRatio(image.width, image.height)}</span>
            {view.scale > 1 && <span>{Math.round(view.scale * 100)}%</span>}
          </div>
          {gallery && (
            <div className="mx-auto mt-2 flex max-w-sm justify-around text-xs [&>*]:flex [&>*]:min-h-12 [&>*]:min-w-20 [&>*]:flex-col [&>*]:items-center [&>*]:justify-center [&>*]:gap-1">
              <button
                type="button"
                aria-pressed={!!image.favorite}
                disabled={gallery.busy}
                onClick={() => gallery.onFavorite(image)}
              >
                <Heart size={20} className={image.favorite ? "fill-current text-rose-300" : ""} />
                {favoriteLabel}
              </button>
              <button type="button" disabled={gallery.busy} onClick={() => gallery.onDownload(image)}>
                <Download size={20} />
                下载原图
              </button>
              <Link href={`/images/${image.id}`}>
                <Info size={20} />
                详情
              </Link>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function PreviewImage({ image, alt }: { image: GeneratedImage; alt: string }) {
  const fallbackSrc = resolveImageSrc(image.thumbnailUrl, image.publicUrl);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(fallbackSrc);
  const [isImageLoaded, setIsImageLoaded] = useState(false);
  const [imageLoadFailed, setImageLoadFailed] = useState(!fallbackSrc);
  const lightboxImageRef = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    const currentImage = lightboxImageRef.current;
    if (!currentImage || !lightboxSrc) {
      return;
    }
    if (currentImage.complete && currentImage.naturalWidth > 0) {
      setIsImageLoaded(true);
      setImageLoadFailed(false);
    }
  }, [lightboxSrc]);

  useEffect(() => {
    const controller = new AbortController();

    async function loadFullSizePreview() {
      try {
        const result = await apiFetch<{ url: string; expiresAt: string }>(`/api/images/${image.id}/preview-url`, {
          method: "POST",
          signal: controller.signal,
          body: {}
        });
        const fullSizeSrc = resolveImageSrc(result.url);
        if (controller.signal.aborted || !fullSizeSrc || fullSizeSrc === fallbackSrc) {
          return;
        }

        await preloadImageSource(fullSizeSrc);

        if (!controller.signal.aborted) {
          setLightboxSrc(fullSizeSrc);
          setIsImageLoaded(true);
          setImageLoadFailed(false);
        }
      } catch {
        return;
      }
    }

    void loadFullSizePreview();

    return () => {
      controller.abort();
    };
  }, [fallbackSrc, image.id]);

  return (
    <div className="relative" style={lightboxFrameStyle(image.width, image.height)}>
      {lightboxSrc && !imageLoadFailed ? (
        <img
          key={lightboxSrc}
          alt={alt}
          draggable={false}
          className={`h-full w-full object-contain transition-opacity duration-200 ${
            isImageLoaded ? "opacity-100" : "opacity-0"
          }`}
          decoding="async"
          height={image.height}
          ref={lightboxImageRef}
          onError={() => setImageLoadFailed(true)}
          onLoad={() => setIsImageLoaded(true)}
          src={lightboxSrc}
          width={image.width}
        />
      ) : (
        <span
          aria-label={alt}
          className="flex h-full min-h-48 w-full items-center justify-center px-6 text-center text-sm text-white/45"
          role="img"
        >
          预览暂不可用
        </span>
      )}
      {lightboxSrc && !isImageLoaded && !imageLoadFailed ? (
        <span className="pointer-events-none absolute inset-0 flex items-center justify-center bg-ink/50 text-sm text-white/58">
          图片加载中...
        </span>
      ) : null}
    </div>
  );
}

function lightboxFrameStyle(width: number, height: number): CSSProperties {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return {
      aspectRatio: "1 / 1",
      width: "min(100vw, 100dvh)"
    };
  }

  const roundedWidth = Math.max(1, Math.round(width));
  const roundedHeight = Math.max(1, Math.round(height));
  return {
    aspectRatio: `${roundedWidth} / ${roundedHeight}`,
    width: `min(100vw, calc(100dvh * ${roundedWidth} / ${roundedHeight}))`
  };
}

export function formatImageAspectRatio(width: number, height: number): string {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return "-";
  }

  const divisor = greatestCommonDivisor(Math.round(width), Math.round(height));
  return `${Math.round(width) / divisor}:${Math.round(height) / divisor}`;
}

function greatestCommonDivisor(left: number, right: number): number {
  let a = Math.abs(left);
  let b = Math.abs(right);

  while (b !== 0) {
    const next = a % b;
    a = b;
    b = next;
  }

  return a || 1;
}

function preloadImageSource(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = "async";
    image.onload = () => resolve();
    image.onerror = () => reject(new Error("Failed to preload image"));
    image.src = src;

    if (image.complete && image.naturalWidth > 0) {
      resolve();
    }
  });
}
