"use client";

import { useEffect, useState } from "react";
import { Save } from "lucide-react";
import { apiFetch, type SiteAnnouncement } from "../../../lib/api";
import { workspaceButton } from "../../../components/WorkspacePage";

type AnnouncementDraft = Pick<SiteAnnouncement, "enabled" | "title" | "content">;

const emptyDraft: AnnouncementDraft = { enabled: false, title: "", content: "" };

export function AdminSiteAnnouncementPanel() {
  const [draft, setDraft] = useState<AnnouncementDraft>(emptyDraft);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    void apiFetch<{ announcement: SiteAnnouncement }>("/api/admin/site-announcement", {
      signal: controller.signal
    })
      .then(({ announcement }) => {
        setDraft({ enabled: announcement.enabled, title: announcement.title, content: announcement.content });
        setLoaded(true);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "公告读取失败。");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  async function saveAnnouncement() {
    setSaving(true);
    setMessage("");
    setError("");
    try {
      const result = await apiFetch<{ announcement: SiteAnnouncement }>("/api/admin/site-announcement", {
        method: "PATCH",
        body: draft
      });
      setDraft({
        enabled: result.announcement.enabled,
        title: result.announcement.title,
        content: result.announcement.content
      });
      setMessage("公告已保存。");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "公告保存失败。");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="rounded-lg border border-white/10 bg-black/20 p-4 md:p-6" aria-label="网站公告">
      <div className="grid gap-5">
        <label className="flex w-fit items-center gap-3 text-sm text-white/80">
          <input
            checked={draft.enabled}
            className="size-4 accent-cyan-400"
            disabled={loading || saving || !loaded}
            onChange={(event) => setDraft((current) => ({ ...current, enabled: event.target.checked }))}
            type="checkbox"
          />
          启用公告弹窗
        </label>
        <label className="grid gap-2 text-sm text-white/70">
          标题
          <input
            className="focus-ring min-h-11 rounded-md border border-white/12 bg-black/28 px-3 text-white"
            disabled={loading || saving || !loaded}
            maxLength={120}
            onChange={(event) => setDraft((current) => ({ ...current, title: event.target.value }))}
            value={draft.title}
          />
        </label>
        <label className="grid gap-2 text-sm text-white/70">
          公告内容
          <textarea
            className="focus-ring min-h-48 resize-y rounded-md border border-white/12 bg-black/28 px-3 py-3 text-white"
            disabled={loading || saving || !loaded}
            maxLength={10_000}
            onChange={(event) => setDraft((current) => ({ ...current, content: event.target.value }))}
            value={draft.content}
          />
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <button
            className={workspaceButton}
            disabled={loading || saving || !loaded}
            onClick={() => void saveAnnouncement()}
            type="button"
          >
            <Save className="size-4" aria-hidden="true" />
            {saving ? "保存中…" : "保存公告"}
          </button>
          {loading ? <span className="text-sm text-white/50">正在读取公告…</span> : null}
          {message ? (
            <span className="text-sm text-emerald-300" role="status">
              {message}
            </span>
          ) : null}
          {error ? (
            <span className="text-sm text-rose-300" role="alert">
              {error}
            </span>
          ) : null}
        </div>
      </div>
    </section>
  );
}
