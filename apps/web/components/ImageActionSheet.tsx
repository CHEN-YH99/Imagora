"use client";

import Link from "next/link";
import { useState } from "react";
import { Copy, Download, FolderInput, Heart, Info, RefreshCw, Trash2, X } from "lucide-react";
import { apiFetch, type GeneratedImage, type ImageProject } from "../lib/api";
import { ImageDialog } from "./ImageDialog";

type Props = {
  image: GeneratedImage;
  projects: ImageProject[];
  busy?: boolean;
  onClose: () => void;
  onFavorite: (image: GeneratedImage) => void;
  onDownload: (image: GeneratedImage) => void;
  onAssign: (image: GeneratedImage, projectId: string | null) => Promise<void>;
  onReuse: (image: GeneratedImage) => void;
  onDelete: (image: GeneratedImage) => void;
};

const action =
  "focus-ring flex min-h-12 w-full items-center gap-3 rounded-xl px-3 text-sm hover:bg-white/5 disabled:opacity-50";

export function ImageActionSheet({
  image,
  projects,
  busy,
  onClose,
  onFavorite,
  onDownload,
  onAssign,
  onReuse,
  onDelete
}: Props) {
  const [message, setMessage] = useState("");
  const [moving, setMoving] = useState(false);
  const prompt = image.generationMetadata.prompt;
  function run(callback: (image: GeneratedImage) => void) {
    onClose();
    callback(image);
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(prompt);
      setMessage("提示词已复制。");
    } catch {
      setMessage("复制失败，请在图片详情中手动复制。");
    }
  }
  return (
    <ImageDialog
      sheet
      label="图片操作"
      onClose={() => {
        if (!moving) onClose();
      }}
    >
      <div className="px-3 pb-[max(16px,env(safe-area-inset-bottom))] pt-2">
        <div className="mb-1 flex items-center gap-2 border-b border-white/10 pb-2 pl-3">
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-sm font-medium">{prompt || "未命名创作"}</h2>
            <p className="mt-1 truncate text-xs text-white/65" role="status">
              {message || `${image.width} × ${image.height}`}
            </p>
          </div>
          <button
            type="button"
            className="focus-ring grid size-12 place-items-center rounded-full"
            disabled={moving}
            onClick={onClose}
            aria-label="关闭图片操作"
          >
            <X size={19} />
          </button>
        </div>
        <fieldset disabled={moving || busy}>
          <button type="button" className={action} onClick={() => run(onFavorite)}>
            <Heart size={18} className={image.favorite ? "fill-current text-rose-300" : ""} />
            {image.favorite ? "取消收藏" : "添加收藏"}
          </button>
          <button type="button" className={action} onClick={() => run(onDownload)}>
            <Download size={18} />
            下载原图
          </button>
          <label className={action}>
            <FolderInput size={18} className="shrink-0" />
            <span className="shrink-0">移动到项目</span>
            <select
              className="focus-ring ml-auto h-12 min-w-0 flex-1 truncate bg-transparent text-right text-[#b7d8c3] [&>option]:bg-[#171c19]"
              aria-label="移动到项目"
              value={image.projectId ?? ""}
              onChange={async (event) => {
                setMoving(true);
                await onAssign(image, event.target.value || null);
                onClose();
              }}
            >
              <option value="">未分组</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className={action} disabled={!prompt} onClick={copy}>
            <Copy size={18} />
            复制提示词
          </button>
          <button type="button" className={action} disabled={!prompt} onClick={() => run(onReuse)}>
            <RefreshCw size={18} />
            复用生成参数
          </button>
          <Link className={action} href={`/images/${image.id}`}>
            <Info size={18} />
            查看图片详情
          </Link>
          <div className="mt-1 border-t border-white/10 pt-1">
            <button type="button" className={`${action} text-rose-300`} onClick={() => run(onDelete)}>
              <Trash2 size={18} />
              删除图片
            </button>
          </div>
        </fieldset>
      </div>
    </ImageDialog>
  );
}

export function DeleteImageDialog({
  image,
  onCancel,
  onDeleted
}: {
  image: GeneratedImage;
  onCancel: () => void;
  onDeleted: (image: GeneratedImage) => void;
}) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  async function confirmDelete() {
    if (deleting) return;
    setDeleting(true);
    setError("");
    try {
      await apiFetch(`/api/images/${image.id}`, { method: "DELETE" });
      onDeleted(image);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "删除失败，请稍后重试。");
      setDeleting(false);
    }
  }
  return (
    <ImageDialog
      sheet
      label="确认删除图片？"
      onClose={() => {
        if (!deleting) onCancel();
      }}
    >
      <div className="p-5 pb-[max(20px,env(safe-area-inset-bottom))]">
        <h2 className="text-lg font-medium">确认删除图片？</h2>
        <p className="mt-2 text-sm leading-6 text-white/70">删除后，图片库和收藏中都将移除这张图片，此操作无法撤销。</p>
        {error && (
          <p className="mt-3 text-sm text-rose-300" role="alert">
            {error}
          </p>
        )}
        <div className="mt-5 grid grid-cols-2 gap-3 text-sm">
          <button
            type="button"
            disabled={deleting}
            className="focus-ring h-12 rounded-xl bg-white/10"
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="button"
            disabled={deleting}
            className="focus-ring h-12 rounded-xl bg-rose-300 text-ink"
            onClick={confirmDelete}
          >
            {deleting ? "正在删除…" : "删除图片"}
          </button>
        </div>
      </div>
    </ImageDialog>
  );
}
