"use client";

import Link from "next/link";
import { useState } from "react";
import { Copy, Download, Heart, RotateCcw, Sparkles } from "lucide-react";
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
  onImageChange,
  onError,
  busy
}: {
  task: Task;
  images: GeneratedImage[];
  onPreview: (image: GeneratedImage) => void;
  onReuse: (task: Task) => void;
  onRetry: (task: Task) => void;
  onImageChange: (image: GeneratedImage) => void;
  onError: (message: string) => void;
  busy: boolean;
}) {
  const active = isActiveChatTask(task);
  const [working, setWorking] = useState<string | null>(null);
  async function run(key: string, operation: () => Promise<unknown>) {
    if (working) return;
    setWorking(key);
    try {
      await operation();
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : "操作失败，请重试。");
    } finally {
      setWorking(null);
    }
  }
  return (
    <article className="chat-turn" data-task-id={task.id}>
      <div className="chat-user-message">
        <p>{task.userPrompt || task.prompt}</p>
      </div>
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
          <button onClick={() => void run("copy", () => navigator.clipboard.writeText(task.userPrompt || task.prompt))}>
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
