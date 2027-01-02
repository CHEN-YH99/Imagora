"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  CircleX,
  ClipboardPaste,
  Copy,
  Download,
  ExternalLink,
  Heart,
  Pencil,
  RotateCcw,
  Sparkles,
  Upload
} from "lucide-react";
import { toast } from "sonner";
import {
  apiFetch,
  downloadGeneratedImage,
  formatCredits,
  getReferenceImage,
  resolveImageSrc,
  type GeneratedImage,
  type ReferenceImage,
  type Task
} from "../../lib/api";
import { GeneratedImagePreviewButton } from "../../components/GeneratedImagePreview";
import { GenerationProcessingPlaceholder, GenerationTaskActivity } from "../generate/components/GenerationProgress";
import { resolvePendingImageIndexes } from "../generate/generationState";
import { CHAT_GENERATED_IMAGE_DRAG_TYPE, isActiveChatTask } from "./chatState";
import { SafetyAppeal } from "./SafetyAppeal";
import { DeepPromptArchiveDialog } from "./DeepPromptArchiveDialog";

export function GenerationTurn({
  task,
  deepPromptId,
  referenceImageLabel,
  images,
  onPreview,
  onReuse,
  onEditImage,
  onRetry,
  onCancel,
  onFill,
  onResend,
  onImageChange,
  onError,
  busy,
  submitting
}: {
  task: Task;
  deepPromptId?: string;
  referenceImageLabel?: string;
  images: GeneratedImage[];
  onPreview: (image: GeneratedImage) => void;
  onReuse: (task: Task) => void;
  onEditImage: (imageId: string, task: Task) => Promise<void>;
  onRetry: (task: Task) => void;
  onCancel: (task: Task) => Promise<void>;
  onFill: (prompt: string, referenceImageId?: string) => void | Promise<void>;
  onResend: (task: Task, prompt: string) => Promise<boolean>;
  onImageChange: (image: GeneratedImage) => void;
  onError: (message: string) => void;
  busy: boolean;
  submitting: boolean;
}) {
  const active = isActiveChatTask(task);
  const [working, setWorking] = useState<string | null>(null);
  const [archiveImageId, setArchiveImageId] = useState<string | null>(null);
  const [exportedLinks, setExportedLinks] = useState<Record<string, string>>({});
  async function run<T>(key: string, operation: () => Promise<T>) {
    if (working) return;
    setWorking(key);
    try {
      return await operation();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "操作失败，请重试。";
      if (key.startsWith("export:")) toast.error(message);
      else onError(message);
    } finally {
      setWorking(null);
    }
  }
  function copyPrompt() {
    return run("copy", async () => {
      await navigator.clipboard.writeText(task.userPrompt || task.prompt);
      toast.success("提示词已复制");
    });
  }
  return (
    <article className="chat-turn" data-task-id={task.id}>
      <PromptMessage
        prompt={task.userPrompt || task.prompt}
        referenceImageId={task.referenceImageId}
        referenceImageLabel={referenceImageLabel}
        busy={busy}
        submitting={submitting}
        working={Boolean(working)}
        onCopy={copyPrompt}
        onFill={(prompt, referenceImageId) =>
          run("fill", async () => {
            await onFill(prompt, referenceImageId);
          })
        }
        onResend={(prompt) => run("resend", () => onResend(task, prompt))}
      />
      <div className="chat-reply">
        <div className="chat-reply-heading">
          <span className="chat-avatar">
            <Sparkles size={15} />
          </span>
          <span>Imagora</span>
          <span className="chat-muted">
            {task.referenceImageId
              ? "参考图编辑"
              : task.retryOfTaskId
                ? "重新生成"
                : task.parentTaskId
                  ? "继续创作"
                  : "图片创作"}
          </span>
        </div>
        <GenerationTaskActivity task={task} images={images} quantity={task.quantity} />
        {task.status === "PENDING" && (
          <div className="chat-turn-actions">
            <button
              type="button"
              disabled={Boolean(working)}
              onClick={() =>
                void run("cancel", async () => {
                  await onCancel(task);
                  toast.success("已取消排队，积分已退回");
                })
              }
            >
              <CircleX size={14} />
              {working === "cancel" ? "正在取消…" : "取消排队"}
            </button>
          </div>
        )}
        <div className={`chat-image-grid ${task.quantity === 1 ? "chat-image-single" : ""}`}>
          {images.map((image, index) => (
            <div key={image.id} className="chat-image-card">
              <GeneratedImagePreviewButton
                image={image}
                alt={`${task.userPrompt || task.prompt} · 第 ${index + 1} 张`}
                ariaLabel={`预览第 ${index + 1} 张图片`}
                onOpen={() => onPreview(image)}
                draggable={!busy && !submitting}
                onDragStart={(event) => {
                  event.dataTransfer.effectAllowed = "copy";
                  event.dataTransfer.setData(CHAT_GENERATED_IMAGE_DRAG_TYPE, image.id);
                }}
                title={!busy && !submitting ? "拖动到提示词输入框，设为参考图" : undefined}
                imageClassName="object-contain"
              />
              <div className="chat-image-actions">
                <button
                  disabled={Boolean(working)}
                  onClick={() => void run(`download:${image.id}`, () => downloadGeneratedImage(image.id))}
                >
                  <Download size={14} />
                  下载
                </button>
                <button
                  disabled={Boolean(working)}
                  aria-pressed={Boolean(image.favorite)}
                  onClick={() =>
                    void run(`favorite:${image.id}`, async () => {
                      const result = await apiFetch<{ favorite: boolean }>(`/api/images/${image.id}/favorite`, {
                        method: image.favorite ? "DELETE" : "POST",
                        body: {}
                      });
                      onImageChange({ ...image, favorite: result.favorite });
                    })
                  }
                >
                  <Heart size={14} fill={image.favorite ? "currentColor" : "none"} />
                  {image.favorite ? "已收藏" : "收藏"}
                </button>
                <Link href={`/images/${image.id}`}>详情</Link>
                <button
                  disabled={busy || submitting || Boolean(working)}
                  onClick={() => void run(`edit:${image.id}`, () => onEditImage(image.id, task))}
                >
                  <Pencil size={14} />
                  基于此图编辑
                </button>
                <button disabled={Boolean(working)} onClick={() => setArchiveImageId(image.id)}>
                  <Upload size={14} />
                  存到 DeepPrompt
                </button>
                {exportedLinks[image.id] && (
                  <a href={exportedLinks[image.id]} rel="noopener noreferrer" target="_blank">
                    <ExternalLink size={14} />
                    管理归档
                  </a>
                )}
              </div>
            </div>
          ))}
          {active &&
            resolvePendingImageIndexes(task, images.length).map((index) => (
              <GenerationProcessingPlaceholder
                key={index}
                index={index}
                processingAspectRatio={`${task.width} / ${task.height}`}
                task={task}
              />
            ))}
        </div>
        {task.status === "SUCCEEDED" && (task.refundedCredits ?? 0) > 0 && (
          <div className="chat-task-error" role="status">
            <p>
              本轮已完成 {task.progress?.savedImages ?? images.length} / {task.quantity} 张，部分图片未能生成。
            </p>
            <p>已退回 {formatCredits(task.refundedCredits!)}</p>
          </div>
        )}
        {!active && task.status !== "SUCCEEDED" && (
          <div className="chat-task-error" role="status">
            <p>{task.failureMessage || "这轮未能完成，描述已经保留。"}</p>
            {(task.refundedCredits ?? 0) > 0 && <p>已退回 {formatCredits(task.refundedCredits!)}</p>}
            {["FAILED", "BLOCKED"].includes(task.status) && (
              <button disabled={busy} onClick={() => onRetry(task)}>
                <RotateCcw size={14} />
                重试本轮
              </button>
            )}
          </div>
        )}
        {!active && task.status === "SUCCEEDED" && !images.length && (
          <p className="chat-muted">该轮图片已删除或暂不可见。</p>
        )}
        <SafetyAppeal visible={task.status === "BLOCKED"} taskId={task.id} />
        <div className="chat-turn-actions">
          <button onClick={() => onReuse(task)} disabled={busy}>
            <RotateCcw size={14} />
            复用描述
          </button>
          <button onClick={() => void copyPrompt()}>
            <Copy size={14} />
            复制
          </button>
          <details>
            <summary>生成参数</summary>
            <dl>
              <dt>模型</dt>
              <dd>{task.modelName}</dd>
              <dt>画面</dt>
              <dd>
                {task.aspectRatio} · {task.quantity} 张
              </dd>
              <dt>消耗</dt>
              <dd>{formatCredits(task.creditCost)}</dd>
            </dl>
            <p className="chat-final-prompt">{task.prompt}</p>
          </details>
        </div>
      </div>
      {archiveImageId && (
        <DeepPromptArchiveDialog
          imageId={archiveImageId}
          task={task}
          sourcePromptId={deepPromptId}
          onClose={() => setArchiveImageId(null)}
          onSaved={(result) => {
            setExportedLinks((old) => ({ ...old, [archiveImageId]: result.archivePageUrl }));
            setArchiveImageId(null);
            toast.success(
              result.deduplicated
                ? "这张图片已归档，可在 DeepPrompt 中管理"
                : result.status === "pending"
                  ? "投稿已提交，等待作者确认"
                  : "已保存到 DeepPrompt"
            );
          }}
        />
      )}
    </article>
  );
}

