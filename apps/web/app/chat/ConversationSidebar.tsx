"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { MessageSquare, Plus, Search, ArrowUpRight, History, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import type { useChatSession } from "./useChatSession";
import { chatPath } from "./chatState";

export function ConversationSidebar({
  session,
  selectedId,
  legacyTaskId,
  onRename,
  onDelete,
  busy,
  onNavigate
}: {
  session: ReturnType<typeof useChatSession>;
  selectedId: string | null;
  legacyTaskId: string | null;
  onRename: (id: string, title: string) => void;
  onDelete: (id: string, title: string) => void;
  busy: boolean;
  onNavigate?: () => void;
}) {
  const [legacy, setLegacy] = useState(Boolean(legacyTaskId));
  useEffect(() => {
    if (legacyTaskId && session.user) void session.loadList(false, true);
  }, [legacyTaskId, session.user]);
  const items = legacy
    ? session.legacyTasks.map((task) => ({
        id: task.id,
        title: task.userPrompt || task.prompt,
        updatedAt: task.createdAt
      }))
    : session.conversations;
  const info = legacy ? session.legacyInfo : session.listInfo;
  const groups = items.reduce<Record<string, typeof items>>((all, item) => {
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    const age = now.getTime() - new Date(item.updatedAt).getTime();
    const label = age <= 0 ? "今天" : age < 7 * 86400000 ? "最近 7 天" : "更早";
    (all[label] ??= []).push(item);
    return all;
  }, {});
  return (
    <div className="chat-sidebar-inner">
      <Link href="/chat" className="chat-new" onClick={onNavigate}>
        <Plus size={18} />
        新建对话
      </Link>
      <div className="chat-sidebar-tabs" aria-label="记录类型">
        <button
          aria-pressed={!legacy}
          onClick={() => {
            setLegacy(false);
            void session.loadList();
          }}
        >
          <MessageSquare size={14} />
          会话
        </button>
        <button
          aria-pressed={legacy}
          onClick={() => {
            setLegacy(true);
            void session.loadList(false, true);
          }}
        >
          <History size={14} />
          旧记录
        </button>
      </div>
      {!legacy && (
        <label className="chat-search">
          <Search size={16} />
          <input
            placeholder="搜索会话"
            aria-label="搜索会话"
            value={session.search}
            onChange={(event) => session.setSearch(event.target.value)}
          />
        </label>
      )}
      <nav aria-label="历史会话" className="chat-conversation-list">
        {Object.entries(groups).map(([label, entries]) => (
          <section key={label}>
            <h2>{label}</h2>
            {entries.map((item) => (
              <div key={item.id} className="chat-conversation-row">
                <Link
                  href={legacy ? `/chat?taskId=${encodeURIComponent(item.id)}` : chatPath(item.id)}
                  className="chat-conversation"
                  aria-current={(legacy ? legacyTaskId : selectedId) === item.id ? "page" : undefined}
                  onClick={onNavigate}
                  title={item.title}
                >
                  <MessageSquare size={16} />
                  <span>{item.title}</span>
                </Link>
                {!legacy && (
                  <ConversationActions
                    title={item.title}
                    busy={busy}
                    onRename={() => onRename(item.id, item.title)}
                    onDelete={() => onDelete(item.id, item.title)}
                  />
                )}
              </div>
            ))}
          </section>
        ))}
        {!items.length && (
          <p className="chat-muted chat-list-empty">
            {session.listLoading
              ? "正在加载…"
              : !session.user
                ? "登录后查看和保存你的创作。"
                : session.search && !legacy
                  ? "没有找到匹配的会话。"
                  : legacy
                    ? "没有待整理的旧记录。"
                    : "第一段创作，从这里开始。"}
          </p>
        )}
        {info?.hasMore && (
          <button
            className="chat-text-button"
            disabled={session.listLoading}
            onClick={() => void session.loadList(true, legacy)}
          >
            {session.listLoading ? "加载中…" : "加载更多"}
          </button>
        )}
      </nav>
      <Link className="chat-sidebar-footer" href="/favorites">
        我的收藏
        <ArrowUpRight size={16} />
      </Link>
    </div>
  );
}

function ConversationActions({
  title,
  busy,
  onRename,
  onDelete
}: {
  title: string;
  busy: boolean;
  onRename: () => void;
  onDelete: () => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ top: 0, left: 0 });

  function close() {
    menu.current?.hidePopover();
    trigger.current?.focus();
  }

  function show(last = false) {
    const element = menu.current;
    const anchor = trigger.current?.getBoundingClientRect();
    if (!element || !anchor) return;
    element.showPopover();
    setPosition({
      top: Math.max(8, Math.min(anchor.bottom + 4, window.innerHeight - element.offsetHeight - 8)),
      left: Math.max(8, Math.min(anchor.right - element.offsetWidth, window.innerWidth - element.offsetWidth - 8))
    });
    const items = element.querySelectorAll<HTMLButtonElement>("[role=menuitem]");
    items[last ? items.length - 1 : 0]?.focus();
  }

  useEffect(() => {
    if (!open) return;
    const dismiss = () => menu.current?.hidePopover();
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", dismiss, true);
    return () => {
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", dismiss, true);
    };
  }, [open]);

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="chat-conversation-more"
        aria-label={`${title}的会话操作`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={id}
        disabled={busy}
        onClick={() => (menu.current?.matches(":popover-open") ? close() : show())}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            show(event.key === "ArrowUp");
          }
        }}
      >
        <MoreHorizontal size={16} aria-hidden="true" />
      </button>
      <div
        ref={menu}
        id={id}
        role="menu"
        aria-label={`${title}的会话操作`}
        popover="auto"
        className="chat-session-menu"
        style={position}
        onToggle={(event) => setOpen(event.newState === "open")}
        onKeyDown={(event) => {
          const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=menuitem]"));
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
            event.preventDefault();
            const next =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? items.length - 1
                  : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
            items[next]?.focus();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
          } else if (event.key === "Tab") {
            close();
          }
        }}
      >
        <button
          type="button"
          role="menuitem"
          tabIndex={-1}
          onClick={() => {
            close();
            onRename();
          }}
        >
          <Pencil size={15} aria-hidden="true" />
          重命名
        </button>
        <button
          type="button"
          role="menuitem"
          tabIndex={-1}
          className="chat-delete-action"
          onClick={() => {
            close();
            onDelete();
          }}
        >
          <Trash2 size={15} aria-hidden="true" />
          从列表删除
        </button>
      </div>
    </>
  );
}
