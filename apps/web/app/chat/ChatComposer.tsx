"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUp, SlidersHorizontal, X } from "lucide-react";
import { formatCredits, formatImageApiChannelLabel } from "../../lib/api";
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
  const [settings, setSettings] = useState(false);
  const catalog = composer.catalogState.catalog;
  const channels = catalog.channels ?? [];
  const selectedChannel = channels.find((channel) => channel.id === composer.catalogState.selectedChannel);
  const catalogStatus = composer.catalogState.loading
    ? `正在加载${selectedChannel ? formatImageApiChannelLabel(selectedChannel) : "默认线路"}的模型目录…`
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
    composer.active ||
    !composer.prompt.trim() ||
    (authenticated && Boolean(composer.modelError || composer.promptError || composer.quote === null));
  return (
    <div className="chat-composer-wrap">
      <form
        className="chat-composer"
        onSubmit={(event) => {
          event.preventDefault();
          void composer.submit();
        }}
      >
        {composer.parent && (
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
          placeholder={composer.parent ? "继续描述你的想法，或提出新的修改要求…" : "描述你想创作的图片…"}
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
            disabled={blocked}
          >
            <ArrowUp size={20} />
          </button>
        </div>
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
              : composer.promptError ||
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
    </div>
  );
}