function PromptMessage({
  prompt,
  referenceImageId,
  referenceImageLabel = "图片1",
  busy,
  submitting,
  working,
  onCopy,
  onFill,
  onResend
}: {
  prompt: string;
  referenceImageId?: string | null;
  referenceImageLabel?: string;
  busy: boolean;
  submitting: boolean;
  working: boolean;
  onCopy: () => Promise<unknown>;
  onFill: (prompt: string, referenceImageId?: string) => void | Promise<void>;
  onResend: (prompt: string) => Promise<boolean | undefined>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(prompt);
  const [referenceImage, setReferenceImage] = useState<ReferenceImage | null>(null);
  const [referenceLoading, setReferenceLoading] = useState(Boolean(referenceImageId));
  const [referenceUnavailable, setReferenceUnavailable] = useState(false);
  const [referencePreviewFailed, setReferencePreviewFailed] = useState(false);
  const editButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let current = true;
    setReferenceImage(null);
    setReferencePreviewFailed(false);
    setReferenceUnavailable(false);
    if (!referenceImageId) {
      setReferenceLoading(false);
      return () => {
        current = false;
      };
    }
    setReferenceLoading(true);
    void getReferenceImage(referenceImageId)
      .then((image) => {
        if (current) setReferenceImage(image);
      })
      .catch(() => {
        if (current) setReferenceUnavailable(true);
      })
      .finally(() => {
        if (current) setReferenceLoading(false);
      });
    return () => {
      current = false;
    };
  }, [referenceImageId]);

  function closeEditor(focusComposer = false) {
    setEditing(false);
    requestAnimationFrame(() => {
      if (focusComposer) document.getElementById("chat-prompt")?.focus();
      else editButton.current?.focus();
    });
  }

  const referencePreview = referenceImageId ? (
    <div className="chat-reference-message" role="group" aria-label={`本轮参考图：${referenceImageLabel}`}>
      {referenceImage && !referencePreviewFailed ? (
        <img
          src={resolveImageSrc(referenceImage.publicUrl) ?? undefined}
          alt={`参考图 ${referenceImageLabel}`}
          onError={() => setReferencePreviewFailed(true)}
        />
      ) : (
        <span role="status">
          {referenceLoading
            ? "正在加载参考图…"
            : referenceUnavailable || referencePreviewFailed
              ? "参考图暂不可用，请重新上传。"
              : ""}
        </span>
      )}
      {referenceImage && <span className="chat-reference-message-name">{referenceImageLabel}</span>}
    </div>
  ) : null;

  return (
    <div className={`chat-user-message chat-prompt-message${editing ? " is-editing" : ""}`}>
      <div className="chat-prompt-actions" role="group" aria-label="提示词操作">
        <button
          type="button"
          className="chat-icon"
          aria-label="复制提示词"
          title="复制提示词"
          disabled={working || editing}
          onClick={() => void onCopy()}
        >
          <Copy size={18} />
        </button>
        <button
          ref={editButton}
          type="button"
          className="chat-icon"
          aria-label="编辑提示词"
          title="编辑提示词"
          aria-expanded={editing}
          disabled={working || submitting || editing}
          onClick={() => {
            setDraft(prompt);
            setEditing(true);
          }}
        >
          <Pencil size={18} />
        </button>
        <button
          type="button"
          className="chat-icon"
          aria-label="重发提示词"
          title="用当前生图配置重发"
          disabled={busy || submitting || working || editing}
          onClick={() => void onResend(prompt)}
        >
          <RotateCcw size={18} />
        </button>
        <button
          type="button"
          className="chat-icon"
          aria-label={referenceImageId ? "填入提示词并恢复参考图" : "填入输入框"}
          title={referenceImageId ? "填入提示词并恢复参考图" : "填入输入框"}
          disabled={working || submitting || editing}
          onClick={() => void onFill(prompt, referenceImageId ?? undefined)}
        >
          <ClipboardPaste size={18} />
        </button>
      </div>
      <div className={"chat-prompt-content" + (editing ? " is-editing" : "")}>
        {referencePreview}
        {editing ? (
          <form
            className="chat-prompt-editor"
            onSubmit={(event) => {
              event.preventDefault();
              void onResend(draft).then((sent) => {
                if (sent) closeEditor(true);
              });
            }}
          >
            <textarea
              autoFocus
              aria-label="编辑提示词"
              value={draft}
              rows={4}
              maxLength={7000}
              disabled={working || submitting}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !event.nativeEvent.isComposing && !working && !submitting) {
                  event.preventDefault();
                  closeEditor();
                }
              }}
            />
            <div className="chat-prompt-edit-actions">
              <button type="button" disabled={working || submitting} onClick={() => closeEditor()}>
                取消
              </button>
              <button className="chat-prompt-confirm" disabled={busy || submitting || working || !draft.trim()}>
                {working || submitting ? "正在发送…" : "确认并生图"}
              </button>
            </div>
          </form>
        ) : (
          <p>{prompt}</p>
        )}
      </div>
    </div>
  );
}
