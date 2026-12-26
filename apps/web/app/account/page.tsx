"use client";

import { usePaymentsEnabled } from "../../components/PaymentAvailability";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Coins,
  Edit2,
  KeyRound,
  Mail,
  MailCheck,
  MonitorSmartphone,
  Save,
  Send,
  ShieldCheck,
  Trash2,
  UserRound,
  Wallet,
  X
} from "lucide-react";
import { EmptyState, InlineNotice, Panel, StatusPill } from "../../components/AppFrame";
import { PasswordInput } from "../../components/PasswordInput";
import {
  WorkspaceNavigation,
  WorkspacePage,
  workspaceButton,
  workspaceField,
  workspacePrimaryButton
} from "../../components/WorkspacePage";
import {
  apiFetch,
  changeEmail,
  changePassword,
  deleteAccount,
  formatCredits,
  formatLedgerRemark,
  formatNickname,
  formatMoney,
  formatPaymentProvider,
  getSessions,
  logoutOtherSessions,
  setCurrentUser,
  type CreditAccount,
  type CreditLedgerEntry,
  type Order,
  type User,
  type UserSession
} from "../../lib/api";

const ACCOUNT_SYNC_INTERVAL_MS = 5000;
type SecurityAction = "password" | "email" | "confirmEmail" | "delete";
const accountSections = [
  { id: "profile", label: "个人资料", icon: UserRound },
  { id: "credits", label: "积分流水", icon: Coins },
  { id: "security", label: "账户安全", icon: ShieldCheck },
  { id: "sessions", label: "登录设备", icon: MonitorSmartphone }
] as const;

type ExceptionalOrderStatus = Exclude<Order["status"], "PAID">;
type ExceptionalOrder = Order & { status: ExceptionalOrderStatus };

const exceptionalOrderStatuses: ExceptionalOrderStatus[] = ["PENDING", "CLOSED", "CANCELED", "REFUNDED"];

const exceptionalOrderDescriptions: Record<ExceptionalOrderStatus, string> = {
  PENDING: "订单仍待支付，若已完成支付回跳但未到账，请先去订单页刷新状态。",
  CLOSED: "订单已超时关闭，本次支付未完成，需要重新创建订单。",
  CANCELED: "订单已取消，不会再自动发放积分。",
  REFUNDED: "订单退款成功，请核对余额和订单状态。"
};

function isExceptionalOrder(order: Order): order is ExceptionalOrder {
  return exceptionalOrderStatuses.includes(order.status as ExceptionalOrderStatus);
}

