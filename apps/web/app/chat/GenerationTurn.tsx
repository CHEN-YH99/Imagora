"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { ClipboardPaste, Copy, Download, Heart, Pencil, RotateCcw, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { apiFetch, downloadGeneratedImage, formatCredits, type GeneratedImage, type Task } from "../../lib/api";
import { GeneratedImagePreviewButton } from "../../components/GeneratedImagePreview";
import { GenerationProcessingPlaceholder, GenerationTaskActivity } from "../generate/components/GenerationProgress";
import { resolvePendingImageIndexes } from "../generate/generationState";
import { isActiveChatTask } from "./chatState";
import { SafetyAppeal } from "./SafetyAppeal";

export function GenerationTurn({
  task,
  images,
  onPreview,
  onReuse,
  onRetry,
  onFill,
  onResend,
  onImageChange,
  onError,
  busy,
  submitting
}: {
  task: Task;
  images: GeneratedImage[];
  onPreview: (image: GeneratedImage) => void;
  onReuse: (task: Task) => void;
  onRetry: (task: Task) => void;
  onFill: (prompt: string) => void;
  onResend: (task: Task, prompt: string) => Promise<boolean>;
  onImageChange: (image: GeneratedImage) => void;
  onError: (message: string) => void;
  busy: boolean;
  submitting: boolean;
}) {
  const active = isActiveChatTask(task);
  const [working, setWorking] = useState<string | null>(null);
  async function run<T>(key: string, operation: () => Promise<T>) {
    if (working) return;
    setWorking(key);
    try {
      return await operation();
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : "操作失败，请重试。");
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
        busy={busy}
        submitting={submitting}
        working={Boolean(working)}
        onCopy={copyPrompt}
        onFill={onFill}
        onResend={(prompt) => run("resend", () => onResend(task, prompt))}
      />
      <div className="chat-reply">
        <div className="chat-reply-heading">
          <span className="chat-avatar">
            <Sparkles size={15} />
          </span>
          <span>Imagora</span>
          <span className="chat-muted">
            {task.retryOfTaskId ? "重新生成" : task.parentTaskId ? "继续创作" : "图片创作"}
          </span>
        </div>
        <GenerationTaskActivity task={task} images={images} quantity={task.quantity} />
        <div className={`chat-image-grid ${task.quantity === 1 ? "chat-image-single" : ""}`}>
          {images.map((image, index) => (
            <div key={image.id} className="chat-image-card">
              <GeneratedImagePreviewButton
                image={image}
                alt={`${task.userPrompt || task.prompt} · 第 ${index + 1} 张`}
                ariaLabel={`预览第 ${index + 1} 张图片`}
                onOpen={() => onPreview(image)}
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
    </article>
  );
}

function PromptMessage({
  prompt,
  busy,
  submitting,
  working,
  onCopy,
  onFill,
  onResend
}: {
  prompt: string;
  busy: boolean;
  submitting: boolean;
  working: boolean;
  onCopy: () => Promise<unknown>;
  onFill: (prompt: string) => void;
  onResend: (prompt: string) => Promise<boolean | undefined>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(prompt);
  const editButton = useRef<HTMLButtonElement>(null);

  function closeEditor(focusComposer = false) {
    setEditing(false);
    requestAnimationFrame(() => {
      if (focusComposer) document.getElementById("chat-prompt")?.focus();
      else editButton.current?.focus();
    });
  }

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
          aria-label="填入输入框"
          title="填入输入框"
          disabled={working || submitting || editing}
          onClick={() => onFill(prompt)}
        >
          <ClipboardPaste size={18} />
        </button>
      </div>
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
  );
}
