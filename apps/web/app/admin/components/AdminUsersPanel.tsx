import { Fragment, useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  RotateCcw,
  Search,
  Users
} from "lucide-react";
import { Panel } from "../../../components/AppFrame";
import { apiFetch, formatNickname, formatStatusLabel, type User } from "../../../lib/api";
import type { CreditAdjustmentDraft } from "../admin-types";
import { filterValue, withQuery } from "../admin-utils";
import { Field } from "./AdminPrimitives";

type AdminUsersPanelProps = {
  active: boolean;
  revision: number;
  currentAdminId: string | null;
  creditAdjustments: Record<string, CreditAdjustmentDraft>;
  onUpdateCreditDraft(userId: string, patch: Partial<CreditAdjustmentDraft>): void;
  onOpenDetail(userId: string): void;
  onRequestRoleChange(user: User): void;
  onRequestStatusChange(user: User): void;
  onRequestCreditAdjustment(user: UserRow, amount: number, reason?: string): void;
  onRefresh(): void;
};

type UserRow = User & { balance: number };
type UserPage = { users: UserRow[]; total: number };
const columns = { balance: "积分余额", createdAt: "注册时间", lastLoginAt: "最近登录" } as const;
type SortKey = keyof typeof columns;
const sortKeys = Object.keys(columns) as SortKey[];
const initialQuery = {
  search: "",
  role: "",
  status: "",
  emailVerified: "",
  sortBy: "createdAt" as SortKey,
  direction: "desc",
  page: 1,
  limit: 10
};
const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false
});

function UserTime({ value }: { value: string | null }) {
  if (!value) return <span className="user-muted">从未登录</span>;
  const [date, time] = dateFormat.format(new Date(value)).split(" ");
  return (
    <time dateTime={value}>
      {date} <span className="user-muted">{time}</span>
    </time>
  );
}

