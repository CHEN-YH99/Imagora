"use client";

import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { usePathname } from "next/navigation";
import { apiFetch, type SiteAnnouncement } from "../lib/api";

const seenAnnouncementKey = "imagora:site-announcement:seen";

export function SiteAnnouncementModal() {
  const pathname = usePathname();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const fetchedRef = useRef(false);
  const [announcement, setAnnouncement] = useState<SiteAnnouncement | null>(null);

  useEffect(() => {
    if (pathname === "/admin") {
      if (dialogRef.current?.open) dialogRef.current.close();
      else setAnnouncement(null);
      fetchedRef.current = false;
      return;
    }
    if (fetchedRef.current) return;
    fetchedRef.current = true;
    const controller = new AbortController();
    let settled = false;
    void apiFetch<{ announcement: SiteAnnouncement }>("/api/site-announcement", { signal: controller.signal })
      .then(({ announcement: next }) => {
        if (!next.enabled || !next.title || !next.content || !next.updatedAt) return;
        const version = JSON.stringify([next.updatedAt, next.enabled, next.title, next.content]);
        try {
          if (window.localStorage.getItem(seenAnnouncementKey) === version) return;
        } catch {
          // Storage can be disabled. The announcement still remains available for this visit.
        }
        setAnnouncement(next);
      })
      .catch(() => {
        if (!controller.signal.aborted) fetchedRef.current = false;
      })
      .finally(() => {
        settled = true;
      });
    return () => {
      controller.abort();
      if (!settled) fetchedRef.current = false;
    };
  }, [pathname]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!announcement || !dialog || dialog.open) return;
    dialog.showModal();
  }, [announcement]);

  function dismissAnnouncement() {
    if (announcement?.updatedAt) {
      try {
        window.localStorage.setItem(
          seenAnnouncementKey,
          JSON.stringify([announcement.updatedAt, announcement.enabled, announcement.title, announcement.content])
        );
      } catch {
        // Dismissal still applies for the current mount when storage is unavailable.
      }
    }
    setAnnouncement(null);
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="site-announcement-title"
      className="m-auto w-[calc(100%-2rem)] max-w-xl rounded-lg border border-white/12 bg-ink p-0 text-white shadow-2xl backdrop:bg-black/75 backdrop:backdrop-blur-sm"
      onClose={dismissAnnouncement}
      onClick={(event) => {
        if (event.target === dialogRef.current) dialogRef.current?.close();
      }}
    >
      {announcement ? (
        <div className="grid gap-5 p-5 sm:p-7">
          <div className="flex items-start justify-between gap-4">
            <h2 id="site-announcement-title" className="min-w-0 text-xl font-semibold leading-snug">
              {announcement.title}
            </h2>
            <button
              aria-label="关闭公告"
              className="focus-ring grid size-9 shrink-0 place-items-center rounded-md text-white/65 hover:bg-white/8 hover:text-white"
              onClick={() => dialogRef.current?.close()}
              type="button"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>
          <p className="max-h-[55vh] overflow-y-auto whitespace-pre-wrap break-words text-sm leading-7 text-white/75">
            {announcement.content}
          </p>
          <div className="flex justify-end border-t border-white/10 pt-4">
            <button
              className="focus-ring min-h-10 rounded-md bg-cyan-300 px-4 text-sm font-medium text-slate-950 hover:bg-cyan-200"
              onClick={() => dialogRef.current?.close()}
              type="button"
            >
              我知道了
            </button>
          </div>
        </div>
      ) : null}
    </dialog>
  );
}
