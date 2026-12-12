"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, ChevronLeft, ChevronRight, Copy, Download, Heart, MessageSquare, X } from "lucide-react";
import { GeneratedImagePreviewButton } from "../../components/GeneratedImagePreview";
import { type GeneratedImage, type ImageProject } from "../../lib/api";
import { buildGenerateTaskPath } from "../../lib/generateDrafts";

export function FavoriteDetails({
  image,
  projects,
  index,
  total,
  busy,
  notice,
  onClose,
  onNavigate,
  onPreview,
  onDownload,
  onRemove,
  onAssign,
  onReuse
}: {
  image: GeneratedImage;
  projects: ImageProject[];
  index: number;
  total: number;
  busy: boolean;
  notice: ReactNode;
  onClose: () => void;
  onNavigate: (direction: number) => void;
  onPreview: (trigger: HTMLButtonElement) => void;
  onDownload: () => void;
  onRemove: () => void;
  onAssign: (projectId: string | null) => Promise<void>;
  onReuse: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const previewButtonRef = useRef<HTMLButtonElement>(null);
  const [copyMessage, setCopyMessage] = useState("");
  const [moving, setMoving] = useState(false);
  const metadata = image.generationMetadata;
  useEffect(() => {
    const dialog = ref.current;
    const previous = document.activeElement;
    const overflow = document.body.style.overflow;
    dialog?.showModal();
    document.body.style.overflow = "hidden";
    return () => {
      dialog?.close();
      document.body.style.overflow = overflow;
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  useEffect(() => {
    setCopyMessage("");
  }, [image.id]);

  async function copyPrompt() {
    try {
      await navigator.clipboard.writeText(metadata.prompt);
      setCopyMessage("提示词已复制");
    } catch {
      setCopyMessage("复制失败，请选择文字手动复制");
    }
  }

  return (
    <dialog
      ref={ref}
      className="favorite-details"
      aria-label="收藏图片详情"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === ref.current) onClose();
      }}
    >
      <div
        className="favorite-details-content"
        onKeyDown={(event) => {
          if (event.target instanceof HTMLElement && event.target.matches("input,select,textarea")) return;
          const direction = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
          if (!moving && direction && index + direction >= 0 && index + direction < total) {
            event.preventDefault();
            onNavigate(direction);
          }
        }}
      >
        <header>
          <div>
            <h2>收藏详情</h2>
            <p>
              {index + 1} / {total}
            </p>
          </div>
          <div className="favorite-details-nav">
            <button aria-label="上一张收藏" disabled={index <= 0 || moving} onClick={() => onNavigate(-1)}>
              <ChevronLeft size={18} />
            </button>
            <button aria-label="下一张收藏" disabled={index >= total - 1 || moving} onClick={() => onNavigate(1)}>
              <ChevronRight size={18} />
            </button>
            <button aria-label="关闭收藏详情" autoFocus onClick={onClose}>
              <X size={20} />
            </button>
          </div>
        </header>
        {notice}
        <div className="favorite-details-scroll">
          <GeneratedImagePreviewButton
            image={image}
            alt={metadata.prompt || "收藏图片"}
            ariaLabel="查看收藏原图"
            onOpen={() => {
              if (previewButtonRef.current) onPreview(previewButtonRef.current);
            }}
            buttonRef={previewButtonRef}
            imageClassName="object-contain"
            className="favorite-detail-preview"
          />
          <div className="favorite-detail-meta">
            <span>
              {image.width} × {image.height}
            </span>
            <span>{image.mimeType?.split("/")[1]?.toUpperCase() ?? "图片"}</span>
            <span>{formatDate(image.createdAt)}</span>
          </div>
          <section className="favorite-detail-section">
            <div className="favorite-section-heading">
              <h3>创作描述</h3>
              <button disabled={!metadata.prompt} onClick={() => void copyPrompt()}>
                <Copy size={14} />
                复制
              </button>
            </div>
            <p className="favorite-prompt">{metadata.prompt || "暂无描述"}</p>
            <p className="favorite-copy-status" role="status">
              {copyMessage}
            </p>
          </section>
          <section className="favorite-detail-section">
            <h3>生成信息</h3>
            <dl>
              <dt>模型</dt>
              <dd>{metadata.modelName || "—"}</dd>
              <dt>画面比例</dt>
              <dd>{metadata.aspectRatio}</dd>
              <dt>生成数量</dt>
              <dd>{metadata.quantity} 张</dd>
              <dt>所属项目</dt>
              <dd>
                <select
                  aria-label="图片所属项目"
                  id="favorite-project"
                  name="project"
                  disabled={moving}
                  value={image.projectId ?? ""}
                  onChange={async (event) => {
                    setMoving(true);
                    try {
                      await onAssign(event.target.value || null);
                    } finally {
                      setMoving(false);
                    }
                  }}
                >
                  <option value="">未分组</option>
                  {projects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.name}
                    </option>
                  ))}
                </select>
              </dd>
            </dl>
          </section>
          <div className="favorite-detail-links">
            <Link href={buildGenerateTaskPath(image.taskId)}>
              <MessageSquare size={15} />
              返回创作会话
              <ArrowUpRight size={14} />
            </Link>
            <Link href={`/images/${image.id}`}>
              完整详情
              <ArrowUpRight size={14} />
            </Link>
          </div>
        </div>
        <footer>
          <button className="favorite-primary" disabled={!metadata.prompt} onClick={onReuse}>
            <ArrowUpRight size={16} />
            复用描述
          </button>
          <button className="favorite-secondary" disabled={busy} onClick={onDownload}>
            <Download size={16} />
            {busy ? "下载中" : "下载"}
          </button>
          <button
            className="favorite-remove"
            aria-label="取消收藏"
            title="取消收藏"
            disabled={moving}
            onClick={onRemove}
          >
            <Heart size={17} fill="currentColor" />
          </button>
        </footer>
      </div>
    </dialog>
  );
}

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString("zh-CN");
}
