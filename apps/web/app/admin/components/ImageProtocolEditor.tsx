"use client";

import { parseImageChannelProtocol, type ImageChannelProtocol } from "@imagora/shared";

const urlPreset: ImageChannelProtocol = { version: 1, generationPath: "/images/generations", responseFormat: "url" };
const asyncPreset: ImageChannelProtocol = {
  ...urlPreset,
  extraBody: { async: true },
  result: { path: "data.*.url", format: "url" },
  polling: {
    path: "",
    taskIdPath: "id",
    statusPath: "status",
    pendingStatuses: ["pending", "running"],
    successStatuses: ["succeeded"],
    failureStatuses: ["failed"],
    intervalMs: 2000,
    timeoutMs: 300000
  }
};

export function parseImageProtocolEditor(value: string): ImageChannelProtocol | null {
  if (!value.trim()) return null;
  return parseImageChannelProtocol(JSON.parse(value)) ?? null;
}

/** 配置文本只在管理员表单中编辑；所有值保存前由共享契约校验。 */
export function ImageProtocolEditor({
  value,
  onChange,
  label,
  disabled
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  disabled?: boolean;
}) {
  let config: ImageChannelProtocol | null = null;
  try {
    config = value.trim() ? JSON.parse(value) : null;
  } catch {
    /* JSON 编辑期间仍保留文本。 */
  }
  const update = (patch: Partial<ImageChannelProtocol>) => {
    const next = { ...(config ?? { version: 1 }), ...patch };
    const hasSettings = Object.entries(next).some(([key, value]) => key !== "version" && value !== undefined);
    onChange(hasSettings ? JSON.stringify(next, null, 2) : "");
  };
  return (
    <fieldset disabled={disabled} className="grid min-w-0 gap-3 rounded-xl border border-white/15 p-3 sm:grid-cols-2">
      <legend className="px-1 text-sm text-white/75">{label}</legend>
      <label className="grid gap-1.5 text-sm text-white/75">
        协议模板
        <select
          aria-label={`${label}协议模板`}
          value={!value.trim() ? "legacy" : config?.polling ? "async" : "custom"}
          onChange={(event) => {
            const selection = event.target.value;
            onChange(
              selection === "legacy" ? "" : JSON.stringify(selection === "async" ? asyncPreset : urlPreset, null, 2)
            );
          }}
          className="focus-ring min-w-0 rounded-xl border border-white/15 bg-black/20 px-3 py-2"
        >
          <option value="legacy">沿用现有 Images 协议</option>
          <option value="custom">同步返回图片 URL</option>
          <option value="async">异步任务返回图片 URL</option>
        </select>
      </label>
      <label className="grid gap-1.5 text-sm text-white/75">
        图片返回格式
        <select
          aria-label={`${label}图片返回格式`}
          value={config?.responseFormat ?? "b64_json"}
          onChange={(event) => update({ responseFormat: event.target.value as "url" | "b64_json" })}
          className="focus-ring min-w-0 rounded-xl border border-white/15 bg-black/20 px-3 py-2"
        >
          <option value="b64_json">Base64 图片数据</option>
          <option value="url">图片 URL</option>
        </select>
      </label>
      <label className="grid gap-1.5 text-sm text-white/75">
        生成接口路径
        <input
          aria-label={`${label}生成接口路径`}
          value={config?.generationPath ?? "/images/generations"}
          onChange={(event) => update({ generationPath: event.target.value })}
          className="focus-ring min-w-0 rounded-xl border border-white/15 bg-black/20 px-3 py-2"
        />
      </label>
      <label className="grid gap-1.5 text-sm text-white/75">
        模型目录路径
        <input
          aria-label={`${label}模型目录路径`}
          value={config?.modelsPath ?? "/models"}
          onChange={(event) => update({ modelsPath: event.target.value })}
          className="focus-ring min-w-0 rounded-xl border border-white/15 bg-black/20 px-3 py-2"
        />
      </label>
      <label className="grid gap-1.5 text-sm text-white/75 sm:col-span-2">
        图生图接口路径（可选）
        <input
          aria-label={`${label}图生图接口路径`}
          value={config?.editPath ?? ""}
          onChange={(event) => update({ editPath: event.target.value || undefined })}
          placeholder="填写服务商提供的相对路径，以 / 开头"
          className="focus-ring min-w-0 rounded-xl border border-white/15 bg-black/20 px-3 py-2"
        />
      </label>
      {config?.polling && (
        <p className="text-xs text-amber-200 sm:col-span-2">
          异步模板中的字段和状态只是示例。请在高级配置中填写服务商实际的查询路径（包含 {"{taskId}"}）、任务
          ID、状态及图片字段，填写完整后才能保存。
        </p>
      )}
      <details className="min-w-0 sm:col-span-2">
        <summary className="cursor-pointer text-sm text-white/70">高级配置：编码、参数映射、固定参数与任务查询</summary>
        <label className="mt-2 grid min-w-0 gap-2 text-xs text-white/60">
          JSON 配置（留空沿用现有协议，不要填写 API Key）
          <textarea
            aria-label={`${label}高级配置`}
            rows={10}
            maxLength={24000}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            spellCheck={false}
            className="focus-ring min-w-0 w-full rounded-xl border border-white/15 bg-black/20 p-3 font-mono text-xs"
          />
        </label>
        <p className="mt-2 text-xs leading-5 text-white/50">
          requestEncoding 可选 json 或 form；requestFields 将标准字段映射到服务商字段（null 表示省略）；extraBody
          添加固定参数；result.path 支持 data[0].url、data.*.url 等路径。接口路径相对于 Base
          URL，不能跨站点。试连只验证模型目录，不会付费生成图片。
        </p>
      </details>
    </fieldset>
  );
}
