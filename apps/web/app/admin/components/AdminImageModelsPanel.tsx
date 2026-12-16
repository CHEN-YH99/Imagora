"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { apiFetch, type ImageModelCatalog } from "../../../lib/api";
import { closeImageChannelLease } from "../../../lib/api/client";
import {
  beginImageChannelSession,
  confirmImageChannelSession,
  getImageChannelSession,
  notifyImageChannelCatalogChanged,
  IMAGE_CHANNEL_SESSION_CLEARED_EVENT
} from "../../../lib/imageChannelSession";
import { readImageChannelUrlHistory, rememberImageChannelUrl } from "../../../lib/imageChannelHistory";
import { Panel } from "../../../components/AppFrame";
import type { ImageChannelProtocol } from "@imagora/shared";
import { ImageProtocolEditor, parseImageProtocolEditor } from "./ImageProtocolEditor";

type CatalogStatus = ImageModelCatalog & {
  customChannel: { baseUrl: string; apiKeyConfigured: boolean; protocol?: ImageChannelProtocol };
  customModels: ImageModelCatalog["models"];
  manualModel?: string | null;
  discovery: {
    enabled: boolean;
    primaryChannel: string | null;
    updatedAt: string | null;
    channels: Array<{ name: string; updatedAt: string | null; error: string | null }>;
  };
};

type PersistentImageChannel = {
  name: string;
  baseUrl: string;
  priority: number;
  enabled: boolean;
  apiKeyConfigured: boolean;
  manualModel: string | null;
  protocol?: ImageChannelProtocol | null;
  lastVerifiedAt: string | null;
  models: ImageModelCatalog["models"];
  discovery: { name: string; updatedAt: string | null; error: string | null };
};

type PersistentImageChannelsResponse = { channels: PersistentImageChannel[] };

type PersistentChannelDraft = {
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  priority: string;
  enabled: boolean;
  protocol: string;
};

const emptyPersistentChannelDraft: PersistentChannelDraft = {
  name: "",
  baseUrl: "",
  apiKey: "",
  model: "",
  priority: "50",
  enabled: true,
  protocol: ""
};

