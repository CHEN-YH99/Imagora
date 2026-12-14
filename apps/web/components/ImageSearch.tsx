"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { Search, X } from "lucide-react";

type Props = {
  value: string;
  onSearch: (value: string) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  favorites?: boolean;
};

export function ImageSearch({ value, onSearch, inputRef, favorites = false }: Props) {
  const [draft, setDraft] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const composing = useRef(false);
  const localRef = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? localRef;

  useEffect(() => {
    setDraft(value);
    return () => clearTimeout(timer.current);
  }, [value]);

  function submit(text: string) {
    clearTimeout(timer.current);
    if (composing.current) return;
    const trimmed = text.trim();
    if (trimmed !== value) onSearch(trimmed);
  }

  function change(text: string) {
    setDraft(text);
    clearTimeout(timer.current);
    if (!composing.current) timer.current = setTimeout(() => submit(text), 350);
  }

  return (
    <form
      role="search"
      className={
        favorites
          ? "favorites-search"
          : "flex min-w-0 flex-1 items-center rounded-xl border border-white/12 bg-black/20 pl-3 pr-1 text-white/65 focus-within:border-mint/60"
      }
      onSubmit={(event) => {
        event.preventDefault();
        submit(draft);
      }}
    >
      <Search size={17} aria-hidden="true" className="shrink-0" />
      <input
        ref={ref}
        className="min-w-0 flex-1 bg-transparent px-2 text-base text-white outline-none placeholder:text-white/50 sm:text-sm"
        aria-label={favorites ? "搜索收藏描述" : "搜索历史图片"}
        id={favorites ? "favorites-search" : "history-search"}
        name="search"
        enterKeyHint="search"
        placeholder={favorites ? "搜索收藏中的描述…" : "搜索图片描述…"}
        maxLength={200}
        value={draft}
        onChange={(event) => change(event.target.value)}
        onCompositionStart={() => {
          composing.current = true;
          clearTimeout(timer.current);
        }}
        onCompositionEnd={(event) => {
          composing.current = false;
          change(event.currentTarget.value);
        }}
      />
      {draft && (
        <button
          type="button"
          aria-label={favorites ? "清除搜索" : "清除历史图片搜索"}
          className="focus-ring grid size-11 shrink-0 place-items-center rounded-lg hover:text-white"
          onClick={() => {
            setDraft("");
            submit("");
            ref.current?.focus();
          }}
        >
          <X size={16} aria-hidden="true" />
        </button>
      )}
      <button
        type="submit"
        className="focus-ring min-h-11 min-w-11 shrink-0 rounded-lg px-2 text-sm text-mint hover:text-white"
      >
        搜索
      </button>
    </form>
  );
}
