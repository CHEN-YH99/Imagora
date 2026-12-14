"use client";

import { ImageMasonryGrid } from "../../components/ImageMasonryGrid";
import type { GeneratedImage, ImageProject } from "../../lib/api";

export function FavoritesGallery({
  images,
  projects,
  density,
  onOpen,
  onMore,
  onPreview,
  onDownload,
  onRemove,
  busyId
}: {
  images: GeneratedImage[];
  projects: ImageProject[];
  density: "comfortable" | "compact";
  onMore: (image: GeneratedImage) => void;
  onOpen: (image: GeneratedImage) => void;
  onPreview: (image: GeneratedImage) => void;
  onDownload: (image: GeneratedImage) => void;
  onRemove: (image: GeneratedImage) => void;
  busyId: string | null;
}) {
  return (
    <ImageMasonryGrid
      label="收藏"
      images={images}
      projects={projects}
      density={density}
      busyId={busyId}
      onPreview={onPreview}
      onFavorite={onRemove}
      onDownload={onDownload}
      onMore={onMore}
      renderTitle={(image, index) => (
        <button
          type="button"
          aria-haspopup="dialog"
          aria-label={`查看收藏第 ${index + 1} 张图片详情`}
          onClick={() => onOpen(image)}
          title={image.generationMetadata.prompt}
        >
          {image.generationMetadata.prompt || "未命名创作"}
        </button>
      )}
    />
  );
}
