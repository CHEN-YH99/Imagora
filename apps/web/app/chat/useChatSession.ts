"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  apiFetch,
  getCurrentUser,
  subscribeGenerationTask,
  type Conversation,
  type CreditAccount,
  type GeneratedImage,
  type PageInfo,
  type Task,
  type User
} from "../../lib/api";
import { chatPath, isActiveChatTask, mergeChatImages, mergeChatTasks } from "./chatState";

type Thread = { conversation: Conversation | null; tasks: Task[]; images: GeneratedImage[]; pageInfo: PageInfo | null };
const emptyThread: Thread = { conversation: null, tasks: [], images: [], pageInfo: null };

export function useChatSession(conversationId: string | null, legacyTaskId: string | null) {
  const router = useRouter();
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [account, setAccount] = useState<CreditAccount | null>(null);
  const [thread, setThread] = useState<Thread>(emptyThread);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const mounted = useRef(true);
  const threadRef = useRef(thread);
  threadRef.current = thread;
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [legacyTasks, setLegacyTasks] = useState<Task[]>([]);
  const [listInfo, setListInfo] = useState<PageInfo | null>(null);
  const [legacyInfo, setLegacyInfo] = useState<PageInfo | null>(null);
  const [search, setSearch] = useState("");
  const [listLoading, setListLoading] = useState(false);
  const listSequence = useRef(0);
  const listRead = useRef<AbortController | null>(null);

  useEffect(() => {
    mounted.current = true;
    getCurrentUser()
      .then((value) => {
        if (mounted.current) setUser(value);
      })
      .catch(() => {
        if (mounted.current) setUser(null);
      });
    return () => {
      mounted.current = false;
      listRead.current?.abort();
    };
  }, []);

  const refreshAccount = useCallback(async () => {
    try {
      const result = await apiFetch<{ account: CreditAccount }>("/api/users/me/credits");
      if (mounted.current) setAccount(result.account);
    } catch {
      /* 登录状态由公共框架处理，余额读取失败不覆盖图片。 */
    }
  }, []);

  const loadList = useCallback(
    async (append = false, legacy = false) => {
      if (!user) return;
      const sequence = ++listSequence.current;
      listRead.current?.abort();
      const controller = new AbortController();
      listRead.current = controller;
      setListLoading(true);
      try {
        if (legacy) {
          const result = await apiFetch<{ tasks: Task[]; pageInfo: PageInfo }>(
            `/api/generation/tasks?legacyOnly=true&limit=30&offset=${append ? legacyTasks.length : 0}`,
            { signal: controller.signal }
          );
          if (sequence !== listSequence.current) return;
          setLegacyTasks((old) =>
            append ? [...old, ...result.tasks.filter((task) => !old.some((item) => item.id === task.id))] : result.tasks
          );
          setLegacyInfo(result.pageInfo);
        } else {
          const result = await apiFetch<{ conversations: Conversation[]; pageInfo: PageInfo }>(
            `/api/conversations?limit=30&offset=${append ? conversations.length : 0}&search=${encodeURIComponent(search)}`,
            { signal: controller.signal }
          );
          if (sequence !== listSequence.current) return;
          setConversations((old) =>
            append
              ? [...old, ...result.conversations.filter((item) => !old.some((previous) => previous.id === item.id))]
              : result.conversations
          );
          setListInfo(result.pageInfo);
        }
      } catch (cause) {
        if (!controller.signal.aborted && mounted.current)
          setError(cause instanceof Error ? cause.message : "会话列表加载失败。");
      } finally {
        if (sequence === listSequence.current && mounted.current) setListLoading(false);
      }
    },
    [user, search, conversations.length, legacyTasks.length]
  );

  useEffect(() => {
    if (!user) return;
    const timer = window.setTimeout(() => void loadList(), 200);
    return () => window.clearTimeout(timer);
  }, [user, search, revision]);

  useEffect(() => {
    if (user === undefined) return;
    if (!user) {
      setLoading(false);
      return;
    }
    void refreshAccount();
    if (!conversationId && !legacyTaskId) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    const path = conversationId
      ? `/api/conversations/${encodeURIComponent(conversationId)}?limit=30&offset=0`
      : `/api/generation/tasks/${encodeURIComponent(legacyTaskId!)}`;
    apiFetch<Thread & { task?: Task }>(path, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (result.task?.conversationId) {
          router.replace(chatPath(result.task.conversationId));
          return;
        }
        setThread((previous) => ({
          conversation: result.conversation ?? null,
          tasks: mergeChatTasks(previous.tasks, result.task ? [result.task] : result.tasks),
          images: mergeChatImages(
            previous.images,
            result.images,
            (result.task ? [result.task] : result.tasks).map((task) => task.id)
          ),
          pageInfo: result.pageInfo
            ? {
                ...result.pageInfo,
                hasMore: result.pageInfo.total > Math.max(previous.tasks.length, result.tasks.length)
              }
            : null
        }));
        setError("");
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "对话加载失败。");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [user, conversationId, legacyTaskId, revision, refreshAccount, router]);

  const applyTask = useCallback((result: { task: Task; images: GeneratedImage[] }) => {
    if (!mounted.current) return;
    setThread((previous) => {
      const tasks = mergeChatTasks(previous.tasks, [result.task]);
      if (tasks.find((task) => task.id === result.task.id) !== result.task) return previous;
      return { ...previous, tasks, images: mergeChatImages(previous.images, result.images, [result.task.id]) };
    });
  }, []);

  const activeTaskIds = thread.tasks
    .filter(isActiveChatTask)
    .map((task) => task.id)
    .sort()
    .join(",");
  useEffect(() => {
    if (!activeTaskIds) return;
    const controller = new AbortController();
    const cleanups = activeTaskIds.split(",").map((taskId) => {
      let heartbeat = 0;
      let done = false;
      let latest = threadRef.current.tasks.find((task) => task.id === taskId);
      let timer: ReturnType<typeof setTimeout>;
      const receive = (result: { task: Task; images: GeneratedImage[] }) => {
        if (controller.signal.aborted || done) return;
        const current = latest;
        if (
          current &&
          (Date.parse(result.task.updatedAt) < Date.parse(current.updatedAt) ||
            (result.task.progress?.sequence ?? 0) < (current.progress?.sequence ?? 0))
        )
          return;
        latest = result.task;
        applyTask(result);
        if (!isActiveChatTask(result.task)) {
          done = true;
          void refreshAccount();
        }
      };
      const unsubscribe = subscribeGenerationTask(taskId, receive, () => {
        heartbeat = Date.now();
      });
      const poll = async () => {
        if (controller.signal.aborted || done) return;
        if (document.visibilityState === "visible" && Date.now() - heartbeat > 20_000) {
          try {
            receive(
              await apiFetch<{ task: Task; images: GeneratedImage[] }>(
                `/api/generation/tasks/${encodeURIComponent(taskId)}`,
                { signal: controller.signal }
              )
            );
          } catch {
            /* 短暂断线继续恢复，不把已接纳任务标成失败。 */
          }
        }
        if (!controller.signal.aborted && !done) timer = setTimeout(poll, 2_000);
      };
      void poll();
      return () => {
        unsubscribe();
        clearTimeout(timer);
      };
    });
    return () => {
      controller.abort();
      cleanups.forEach((cleanup) => cleanup());
    };
  }, [activeTaskIds, applyTask, refreshAccount]);

  async function loadMore() {
    if (!conversationId || loadingMore || !thread.pageInfo?.hasMore) return;
    setLoadingMore(true);
    try {
      const result = await apiFetch<Thread>(
        `/api/conversations/${encodeURIComponent(conversationId)}?limit=30&offset=${thread.tasks.length}`
      );
      if (mounted.current)
        setThread((old) => ({
          ...old,
          tasks: mergeChatTasks(old.tasks, result.tasks),
          images: mergeChatImages(old.images, result.images),
          pageInfo: result.pageInfo
        }));
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : "更早消息加载失败。");
    } finally {
      if (mounted.current) setLoadingMore(false);
    }
  }

  return {
    user,
    account,
    setAccount,
    thread,
    setThread,
    loading,
    loadingMore,
    loadMore,
    error,
    setError,
    conversations,
    legacyTasks,
    listInfo,
    legacyInfo,
    listLoading,
    loadList,
    search,
    setSearch,
    applyTask,
    refresh: () => setRevision((value) => value + 1),
    refreshAccount
  };
}
