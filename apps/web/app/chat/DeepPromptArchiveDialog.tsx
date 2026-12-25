"use client";

import { useEffect, useRef, useState } from "react";
import { apiFetch, type Task } from "../../lib/api";
import styles from "./DeepPromptArchiveDialog.module.css";

type Targets = {
  linked: boolean;
  loginUrl: string;
  prompts: { id: string; title: string; status: string }[];
  source: { id: string; title: string; owned: boolean } | null;
};
export type ArchiveResult = {
  archiveId: string;
  archivePageUrl: string;
  promptPageUrl: string;
  status: string;
  deduplicated: boolean;
};

export function DeepPromptArchiveDialog({
  imageId,
  task,
  sourcePromptId,
  onClose,
  onSaved
}: {
  imageId: string;
  task: Task;
  sourcePromptId?: string;
  onClose: () => void;
  onSaved: (result: ArchiveResult) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [targets, setTargets] = useState<Targets | null>(null);
  const [mode, setMode] = useState<"draft" | "own" | "submission">("draft");
  const [promptId, setPromptId] = useState("");
  const [title, setTitle] = useState((task.userPrompt || task.prompt).slice(0, 80));
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const sourceId =
    sourcePromptId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sourcePromptId)
      ? sourcePromptId
      : undefined;

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setTargets(null);
    apiFetch<Targets>(
      "/api/deepprompt/archive-targets" + (sourceId ? "?sourcePromptId=" + encodeURIComponent(sourceId) : ""),
      {
        signal: controller.signal
      }
    )
      .then((data) => {
        if (controller.signal.aborted) return;
        setTargets(data);
        setPromptId(data.source?.owned ? data.source.id : (data.prompts[0]?.id ?? ""));
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "无法加载归档目标。");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [sourceId, reload]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (saving || loading || !targets?.linked) return;
    setSaving(true);
    setError("");
    try {
      const result = await apiFetch<ArchiveResult>(`/api/images/${encodeURIComponent(imageId)}/export-deepprompt`, {
        method: "POST",
        body: {
          mode,
          title: title.trim(),
          ...(mode === "own" ? { promptId } : mode === "submission" ? { promptId: targets.source?.id } : {}),
          ...(sourceId ? { sourcePromptId: sourceId } : {})
        }
      });
      onSaved(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "归档失败，请重试。");
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className={styles.dialog}
      aria-labelledby="archive-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!saving) onClose();
      }}
    >
      <form onSubmit={(event) => void save(event)}>
        <div className={styles.heading}>
          <h2 id="archive-title">存到 DeepPrompt</h2>
          <button type="button" onClick={onClose} disabled={saving} aria-label="关闭归档窗口">
            关闭
          </button>
        </div>
        <p className={styles.hint}>保存图片、实际生成描述和参数，方便下次继续创作。</p>
        {loading ? (
          <p role="status">正在加载我的提示词…</p>
        ) : targets?.linked ? (
          <>
            <fieldset className={styles.options} disabled={saving}>
              <legend>保存到哪里</legend>
              <label>
                <input type="radio" name="archive-mode" checked={mode === "draft"} onChange={() => setMode("draft")} />
                新建我的提示词草稿
              </label>
              <label>
                <input
                  type="radio"
                  name="archive-mode"
                  checked={mode === "own"}
                  disabled={!targets.prompts.length}
                  onChange={() => setMode("own")}
                />
                存入我的提示词
              </label>
              {targets.source && !targets.source.owned && (
                <label>
                  <input
                    type="radio"
                    name="archive-mode"
                    checked={mode === "submission"}
                    onChange={() => setMode("submission")}
                  />
                  向来源提示词投稿
                </label>
              )}
            </fieldset>
            {mode === "draft" && (
              <label className={styles.field}>
                草稿标题
                <input
                  required
                  maxLength={200}
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  disabled={saving}
                />
              </label>
            )}
            {mode === "own" && (
              <label className={styles.field}>
                我的提示词
                <select
                  value={promptId}
                  onChange={(event) => setPromptId(event.target.value)}
                  disabled={saving}
                  required
                >
                  {targets.prompts.map((prompt) => (
                    <option value={prompt.id} key={prompt.id}>
                      {prompt.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {mode === "submission" && <p>投稿至「{targets.source?.title}」，作者接受后才会加入其图库。</p>}
            <p className={styles.hint}>
              {mode === "draft"
                ? "先保存为草稿，在 DeepPrompt 编辑后可提交发布。"
                : "公开提示词新增图片后需要重新审核。"}
            </p>
            <details className={styles.metadata}>
              <summary>将一同保存的创作信息</summary>
              <p>
                {task.modelName} · {task.aspectRatio} · {task.quality}
              </p>
              <p className={styles.prompt}>{task.prompt}</p>
              {task.referenceImageId && <p>包含参考图关联记录。</p>}
            </details>
          </>
        ) : targets ? (
          <div>
            <p>请先在 DeepPrompt 使用 Imagora 登录，完成首次账号绑定。</p>
            <a href={targets.loginUrl} target="_blank" rel="noopener noreferrer">
              前往登录 / 绑定
            </a>
            <p className={styles.hint}>完成后返回此窗口，点击重新加载。图片会保留在 Imagora。</p>
          </div>
        ) : null}
        {error && (
          <p role="alert" className={styles.error}>
            {error}
          </p>
        )}
        <div className={styles.actions}>
          <button type="button" disabled={loading || saving} onClick={() => setReload((value) => value + 1)}>
            重新加载
          </button>
          <button
            type="submit"
            disabled={
              loading ||
              saving ||
              !targets?.linked ||
              (mode === "own" && !promptId) ||
              (mode === "draft" && !title.trim())
            }
          >
            {saving ? "正在保存…" : mode === "submission" ? "提交投稿" : "确认保存"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
