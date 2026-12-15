import { useEffect, useState } from "react";
import { Copy, Plus, RefreshCw, Ticket } from "lucide-react";
import { ConfirmDialog, InlineNotice, Panel } from "../../../components/AppFrame";
import { apiFetch, ApiRequestError } from "../../../lib/api";
import { Field } from "./AdminPrimitives";

type Invite = {
  id: string;
  suffix: string;
  createdAt: string;
  boundEmail: string | null;
  boundAt: string | null;
  revokedAt: string | null;
};

type Issued = { id: string; code: string };
const endpoint = "/api/admin/invite-codes";
const inputStyle = "focus-ring rounded-xl border border-white/15 bg-black/25 px-3 py-2.5 text-sm text-white";
const buttonStyle =
  "focus-ring inline-flex items-center justify-center gap-2 rounded-full border border-white/15 px-4 py-2 text-sm hover:bg-white/10 disabled:opacity-50";
const date = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });

function statusOf(invite: Invite) {
  return invite.revokedAt ? "已撤销" : invite.boundAt ? "已使用" : "未使用";
}

export function AdminInvitesPanel() {
  const [invites, setInvites] = useState<Invite[]>([]);
  const [issued, setIssued] = useState<Issued[]>([]);
  const [count, setCount] = useState("1");
  const [keyword, setKeyword] = useState("");
  const [filter, setFilter] = useState("全部");
  const [pending, setPending] = useState<Invite | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");

  async function refresh(signal?: AbortSignal) {
    setBusy(true);
    setError("");
    try {
      const result = await apiFetch<{ invites: Invite[] }>(endpoint, { signal });
      if (!signal?.aborted) setInvites(result.invites);
    } catch (err) {
      if (!signal?.aborted) setError(err instanceof Error ? err.message : "邀请码加载失败，请刷新重试。");
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, []);

  async function submit(revoke?: Invite) {
    setBusy(true);
    setError("");
    setCopied("");
    try {
      if (revoke) {
        await apiFetch(endpoint + "/" + revoke.id + "/revoke", { method: "POST", body: {} });
        setIssued((codes) => codes.filter((entry) => entry.id !== revoke.id));
      } else {
        const result = await apiFetch<{ codes: Issued[] }>(endpoint, {
          method: "POST",
          body: { count: Number(count) }
        });
        setIssued(result.codes);
        setFilter("全部");
        setKeyword("");
      }
      await refresh();
    } catch (err) {
      if (revoke && err instanceof ApiRequestError && err.code === "CONFLICT") {
        setIssued((codes) => codes.filter((entry) => entry.id !== revoke.id));
        await refresh();
        setError("该邀请码已被用于注册，无法撤销。");
      } else {
        setError(err instanceof Error ? err.message : "操作失败，请稍后重试。");
      }
    } finally {
      setPending(null);
      setBusy(false);
    }
  }

  async function copy(text: string, id: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(id);
    } catch {
      setError("无法访问剪贴板，请选中完整邀请码手动复制。");
    }
  }

  const query = keyword.trim().toLowerCase();
  const visible = invites.filter(
    (item) =>
      (filter === "全部" || filter === statusOf(item)) &&
      [item.suffix, item.boundEmail].some((value) => value?.toLowerCase().includes(query))
  );

  return (
    <section className="admin-section" aria-label="邀请码管理">
      <Panel>
        <h2 className="flex items-center gap-2 text-xl font-semibold">
          <Ticket className="size-5 text-mint" aria-hidden="true" />
          注册邀请码
        </h2>
        <p className="mt-2 text-sm leading-6 text-white/65">
          每个邀请码只能注册一个新账号，注册成功后自动失效。登录时无需邀请码。
        </p>
        {issued.length ? (
          <div className="mt-5 space-y-3 rounded-2xl border border-mint/25 bg-mint/5 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold text-mint">已生成 {issued.length} 个邀请码</h3>
              <button
                type="button"
                className={buttonStyle}
                onClick={() => void copy(issued.map((entry) => entry.code).join("\n"), "all")}
              >
                <Copy className="size-4" aria-hidden="true" />
                {copied === "all" ? "已复制全部" : "复制全部"}
              </button>
            </div>
            <p className="text-sm text-white/75">完整邀请码仅在此处显示一次，关闭或离开前请复制保存。</p>
            <ul className="max-h-72 divide-y divide-white/10 overflow-y-auto">
              {issued.map(({ id, code }) => (
                <li key={id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <code className="select-all break-all text-sm">{code}</code>
                  <button className="focus-ring text-sm text-mint" type="button" onClick={() => void copy(code, id)}>
                    {copied === id ? "已复制" : "复制"}
                  </button>
                </li>
              ))}
            </ul>
            <button type="button" className={buttonStyle} onClick={() => setIssued([])}>
              已保存，关闭
            </button>
          </div>
        ) : (
          <form
            className="mt-5 flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (!busy) void submit();
            }}
          >
            <Field label="生成数量（1–50）">
              <input
                required
                className={inputStyle + " w-36"}
                type="number"
                min={1}
                max={50}
                value={count}
                onChange={(event) => setCount(event.target.value)}
              />
            </Field>
            <button
              className="focus-ring inline-flex items-center gap-2 rounded-full bg-mint px-5 py-2.5 text-sm font-semibold text-ink hover:bg-volt disabled:opacity-50"
              type="submit"
              disabled={busy}
            >
              <Plus className="size-4" aria-hidden="true" />
              生成邀请码
            </button>
          </form>
        )}
        {error ? (
          <div className="mt-4">
            <InlineNotice tone="danger">{error}</InlineNotice>
          </div>
        ) : null}
      </Panel>
      <Panel>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <h2 className="text-lg font-semibold">
            分发记录{" "}
            <span className="text-sm font-normal text-white/60">
              {visible.length} / {invites.length}
            </span>
          </h2>
          <button className={buttonStyle} disabled={busy} type="button" onClick={() => void refresh()}>
            <RefreshCw className="size-4" aria-hidden="true" />
            刷新记录
          </button>
        </div>
        <div className="my-4 flex flex-wrap gap-3">
          <Field label="搜索" className="min-w-0 flex-1">
            <input
              className={inputStyle + " w-full"}
              type="search"
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              placeholder="邮箱或邀请码尾号"
            />
          </Field>
          <Field label="状态">
            <select className={inputStyle} value={filter} onChange={(event) => setFilter(event.target.value)}>
              {["全部", "未使用", "已使用", "已撤销"].map((label) => (
                <option key={label}>{label}</option>
              ))}
            </select>
          </Field>
        </div>
        {!visible.length ? (
          <p className="py-6 text-center text-sm text-white/60" role="status">
            {busy ? "正在加载…" : invites.length ? "没有匹配的邀请码" : "暂无分发记录"}
          </p>
        ) : null}
        <ul className="divide-y divide-white/10">
          {visible.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center gap-x-5 gap-y-2 py-4 text-sm">
              <div className="min-w-36">
                <code>•••• {item.suffix}</code>
                <p className="mt-1 text-xs text-white/55">生成于 {date.format(new Date(item.createdAt))}</p>
              </div>
              <span className={item.revokedAt ? "text-white/55" : item.boundAt ? "text-mint" : "text-white/80"}>
                {statusOf(item)}
              </span>
              <div className="min-w-32 flex-1 break-all">
                {item.boundEmail ?? "—"}
                {item.boundAt && (
                  <p className="mt-1 text-xs text-white/55">使用于 {date.format(new Date(item.boundAt))}</p>
                )}
              </div>
              {item.revokedAt ? (
                <span className="text-xs text-white/55">撤销于 {date.format(new Date(item.revokedAt))}</span>
              ) : item.boundAt ? null : (
                <button
                  className={buttonStyle + " text-ember"}
                  disabled={busy}
                  type="button"
                  onClick={() => setPending(item)}
                >
                  撤销
                </button>
              )}
            </li>
          ))}
        </ul>
      </Panel>
      {pending && (
        <ConfirmDialog
          open
          title="撤销邀请码"
          description={"尾号 " + pending.suffix + " 的邀请码将立即失效，不能再用于注册。"}
          confirmLabel="确认撤销"
          loading={busy}
          onCancel={() => setPending(null)}
          onConfirm={() => void submit(pending)}
        />
      )}
    </section>
  );
}
