"use client";

import { useEffect, useRef } from "react";

// Cloudflare Turnstile 全局对象，脚本加载后挂到 window.turnstile。
interface TurnstileApi {
  render: (
    container: HTMLElement,
    options: {
      sitekey: string;
      action: "auth";
      callback: (token: string) => void;
      "expired-callback"?: () => void;
      "error-callback"?: () => void;
      theme?: "auto" | "light" | "dark";
    }
  ) => string;
  reset: (widgetId?: string) => void;
  remove: (widgetId: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
    __imagoraTurnstileLoading?: Promise<void>;
  }
}

const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

// 全局单例加载脚本，多个 widget 复用同一份，避免重复注入。
function loadTurnstileScript(): Promise<void> {
  if (typeof window === "undefined") {
    return Promise.resolve();
  }
  if (window.turnstile) {
    return Promise.resolve();
  }
  if (window.__imagoraTurnstileLoading) {
    return window.__imagoraTurnstileLoading;
  }
  const scriptLoading = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${SCRIPT_SRC}"]`);
    const script = existing ?? document.createElement("script");
    const cleanup = () => {
      window.clearTimeout(timeout);
      script.removeEventListener("load", onLoad);
      script.removeEventListener("error", onError);
    };
    const onError = () => {
      cleanup();
      script.remove();
      reject(new Error("Turnstile script failed to load"));
    };
    const onLoad = () => {
      if (!window.turnstile) {
        onError();
        return;
      }
      cleanup();
      resolve();
    };
    const timeout = window.setTimeout(onError, 15_000);
    script.src = SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.addEventListener("load", onLoad);
    script.addEventListener("error", onError);
    if (!existing) {
      document.head.appendChild(script);
    }
  });
  const loading = scriptLoading.catch((error) => {
    if (window.__imagoraTurnstileLoading === loading) {
      window.__imagoraTurnstileLoading = undefined;
    }
    throw error;
  });
  window.__imagoraTurnstileLoading = loading;
  return loading;
}

interface TurnstileWidgetProps {
  siteKey: string;
  // 拿到 token 回调（提交表单时用）。token 过期/出错时回传 null，让父组件禁用提交。
  onToken: (token: string | null) => void;
  onError?: (message: string) => void;
}

export function TurnstileWidget({ siteKey, onToken, onError }: TurnstileWidgetProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const widgetIdRef = useRef<string | null>(null);
  // 用 ref 存回调，避免回调引用变化触发 widget 重渲染（Turnstile 重渲染会丢 token）。
  const onTokenRef = useRef(onToken);
  const onErrorRef = useRef(onError);
  onTokenRef.current = onToken;
  onErrorRef.current = onError;

  useEffect(() => {
    let cancelled = false;
    loadTurnstileScript()
      .then(() => {
        if (cancelled || !containerRef.current || !window.turnstile) {
          return;
        }
        widgetIdRef.current = window.turnstile.render(containerRef.current, {
          sitekey: siteKey,
          action: "auth",
          theme: "auto",
          callback: (token: string) => {
            if (!cancelled) onTokenRef.current(token);
          },
          "expired-callback": () => {
            if (!cancelled) onTokenRef.current(null);
          },
          "error-callback": () => {
            if (!cancelled) {
              onTokenRef.current(null);
              onErrorRef.current?.("人机验证加载失败，请重新验证。");
            }
          }
        });
      })
      .catch(() => {
        if (!cancelled) {
          onTokenRef.current(null);
          onErrorRef.current?.("人机验证脚本加载失败，请检查网络后重试。");
        }
      });
    return () => {
      cancelled = true;
      if (widgetIdRef.current && window.turnstile) {
        window.turnstile.remove(widgetIdRef.current);
        widgetIdRef.current = null;
      }
    };
  }, [siteKey]);

  return <div ref={containerRef} className="mt-1" />;
}
