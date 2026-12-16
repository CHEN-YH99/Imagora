"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUp, ImagePlus, SlidersHorizontal, X } from "lucide-react";
import { formatCredits, formatImageApiChannelLabel, resolveImageSrc } from "../../lib/api";
import { ChatDialog } from "./ChatDialog";
import { CHAT_GENERATED_IMAGE_DRAG_TYPE } from "./chatState";
import type { useChatComposer } from "./useChatComposer";

export function ChatComposer({
  composer,
  authenticated,
  loading
}: {
  composer: ReturnType<typeof useChatComposer>;
  authenticated: boolean;
  loading: boolean;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [preview, setPreview] = useState(false);
  const [settings, setSettings] = useState(false);
  const catalog = composer.catalogState.catalog;
  const channels = catalog.channels ?? [];
  const showEditingWarning = composer.editingUnsupported && !composer.referenceBusy && !composer.referenceError;
  const selectedChannel = channels.find((channel) => channel.id === composer.catalogState.selectedChannel);
  const selectedChannelLabel = selectedChannel ? formatImageApiChannelLabel(selectedChannel) : "默认线路";
  const selectedModelLabel = composer.selectedModel?.label ?? "当前模型";
  const showModelEditingNotice =
    !composer.catalogState.loading &&
    Boolean(composer.selectedModel) &&
    !composer.selectedModel?.supportsImageEditing &&
    !composer.referenceImageId &&
    !composer.referenceBusy &&
    !composer.referenceError;
  const catalogStatus = composer.catalogState.loading
    ? `正在加载${selectedChannelLabel}的模型目录…`
    : catalog.manualModel
      ? `${composer.catalogState.error ?? "模型目录暂不可用。"} 当前使用手动型号 ${catalog.manualModel}，该型号未经目录验证。`
      : catalog.error && catalog.models.length
        ? `${catalog.models.length} 个可用模型。${catalog.error}`
        : catalog.error
          ? catalog.error
          : catalog.models.length
            ? `当前线路有 ${catalog.models.length} 个可用模型${catalog.updatedAt ? ` · 最近更新 ${new Date(catalog.updatedAt).toLocaleString()}` : ""}。`
            : "该线路暂无可用生图模型，可刷新目录或选择其他线路。";
  useEffect(() => {
    if (!input.current) return;
    input.current.style.height = "auto";
    input.current.style.height = `${Math.min(160, input.current.scrollHeight)}px`;
  }, [composer.prompt]);
  const blocked =
    loading ||
    !composer.draftReady ||
    composer.submitting ||
    composer.referenceBusy ||
    Boolean(composer.referenceError) ||
    composer.active ||
    !composer.prompt.trim() ||
    (authenticated && Boolean(composer.modelError || composer.promptError || composer.quote === null));
  return (
    <div className="chat-composer-wrap">
      <form
        className="chat-composer"
        data-dragging={dragging || undefined}
        onDragOver={(event) => {
          if (
            !event.dataTransfer.types.includes("Files") &&
            !event.dataTransfer.types.includes(CHAT_GENERATED_IMAGE_DRAG_TYPE)
          )
            return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
          setDragging(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false);
        }}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          const generatedImageId = event.dataTransfer.getData(CHAT_GENERATED_IMAGE_DRAG_TYPE);
          if (generatedImageId) void composer.useGeneratedImageAsReference(generatedImageId);
          else if (event.dataTransfer.files.length) void composer.attachReference(Array.from(event.dataTransfer.files));
        }}
        onPaste={(event) => {
          const files = Array.from(event.clipboardData.files);
          if (!files.length) return;
          event.preventDefault();
          void composer.attachReference(files);
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void composer.submit();
        }}
      >
        {dragging && (
          <div className="chat-reference-drop" aria-hidden="true">
            <span className="chat-reference-drop-content">
              <ImagePlus size={18} />
              <span>松开将图片设为参考图</span>
            </span>
          </div>
        )}
        {(composer.referenceImageId || composer.referenceBusy || composer.referenceError) && (
          <div className="chat-reference" aria-busy={composer.referenceBusy}>
            {composer.referenceImage && (
              <button
                type="button"
                className="chat-reference-preview"
                aria-label="预览参考图"
                onClick={() => setPreview(true)}
              >
                <img
                  src={resolveImageSrc(composer.referenceImage.publicUrl) ?? undefined}
                  alt="参考图"
                  width={56}
                  height={56}
                />
              </button>
            )}
            <div className="chat-reference-info" role="status">
              {showEditingWarning ? (
                <div className="chat-reference-warning">
                  <strong id="chat-editing-warning">
                    当前分组「{selectedChannelLabel}」下的「{selectedModelLabel}」不支持图生图
                  </strong>
                  {channels.length > 1 && !settings && (
                    <button type="button" disabled={composer.submitting} onClick={() => setSettings(true)}>
                      切换线路
                    </button>
                  )}
                </div>
              ) : (
                <strong>{composer.referenceBusy ? "正在读取并审核参考图…" : "图生图 · 单张参考图"}</strong>
              )}
              <span>
                {composer.referenceError ||
                  composer.referenceImageLabel ||
                  "参考图暂不可用，请重新上传或移除。"}
              </span>
            </div>
            <button
              type="button"
              className="chat-text-button"
              disabled={composer.submitting || composer.referenceBusy}
              onClick={() => fileInput.current?.click()}
            >
              更换
            </button>
            <button
              type="button"
              className="chat-icon"
              aria-label="移除参考图"
              disabled={composer.submitting}
              onClick={composer.clearReference}
            >
              <X size={16} />
            </button>
          </div>
        )}
        {composer.parent && !composer.referenceImageId && (
          <div className="chat-context">
            <span>基于描述：{composer.parent.userPrompt || composer.parent.prompt}</span>
            <button type="button" className="chat-icon" onClick={composer.clearParent} aria-label="清除描述关联">
              <X size={14} />
            </button>
          </div>
        )}
        <textarea
          ref={input}
          id="chat-prompt"
          aria-label="图片描述"
          placeholder={
            composer.referenceImageId
              ? "描述你希望怎样修改参考图…"
              : composer.parent
                ? "继续描述你的想法，或提出新的修改要求…"
                : "描述你想创作的图片…"
          }
          value={composer.prompt}
          aria-invalid={Boolean(composer.promptError)}
          rows={2}
          disabled={loading || !composer.draftReady || composer.submitting}
          onChange={(event) => composer.setPrompt(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault();
              if (!blocked) void composer.submit();
            }
          }}
        />
        <div className="chat-composer-controls">
          <input
            ref={fileInput}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            hidden
            aria-label="选择参考图文件"
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = "";
              if (files.length) void composer.attachReference(files);
            }}
          />
          <button
            type="button"
            className="chat-icon"
            aria-label="上传参考图"
            aria-describedby={showModelEditingNotice ? "chat-model-capability" : undefined}
            title="单张 JPG / PNG / WebP，最大 5 MB；也可拖拽或粘贴"
            disabled={loading || !composer.draftReady || composer.submitting || composer.referenceBusy}
            onClick={() => fileInput.current?.click()}
          >
            <ImagePlus size={18} />
          </button>
          <label className="chat-model">
            <span className="sr-only">模型</span>
            <select
              className="image-model-select"
              aria-label="模型"
              value={composer.model}
              disabled={
                composer.catalogState.loading || !composer.catalogState.catalog.models.length || composer.submitting
              }
              onChange={(event) => composer.selectModel(event.target.value)}
            >
              {!composer.selectedModel && (
                <option value={composer.model} disabled>
                  {composer.catalogState.loading
                    ? "正在加载模型…"
                    : catalog.models.length
                      ? "所选模型不可用，请重新选择"
                      : catalog.error
                        ? "该线路模型目录不可用"
                        : "该线路暂无可用模型"}
                </option>
              )}
              {composer.catalogState.catalog.models.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="sr-only">画面比例</span>
            <select
              aria-label="画面比例"
              value={composer.aspectRatio}
              onChange={(event) => composer.setAspectRatio(event.target.value)}
              disabled={composer.submitting}
            >
              {(composer.selectedModel?.aspectRatios.length
                ? composer.selectedModel.aspectRatios
                : [composer.aspectRatio]
              ).map((ratio) => (
                <option key={ratio}>{ratio}</option>
              ))}
            </select>
          </label>
          <label>
            <span className="sr-only">生成数量</span>
            <select
              aria-label="生成数量"
              value={composer.quantity}
              onChange={(event) => composer.setQuantity(Number(event.target.value))}
              disabled={composer.submitting}
            >
              {Array.from({ length: composer.selectedModel?.maxQuantity ?? 4 }, (_, index) => (
                <option key={index} value={index + 1}>
                  {index + 1} 张
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="chat-icon"
            aria-label="生成设置"
            aria-expanded={settings}
            onClick={() => setSettings(!settings)}
          >
            <SlidersHorizontal size={17} />
          </button>
          <button
            type="submit"
            className="chat-send"
            aria-label={composer.submitting ? "正在发送" : "发送生成"}
            aria-describedby={showEditingWarning ? "chat-editing-warning" : undefined}
            disabled={blocked}
          >
            <ArrowUp size={20} />
          </button>
        </div>
        {showModelEditingNotice && (
          <div
            id="chat-model-capability"
            className="chat-model-capability"
            role="status"
            aria-live="polite"
          >
            <span>
              当前分组「{selectedChannelLabel}」下的「{selectedModelLabel}」不支持图生图。
              切换支持图生图的模型或 API 线路后即可上传参考图。
            </span>
            {channels.length > 1 && (
              <button type="button" onClick={() => setSettings(true)}>
                切换线路
              </button>
            )}
          </div>
        )}
        {settings && (
          <div className="chat-settings" aria-busy={composer.catalogState.loading}>
            <label>
              API 线路
              <select
                aria-label="API 线路"
                value={composer.catalogState.selectedChannel}
                disabled={composer.submitting || !channels.length}
                onChange={(event) => composer.selectChannel(event.target.value)}
              >
                {channels.map((channel) => (
                  <option key={channel.id} value={channel.id}>
                    {formatImageApiChannelLabel(channel)}
                  </option>
                ))}
              </select>
            </label>
            {!channels.length && !composer.catalogState.loading ? <span>当前没有可选 API 线路</span> : null}
            <button
              type="button"
              className="chat-text-button"
              disabled={composer.catalogState.loading || composer.submitting}
              onClick={composer.catalogState.refresh}
            >
              {composer.catalogState.loading ? "正在加载模型…" : "刷新模型目录"}
            </button>
            <p
              className="chat-settings-catalog"
              role={composer.catalogState.error ? "alert" : "status"}
              aria-live="polite"
            >
              {catalogStatus}
              {selectedChannel?.kind === "temporary" ? " 临时线路关闭或过期后会自动返回默认线路。" : ""}
            </p>
          </div>
        )}
      </form>
      <div className="chat-composer-hint" aria-live="polite">
        <span>
          {composer.submitting
            ? "正在提交，请稍候…"
            : composer.active
              ? "本轮正在生成，你可以先编写下一轮描述。"
              : (composer.referenceBusy ? "正在上传并审核参考图，请稍候…" : composer.referenceError) ||
                composer.promptError ||
                composer.catalogState.error ||
                composer.modelError ||
                composer.quoteError ||
                (!authenticated
                  ? "登录后即可保存对话并生成图片"
                  : composer.quote !== null
                    ? `本次预计 ${formatCredits(composer.quote)}`
                    : composer.prompt
                      ? "正在获取报价…"
                      : "描述画面，开启创作")}
        </span>
        {composer.quoteError ? (
          <button type="button" onClick={composer.refreshQuote}>
            重试报价
          </button>
        ) : (
          <span className="chat-key-hint">Shift + Enter 换行</span>
        )}
      </div>
      {preview && composer.referenceImage && (
        <ChatDialog title="参考图预览" onClose={() => setPreview(false)}>
          <img
            className="chat-reference-full"
            src={resolveImageSrc(composer.referenceImage.publicUrl) ?? undefined}
            alt={`参考图 ${composer.referenceImageLabel ?? "图片1"}`}
          />
        </ChatDialog>
      )}
    </div>
  );
}
