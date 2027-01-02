"use client";

import dynamic from "next/dynamic";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { Archive, ArrowDown, Images, Menu, MessageSquare, Pencil, Sparkles, X } from "lucide-react";
import { AppFrame } from "../../components/AppFrame";
import { GeneratedImageLightbox } from "../../components/GeneratedImagePreview";
import { apiFetch, formatCredits, type Conversation, type GeneratedImage } from "../../lib/api";
import { ChatComposer } from "./ChatComposer";
import { ConversationSidebar } from "./ConversationSidebar";
import { GenerationTurn } from "./GenerationTurn";
import { ChatDialog } from "./ChatDialog";
import { useChatComposer } from "./useChatComposer";
import { useChatSession } from "./useChatSession";
import { buildReferenceImageLabels, mergeChatImages } from "./chatState";
import { SafetyAppeal } from "./SafetyAppeal";

const HistoryLibrary = dynamic(() => import("../history/HistoryLibrary"), {
  loading: () => <p className="chat-muted p-6">正在加载图片库…</p>
});

export default function ChatWorkspace() {
  const params = useParams<{ conversationId?: string }>();
  const search = useSearchParams();
  const conversationId = params.conversationId ?? null;
  const legacyTaskId = !conversationId ? search.get("taskId") : null;
  return (
    <Workspace
      key={`${conversationId ?? legacyTaskId ?? "new"}:${search.toString()}`}
      conversationId={conversationId}
      legacyTaskId={legacyTaskId}
    />
  );
}