export function AdminUsersPanel(props: AdminUsersPanelProps) {
  const { active, revision, currentAdminId, onRefresh } = props;
  const [query, setQuery] = useState(initialQuery);
  const [result, setResult] = useState<UserPage | null>(null);
  const [error, setError] = useState(false);
  const [expandedRow, setExpandedRow] = useState<{ id: string; mode: "manage" | "balance" } | null>(null);
  const tableRegion = useRef<HTMLDivElement>(null);
  const lastSearch = useRef("");
  const { search, role, status, emailVerified, sortBy, direction, page, limit } = query;
  const offset = (page - 1) * limit;
  const loading = !result && !error;
  const filtered = Boolean(search.trim() || role || status || emailVerified);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const { signal } = controller;
    setExpandedRow(null);
    setError(false);
    setResult(null);
    const timer = window.setTimeout(
      async () => {
        lastSearch.current = search;
        try {
          const data = await apiFetch<UserPage>(
            withQuery("/api/admin/users", {
              search: filterValue(search),
              role: role || undefined,
              status: status || undefined,
              emailVerified: emailVerified || undefined,
              sortBy,
              direction,
              offset,
              limit
            }),
            { signal }
          );
          if (signal.aborted) return;
          const lastPage = Math.max(1, Math.ceil(data.total / limit));
          if (page > lastPage) {
            setQuery((current) => ({ ...current, page: lastPage }));
            return;
          }
          setResult(data);
          tableRegion.current?.scrollTo(0, 0);
        } catch {
          if (!signal.aborted) setError(true);
        }
      },
      search && lastSearch.current !== search ? 250 : 0
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [active, revision, search, role, status, emailVerified, sortBy, direction, offset, limit, page]);

  function changeFilters(patch: Partial<typeof query>) {
    setQuery({ ...query, ...patch, page: 1 });
  }
  function reset() {
    setQuery({ ...initialQuery, limit });
  }

  if (!active) return null;
  return (
    <Panel className="admin-users">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <h2 className="flex items-center gap-2 text-lg font-semibold">
            <Users size={19} className="text-mint" aria-hidden="true" />
            用户管理
          </h2>
          {result && (
            <span className="user-muted text-sm font-normal">
              {filtered ? "匹配" : "共"} {result.total} 人
            </span>
          )}
        </div>
        <button type="button" className="user-button" disabled={loading} onClick={onRefresh}>
          <RefreshCw size={14} aria-hidden="true" />
          刷新列表
        </button>
      </div>
      <div className="user-filters">
        <label className="user-search">
          <Search size={16} aria-hidden="true" />
          <input
            aria-label="用户搜索"
            type="search"
            placeholder="搜索邮箱、昵称或用户 ID"
            maxLength={120}
            autoComplete="off"
            value={search}
            onChange={(event) => changeFilters({ search: event.target.value })}
          />
        </label>
        <select aria-label="角色筛选" value={role} onChange={(event) => changeFilters({ role: event.target.value })}>
          <option value="">全部角色</option>
          <option value="USER">普通用户</option>
          <option value="ADMIN">管理员</option>
        </select>
        <select
          aria-label="状态筛选"
          value={status}
          onChange={(event) => changeFilters({ status: event.target.value })}
        >
          <option value="">全部状态</option>
          <option value="ACTIVE">启用</option>
          <option value="SUSPENDED">已停用</option>
          <option value="DELETED">已删除</option>
        </select>
        <select
          aria-label="邮箱验证筛选"
          value={emailVerified}
          onChange={(event) => changeFilters({ emailVerified: event.target.value })}
        >
          <option value="">邮箱验证</option>
          <option value="true">已验证</option>
          <option value="false">未验证</option>
        </select>
        <select
          className="user-sort-compact"
          aria-label="用户排序"
          value={`${sortBy}:${direction}`}
          onChange={(event) => {
            const [key, order] = event.target.value.split(":");
            changeFilters({ sortBy: key as SortKey, direction: order });
          }}
        >
          {sortKeys.map((key) => (
            <Fragment key={key}>
              <option value={`${key}:desc`}>{columns[key]} ↓</option>
              <option value={`${key}:asc`}>{columns[key]} ↑</option>
            </Fragment>
          ))}
        </select>
        <button type="button" className="user-button" onClick={reset}>
          <RotateCcw size={14} aria-hidden="true" />
          重置
        </button>
      </div>
      <div className="user-table-region" ref={tableRegion} aria-busy={loading}>
        <table className="user-table" aria-label="用户列表">
          <thead>
            <tr>
              <th scope="col">用户 / 邮箱</th>
              <th scope="col" className="user-role">
                角色
              </th>
              <th scope="col" className="user-status">
                账号状态
              </th>
              <th scope="col" className="user-verification">
                邮箱验证
              </th>
              {sortKeys.map((key) => {
                const sorted = sortBy === key;
                const Icon = !sorted ? ArrowUpDown : direction === "asc" ? ArrowUp : ArrowDown;
                return (
                  <th
                    key={key}
                    scope="col"
                    className={`user-${key}`}
                    aria-sort={sorted ? (direction === "asc" ? "ascending" : "descending") : undefined}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        changeFilters({ sortBy: key, direction: sorted && direction === "desc" ? "asc" : "desc" })
                      }
                    >
                      {columns[key]}
                      <Icon size={13} aria-hidden="true" />
                    </button>
                  </th>
                );
              })}
              <th scope="col" className="user-actions">
                操作
              </th>
            </tr>
          </thead>
          <tbody>
            {result?.users.map((user) => {
              const self = user.id === currentAdminId;
              const mode = expandedRow?.id === user.id ? expandedRow.mode : null;
              const verification = user.emailVerifiedAt ? "已验证" : "未验证";
              return (
                <Fragment key={user.id}>
                  <tr className="user-row" data-expanded={Boolean(mode)}>
                    <th scope="row">
                      <div className="flex items-center gap-2">
                        <span className="truncate font-medium" title={user.nickname}>
                          {formatNickname(user.nickname)}
                        </span>
                        {self && <span className="shrink-0 text-xs text-mint">本人</span>}
                      </div>
                      <div className="user-muted mt-1 truncate text-xs" title={user.email}>
                        {user.email}
                      </div>
                      <div className="user-compact-info">
                        {formatStatusLabel(user.role)} · {verification}
                      </div>
                    </th>
                    <td className="user-role">
                      <span className={user.role === "ADMIN" ? "text-mint" : undefined}>
                        {formatStatusLabel(user.role)}
                      </span>
                    </td>
                    <td className="user-status">
                      <span data-status={user.status}>{formatStatusLabel(user.status)}</span>
                    </td>
                    <td className="user-verification">
                      <span className={user.emailVerifiedAt ? "user-muted" : "text-amber-200"}>{verification}</span>
                    </td>
                    <td className="user-balance">{user.balance?.toLocaleString("zh-CN") ?? "—"}</td>
                    <td className="user-createdAt">
                      <UserTime value={user.createdAt} />
                    </td>
                    <td className="user-lastLoginAt">
                      <UserTime value={user.lastLoginAt} />
                    </td>
                    <td className="user-actions">
                      <button
                        type="button"
                        aria-expanded={mode === "balance"}
                        onClick={() => setExpandedRow(mode === "balance" ? null : { id: user.id, mode: "balance" })}
                      >
                        修改余额
                      </button>
                      <button type="button" onClick={() => props.onOpenDetail(user.id)}>
                        详情
                      </button>
                      <button
                        type="button"
                        aria-expanded={mode === "manage"}
                        onClick={() => setExpandedRow(mode === "manage" ? null : { id: user.id, mode: "manage" })}
                      >
                        {mode === "manage" ? "收起" : "管理"}
                        <ChevronDown size={13} aria-hidden="true" />
                      </button>
                    </td>
                  </tr>
                  {mode && (
                    <tr>
                      <td colSpan={8}>
                        {mode === "balance" ? (
                          <BalanceEditor user={user} onReview={props.onRequestCreditAdjustment} />
                        ) : (
                          <UserActions user={user} panel={props} />
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
        {!result?.users.length && (
          <div className="user-table-message" role="status">
            {loading ? "正在加载用户…" : error ? "用户列表加载失败" : "暂无符合条件的用户"}
            {!loading && (
              <button type="button" className="user-button" onClick={error || !filtered ? onRefresh : reset}>
                {error ? "重试" : filtered ? "清空筛选" : "刷新用户列表"}
              </button>
            )}
          </div>
        )}
      </div>
      {result && result.total > 0 && (
        <UserPagination
          page={page}
          limit={limit}
          total={result.total}
          onChangePage={(next) => setQuery({ ...query, page: next })}
          onChangeLimit={(value) => changeFilters({ limit: value })}
        />
      )}
    </Panel>
  );
}

function BalanceEditor({
  user,
  onReview
}: {
  user: UserRow;
  onReview: AdminUsersPanelProps["onRequestCreditAdjustment"];
}) {
  const [value, setValue] = useState("");
  const target = Number(value);
  const amount = target - user.balance;
  const error =
    !Number.isSafeInteger(target) || target < 0
      ? "请输入非负整数"
      : Math.abs(amount) > 100000
        ? "单次最多增减 100,000 积分"
        : amount === 0
          ? "新余额与当前余额相同"
          : "";
  return (
    <form
      className="user-credits"
      onSubmit={(event) => {
        event.preventDefault();
        if (value && !error) onReview(user, amount);
      }}
    >
      <Field label="新余额">
        <input
          autoFocus
          className="scroll-mb-16"
          required
          type="number"
          min={0}
          step={1}
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
      </Field>
      <p className="user-muted flex min-h-10 items-center" role="status">
        当前余额 {user.balance.toLocaleString("zh-CN")} 积分
        {value && ` · ${error || `将${amount > 0 ? "增加" : "扣减"} ${Math.abs(amount).toLocaleString("zh-CN")} 积分`}`}
      </p>
      <button type="submit" className="user-button text-mint" disabled={!value || Boolean(error)}>
        下一步
      </button>
    </form>
  );
}

function UserActions({ user, panel }: { user: UserRow; panel: AdminUsersPanelProps }) {
  const draft = panel.creditAdjustments[user.id] ?? { amount: "10", reason: "人工调整积分" };
  const isAdmin = user.role === "ADMIN";
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 break-all">
          <p className="font-medium">{user.email}</p>
          <p className="user-muted mt-1 select-all text-xs">ID {user.id}</p>
        </div>
        <div className="flex flex-wrap gap-2 empty:hidden">
          {isAdmin ? (
            panel.currentAdminId &&
            user.id !== panel.currentAdminId && (
              <button
                className="user-button text-red-200"
                type="button"
                onClick={() => panel.onRequestRoleChange(user)}
              >
                取消管理员
              </button>
            )
          ) : (
            <>
              {user.status === "ACTIVE" && (
                <button type="button" className="user-button" onClick={() => panel.onRequestRoleChange(user)}>
                  设为管理员
                </button>
              )}
              <button
                type="button"
                className={`user-button ${user.status === "ACTIVE" ? "text-red-200" : "text-mint"}`}
                onClick={() => panel.onRequestStatusChange(user)}
              >
                {user.status === "ACTIVE" ? "停用" : "启用"}
              </button>
            </>
          )}
        </div>
      </div>
      <div className="user-compact-stats">
        <span>余额 {user.balance?.toLocaleString("zh-CN") ?? "—"} 积分</span>
        <span>
          注册时间 <UserTime value={user.createdAt} />
        </span>
        <span>
          最近登录 <UserTime value={user.lastLoginAt} />
        </span>
      </div>
      <form
        className="user-credits"
        onSubmit={(event) => {
          event.preventDefault();
          panel.onRequestCreditAdjustment(user, Number(draft.amount), draft.reason);
        }}
      >
        <Field label="调整数量">
          <input
            type="number"
            required
            step={1}
            min={-100000}
            max={100000}
            value={draft.amount}
            onChange={(event) => panel.onUpdateCreditDraft(user.id, { amount: event.target.value })}
          />
        </Field>
        <Field label="调整原因">
          <input
            required
            minLength={3}
            maxLength={240}
            value={draft.reason}
            onChange={(event) => panel.onUpdateCreditDraft(user.id, { reason: event.target.value })}
          />
        </Field>
        <button type="submit" className="user-button text-mint">
          调整积分
        </button>
      </form>
    </div>
  );
}

function UserPagination({
  page,
  limit,
  total,
  onChangePage,
  onChangeLimit
}: {
  page: number;
  limit: number;
  total: number;
  onChangePage(page: number): void;
  onChangeLimit(limit: number): void;
}) {
  const pages = Math.ceil(total / limit);
  const start = Math.max(1, Math.min(page - 2, pages - 4));
  const numbers = Array.from({ length: Math.min(5, pages) }, (_, i) => start + i);
  return (
    <nav className="user-pagination" aria-label="用户分页">
      <div className="flex items-center gap-3">
        <span role="status">
          {(page - 1) * limit + 1}–{Math.min(page * limit, total)} / 共 {total} 人
        </span>
        <select aria-label="每页条数" value={limit} onChange={(event) => onChangeLimit(Number(event.target.value))}>
          {[10, 20, 50, 100].map((count) => (
            <option key={count} value={count}>
              {count} 条/页
            </option>
          ))}
        </select>
      </div>
      <div className="user-page-buttons">
        <button type="button" aria-label="上一页" disabled={page === 1} onClick={() => onChangePage(page - 1)}>
          <ChevronLeft size={16} />
        </button>
        {numbers.map((number) => (
          <button
            key={number}
            type="button"
            aria-label={`第 ${number} 页`}
            aria-current={number === page ? "page" : undefined}
            onClick={() => onChangePage(number)}
          >
            {number}
          </button>
        ))}
        <button type="button" aria-label="下一页" disabled={page === pages} onClick={() => onChangePage(page + 1)}>
          <ChevronRight size={16} />
        </button>
      </div>
      {pages > 1 && (
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const target = Number(new FormData(event.currentTarget).get("page"));
            if (Number.isInteger(target) && target >= 1 && target <= pages) onChangePage(target);
          }}
        >
          <input
            aria-label="跳转页码"
            type="number"
            inputMode="numeric"
            name="page"
            defaultValue={page}
            min={1}
            max={pages}
            required
          />{" "}
          / {pages} 页
          <button type="submit" className="user-button">
            跳转
          </button>
        </form>
      )}
    </nav>
  );
}
