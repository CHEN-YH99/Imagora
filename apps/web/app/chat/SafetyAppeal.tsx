"use client";

import { useEffect, useState } from "react";
import {
  apiFetch,
  getSafetyAppeals,
  submitSafetyAppeal,
  type SafetyAppeal as Appeal,
  type SafetyEvent
} from "../../lib/api";

export function SafetyAppeal({ visible, taskId }: { visible: boolean; taskId?: string }) {
  const [eventId, setEventId] = useState<string | null>(null);
  const [appeal, setAppeal] = useState<Appeal | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    Promise.all([
      apiFetch<{ events: SafetyEvent[] }>("/api/users/me/safety-events?limit=50", { signal: controller.signal }),
      getSafetyAppeals()
    ])
      .then(([events, appeals]) => {
        if (controller.signal.aborted) return;
        const event = events.events.find(
          (value) =>
            ["BLOCKED", "REVIEW_REQUIRED"].includes(value.status) &&
            (!taskId || value.targetId === taskId || value.targetId.startsWith(`${taskId}:`))
        );
        if (event) {
          setEventId(event.id);
          setAppeal(appeals.appeals.find((value) => value.safetyEventId === event.id) ?? null);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("审核记录读取失败，可稍后刷新重试。");
      });
    return () => controller.abort();
  }, [visible, taskId]);
  if (!visible) return null;
  return (
    <details className="chat-appeal">
      <summary>认为是误判？查看申诉</summary>
      {error && <p role="status">{error}</p>}
      {appeal ? (
        <p>
          申诉状态：{appeal.status === "PENDING" ? "待审核" : appeal.status === "APPROVED" ? "已通过" : "未通过"}
          {appeal.adminNote ? ` · ${appeal.adminNote}` : ""}
        </p>
      ) : eventId ? (
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (busy || reason.trim().length < 10) return;
            setBusy(true);
            setError("");
            try {
              const result = await submitSafetyAppeal(eventId, reason.trim());
              setAppeal(result.appeal);
            } catch (cause) {
              setError(cause instanceof Error ? cause.message : "提交失败，请重试。");
            } finally {
              setBusy(false);
            }
          }}
        >
          <label>
            申诉说明
            <textarea
              value={reason}
              minLength={10}
              maxLength={2000}
              onChange={(event) => setReason(event.target.value)}
              placeholder="请说明创作用途和需要复核的原因（至少 10 字）"
            />
          </label>
          <button disabled={busy || reason.trim().length < 10}>{busy ? "提交中…" : "提交申诉"}</button>
        </form>
      ) : (
        <p>暂无可申诉的审核记录。</p>
      )}
    </details>
  );
}
