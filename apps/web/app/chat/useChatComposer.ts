"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { apiFetch, ApiRequestError, validateImageModelSelection, type Task } from "../../lib/api";
import { consumeGenerationDraft, saveGenerationDraft } from "../../lib/generateDrafts";
import { useImageModelCatalog } from "../generate/hooks/useImageModelCatalog";
import { chatPath, isActiveChatTask, readChatDraft, saveChatDraft } from "./chatState";
import type { useChatSession } from "./useChatSession";

export function useChatComposer(
  session: ReturnType<typeof useChatSession>,
  conversationId: string | null,
  legacyTaskId: string | null
) {
  const router = useRouter();
  const params = useSearchParams();
  const catalogState = useImageModelCatalog(params.get("channel"));
  const [prompt, setPrompt] = useState("");
  const [requestedModel, setRequestedModel] = useState(params.get("model") ?? "");
  const [aspectRatio, setAspectRatio] = useState(params.get("aspectRatio") ?? "1:1");
  const [quantity, setQuantity] = useState(Math.max(1, Math.min(4, Number(params.get("quantity")) || 1)));
  const [parentOverride, setParentOverride] = useState<Task | null | undefined>(undefined);
  const [quote, setQuote] = useState<{ key: string; cost: number } | null>(null);
  const [quoteError, setQuoteError] = useState("");
  const [quoteRevision, setQuoteRevision] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [pendingText, setPendingText] = useState("");
  const [blocked, setBlocked] = useState(false);
  const submittingRef = useRef(false);
  const mounted = useRef(true);
  const initialized = useRef(false);
  const [draftReady, setDraftReady] = useState(false);
  const draftKey = `imagora:chat-draft:${session.user?.id ?? "guest"}:${conversationId ?? legacyTaskId ?? "new"}`;
  const lastTask = session.thread.tasks.at(-1);
  const parent = parentOverride === undefined ? (lastTask ?? null) : parentOverride;
  const model = requestedModel || catalogState.preferredModel || catalogState.catalog.defaultModel || "";
  const selectedModel = catalogState.catalog.models.find((item) => item.id === model);
  const quality = selectedModel?.qualities.includes("standard")
    ? "standard"
    : (selectedModel?.qualities[0] ?? "standard");
  const active = session.thread.tasks.some(isActiveChatTask);
  const modelError = catalogState.loading
    ? "正在加载模型…"
    : (!catalogState.catalog.models.length && catalogState.error) ||
      validateImageModelSelection(selectedModel, { aspectRatio, quantity, quality });
  const options = {
    prompt: prompt.trim(),
    userPrompt: prompt.trim(),
    style: "none",
    aspectRatio,
    quantity,
    quality,
    model,
    channel: catalogState.selectedChannel || undefined,
    conversationId: conversationId ?? undefined,
    parentTaskId: parent?.id ?? null,
    legacyTaskId: !conversationId ? (legacyTaskId ?? undefined) : undefined
  };
  const quoteKey = JSON.stringify(options);
  const quotedCost = quote?.key === quoteKey ? quote.cost : null;
  const promptError =
    prompt.trim().length > 7000
      ? "描述不能超过 7000 个字符。"
      : prompt.trim() && !parent && prompt.trim().length < 6
        ? "首次生成请至少输入 6 个字符，描述清楚画面内容。"
        : "";

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (session.user === undefined || session.loading || initialized.current) return;
    initialized.current = true;
    const incoming = consumeGenerationDraft();
    let saved: {
      prompt?: string;
      model?: string;
      channel?: string;
      aspectRatio?: string;
      quantity?: number;
      parentId?: string | null;
    } | null = null;
    const rawDraft = readChatDraft(draftKey);
    try {
      const parsed = rawDraft ? JSON.parse(rawDraft) : null;
      saved = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      saved = { prompt: rawDraft };
    }
    setPrompt(incoming?.prompt ?? saved?.prompt ?? "");
    if (incoming) {
      if (incoming.model) setRequestedModel(incoming.model);
      if (incoming.channel) catalogState.selectChannel(incoming.channel);
      if (incoming.aspectRatio) setAspectRatio(incoming.aspectRatio);
      if (incoming.quantity) setQuantity(incoming.quantity);
      setParentOverride(null);
    } else {
      const fallback = saved ?? lastTask;
      if (fallback) {
        const preferred = saved?.model ?? lastTask?.modelName;
        if (preferred && !params.has("model")) setRequestedModel(preferred);
        if (fallback.channel && !params.has("channel")) catalogState.selectChannel(fallback.channel);
        if (fallback.aspectRatio && !params.has("aspectRatio")) setAspectRatio(fallback.aspectRatio);
        if (fallback.quantity && !params.has("quantity")) setQuantity(fallback.quantity);
      }
      if (saved && "parentId" in saved) {
        const source = saved.parentId ? session.thread.tasks.find((task) => task.id === saved!.parentId) : null;
        if (saved.parentId && !source) {
          void apiFetch<{ task: Task }>(`/api/generation/tasks/${encodeURIComponent(saved.parentId)}`)
            .then((result) => {
              if (mounted.current) setParentOverride(result.task);
            })
            .catch(() => {
              if (mounted.current) {
                setParentOverride(null);
                session.setError("草稿引用的历史记录暂不可用，请重新选择描述来源。");
              }
            })
            .finally(() => {
              if (mounted.current) setDraftReady(true);
            });
          return;
        }
        setParentOverride(source);
      }
    }
    setDraftReady(true);
  }, [session.user, session.loading, draftKey]);
  useEffect(() => {
    if (draftReady)
      saveChatDraft(
        draftKey,
        prompt
          ? JSON.stringify({
              prompt,
              model,
              channel: catalogState.selectedChannel,
              aspectRatio,
              quantity,
              parentId: parent?.id ?? null
            })
          : ""
      );
  }, [draftKey, prompt, draftReady, model, catalogState.selectedChannel, aspectRatio, quantity, parent?.id]);
  useEffect(() => {
    if (!selectedModel || catalogState.loading) return;
    if (selectedModel.aspectRatios.length && !selectedModel.aspectRatios.includes(aspectRatio))
      setAspectRatio(selectedModel.aspectRatios[0]);
    if (quantity > selectedModel.maxQuantity) setQuantity(selectedModel.maxQuantity);
  }, [selectedModel, catalogState.loading, aspectRatio, quantity]);
  useEffect(() => {
    setQuoteError("");
    if (!prompt.trim() || promptError || modelError || !session.user) {
      setQuote(null);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void apiFetch<{ creditCost: number }>("/api/generation/quote", {
        method: "POST",
        body: options,
        signal: controller.signal
      })
        .then((result) => {
          if (!controller.signal.aborted) setQuote({ key: quoteKey, cost: result.creditCost });
        })
        .catch((cause) => {
          if (!controller.signal.aborted) setQuoteError(cause instanceof Error ? cause.message : "报价失败，请重试。");
        });
    }, 280);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [quoteKey, promptError, modelError, session.user, quoteRevision]);

  async function submit(retryTask?: Task, source?: { task: Task; prompt: string }) {
    if (submittingRef.current || active || session.loading || !draftReady) return false;
    const requestOptions = source
      ? {
          ...options,
          prompt: source.prompt.trim(),
          userPrompt: source.prompt.trim(),
          parentTaskId: source.task.parentTaskId ?? null
        }
      : options;
    if (!session.user) {
      saveGenerationDraft({
        prompt: source ? source.prompt : prompt,
        aspectRatio,
        quantity,
        model,
        quality,
        channel: catalogState.selectedChannel
      });
      router.push(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
      return false;
    }
    const requestPromptError = source
      ? requestOptions.prompt.length > 7000
        ? "描述不能超过 7000 个字符。"
        : !requestOptions.parentTaskId && requestOptions.prompt.length < 6
          ? "首次生成请至少输入 6 个字符，描述清楚画面内容。"
          : ""
      : promptError;
    if (
      !retryTask &&
      (!requestOptions.prompt || requestPromptError || modelError || (!source && quotedCost === null))
    ) {
      if (source) session.setError(requestPromptError || modelError || "请输入图片描述。");
      return false;
    }
    if (!retryTask && !source && session.account && quotedCost! > session.account.balance) {
      session.setError("积分不足，请补充积分后再生成。");
      return false;
    }
    const body = retryTask ? {} : requestOptions;
    const path = retryTask
      ? `/api/generation/tasks/${encodeURIComponent(retryTask.id)}/retry`
      : "/api/generation/tasks";
    const fingerprint = JSON.stringify({ path, body });
    const pendingKey = `${draftKey}:request`;
    let clientRequestId = crypto.randomUUID();
    try {
      const saved = JSON.parse(readChatDraft(pendingKey) || "null");
      if (saved?.fingerprint === fingerprint && typeof saved.id === "string") clientRequestId = saved.id;
    } catch {
      /* 损坏的本地缓存不影响提交。 */
    }
    saveChatDraft(pendingKey, JSON.stringify({ fingerprint, id: clientRequestId }));
    submittingRef.current = true;
    setSubmitting(true);
    setPendingText(retryTask?.userPrompt ?? retryTask?.prompt ?? requestOptions.userPrompt);
    session.setError("");
    setBlocked(false);
    try {
      if (source) {
        const freshQuote = await apiFetch<{ creditCost: number }>("/api/generation/quote", {
          method: "POST",
          body: requestOptions
        });
        if (session.account && freshQuote.creditCost > session.account.balance)
          throw new Error("积分不足，请补充积分后再生成。");
      }
      const result = await apiFetch<{ task: Task; balanceAfter: number }>(path, {
        method: "POST",
        body: { ...body, clientRequestId }
      });
      saveChatDraft(pendingKey, "");
      if (!source) saveChatDraft(draftKey, "");
      if (!mounted.current) return false;
      if (!source) {
        setPrompt("");
        setParentOverride(undefined);
      }
      session.applyTask({ task: result.task, images: [] });
      if (!isActiveChatTask(result.task)) {
        const snapshot = await apiFetch<{ task: Task; images: import("../../lib/api").GeneratedImage[] }>(
          `/api/generation/tasks/${encodeURIComponent(result.task.id)}`
        ).catch(() => null);
        if (mounted.current && snapshot) session.applyTask(snapshot);
      }
      session.setAccount((value) => (value ? { ...value, balance: result.balanceAfter } : value));
      if (result.task.conversationId !== conversationId) {
        if (source)
          saveChatDraft(
            `imagora:chat-draft:${session.user.id}:${result.task.conversationId}`,
            readChatDraft(draftKey) ?? ""
          );
        router.replace(chatPath(result.task.conversationId), { scroll: false });
      }
      return true;
    } catch (cause) {
      if (cause instanceof ApiRequestError && ["CONTENT_BLOCKED", "CONTENT_REVIEW_REQUIRED"].includes(cause.code ?? ""))
        setBlocked(true);
      // 未确认是否接纳的请求保留同一个 key，网络重试不会再次扣费。
      if (cause instanceof ApiRequestError && cause.status >= 400 && cause.status < 500) saveChatDraft(pendingKey, "");
      if (mounted.current) session.setError(cause instanceof Error ? cause.message : "发送失败，请重试。");
      return false;
    } finally {
      submittingRef.current = false;
      if (mounted.current) {
        setSubmitting(false);
        setPendingText("");
      }
    }
  }

  function fillPrompt(value: string) {
    setPrompt(value);
    document.getElementById("chat-prompt")?.focus();
  }

  function resend(task: Task, value = task.userPrompt || task.prompt) {
    return submit(undefined, { task, prompt: value });
  }

  function reuse(task: Task) {
    setParentOverride(task);
    setPrompt("");
    setAspectRatio(task.aspectRatio);
    setQuantity(task.quantity);
    setRequestedModel(task.modelName);
    if (task.channel) catalogState.selectChannel(task.channel);
    document.getElementById("chat-prompt")?.focus();
  }

  return {
    prompt,
    setPrompt,
    model,
    aspectRatio,
    setAspectRatio,
    quantity,
    setQuantity,
    selectedModel,
    catalogState,
    selectModel: (value: string) => {
      setRequestedModel(value);
      catalogState.rememberModel(value);
    },
    selectChannel: (value: string) => {
      setRequestedModel("");
      catalogState.selectChannel(value);
    },
    parent,
    clearParent: () => setParentOverride(null),
    quote: quotedCost,
    quoteError,
    refreshQuote: () => setQuoteRevision((value) => value + 1),
    modelError,
    promptError,
    active,
    submitting,
    pendingText,
    blocked,
    draftReady,
    submit,
    fillPrompt,
    resend,
    reuse
  };
}