export default function AccountPage() {
  const payments = usePaymentsEnabled();
  const router = useRouter();
  const [section, setSection] = useState<(typeof accountSections)[number]["id"]>("profile");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const accountRequest = useRef<AbortController | null>(null);
  const profileRevision = useRef(0);
  const profileOwner = useRef<string | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [account, setAccount] = useState<CreditAccount | null>(null);
  const [checkinStatus, setCheckinStatus] = useState<{
    checkedInToday: boolean;
    date: string;
    todayCredits: number | null;
    nextResetAt: string;
    minCredits: number;
    maxCredits: number;
  } | null>(null);
  const [checkingIn, setCheckingIn] = useState(false);
  const [entries, setEntries] = useState<CreditLedgerEntry[] | null>(null);
  const [recentOrders, setRecentOrders] = useState<Order[] | null>(null);
  const [message, setMessage] = useState("");
  const [messageTone, setMessageTone] = useState<"success" | "danger">("danger");
  const [editingNickname, setEditingNickname] = useState(false);
  const [nicknameDraft, setNicknameDraft] = useState("");
  const [savingNickname, setSavingNickname] = useState(false);
  const [resendingVerification, setResendingVerification] = useState(false);

  const [securityAction, setSecurityAction] = useState<SecurityAction | null>(null);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [changingPassword, setChangingPassword] = useState(false);
  const [changingEmail, setChangingEmail] = useState(false);
  const [deletingAccount, setDeletingAccount] = useState(false);
  const securityBusy = changingPassword || changingEmail || deletingAccount;

  const resetSecurity = useCallback((action: SecurityAction | null = null) => {
    setSecurityAction(action);
    setCurrentPassword("");
    setNewPassword("");
    setConfirmNewPassword("");
    setNewEmail("");
    setMessage("");
  }, []);

  // 账户安全：会话管理
  const [sessions, setSessions] = useState<UserSession[] | null>(null);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionsError, setSessionsError] = useState("");
  const sessionRequest = useRef(0);
  const [loggingOutOthers, setLoggingOutOthers] = useState(false);

  const loadSessions = useCallback(async ({ background = false }: { background?: boolean } = {}) => {
    const requestId = ++sessionRequest.current;
    if (!background) {
      setSessionsLoading(true);
      setSessionsError("");
    }
    try {
      const result = await getSessions();
      if (requestId === sessionRequest.current) {
        setSessions(result.sessions);
        setSessionsError("");
      }
    } catch (error) {
      if (requestId === sessionRequest.current && !background) {
        setSessionsError(error instanceof Error ? error.message : "登录设备加载失败，请稍后重试。");
      }
    } finally {
      if (requestId === sessionRequest.current) setSessionsLoading(false);
    }
  }, []);

  const clearAccount = useCallback(() => {
    setCurrentUser(undefined);
    profileOwner.current = null;
    sessionRequest.current += 1;
    resetSecurity();
    setUser(null);
    setEditingNickname(false);
    setNicknameDraft("");
    setSection("profile");
    setSessions(null);
    setAccount(null);
    setEntries(null);
    setRecentOrders(null);
    setCheckinStatus(null);
  }, [resetSecurity]);

  const loadAll = useCallback(
    async ({ background = false }: { background?: boolean } = {}) => {
      if (document.hidden || (background && accountRequest.current)) return;
      accountRequest.current?.abort();
      const controller = new AbortController();
      accountRequest.current = controller;
      const revision = profileRevision.current;
      if (!background) {
        setLoading(true);
        setLoadError("");
      }
      const { signal } = controller;
      try {
        const [profile, credits, ledger, orders, checkin] = await Promise.allSettled([
          apiFetch<{ user: User }>("/api/users/me", { signal }),
          apiFetch<{ account: CreditAccount }>("/api/users/me/credits", { signal }),
          apiFetch<{ entries: CreditLedgerEntry[] }>("/api/users/me/credit-ledger?limit=50", { signal }),
          apiFetch<{ orders: Order[] }>("/api/orders?limit=12", { signal }),
          apiFetch<{
            checkedInToday: boolean;
            date: string;
            todayCredits: number | null;
            nextResetAt: string;
            minCredits: number;
            maxCredits: number;
          }>("/api/users/me/checkin", { signal })
        ]);
        if (signal.aborted || revision !== profileRevision.current) return;
        if (profile.status === "rejected") {
          clearAccount();
          setLoadError("暂时无法读取个人资料，请重新加载账户。");
          setLoaded(true);
          return;
        }
        const nextUser = profile.value.user;
        if (profileOwner.current !== nextUser.id) {
          if (profileOwner.current) clearAccount();
          profileOwner.current = nextUser.id;
          void loadSessions();
        }
        setUser(nextUser);
        setCurrentUser(nextUser);
        const failures: string[] = [];
        if (credits.status === "fulfilled") setAccount(credits.value.account);
        else failures.push("积分余额");
        if (ledger.status === "fulfilled") setEntries(ledger.value.entries);
        else failures.push("积分流水");
        if (orders.status === "fulfilled") setRecentOrders(orders.value.orders);
        else failures.push("最近订单");
        if (checkin.status === "fulfilled") setCheckinStatus(checkin.value);
        if (!background || failures.length === 0) {
          setLoadError(failures.length ? "暂时无法读取：" + failures.join("、") + "。" : "");
        }
        setLoaded(true);
      } finally {
        if (accountRequest.current === controller) {
          accountRequest.current = null;
          if (!background) setLoading(false);
        }
      }
    },
    [clearAccount, loadSessions]
  );

  useEffect(() => {
    if (!document.hidden) void loadAll();
    function syncVisibleAccount() {
      if (document.visibilityState !== "visible") return;
      void loadAll({ background: true });
    }

    // 重新确认身份前，旧账号的编辑结果不能写回页头或用户缓存。
    function hideAccount() {
      accountRequest.current?.abort();
      accountRequest.current = null;
      clearAccount();
      setLoaded(false);
    }
    function onVisibilityChange() {
      if (document.visibilityState === "hidden") hideAccount();
      else void loadAll();
    }
    function restoreAccount(event: PageTransitionEvent) {
      if (event.persisted && !document.hidden && !accountRequest.current) void loadAll();
    }

    const intervalId = window.setInterval(syncVisibleAccount, ACCOUNT_SYNC_INTERVAL_MS);
    window.addEventListener("pagehide", hideAccount);
    window.addEventListener("pageshow", restoreAccount);
    window.addEventListener("focus", syncVisibleAccount);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener("pagehide", hideAccount);
      window.removeEventListener("pageshow", restoreAccount);
      window.removeEventListener("focus", syncVisibleAccount);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      accountRequest.current?.abort();
      accountRequest.current = null;
      sessionRequest.current += 1;
      profileOwner.current = null;
    };
  }, [clearAccount, loadAll]);

  function applyProfileUpdate(updated: User) {
    if (document.hidden || updated.id !== profileOwner.current || updated.id !== user?.id) return false;
    profileRevision.current += 1;
    setUser(updated);
    setCurrentUser(updated);
    return true;
  }

  async function submitChangePassword() {
    if (securityAction !== "password" || securityBusy) return;
    const validationMessage = validateNewPassword(currentPassword, newPassword, confirmNewPassword);
    if (validationMessage) {
      setMessageTone("danger");
      setMessage(validationMessage);
      return;
    }
    setChangingPassword(true);
    setMessage("");
    try {
      await changePassword(currentPassword, newPassword);
      resetSecurity();
      setMessageTone("success");
      setMessage("密码已更新，其他设备的登录状态已失效。");
      void loadSessions();
    } catch (error) {
      setMessageTone("danger");
      setMessage(error instanceof Error ? error.message : "密码修改失败，请稍后重试。");
    } finally {
      setChangingPassword(false);
    }
  }

  function confirmNewEmail() {
    const trimmed = newEmail.trim().toLowerCase();
    if (!isEmailLike(trimmed) || trimmed.length > 254) {
      setMessageTone("danger");
      setMessage("请输入有效的新邮箱地址。");
      return;
    }
    if (trimmed === user?.email) {
      setMessageTone("danger");
      setMessage("新邮箱不能与当前邮箱相同。");
      return;
    }
    setMessage("");
    setNewEmail(trimmed);
    setSecurityAction("confirmEmail");
  }

  async function submitChangeEmail() {
    if (securityAction !== "confirmEmail" || securityBusy || !currentPassword) return;
    setChangingEmail(true);
    setMessage("");
    try {
      const result = await changeEmail(currentPassword, newEmail);
      if (!applyProfileUpdate(result.user)) return;
      resetSecurity();
      setMessageTone("success");
      setMessage("邮箱已更新，我们已向新邮箱发送验证邮件，请查收并完成验证。");
    } catch (error) {
      setMessageTone("danger");
      setMessage(error instanceof Error ? error.message : "邮箱修改失败，请稍后重试。");
    } finally {
      setChangingEmail(false);
    }
  }

  async function submitLogoutOthers() {
    setLoggingOutOthers(true);
    setMessage("");
    try {
      const result = await logoutOtherSessions();
      setMessageTone("success");
      setMessage(
        result.removed > 0 ? `已登出其他 ${result.removed} 个设备的登录状态。` : "当前没有其他设备的登录状态。"
      );
      void loadSessions();
    } catch (error) {
      setMessageTone("danger");
      setMessage(error instanceof Error ? error.message : "操作失败，请稍后重试。");
    } finally {
      setLoggingOutOthers(false);
    }
  }

  async function submitDeleteAccount() {
    if (securityAction !== "delete" || securityBusy) return;
    if (!currentPassword) {
      setMessageTone("danger");
      setMessage("请输入当前密码以确认注销。");
      return;
    }
    setDeletingAccount(true);
    setMessage("");
    try {
      await deleteAccount(currentPassword);
      router.replace("/login?deleted=1");
    } catch (error) {
      setMessageTone("danger");
      setMessage(error instanceof Error ? error.message : "注销失败，请稍后重试。");
      setDeletingAccount(false);
    }
  }

  function startEditNickname() {
    setNicknameDraft(user?.nickname ?? "");
    setEditingNickname(true);
  }

  function cancelEditNickname() {
    setEditingNickname(false);
    setNicknameDraft("");
  }

  async function resendVerificationEmail() {
    setResendingVerification(true);
    setMessage("");
    try {
      await apiFetch<{ ok: boolean; message: string }>("/api/auth/resend-verification", {
        method: "POST",
        body: {}
      });
      setMessageTone("success");
      setMessage("验证邮件已重新发送，请前往邮箱完成验证。");
    } catch (error) {
      setMessageTone("danger");
      setMessage(error instanceof Error ? error.message : "验证邮件发送失败，请稍后重试。");
    } finally {
      setResendingVerification(false);
    }
  }

  async function submitDailyCheckin() {
    setCheckingIn(true);
    setMessage("");
    try {
      const result = await apiFetch<{
        ok: boolean;
        date: string;
        credits: number;
        balance: number;
        nextResetAt: string;
      }>("/api/users/me/checkin", {
        method: "POST",
        body: {}
      });
      setCheckinStatus((prev) => ({
        checkedInToday: true,
        date: result.date,
        todayCredits: result.credits,
        nextResetAt: result.nextResetAt,
        minCredits: prev?.minCredits ?? 30,
        maxCredits: prev?.maxCredits ?? 80
      }));
      setMessageTone("success");
      setMessage(`签到成功！获得 +${result.credits} 积分，当前余额 ${formatCredits(result.balance)}。`);
      void loadAll({ background: true });
    } catch (error) {
      setMessageTone("danger");
      setMessage(error instanceof Error ? error.message : "签到失败，请稍后重试。");
      void loadAll({ background: true });
    } finally {
      setCheckingIn(false);
    }
  }

  async function saveNickname() {
    const trimmed = nicknameDraft.trim();
    if (!trimmed || trimmed.length > 80) {
      setMessageTone("danger");
      setMessage("昵称长度须在 1 到 80 个字符之间。");
      return;
    }
    setSavingNickname(true);
    setMessage("");
    try {
      const result = await apiFetch<{ user: User }>("/api/users/me", {
        method: "PATCH",
        body: { nickname: trimmed }
      });
      if (!applyProfileUpdate(result.user)) return;
      setEditingNickname(false);
      setNicknameDraft("");
      setMessageTone("success");
      setMessage("昵称已更新。");
    } catch (error) {
      setMessageTone("danger");
      setMessage(error instanceof Error ? error.message : "昵称保存失败，请稍后重试。");
    } finally {
      setSavingNickname(false);
    }
  }

  const [ledgerType, setLedgerType] = useState<CreditLedgerEntry["type"] | "ALL">("ALL");
  const latestGrantEntry = entries?.find((entry) => entry.type === "GRANT" && entry.amount > 0);
  const now = Date.now();
  const soonThreshold = now + 7 * 24 * 60 * 60 * 1000;
  const expiringGrants = (entries ?? []).flatMap((entry) => {
    if (entry.type !== "GRANT" || entry.amount <= 0 || !entry.expiresAt) return [];
    const expiry = Date.parse(entry.expiresAt);
    return expiry > now && expiry <= soonThreshold ? [expiry] : [];
  });
  const exceptionalOrders = recentOrders?.filter(isExceptionalOrder);
  const ledger = entries?.filter((entry) => ledgerType === "ALL" || entry.type === ledgerType);

  return (
    <WorkspacePage
      accountUser={user}
      title="账户中心"
      description="管理个人资料、账户安全与积分。"
      actions={
        <Link className={workspaceButton} href="/orders">
          订单记录
          <ArrowUpRight className="size-4" aria-hidden="true" />
        </Link>
      }
    >
      <div className="mb-5 space-y-3 empty:hidden">
        {loadError ? (
          <InlineNotice tone="danger">
            {loadError}{" "}
            <button
              className="focus-ring underline underline-offset-4"
              onClick={() => void loadAll()}
              type="button"
              disabled={loading}
            >
              重新加载账户
            </button>
          </InlineNotice>
        ) : null}
        {message ? <InlineNotice tone={messageTone}>{message}</InlineNotice> : null}
      </div>
      {!loaded ? (
        <Panel>
          <p className="text-sm text-white/65" role="status">
            账户信息加载中...
          </p>
        </Panel>
      ) : (
        <>
          <Panel className="mb-5 rounded-xl border-[#304439] bg-[#18211c]">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="flex items-start gap-3">
                <span className="grid size-11 shrink-0 place-items-center rounded-lg bg-[#b7d8c3]/[0.12] text-[#c6e1cf]">
                  <Wallet className="size-5" aria-hidden="true" />
                </span>
                <div>
                  <h2 className="text-sm text-white/70">当前余额</h2>
                  <p className="mt-1 text-[clamp(1.5rem,3.5vw,2.25rem)] font-semibold leading-tight tabular-nums text-[#d1e8d9]">
                    {account ? formatCredits(account.balance) : "—"}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  className={workspaceButton}
                  disabled={checkingIn || Boolean(checkinStatus?.checkedInToday)}
                  onClick={() => void submitDailyCheckin()}
                  type="button"
                >
                  {checkingIn
                    ? "签到中..."
                    : checkinStatus?.checkedInToday
                      ? `今日已签到 (+${checkinStatus.todayCredits ?? 0})`
                      : "每日签到 (30-80)"}
                </button>
                {payments && (
                  <Link className={workspacePrimaryButton} href="/pricing">
                    充值积分
                    <ArrowUpRight className="size-4" aria-hidden="true" />
                  </Link>
                )}
              </div>
            </div>
            {account ? (
              <dl className="mt-4 flex flex-wrap gap-x-7 gap-y-2 border-t border-white/10 pt-3 text-sm">
                <div className="flex flex-wrap gap-2">
                  <dt className="text-white/65">累计获得</dt>
                  <dd className="tabular-nums">{formatCredits(account.totalEarned)}</dd>
                </div>
                <div className="flex flex-wrap gap-2">
                  <dt className="text-white/65">累计消耗</dt>
                  <dd className="tabular-nums">{formatCredits(account.totalSpent)}</dd>
                </div>
                <div className="flex flex-wrap gap-2">
                  <dt className="text-white/65">每日签到</dt>
                  <dd className="text-white/80">
                    {checkinStatus?.checkedInToday
                      ? `今日已领 +${checkinStatus.todayCredits ?? 0}，每日北京时间 00:00 刷新`
                      : "每日北京时间 00:00 刷新，随机 30-80 积分"}
                  </dd>
                </div>
              </dl>
            ) : null}
            {expiringGrants.length ? (
              <p className="mt-3 text-sm text-volt">
                部分积分批次将在 {new Date(Math.min(...expiringGrants)).toLocaleDateString("zh-CN")}{" "}
                起陆续到期，可在积分流水查看有效期。
              </p>
            ) : null}
          </Panel>

          <div className="grid items-start gap-5 lg:grid-cols-[11rem_minmax(0,1fr)]">
            <WorkspaceNavigation
              label="账户设置"
              items={accountSections}
              selected={section}
              onSelect={(value) => {
                if (section !== value) resetSecurity();
                setSection(value);
                if (value === "sessions") void loadSessions({ background: Boolean(sessions) });
              }}
            />
            <div className="min-w-0">
              {section === "profile" ? (
                <div className="grid gap-4 xl:grid-cols-2">
                  <Panel className="min-w-0 rounded-xl bg-[#181d1a]">
                    <h2 className="text-lg font-semibold">个人资料</h2>
                    {user ? (
                      <>
                        {user && !user.emailVerifiedAt ? (
                          <div className="mt-5">
                            <InlineNotice tone="danger">
                              邮箱尚未验证，部分安全操作可能受限。
                              <button
                                className="ml-2 inline-flex items-center gap-1 underline underline-offset-4"
                                disabled={resendingVerification}
                                onClick={() => void resendVerificationEmail()}
                                type="button"
                              >
                                <Send className="size-3.5" aria-hidden="true" />
                                {resendingVerification ? "发送中..." : "重新发送验证邮件"}
                              </button>
                            </InlineNotice>
                          </div>
                        ) : null}
                        <div className="mt-5 space-y-4 text-sm text-white/68">
                          <div>
                            <p className="text-white/50">邮箱</p>
                            <div className="mt-1 flex flex-wrap items-center gap-2 text-white/82">
                              <span className="min-w-0 break-all">{user?.email ?? "-"}</span>
                              {user?.emailVerifiedAt ? (
                                <span className="inline-flex items-center gap-1 rounded-full border border-mint/30 bg-mint/10 px-2.5 py-1 text-xs text-mint">
                                  <MailCheck className="size-3.5" aria-hidden="true" />
                                  已验证
                                </span>
                              ) : user ? (
                                <span className="rounded-full border border-ember/30 bg-ember/10 px-2.5 py-1 text-xs text-ember">
                                  待验证
                                </span>
                              ) : null}
                            </div>
                          </div>
                          <div>
                            <p className="text-white/50">昵称</p>
                            {editingNickname ? (
                              <div className="mt-1 flex items-center gap-2">
                                <input
                                  aria-label="昵称"
                                  className="focus-ring min-w-0 flex-1 rounded-xl border border-white/12 bg-black/28 px-3 py-2 text-sm text-white"
                                  value={nicknameDraft}
                                  onChange={(event) => setNicknameDraft(event.target.value)}
                                  maxLength={80}
                                  autoFocus
                                  onKeyDown={(event) => {
                                    if (!event.nativeEvent.isComposing && event.key === "Enter" && !savingNickname)
                                      void saveNickname();
                                    if (event.key === "Escape") cancelEditNickname();
                                  }}
                                />
                                <button
                                  className="focus-ring inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-mint text-ink transition-colors hover:bg-volt disabled:opacity-60"
                                  type="button"
                                  disabled={savingNickname}
                                  onClick={() => void saveNickname()}
                                  aria-label="保存昵称"
                                >
                                  <Save className="size-4" aria-hidden="true" />
                                </button>
                                <button
                                  className="focus-ring inline-flex size-8 shrink-0 items-center justify-center rounded-full border border-white/12 text-white/60 transition-colors hover:bg-white/10"
                                  type="button"
                                  onClick={cancelEditNickname}
                                  aria-label="取消编辑"
                                >
                                  <X className="size-4" aria-hidden="true" />
                                </button>
                              </div>
                            ) : (
                              <div className="mt-1 flex items-center gap-2">
                                <span className="min-w-0 break-words text-white/82">
                                  {formatNickname(user?.nickname)}
                                </span>
                                <button
                                  className="focus-ring inline-flex size-10 shrink-0 items-center justify-center rounded-full text-white/40 transition-colors hover:text-white/70"
                                  type="button"
                                  onClick={startEditNickname}
                                  aria-label="编辑昵称"
                                >
                                  <Edit2 className="size-3.5" aria-hidden="true" />
                                </button>
                              </div>
                            )}
                          </div>
                          <div className="flex flex-wrap gap-2">
                            <StatusPill>{user?.role ?? "-"}</StatusPill>
                            <StatusPill>{user?.status ?? "-"}</StatusPill>
                          </div>
                        </div>
                      </>
                    ) : (
                      <p className="mt-3 text-sm text-white/65">个人资料暂不可用。</p>
                    )}
                  </Panel>
                  <Panel className="min-w-0 rounded-xl bg-[#181d1a]">
                    <h2 className="flex items-center gap-2 text-lg font-semibold">
                      <CheckCircle2 className="size-5 text-[#c6e1cf]" aria-hidden="true" />
                      权益到账
                    </h2>
                    {latestGrantEntry ? (
                      <div className="mt-4">
                        <p className="break-words text-sm text-white/70">
                          {formatLedgerRemark(latestGrantEntry.remark)}
                        </p>
                        <p className="mt-1 text-2xl font-semibold tabular-nums text-[#c6e1cf]">
                          +{formatCredits(latestGrantEntry.amount)}
                        </p>
                        <p className="mt-2 text-xs leading-5 text-white/60">
                          {new Date(latestGrantEntry.createdAt).toLocaleString("zh-CN")} · 到账后余额{" "}
                          {formatCredits(latestGrantEntry.balanceAfter)}
                        </p>
                      </div>
                    ) : (
                      <p className="mt-4 text-sm text-white/65">
                        {entries ? "暂无积分到账记录。" : "到账记录暂不可用。"}
                      </p>
                    )}
                    <button
                      className={workspaceButton + " mt-4"}
                      type="button"
                      onClick={() => {
                        setSection("credits");
                        setMessage("");
                      }}
                    >
                      查看积分流水
                    </button>
                  </Panel>
                  <Panel className="min-w-0 rounded-xl bg-[#181d1a] xl:col-span-2">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <h2 className="flex items-center gap-2 text-lg font-semibold">
                        <AlertTriangle className="size-5 text-volt" aria-hidden="true" />
                        异常订单
                      </h2>
                      <Link className={workspaceButton} href="/orders">
                        去订单页处理
                      </Link>
                    </div>
                    {exceptionalOrders?.length ? (
                      <ul className="mt-3 divide-y divide-white/10">
                        {exceptionalOrders.map((order) => (
                          <li key={order.id} className="py-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <p className="break-all text-sm font-semibold">{order.orderNo}</p>
                              <StatusPill>{order.status}</StatusPill>
                            </div>
                            <p className="mt-1 text-xs text-white/60">
                              {formatMoney(order.amountCents, order.currency)} ·{" "}
                              {formatPaymentProvider(order.paymentProvider)}
                            </p>
                            <p className="mt-1 text-sm leading-6 text-white/65">
                              {exceptionalOrderDescriptions[order.status]}
                            </p>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="mt-3 text-sm text-white/65">
                        {exceptionalOrders ? "近期没有异常订单。" : "订单信息暂不可用。"}
                      </p>
                    )}
                  </Panel>
                </div>
              ) : null}
              {section === "credits" ? (
                <Panel className="min-w-0 rounded-xl bg-[#181d1a]">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <h2 className="text-lg font-semibold">积分流水</h2>
                    <label className="flex items-center gap-2 text-sm text-white/65">
                      流水类型
                      <select
                        className={workspaceField}
                        value={ledgerType}
                        onChange={(event) => setLedgerType(event.target.value as typeof ledgerType)}
                      >
                        <option value="ALL">全部</option>
                        <option value="GRANT">发放</option>
                        <option value="SPEND">消耗</option>
                        <option value="REFUND">退回</option>
                        <option value="EXPIRE">过期</option>
                        <option value="ADJUST">调整</option>
                      </select>
                    </label>
                  </div>
                  {ledger?.length ? (
                    <ul className="mt-4 divide-y divide-white/10 border-t border-white/10">
                      {ledger.map((entry) => (
                        <li
                          key={entry.id}
                          className="grid min-w-0 gap-2 py-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start"
                        >
                          <div className="min-w-0">
                            <StatusPill>{entry.type}</StatusPill>
                            <p className="mt-2 break-words text-sm text-white/83">{formatLedgerRemark(entry.remark)}</p>
                            <p className="mt-1 text-xs leading-5 text-white/65">
                              {new Date(entry.createdAt).toLocaleString("zh-CN")}
                              {entry.expiresAt
                                ? " · 有效期至 " + new Date(entry.expiresAt).toLocaleDateString("zh-CN")
                                : ""}
                            </p>
                          </div>
                          <div className="sm:text-right">
                            <p
                              className={
                                "text-base font-semibold tabular-nums " +
                                (entry.amount >= 0 ? "text-[#c6e1cf]" : "text-ember")
                              }
                            >
                              {entry.amount > 0 ? "+" : ""}
                              {formatCredits(entry.amount)}
                            </p>
                            <p className="mt-1 text-xs text-white/65">变动后余额 {formatCredits(entry.balanceAfter)}</p>
                          </div>
                        </li>
                      ))}
                    </ul>
                  ) : ledger ? (
                    <div className="mt-4">
                      <EmptyState
                        title={ledgerType === "ALL" ? "暂无积分流水" : "没有匹配的积分流水"}
                        description="积分获取、生成扣减和退回都会形成流水记录。"
                        actionLabel={ledgerType === "ALL" ? (payments ? "查看积分套餐" : undefined) : "清空筛选"}
                        actionHref={ledgerType === "ALL" && payments ? "/pricing" : undefined}
                        onAction={ledgerType === "ALL" ? undefined : () => setLedgerType("ALL")}
                      />
                    </div>
                  ) : (
                    <p className="mt-3 text-sm text-white/65">积分流水暂不可用。</p>
                  )}
                </Panel>
              ) : null}
              {section === "security" ? (
                user ? (
                  <section aria-label="账户安全" className="grid gap-4">
                    <div className="flex items-center gap-2">
                      <ShieldCheck className="size-5 text-[#c6e1cf]" aria-hidden="true" />
                      <h2 className="text-lg font-semibold">账户安全</h2>
                    </div>
                    <div className="grid items-start gap-4 xl:grid-cols-2">
                      <Panel className="min-w-0 space-y-4 rounded-xl bg-[#181d1a]">
                        <h3 className="flex items-center gap-2 text-base font-semibold">
                          <KeyRound className="size-4 text-white/60" aria-hidden="true" />
                          修改密码
                        </h3>
                        <p className="text-sm leading-6 text-white/60">修改成功后，其他设备需要重新登录。</p>
                        {securityAction === "password" ? (
                          <form
                            autoComplete="off"
                            className="space-y-4"
                            onSubmit={(event) => {
                              event.preventDefault();
                              void submitChangePassword();
                            }}
                          >
                            <AccountInput
                              label="修改密码时的当前密码"
                              type="password"
                              value={currentPassword}
                              onValue={setCurrentPassword}
                            />
                            <PasswordInput
                              value={newPassword}
                              onChange={(event) => setNewPassword(event.target.value)}
                              autoComplete="new-password"
                              maxLength={128}
                              aria-label="新密码"
                              placeholder="新密码（至少 12 位，含字母和数字）"
                            />
                            <PasswordInput
                              value={confirmNewPassword}
                              onChange={(event) => setConfirmNewPassword(event.target.value)}
                              autoComplete="new-password"
                              maxLength={128}
                              aria-label="确认新密码"
                              placeholder="确认新密码"
                            />
                            <div className="flex flex-wrap gap-2">
                              <button
                                className={workspaceButton}
                                disabled={changingPassword || !currentPassword || !newPassword || !confirmNewPassword}
                                type="submit"
                              >
                                <KeyRound className="size-4" aria-hidden="true" />
                                {changingPassword ? "提交中..." : "更新密码"}
                              </button>
                              <button
                                className={workspaceButton}
                                disabled={securityBusy}
                                onClick={() => resetSecurity()}
                                type="button"
                              >
                                取消
                              </button>
                            </div>
                          </form>
                        ) : (
                          <button
                            className={workspaceButton}
                            disabled={securityBusy}
                            onClick={() => resetSecurity("password")}
                            type="button"
                          >
                            修改密码
                          </button>
                        )}
                      </Panel>
                      <Panel className="min-w-0 space-y-4 rounded-xl bg-[#181d1a]">
                        <h3 className="flex items-center gap-2 text-base font-semibold">
                          <Mail className="size-4 text-white/60" aria-hidden="true" />
                          修改邮箱
                        </h3>
                        <p className="text-sm leading-6 text-white/60">更换后，我们会向新邮箱发送验证邮件。</p>
                        {securityAction === "email" || securityAction === "confirmEmail" ? (
                          <form
                            key={securityAction}
                            autoComplete="off"
                            className="space-y-4"
                            onSubmit={(event) => {
                              event.preventDefault();
                              if (securityAction === "email") confirmNewEmail();
                              else void submitChangeEmail();
                            }}
                          >
                            {securityAction === "email" ? (
                              <AccountInput label="新邮箱地址" type="email" value={newEmail} onValue={setNewEmail} />
                            ) : (
                              <>
                                <p className="break-all text-sm text-white/80">
                                  新邮箱为 <strong>{newEmail}</strong>
                                </p>
                                <AccountInput
                                  label="更换邮箱时的当前密码"
                                  type="password"
                                  value={currentPassword}
                                  onValue={setCurrentPassword}
                                />
                              </>
                            )}
                            <div className="flex flex-wrap gap-2">
                              <button
                                className={workspaceButton}
                                disabled={
                                  securityBusy ||
                                  !newEmail.trim() ||
                                  (securityAction === "confirmEmail" && !currentPassword)
                                }
                                type="submit"
                              >
                                {securityAction === "email" ? "下一步" : changingEmail ? "提交中..." : "更新邮箱"}
                              </button>
                              <button
                                className={workspaceButton}
                                disabled={securityBusy}
                                onClick={() => resetSecurity()}
                                type="button"
                              >
                                取消
                              </button>
                            </div>
                          </form>
                        ) : (
                          <button
                            className={workspaceButton}
                            disabled={securityBusy}
                            onClick={() => resetSecurity("email")}
                            type="button"
                          >
                            修改邮箱
                          </button>
                        )}
                      </Panel>
                    </div>
                    <Panel className="rounded-xl border-ember/25 bg-ember/[0.04]">
                      <div className="flex items-center gap-2">
                        <Trash2 className="size-5 text-ember" aria-hidden="true" />
                        <h2 className="text-lg font-semibold">注销账户</h2>
                      </div>
                      <p className="mt-3 text-sm leading-6 text-white/60">
                        注销将停用账户和登录权限。积分、订单和历史记录会归档，此操作不可自助撤销。
                      </p>
                      {securityAction === "delete" ? (
                        <div className="mt-4 space-y-3 rounded-2xl border border-ember/30 bg-ember/8 p-4">
                          <p className="text-sm text-ember">请输入当前密码以确认注销。</p>
                          <AccountInput
                            label="确认注销的当前密码"
                            type="password"
                            value={currentPassword}
                            onValue={setCurrentPassword}
                          />
                          <div className="flex gap-2">
                            <button
                              className="focus-ring inline-flex items-center gap-2 rounded-full bg-ember px-4 py-2 text-sm font-semibold text-ink transition-colors hover:bg-ember/80 disabled:opacity-60"
                              disabled={deletingAccount || !currentPassword}
                              onClick={() => void submitDeleteAccount()}
                              type="button"
                            >
                              <Trash2 className="size-4" aria-hidden="true" />
                              {deletingAccount ? "注销中..." : "确认注销"}
                            </button>
                            <button
                              className="focus-ring rounded-full border border-white/12 px-4 py-2 text-sm text-white/60 transition-colors hover:bg-white/10 hover:text-white disabled:opacity-60"
                              disabled={deletingAccount}
                              onClick={() => resetSecurity()}
                              type="button"
                            >
                              取消
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          className="focus-ring mt-4 inline-flex items-center gap-2 rounded-full border border-ember/40 px-4 py-2 text-sm font-semibold text-ember transition-colors hover:bg-ember/10"
                          disabled={securityBusy}
                          onClick={() => resetSecurity("delete")}
                          type="button"
                        >
                          <Trash2 className="size-4" aria-hidden="true" />
                          注销账户
                        </button>
                      )}
                    </Panel>
                  </section>
                ) : (
                  <Panel>
                    <p className="text-sm text-white/65">个人资料暂不可用，请先重新加载账户。</p>
                  </Panel>
                )
              ) : null}
              {section === "sessions" ? (
                <Panel className="space-y-4 rounded-xl bg-[#181d1a]">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <h2 className="flex items-center gap-2 text-lg font-semibold">
                      <MonitorSmartphone className="size-4 text-white/60" aria-hidden="true" />
                      登录设备
                    </h2>
                    <button
                      className={workspaceButton}
                      disabled={loggingOutOthers || !sessions?.some((session) => !session.current)}
                      onClick={() => void submitLogoutOthers()}
                      type="button"
                    >
                      {loggingOutOthers ? "处理中..." : "登出其他设备"}
                    </button>
                  </div>
                  {sessionsError ? (
                    <InlineNotice tone="danger">
                      {sessionsError}{" "}
                      <button
                        className="focus-ring underline underline-offset-4"
                        type="button"
                        onClick={() => void loadSessions()}
                      >
                        重新加载设备
                      </button>
                    </InlineNotice>
                  ) : null}
                  {sessionsLoading && !sessions ? (
                    <p className="text-sm text-white/65" role="status">
                      正在加载登录设备...
                    </p>
                  ) : sessions?.length ? (
                    <ul className="space-y-2">
                      {sessions.map((session) => (
                        <li
                          key={session.id}
                          className="flex items-center justify-between gap-3 rounded-2xl border border-white/10 bg-black/20 px-4 py-3 text-xs"
                        >
                          <div className="min-w-0">
                            <p className="text-white/72">
                              登录于 {new Date(session.createdAt).toLocaleString("zh-CN")}
                            </p>
                            <p className="mt-0.5 text-white/42">
                              有效期至 {new Date(session.expiresAt).toLocaleString("zh-CN")}
                            </p>
                          </div>
                          {session.current ? (
                            <span className="shrink-0 rounded-full border border-mint/30 bg-mint/10 px-2.5 py-1 text-mint">
                              当前设备
                            </span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : sessions ? (
                    <p className="text-sm text-white/65">暂无登录设备记录。</p>
                  ) : null}
                </Panel>
              ) : null}
            </div>
          </div>
        </>
      )}
    </WorkspacePage>
  );
}

// 安全设置不复用登录表单。只在用户主动聚焦后允许输入，不展示已保存的密码。
function AccountInput({
  label,
  type,
  value,
  onValue
}: {
  label: string;
  type: "email" | "password";
  value: string;
  onValue: (value: string) => void;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <label className="block text-sm text-white/70">
      {label}
      <input
        className={workspaceField + " mt-2 w-full"}
        type={type}
        autoComplete="off"
        spellCheck={false}
        autoCapitalize="none"
        maxLength={type === "email" ? 254 : 128}
        readOnly={!focused}
        required
        value={value}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={(event) => {
          const field = event.currentTarget;
          if (field.readOnly || (CSS.supports("selector(:autofill)") && field.matches(":autofill"))) {
            field.value = value;
            return;
          }
          onValue(field.value);
        }}
      />
    </label>
  );
}

function isEmailLike(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

// 与后端 newPasswordSchema 对齐的前端预校验，减少无谓请求。
function validateNewPassword(currentPassword: string, newPassword: string, confirmNewPassword: string): string | null {
  if (!currentPassword) {
    return "请输入当前密码。";
  }
  if (!newPassword) {
    return "请输入新密码。";
  }
  if (newPassword.length < 12) {
    return "新密码至少需要 12 位。";
  }
  if (newPassword.length > 128) {
    return "新密码长度不能超过 128 位。";
  }
  if (newPassword.trim() !== newPassword) {
    return "新密码开头和结尾不能包含空格。";
  }
  if ([...newPassword].some((character) => character.charCodeAt(0) <= 31 || character.charCodeAt(0) === 127)) {
    return "新密码包含不支持的字符。";
  }
  if (!/[A-Za-z]/.test(newPassword) || !/\d/.test(newPassword)) {
    return "新密码需要同时包含字母和数字。";
  }
  if (newPassword === currentPassword) {
    return "新密码不能与当前密码相同。";
  }
  if (newPassword !== confirmNewPassword) {
    return "两次输入的新密码不一致。";
  }
  return null;
}