export function AdminImageModelsPanel() {
  const [data, setData] = useState<CatalogStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("gpt-image-2.6");
  const [protocol, setProtocol] = useState("");
  const [urlHistory, setUrlHistory] = useState<string[]>([]);
  const [persistentChannels, setPersistentChannels] = useState<PersistentImageChannel[]>([]);
  const [persistentChannelsLoading, setPersistentChannelsLoading] = useState(true);
  const [persistentFormOpen, setPersistentFormOpen] = useState(false);
  const [editingPersistentChannel, setEditingPersistentChannel] = useState<string | null>(null);
  const [persistentDraft, setPersistentDraft] = useState<PersistentChannelDraft>(emptyPersistentChannelDraft);
  const [persistentBusy, setPersistentBusy] = useState(false);
  const [persistentError, setPersistentError] = useState<string | null>(null);
  const [persistentMessage, setPersistentMessage] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const apiKeyInput = useRef<HTMLInputElement>(null);
  const mounted = useRef(true);
  const requestSequence = useRef(0);
  const submissionController = useRef<AbortController | null>(null);
  useEffect(() => {
    mounted.current = true;
    let active = true;
    const sequence = requestSequence.current;
    setUrlHistory(readImageChannelUrlHistory());
    function clearTemporaryChannel(event: Event) {
      requestSequence.current += 1;
      submissionController.current?.abort();
      submissionController.current = null;
      setApiKey("");
      if (apiKeyInput.current) apiKeyInput.current.value = "";
      setSaving(false);
      setBusy(false);
      setError(null);
      setMessage(
        (event as CustomEvent<{ reason: string }>).detail.reason === "expired"
          ? "临时线路已过期，请重新填写 API Key 并启用。"
          : null
      );
      setData((current) =>
        current
          ? {
              ...current,
              customChannel: { baseUrl: "", apiKeyConfigured: false },
              customModels: [],
              manualModel: null,
              discovery: {
                ...current.discovery,
                channels: current.discovery.channels.filter((channel) => !channel.name.startsWith("admin-custom-"))
              }
            }
          : null
      );
    }
    window.addEventListener(IMAGE_CHANNEL_SESSION_CLEARED_EVENT, clearTemporaryChannel);
    void apiFetch<CatalogStatus>("/api/admin/generation/models")
      .then((result) => {
        if (active && sequence === requestSequence.current) {
          setData(result);
          setBaseUrl(result.customChannel.baseUrl);
          setProtocol(result.customChannel.protocol ? JSON.stringify(result.customChannel.protocol, null, 2) : "");
          if (result.manualModel) setModel(result.manualModel);
        }
      })
      .catch(() => {
        if (active && sequence === requestSequence.current) setError("模型同步状态加载失败。");
      });
    void apiFetch<PersistentImageChannelsResponse>("/api/admin/generation/channels")
      .then((result) => {
        if (active) setPersistentChannels(result.channels);
      })
      .catch(() => {
        if (active) setPersistentError("持久线路加载失败，请刷新页面重试。");
      })
      .finally(() => {
        if (active) setPersistentChannelsLoading(false);
      });
    return () => {
      active = false;
      mounted.current = false;
      window.removeEventListener(IMAGE_CHANNEL_SESSION_CLEARED_EVENT, clearTemporaryChannel);
    };
  }, []);

  async function synchronize() {
    if (busy) return;
    setBusy(true);
    setError(null);
    const sequence = requestSequence.current;
    try {
      const result = await apiFetch<CatalogStatus>("/api/admin/generation/models/refresh", { method: "POST" });
      if (mounted.current && sequence === requestSequence.current) setData(result);
    } catch {
      if (mounted.current && sequence === requestSequence.current) setError("同步请求失败，请稍后重试。");
    } finally {
      setBusy(false);
    }
  }

  async function saveCustomChannel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const submittedBaseUrl = baseUrl;
    const submittedApiKey = apiKey.trim();
    const submittedModel = model.trim();
    let selectedProtocol: ImageChannelProtocol | null;
    try {
      selectedProtocol = parseImageProtocolEditor(protocol);
    } catch (error) {
      setError(error instanceof Error ? error.message : "接口协议配置无效。");
      return;
    }
    if (!submittedApiKey) {
      setError("每次启用线路都需要填写 API Key。");
      return;
    }
    void closeImageChannelLease("replaced");
    const leaseId = beginImageChannelSession();
    const sequence = ++requestSequence.current;
    const controller = new AbortController();
    submissionController.current = controller;
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const result = await apiFetch<CatalogStatus>("/api/admin/generation/channel", {
        method: "POST",
        body: {
          baseUrl: submittedBaseUrl,
          apiKey: submittedApiKey,
          leaseId,
          model: submittedModel || undefined,
          protocol: selectedProtocol
        },
        signal: controller.signal,
        timeoutMs: 60_000
      });
      if (!confirmImageChannelSession(leaseId)) return;
      const history = rememberImageChannelUrl(result.customChannel.baseUrl);
      if (!mounted.current || sequence !== requestSequence.current) return;
      setData(result);
      setUrlHistory(history);
      setBaseUrl(result.customChannel.baseUrl);
      setApiKey("");
      if (!result.manualModel) {
        setMessage(`接口验证通过，已发现 ${result.customModels.length} 个生图模型。本标签页内可切换到生成页使用。`);
      }
    } catch (saveError) {
      if (getImageChannelSession()?.leaseId !== leaseId) return;
      void closeImageChannelLease("save-failed", leaseId);
      if (mounted.current) {
        setError(saveError instanceof Error ? saveError.message : "接口启用失败，请检查设置后重试。");
      }
    } finally {
      if (submissionController.current === controller) submissionController.current = null;
      if (mounted.current && sequence === requestSequence.current) setSaving(false);
    }
  }

  function startPersistentChannelCreate() {
    setEditingPersistentChannel(null);
    setPersistentDraft(emptyPersistentChannelDraft);
    setPersistentFormOpen(true);
    setPersistentError(null);
    setPersistentMessage(null);
  }

  function startPersistentChannelEdit(channel: PersistentImageChannel) {
    setEditingPersistentChannel(channel.name);
    setPersistentDraft({
      name: channel.name,
      baseUrl: channel.baseUrl,
      apiKey: "",
      model: channel.manualModel ?? "",
      priority: String(channel.priority),
      enabled: channel.enabled,
      protocol: channel.protocol ? JSON.stringify(channel.protocol, null, 2) : ""
    });
    setPersistentFormOpen(true);
    setPersistentError(null);
    setPersistentMessage(null);
  }

  function closePersistentForm() {
    setPersistentFormOpen(false);
    setEditingPersistentChannel(null);
    setPersistentDraft(emptyPersistentChannelDraft);
  }

  async function savePersistentChannel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    let selectedProtocol: ImageChannelProtocol | null;
    try {
      selectedProtocol = parseImageProtocolEditor(persistentDraft.protocol);
    } catch (error) {
      setPersistentError(error instanceof Error ? error.message : "接口协议配置无效。");
      return;
    }
    if (persistentBusy) return;
    const apiKeyValue = persistentDraft.apiKey.trim();
    const body = {
      baseUrl: persistentDraft.baseUrl.trim(),
      model: persistentDraft.model.trim(),
      priority: Number(persistentDraft.priority),
      enabled: persistentDraft.enabled,
      protocol: selectedProtocol,
      ...(apiKeyValue ? { apiKey: apiKeyValue } : {})
    };
    if (!editingPersistentChannel && !apiKeyValue) {
      setPersistentError("新建持久线路需要填写 API Key。");
      return;
    }
    setPersistentBusy(true);
    setPersistentError(null);
    setPersistentMessage(null);
    try {
      const result = editingPersistentChannel
        ? await apiFetch<PersistentImageChannelsResponse>(
            `/api/admin/generation/channels/${encodeURIComponent(editingPersistentChannel)}`,
            { method: "PATCH", body, timeoutMs: 60_000 }
          )
        : await apiFetch<PersistentImageChannelsResponse>("/api/admin/generation/channels", {
            method: "POST",
            body: { ...body, name: persistentDraft.name.trim() },
            timeoutMs: 60_000
          });
      if (!mounted.current) return;
      setPersistentChannels(result.channels);
      closePersistentForm();
      notifyImageChannelCatalogChanged();
      setPersistentMessage("持久线路已保存，创作页会自动刷新线路与模型目录；API Key 不会再次显示。");
    } catch (saveError) {
      if (mounted.current) {
        setPersistentError(saveError instanceof Error ? saveError.message : "线路保存失败，请检查配置后重试。");
      }
    } finally {
      if (mounted.current) setPersistentBusy(false);
    }
  }

  async function runPersistentChannelTest(channel: PersistentImageChannel) {
    if (persistentBusy) return;
    setPersistentBusy(true);
    setPersistentError(null);
    setPersistentMessage(null);
    try {
      const result = await apiFetch<PersistentImageChannelsResponse>(
        `/api/admin/generation/channels/${encodeURIComponent(channel.name)}/test`,
        { method: "POST", timeoutMs: 60_000 }
      );
      if (!mounted.current) return;
      setPersistentChannels(result.channels);
      notifyImageChannelCatalogChanged();
      setPersistentMessage(`线路 ${channel.name} 验证通过。`);
    } catch (testError) {
      if (mounted.current) {
        setPersistentError(testError instanceof Error ? testError.message : `线路 ${channel.name} 验证失败。`);
      }
    } finally {
      if (mounted.current) setPersistentBusy(false);
    }
  }

  async function setPersistentChannelEnabled(channel: PersistentImageChannel, enabled: boolean) {
    if (persistentBusy) return;
    setPersistentBusy(true);
    setPersistentError(null);
    setPersistentMessage(null);
    try {
      const result = await apiFetch<PersistentImageChannelsResponse>(
        `/api/admin/generation/channels/${encodeURIComponent(channel.name)}`,
        { method: "PATCH", body: { enabled }, timeoutMs: 60_000 }
      );
      if (!mounted.current) return;
      setPersistentChannels(result.channels);
      notifyImageChannelCatalogChanged();
      setPersistentMessage(`线路 ${channel.name} 已${enabled ? "启用" : "停用"}。`);
    } catch (updateError) {
      if (mounted.current) {
        setPersistentError(updateError instanceof Error ? updateError.message : "线路状态更新失败。");
      }
    } finally {
      if (mounted.current) setPersistentBusy(false);
    }
  }

  async function deletePersistentChannel(channel: PersistentImageChannel) {
    if (persistentBusy || !window.confirm(`确定删除持久线路「${channel.name}」吗？`)) return;
    setPersistentBusy(true);
    setPersistentError(null);
    setPersistentMessage(null);
    try {
      const result = await apiFetch<PersistentImageChannelsResponse>(
        `/api/admin/generation/channels/${encodeURIComponent(channel.name)}`,
        { method: "DELETE" }
      );
      if (!mounted.current) return;
      setPersistentChannels(result.channels);
      notifyImageChannelCatalogChanged();
      if (editingPersistentChannel === channel.name) closePersistentForm();
      setPersistentMessage(`线路 ${channel.name} 已删除。`);
    } catch (deleteError) {
      if (mounted.current) {
        setPersistentError(deleteError instanceof Error ? deleteError.message : "线路删除失败。");
      }
    } finally {
      if (mounted.current) setPersistentBusy(false);
    }
  }

  const rows = new Map<string, { channel: string; model: ImageModelCatalog["models"][number] }>();
  function addModels(channel: string, models: ImageModelCatalog["models"]) {
    for (const model of models) rows.set(`${channel}:${model.id}`, { channel, model });
  }
  if (data) addModels(data.channel ?? data.discovery.primaryChannel ?? "默认线路", data.models);
  // 主线路也可能是持久线路，同一模型以持久线路最新返回的数据为准。
  for (const channel of persistentChannels) addModels(channel.name, channel.models);
  if (data) addModels("自定义 API", data.customModels);
  const manualModel = data?.manualModel;
  const channelMessage = manualModel
    ? `模型目录暂不可用。已启用手动填写的型号 ${manualModel}，该型号尚未经目录验证。`
    : message;

  return (
    <Panel className="mb-5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">生图模型</h2>
          <p className="mt-1 text-sm text-white/50">配置完成后可直接回到创作页使用当前线路。</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link
            className="focus-ring inline-flex items-center rounded-xl border border-white/15 px-4 py-2 text-sm text-white/75 transition-colors hover:border-mint/50 hover:bg-white/8"
            href="/chat"
          >
            进入创作
          </Link>
          <button
            type="button"
            disabled={busy || data?.discovery.enabled === false}
            onClick={() => void synchronize()}
            className="focus-ring rounded-xl border border-white/15 px-4 py-2 text-sm disabled:opacity-50"
          >
            {busy ? "同步中…" : "从 API 同步模型"}
          </button>
        </div>
      </div>
      <section
        className="space-y-3 rounded-2xl border border-white/10 bg-white/[0.025] p-4"
        aria-labelledby="persistent-image-channels-title"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 id="persistent-image-channels-title" className="font-semibold text-white">
              持久线路
            </h3>
            <p className="mt-1 text-xs leading-5 text-white/55">
              配置保存在服务端数据库，API Key 加密保存并且不会回传。适合长期供 API 与 Worker 使用。
            </p>
          </div>
          <button
            type="button"
            disabled={persistentBusy}
            onClick={startPersistentChannelCreate}
            className="focus-ring rounded-xl border border-mint/35 px-3 py-2 text-sm text-mint transition-colors hover:bg-mint/10 disabled:opacity-50"
          >
            添加持久线路
          </button>
        </div>
        {persistentChannelsLoading ? <p className="text-sm text-white/50">正在加载持久线路…</p> : null}
        {!persistentChannelsLoading && persistentChannels.length === 0 ? (
          <p className="rounded-xl border border-dashed border-white/15 px-3 py-4 text-sm text-white/50">
            还没有持久线路。创建后，启用的线路会参与服务端生图路由。
          </p>
        ) : null}
        {persistentChannels.length ? (
          <div className="grid gap-2">
            {persistentChannels.map((channel) => (
              <article key={channel.name} className="rounded-xl border border-white/10 bg-black/15 p-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h4 className="font-medium text-white">{channel.name}</h4>
                      <span
                        className={`rounded-full px-2 py-0.5 text-xs ${
                          channel.enabled ? "bg-emerald-300/10 text-emerald-200" : "bg-white/10 text-white/55"
                        }`}
                      >
                        {channel.enabled ? "已启用" : "已停用"}
                      </span>
                      <span className="text-xs text-white/45">
                        {channel.apiKeyConfigured ? "API Key 已配置" : "缺少 API Key"}
                      </span>
                    </div>
                    <p className="mt-1 break-all text-xs text-white/55">{channel.baseUrl}</p>
                    <p className="mt-1 text-xs text-white/45">
                      {channel.protocol?.polling ? "异步任务" : "同步返回"} ·{" "}
                      {channel.protocol?.responseFormat ?? "b64_json"} ·{" "}
                      {channel.protocol?.generationPath ?? "/images/generations"}
                    </p>
                    <p className="mt-1 text-xs text-white/45">
                      优先级 {channel.priority} ·{" "}
                      {channel.manualModel ? `手动型号 ${channel.manualModel}` : `${channel.models.length} 个发现型号`}
                      {channel.lastVerifiedAt
                        ? ` · 最近验证 ${new Date(channel.lastVerifiedAt).toLocaleString()}`
                        : " · 尚未验证"}
                    </p>
                    {channel.discovery.error ? (
                      <p className="mt-1 text-xs text-amber-200">线路同步提示：{channel.discovery.error}</p>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={persistentBusy}
                      onClick={() => void runPersistentChannelTest(channel)}
                      className="focus-ring rounded-lg border border-white/15 px-3 py-1.5 text-xs text-white/75 disabled:opacity-50"
                    >
                      试连
                    </button>
                    <button
                      type="button"
                      disabled={persistentBusy}
                      onClick={() => void startPersistentChannelEdit(channel)}
                      className="focus-ring rounded-lg border border-white/15 px-3 py-1.5 text-xs text-white/75 disabled:opacity-50"
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      disabled={persistentBusy}
                      onClick={() => void setPersistentChannelEnabled(channel, !channel.enabled)}
                      className="focus-ring rounded-lg border border-white/15 px-3 py-1.5 text-xs text-white/75 disabled:opacity-50"
                    >
                      {channel.enabled ? "停用" : "启用"}
                    </button>
                    <button
                      type="button"
                      disabled={persistentBusy}
                      onClick={() => void deletePersistentChannel(channel)}
                      className="focus-ring rounded-lg border border-rose-300/20 px-3 py-1.5 text-xs text-rose-200 disabled:opacity-50"
                    >
                      删除
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        ) : null}
        {persistentFormOpen ? (
          <form
            onSubmit={(event) => void savePersistentChannel(event)}
            className="grid gap-3 rounded-xl border border-mint/20 bg-black/20 p-3 sm:grid-cols-2 sm:items-end"
          >
            <div className="text-sm font-medium text-white sm:col-span-2">
              {editingPersistentChannel ? `编辑线路：${editingPersistentChannel}` : "新建持久线路"}
            </div>
            {!editingPersistentChannel ? (
              <label className="grid gap-1.5 text-sm text-white/75">
                线路名称（仅限英文字母、数字、点、下划线和短横线）
                <input
                  required
                  type="text"
                  value={persistentDraft.name}
                  onChange={(event) => setPersistentDraft((draft) => ({ ...draft, name: event.target.value }))}
                  maxLength={64}
                  pattern="[A-Za-z0-9][A-Za-z0-9._\-]*"
                  title="以英文字母或数字开头，可使用点、下划线和短横线。"
                  placeholder="例如：openai-primary"
                  className="focus-ring min-w-0 rounded-xl border border-white/15 bg-black/20 px-3 py-2 text-white"
                />
              </label>
            ) : null}
            <label className="grid gap-1.5 text-sm text-white/75">
              OpenAI 兼容 Base URL
              <input
                required
                type="url"
                value={persistentDraft.baseUrl}
                onChange={(event) => setPersistentDraft((draft) => ({ ...draft, baseUrl: event.target.value }))}
                placeholder="https://api.example.com/v1"
                className="focus-ring min-w-0 rounded-xl border border-white/15 bg-black/20 px-3 py-2 text-white"
              />
            </label>
            <label className="grid gap-1.5 text-sm text-white/75">
              API Key{editingPersistentChannel ? "（可选）" : ""}
              <input
                type="password"
                required={!editingPersistentChannel}
                value={persistentDraft.apiKey}
                onChange={(event) => setPersistentDraft((draft) => ({ ...draft, apiKey: event.target.value }))}
                placeholder={editingPersistentChannel ? "留空表示保留当前 Key" : "sk-... 或 Bearer sk-..."}
                autoComplete="new-password"
                className="focus-ring min-w-0 rounded-xl border border-white/15 bg-black/20 px-3 py-2 text-white"
              />
            </label>
            <label className="grid gap-1.5 text-sm text-white/75">
              手动模型 ID（可选）
              <input
                type="text"
                value={persistentDraft.model}
                onChange={(event) => setPersistentDraft((draft) => ({ ...draft, model: event.target.value }))}
                maxLength={160}
                placeholder="留空时尝试从目录发现"
                className="focus-ring min-w-0 rounded-xl border border-white/15 bg-black/20 px-3 py-2 text-white"
              />
            </label>
            <p className="text-xs leading-5 text-white/50 sm:col-span-2">
              Base URL 填 API 前缀，例如 https://mengmaai.pro/v1；不要填写 /images/generations。若服务商不提供 /models、
              目录请求超时或目录里没有生图型号，请填写服务商给出的准确模型 ID，例如 gpt-image-2.5。
            </p>
            <label className="grid gap-1.5 text-sm text-white/75">
              优先级（数字越小越优先）
              <input
                required
                type="number"
                min={0}
                max={10000}
                value={persistentDraft.priority}
                onChange={(event) => setPersistentDraft((draft) => ({ ...draft, priority: event.target.value }))}
                className="focus-ring min-w-0 rounded-xl border border-white/15 bg-black/20 px-3 py-2 text-white"
              />
            </label>
            <label className="flex items-center gap-2 pb-2 text-sm text-white/75">
              <input
                type="checkbox"
                checked={persistentDraft.enabled}
                onChange={(event) => setPersistentDraft((draft) => ({ ...draft, enabled: event.target.checked }))}
                className="accent-emerald-300"
              />
              保存后启用
            </label>
            <div className="min-w-0 sm:col-span-2">
              <ImageProtocolEditor
                label="持久线路"
                value={persistentDraft.protocol}
                onChange={(value) => setPersistentDraft((draft) => ({ ...draft, protocol: value }))}
                disabled={persistentBusy}
              />
            </div>
            <div className="flex flex-wrap justify-end gap-2 sm:col-span-2">
              <button
                type="button"
                disabled={persistentBusy}
                onClick={closePersistentForm}
                className="focus-ring rounded-xl border border-white/15 px-4 py-2 text-sm text-white/70 disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={persistentBusy}
                className="focus-ring rounded-xl bg-emerald-300 px-4 py-2 text-sm font-semibold text-black disabled:opacity-50"
              >
                {persistentBusy ? "验证并保存中…" : "验证并保存"}
              </button>
            </div>
          </form>
        ) : null}
        {persistentMessage ? (
          <p role="status" className="text-sm text-emerald-200">
            {persistentMessage}
          </p>
        ) : null}
        {persistentError ? (
          <p role="alert" className="text-sm text-amber-200">
            {persistentError}
          </p>
        ) : null}
      </section>
      <section
        className="space-y-3 rounded-2xl border border-white/10 bg-white/[0.025] p-4"
        aria-labelledby="temporary-image-channel-title"
      >
        <div>
          <h3 id="temporary-image-channel-title" className="font-semibold text-white">
            标签页临时试连
          </h3>
          <p className="mt-1 text-xs leading-5 text-white/55">
            只在当前浏览器标签页临时生效；关闭或刷新后失效，适合先验证 API。若要长期供服务端使用，请创建持久线路。
          </p>
        </div>
        <form
          onSubmit={(event) => void saveCustomChannel(event)}
          className="grid gap-3 rounded-2xl border border-white/10 bg-white/[0.025] p-4 md:grid-cols-2 md:items-end"
        >
          <label className="grid gap-1.5 text-sm text-white/75">
            OpenAI 兼容 Base URL
            <input
              required
              type="url"
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              placeholder="https://api.example.com/v1"
              className="focus-ring min-w-0 rounded-xl border border-white/15 bg-black/20 px-3 py-2 text-white"
            />
          </label>
          <label className="grid gap-1.5 text-sm text-white/75">
            API Key
            <input
              ref={apiKeyInput}
              required
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder="sk-... 或 Bearer sk-..."
              autoComplete="new-password"
              className="focus-ring min-w-0 rounded-xl border border-white/15 bg-black/20 px-3 py-2 text-white"
            />
          </label>
          <label className="grid gap-1.5 text-sm text-white/75">
            备用模型 ID
            <input
              type="text"
              value={model}
              onChange={(event) => setModel(event.target.value)}
              maxLength={160}
              aria-describedby="image-channel-model-hint"
              className="focus-ring min-w-0 rounded-xl border border-white/15 bg-black/20 px-3 py-2 text-white"
            />
          </label>
          <button
            type="submit"
            disabled={saving || busy}
            className="focus-ring rounded-xl bg-emerald-300 px-4 py-2 text-sm font-semibold text-black disabled:opacity-50 md:justify-self-end"
          >
            {saving ? "验证并启用中…" : "验证并启用"}
          </button>
          <div className="min-w-0 md:col-span-2">
            <ImageProtocolEditor label="临时线路" value={protocol} onChange={setProtocol} disabled={saving || busy} />
          </div>
          {urlHistory.length ? (
            <details className="min-w-0 text-xs text-white/65 md:col-span-2">
              <summary className="focus-ring w-fit cursor-pointer rounded-md py-1">
                URL 历史（{urlHistory.length}）
              </summary>
              <div className="mt-2 grid gap-1" aria-label="URL 历史记录">
                {urlHistory.map((url) => (
                  <button
                    key={url}
                    type="button"
                    onClick={() => setBaseUrl(url)}
                    className="focus-ring min-w-0 cursor-pointer truncate rounded-lg border border-white/10 px-3 py-2 text-left transition-colors hover:bg-white/10"
                    title={url}
                  >
                    {url}
                  </button>
                ))}
              </div>
            </details>
          ) : null}
          <p id="image-channel-model-hint" className="text-xs leading-5 text-white/50 md:col-span-2">
            目录暂不可用时可尝试使用填写的备用模型。留空时仅从模型目录发现。
          </p>
          <p className="text-xs leading-5 text-white/50 md:col-span-2">
            可填写原始 Key，也可粘贴完整的 Bearer
            Key；系统会自动处理鉴权前缀。本标签页临时使用，关闭或刷新后需重新填写；URL 历史仅存本机，不保存 Key。
            启用时会验证生图模型。关闭时通知服务端清理 Key；通知失败则在停止续期后约 2 分钟过期清理。
          </p>
        </form>
      </section>
      {channelMessage ? (
        <p role="status" className={manualModel ? "text-sm text-amber-200" : "text-sm text-emerald-200"}>
          {channelMessage}
        </p>
      ) : null}
      {data ? (
        <p className="text-sm text-white/65">
          {data.discovery.enabled
            ? "主线路：" + data.discovery.primaryChannel + " · 每 10 分钟自动同步"
            : "当前为静态模型配置"}
          {" · " + rows.size + " 个可选模型"}
          {data.discovery.updatedAt ? " · 最近成功：" + new Date(data.discovery.updatedAt).toLocaleString() : ""}
        </p>
      ) : null}
      {data ? (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-white/55">
              <tr>
                <th className="py-2 pr-4">模型版本</th>
                <th className="py-2 pr-4">线路</th>
                <th className="py-2 pr-4">可选比例</th>
                <th className="py-2">能力依据</th>
              </tr>
            </thead>
            <tbody className="text-white/75">
              {Array.from(rows, ([key, { model, channel }]) => (
                <tr key={key} className="border-t border-white/10">
                  <td className="py-2 pr-4">{model.label}</td>
                  <td className="py-2 pr-4">{channel}</td>
                  <td className="py-2 pr-4">{model.aspectRatios.join("、") || "尚未确认，暂不可生成"}</td>
                  <td className="py-2">
                    {
                      {
                        documented: "官方文档",
                        upstream: "线路声明",
                        configured: "明确配置",
                        unverified: "待确认"
                      }[model.aspectRatioSource ?? "configured"]
                    }
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {data?.discovery.channels
        .filter((channel) => channel.error)
        .map((channel) => (
          <p key={channel.name} className="text-xs text-amber-200">
            {channel.name}：{channel.error}
          </p>
        ))}
      {error ? (
        <p role="alert" className="text-sm text-amber-200">
          {error}
        </p>
      ) : null}
    </Panel>
  );
}
