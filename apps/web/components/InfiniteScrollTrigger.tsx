"use client";

import { useEffect, useEffectEvent, useRef } from "react";

type Props = {
  hasMore: boolean;
  loadingMore: boolean;
  error: string;
  onLoadMore: () => void;
  label: string;
  className?: string;
};

export function InfiniteScrollTrigger({ hasMore, loadingMore, error, onLoadMore, label, className }: Props) {
  const sentinel = useRef<HTMLDivElement>(null);
  const loadNextPage = useEffectEvent(onLoadMore);

  useEffect(() => {
    const node = sentinel.current;
    if (!node || !hasMore || loadingMore || error || typeof IntersectionObserver === "undefined") return;

    // 图片库在可独立滚动的弹窗中，收藏页则使用浏览器视口。
    let active = true;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (active && entry.isIntersecting) {
          observer.disconnect();
          loadNextPage();
        }
      },
      { root: node.closest("dialog"), rootMargin: "0px 0px 280px" }
    );
    observer.observe(node);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [hasMore, loadingMore, error]);

  if (!hasMore) return null;
  return (
    <div ref={sentinel} className={className}>
      {error && (
        <p role="alert" className="mb-2 text-sm text-rose-200 [overflow-wrap:anywhere]">
          {error}
        </p>
      )}
      <button
        className="focus-ring min-h-11 rounded-full border border-white/12 px-4 py-2 text-sm text-white/75 hover:bg-white/10 disabled:opacity-60"
        disabled={loadingMore}
        onClick={onLoadMore}
        type="button"
      >
        {loadingMore ? "正在加载…" : error ? "重试加载更多" : label}
      </button>
    </div>
  );
}
