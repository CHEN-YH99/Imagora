"use client";

import { useEffect } from "react";
import { apiFetch, closeImageChannelLease, SESSION_EXPIRED_EVENT } from "../lib/api/client";
import {
  confirmImageChannelSession,
  getImageChannelSession,
  IMAGE_CHANNEL_LEASE_TTL_MS
} from "../lib/imageChannelSession";

export function startImageChannelLifecycle(): () => void {
  let checking = false;
  let mounted = true;

  async function heartbeat() {
    const session = getImageChannelSession();
    if (!session?.confirmedAt || checking) return;
    if (Date.now() - session.confirmedAt >= IMAGE_CHANNEL_LEASE_TTL_MS) {
      void closeImageChannelLease("expired", session.leaseId);
      return;
    }
    checking = true;
    try {
      const result = await apiFetch<{ active: boolean }>("/api/admin/generation/channel/heartbeat", {
        method: "POST",
        body: { leaseId: session.leaseId },
        timeoutMs: 10_000
      });
      if (!mounted || getImageChannelSession()?.leaseId !== session.leaseId) return;
      if (result.active) confirmImageChannelSession(session.leaseId);
      else void closeImageChannelLease("expired", session.leaseId);
    } catch {
      const latest = getImageChannelSession();
      if (
        latest?.leaseId === session.leaseId &&
        latest.confirmedAt &&
        Date.now() - latest.confirmedAt >= IMAGE_CHANNEL_LEASE_TTL_MS
      ) {
        void closeImageChannelLease("expired", session.leaseId);
      }
    } finally {
      checking = false;
    }
  }

  const onPageHide = () => void closeImageChannelLease("pagehide");
  const onSessionExpired = () => void closeImageChannelLease("session-expired");
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) void closeImageChannelLease("page-restored");
  };
  const onVisible = () => {
    if (document.visibilityState === "visible") void heartbeat();
  };
  const timer = window.setInterval(() => void heartbeat(), 30_000);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);
  window.addEventListener("focus", onVisible);
  window.addEventListener(SESSION_EXPIRED_EVENT, onSessionExpired);
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    mounted = false;
    window.clearInterval(timer);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("pageshow", onPageShow);
    window.removeEventListener("focus", onVisible);
    window.removeEventListener(SESSION_EXPIRED_EVENT, onSessionExpired);
    document.removeEventListener("visibilitychange", onVisible);
  };
}

export function ImageChannelLifecycle() {
  useEffect(startImageChannelLifecycle, []);
  return null;
}
