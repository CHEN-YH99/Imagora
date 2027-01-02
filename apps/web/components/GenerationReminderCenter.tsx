"use client";

import { useEffect, useRef } from "react";
import { Toaster, toast } from "sonner";
import { ApiRequestError, apiFetch, subscribeGenerationTask, type GeneratedImage, type Task } from "../lib/api";
import {
  GENERATION_REMINDERS_CHANGED_EVENT,
  markGenerationTaskReminded,
  readGenerationReminderPreferences,
  readTrackedGenerationTasks,
  untrackGenerationTask
} from "../lib/generationReminders";

type TaskResult = { task: Task; images: GeneratedImage[] };

export function GenerationReminderCenter() {
  const monitors = useRef(new Map<string, () => void>());

  useEffect(() => {
    function syncMonitors() {
      const tasks = readTrackedGenerationTasks();
      const taskIds = new Set(tasks);
      for (const [taskId, stop] of monitors.current) {
        if (!taskIds.has(taskId)) {
          stop();
          monitors.current.delete(taskId);
        }
      }
      for (const taskId of tasks) {
        if (!monitors.current.has(taskId)) startMonitor(taskId);
      }
    }

    function startMonitor(taskId: string) {
      let stopped = false;
      let heartbeatAt = Date.now();
      let pollTimer: ReturnType<typeof setTimeout> | undefined;
      let latestConversationId: string | null = null;
      const controller = new AbortController();
      let unsubscribe = () => {};
      const stop = () => {
        if (stopped) return;
        stopped = true;
        controller.abort();
        unsubscribe();
        if (pollTimer) clearTimeout(pollTimer);
      };
      monitors.current.set(taskId, stop);

      function openTask() {
        const path = latestConversationId
          ? `/chat/${encodeURIComponent(latestConversationId)}`
          : `/chat?taskId=${encodeURIComponent(taskId)}`;
        window.location.assign(path);
      }

      function discardUnavailableTask(cause: unknown) {
        if (!(cause instanceof ApiRequestError) || ![401, 403, 404].includes(cause.status)) return;
        stop();
        monitors.current.delete(taskId);
        untrackGenerationTask(taskId);
      }

      function receive(result: TaskResult) {
        if (stopped || result.task.id !== taskId) return;
        if (result.task.conversationId) latestConversationId = result.task.conversationId;
        heartbeatAt = Date.now();
        if (result.task.status === "PENDING" || result.task.status === "RUNNING") return;
        stop();
        monitors.current.delete(taskId);
        untrackGenerationTask(taskId);
        if (result.task.status === "CANCELED") return;

        const preferences = readGenerationReminderPreferences();
        const browserEnabled =
          preferences.browserEnabled && typeof Notification !== "undefined" && Notification.permission === "granted";
        if (!preferences.inAppEnabled && !(browserEnabled && document.visibilityState !== "visible")) return;
        if (!markGenerationTaskReminded(taskId)) return;

        const succeeded = result.task.status === "SUCCEEDED";
        if (preferences.inAppEnabled) {
          const options = {
            description: succeeded
              ? "生成结果已保存到对应会话和图片库。"
              : (result.task.failureMessage ?? "请打开任务查看详情。"),
            action: { label: "查看任务", onClick: openTask }
          };
          if (succeeded) toast.success("图片生成完成", options);
          else toast.error("图片生成未完成", options);
        }
        if (browserEnabled && document.visibilityState !== "visible") {
          try {
            const notification = new Notification(succeeded ? "图片生成完成" : "图片生成未完成", {
              body: succeeded ? "生成结果已保存，点击查看任务。" : "打开 Imagora 查看任务详情。",
              tag: `imagora-generation-${taskId}`
            });
            notification.onclick = () => {
              window.focus();
              openTask();
              notification.close();
            };
          } catch {
            // Permission may have changed after it was granted in the settings panel.
          }
        }
      }

      unsubscribe = subscribeGenerationTask(taskId, receive, () => {
        heartbeatAt = Date.now();
      });

      async function poll() {
        if (stopped) return;
        if (Date.now() - heartbeatAt > 20_000) {
          try {
            receive(
              await apiFetch<TaskResult>(`/api/generation/tasks/${encodeURIComponent(taskId)}`, {
                signal: controller.signal
              })
            );
          } catch (cause) {
            discardUnavailableTask(cause);
          }
        }
        if (!stopped) pollTimer = setTimeout(poll, 5_000);
      }

      void apiFetch<TaskResult>(`/api/generation/tasks/${encodeURIComponent(taskId)}`, { signal: controller.signal })
        .then(receive)
        .catch(discardUnavailableTask);
      pollTimer = setTimeout(poll, 5_000);
    }

    syncMonitors();
    window.addEventListener(GENERATION_REMINDERS_CHANGED_EVENT, syncMonitors);
    window.addEventListener("storage", syncMonitors);
    return () => {
      window.removeEventListener(GENERATION_REMINDERS_CHANGED_EVENT, syncMonitors);
      window.removeEventListener("storage", syncMonitors);
      for (const stop of monitors.current.values()) stop();
      monitors.current.clear();
    };
  }, []);

  return (
    <Toaster
      position="top-right"
      theme="dark"
      toastOptions={{
        className: "!border-white/12 !bg-ink/95 !backdrop-blur-xl !text-white !shadow-2xl",
        style: { borderRadius: "1rem", padding: "1rem" },
        duration: 5000
      }}
    />
  );
}