function Workspace({ conversationId, legacyTaskId }: { conversationId: string | null; legacyTaskId: string | null }) {
  const router = useRouter();
  const search = useSearchParams();
  const session = useChatSession(conversationId, legacyTaskId);
  const composer = useChatComposer(session, conversationId, legacyTaskId);
  const [mobileSidebar, setMobileSidebar] = useState(false);
  const [library, setLibrary] = useState(search.get("view") === "history");
  const [preview, setPreview] = useState<GeneratedImage | null>(null);
  const [editingTitle, setEditingTitle] = useState<{ id: string; title: string } | null>(null);
  const [deletingConversation, setDeletingConversation] = useState<{ id: string; title: string } | null>(null);
  const [newTitle, setNewTitle] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [operationError, setOperationError] = useState("");
  const [showLatest, setShowLatest] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const previousHeight = useRef<number | null>(null);
  const thread = session.thread;
  const title = thread.conversation?.title ?? (legacyTaskId ? "历史创作" : "新建对话");
  const referenceImageLabels = buildReferenceImageLabels(thread.tasks);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    if (previousHeight.current !== null) {
      element.scrollTop += element.scrollHeight - previousHeight.current;
      previousHeight.current = null;
    } else if (follow.current) element.scrollTop = element.scrollHeight;
    else setShowLatest(true);
  }, [thread.tasks, thread.images, composer.submitting]);
  useEffect(() => {
    if (!viewport.current) return;
    const observer = new ResizeObserver(() => {
      if (follow.current && viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
    });
    const content = viewport.current.firstElementChild;
    if (content) observer.observe(content);
    return () => observer.disconnect();
  }, [session.loading]);

  function renameConversation(id: string, currentTitle: string) {
    setOperationError("");
    setNewTitle(currentTitle);
    setEditingTitle({ id, title: currentTitle });
  }

  function deleteConversation(id: string, currentTitle: string) {
    setOperationError("");
    setDeletingConversation({ id, title: currentTitle });
  }

  async function updateConversation(id: string, body: { title?: string; archived?: boolean }) {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setOperationError("");
    try {
      const result = await apiFetch<{ conversation: Conversation }>(`/api/conversations/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body
      });
      setEditingTitle(null);
      setDeletingConversation(null);
      if (body.archived && id === conversationId) router.replace("/chat");
      else if (id === conversationId) session.setThread((old) => ({ ...old, conversation: result.conversation }));
      void session.loadList();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "更新会话失败，请重试。";
      if (editingTitle || deletingConversation) setOperationError(message);
      else session.setError(message);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <AppFrame title="图片创作" subtitle="用对话记录每一次灵感" workspace>
      <div className="chat-shell">
        <aside className="chat-sidebar">
          <ConversationSidebar
            session={session}
            selectedId={conversationId}
            legacyTaskId={legacyTaskId}
            onRename={renameConversation}
            onDelete={deleteConversation}
            busy={saving}
          />
        </aside>
        <section className="chat-main" aria-label="图片创作对话">
          <header className="chat-toolbar">
            <button
              className="chat-icon chat-mobile-menu"
              aria-label="打开会话列表"
              onClick={() => setMobileSidebar(true)}
            >
              <Menu size={20} />
            </button>
            <div className="chat-title">
              <h1>{title}</h1>
              <span>{composer.active ? "正在生成" : "图片创作"}</span>
            </div>
            {session.account && <span className="chat-balance">{formatCredits(session.account.balance)}</span>}
            <button className="chat-toolbar-action" onClick={() => setLibrary(true)}>
              <Images size={17} />
              <span>图片库</span>
            </button>
            {conversationId && (
              <details className="chat-conversation-menu">
                <summary aria-label="会话操作">···</summary>
                <div>
                  <button
                    onClick={(event) => {
                      event.currentTarget.closest("details")?.removeAttribute("open");
                      renameConversation(conversationId, title);
                    }}
                  >
                    <Pencil size={14} />
                    重命名
                  </button>
                  <button
                    disabled={saving || composer.active}
                    onClick={() =>
                      void updateConversation(conversationId, { archived: !thread.conversation?.archivedAt })
                    }
                  >
                    <Archive size={14} />
                    {thread.conversation?.archivedAt ? "恢复会话" : "归档会话"}
                  </button>
                </div>
              </details>
            )}
          </header>
          <div
            className="chat-scroll"
            ref={viewport}
            onScroll={() => {
              const el = viewport.current;
              if (!el) return;
              follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
              if (follow.current) setShowLatest(false);
            }}
          >
            <div className={`chat-messages ${!thread.tasks.length ? "chat-messages-empty" : ""}`}>
              {session.loading ? (
                <div className="chat-empty" role="status">
                  <Sparkles size={30} />
                  <p>正在恢复创作…</p>
                </div>
              ) : !thread.tasks.length && !composer.submitting ? (
                <div className="chat-empty">
                  <span className="chat-empty-icon">
                    <Sparkles size={28} strokeWidth={1.5} />
                  </span>
                  <p className="chat-eyebrow">IMAGORA · 创作空间</p>
                  <h2>把脑海中的画面，聊出来。</h2>
                  <p>
                    描述一个想法，从第一张图片开始。
                    <br />
                    每一次生成，都会留在这段对话里。
                  </p>
                  <div className="chat-starters">
                    {[
                      ["产品摄影", "一台复古银色相机放在白色桌面上，柔和自然光，简洁产品摄影"],
                      ["空间设计", "一个阳光充足的现代小公寓，浅木地板，白色布艺沙发，真实居家摄影"],
                      ["插画灵感", "雨后小镇街角的咖啡店，温暖灯光，细腻手绘插画"]
                    ].map(([label, prompt]) => (
                      <button
                        key={label}
                        onClick={() => {
                          composer.setPrompt(prompt);
                          document.getElementById("chat-prompt")?.focus();
                        }}
                      >
                        <MessageSquare size={16} />
                        <span>{label}</span>
                        <span aria-hidden="true">↗</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              {thread.pageInfo?.hasMore && (
                <button
                  className="chat-load-earlier"
                  disabled={session.loadingMore}
                  onClick={() => {
                    previousHeight.current = viewport.current?.scrollHeight ?? null;
                    void session.loadMore();
                  }}
                >
                  {session.loadingMore ? "正在加载…" : "查看更早的消息"}
                </button>
              )}
              {thread.tasks.map((task) => (
                <GenerationTurn
                  key={task.id}
                  task={task}
                  deepPromptId={composer.deepPromptId}
                  referenceImageLabel={
                    task.referenceImageId ? referenceImageLabels.get(task.referenceImageId) : undefined
                  }
                  images={thread.images.filter((image) => image.taskId === task.id)}
                  onPreview={setPreview}
                  onReuse={composer.reuse}
                  onEditImage={composer.editImage}
                  onRetry={(value) => void composer.submit(value)}
                  onCancel={async (task) => {
                    const result = await apiFetch<{ task: typeof task; balanceAfter: number }>(
                      `/api/generation/tasks/${encodeURIComponent(task.id)}/cancel`,
                      { method: "POST", body: {} }
                    );
                    session.applyTask({ task: result.task, images: [] });
                    await session.refreshAccount();
                  }}
                  onFill={composer.fillPrompt}
                  onResend={composer.resend}
                  busy={composer.active || composer.submitting}
                  submitting={composer.submitting || !composer.draftReady}
                  onError={session.setError}
                  onImageChange={(image) =>
                    session.setThread((old) => ({ ...old, images: mergeChatImages(old.images, [image]) }))
                  }
                />
              ))}
              {composer.submitting && (
                <div className="chat-turn">
                  <div className="chat-user-message">
                    <p>{composer.pendingText}</p>
                  </div>
                  <p className="chat-submitting" role="status">
                    正在提交生成…
                  </p>
                </div>
              )}
            </div>
          </div>
          {showLatest && (
            <button
              className="chat-latest"
              onClick={() => {
                follow.current = true;
                setShowLatest(false);
                viewport.current?.scrollTo({ top: viewport.current.scrollHeight, behavior: "smooth" });
              }}
            >
              <ArrowDown size={14} />
              回到最新
            </button>
          )}
          {session.error && (
            <div className="chat-error" role="alert">
              <span>{session.error}</span>
              <button
                onClick={() => {
                  session.setError("");
                  session.refresh();
                }}
              >
                刷新
              </button>
              <button aria-label="关闭提示" onClick={() => session.setError("")}>
                <X size={15} />
              </button>
            </div>
          )}
          {composer.blocked && (
            <div className="chat-appeal-container">
              <SafetyAppeal visible />
            </div>
          )}
          <ChatComposer composer={composer} authenticated={Boolean(session.user)} loading={session.loading} />
        </section>
      </div>
      {mobileSidebar && (
        <ChatDialog title="会话列表" className="chat-sidebar-dialog" onClose={() => setMobileSidebar(false)}>
          <ConversationSidebar
            session={session}
            selectedId={conversationId}
            legacyTaskId={legacyTaskId}
            onRename={renameConversation}
            onDelete={deleteConversation}
            busy={saving}
            onNavigate={() => setMobileSidebar(false)}
          />
        </ChatDialog>
      )}
      {library && (
        <ChatDialog
          title="图片库"
          className="chat-library-dialog"
          onClose={() => {
            setLibrary(false);
            session.refresh();
          }}
        >
          <HistoryLibrary />
        </ChatDialog>
      )}
      {editingTitle && (
        <ChatDialog
          title="重命名会话"
          onClose={() => {
            if (!saving) setEditingTitle(null);
          }}
        >
          <form
            className="chat-rename"
            onSubmit={(event) => {
              event.preventDefault();
              void updateConversation(editingTitle.id, { title: newTitle.trim() });
            }}
          >
            <label>
              会话名称
              <input
                autoFocus
                value={newTitle}
                maxLength={80}
                disabled={saving}
                onChange={(event) => setNewTitle(event.target.value)}
              />
            </label>
            {operationError && (
              <p className="chat-operation-error" role="alert">
                {operationError}
              </p>
            )}
            <div className="chat-dialog-actions">
              <button type="button" className="chat-new" disabled={saving} onClick={() => setEditingTitle(null)}>
                取消
              </button>
              <button disabled={saving || !newTitle.trim()} className="chat-new">
                {saving ? "保存中…" : "保存"}
              </button>
            </div>
          </form>
        </ChatDialog>
      )}
      {deletingConversation && (
        <ChatDialog
          title="从列表删除会话"
          onClose={() => {
            if (!saving) setDeletingConversation(null);
          }}
        >
          <div className="chat-rename">
            <p className="chat-delete-description">
              将“{deletingConversation.title}”从会话列表移除？已生成的图片会保留在图片库和收藏中。
            </p>
            {operationError && (
              <p className="chat-operation-error" role="alert">
                {operationError}
              </p>
            )}
            <div className="chat-dialog-actions">
              <button
                type="button"
                autoFocus
                className="chat-new"
                disabled={saving}
                onClick={() => setDeletingConversation(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="chat-new chat-delete-confirm"
                disabled={saving}
                onClick={() => void updateConversation(deletingConversation.id, { archived: true })}
              >
                {saving ? "删除中…" : "确认删除"}
              </button>
            </div>
          </div>
        </ChatDialog>
      )}
      <GeneratedImageLightbox image={preview} onClose={() => setPreview(null)} />
    </AppFrame>
  );
}
