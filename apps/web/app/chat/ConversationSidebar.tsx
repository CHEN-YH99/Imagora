"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { MessageSquare, Plus, Search, ArrowUpRight, History } from "lucide-react";
import type { useChatSession } from "./useChatSession";
import { chatPath } from "./chatState";

export function ConversationSidebar({
  session,
  selectedId,
  legacyTaskId,
  onNavigate
}: {
  session: ReturnType<typeof useChatSession>;
  selectedId: string | null;
  legacyTaskId: string | null;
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
              <Link
                key={item.id}
                href={legacy ? `/chat?taskId=${encodeURIComponent(item.id)}` : chatPath(item.id)}
                className="chat-conversation"
                aria-current={(legacy ? legacyTaskId : selectedId) === item.id ? "page" : undefined}
                onClick={onNavigate}
              >
                <MessageSquare size={16} />
                <span>{item.title}</span>
              </Link>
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
