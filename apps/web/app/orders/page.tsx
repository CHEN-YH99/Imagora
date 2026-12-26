"use client";

import { usePaymentsEnabled } from "../../components/PaymentAvailability";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpRight, Plus, RefreshCw, Search, X } from "lucide-react";
import { EmptyState, InlineNotice, Panel, StatusPill } from "../../components/AppFrame";
import { WorkspacePage, workspaceButton, workspaceField, workspacePrimaryButton } from "../../components/WorkspacePage";
import {
  apiFetch,
  formatMoney,
  formatPaymentProvider,
  formatPlanName,
  formatStatusLabel,
  type Order,
  type Plan
} from "../../lib/api";

const ORDER_SYNC_INTERVAL_MS = 5000;
const title = "订单记录";
const description = "查看订单状态、金额、支付渠道和创建时间。";
const statuses = ["ALL", "PENDING", "PAID", "CLOSED", "CANCELED", "REFUNDED"] as const;
const statusDescriptions: Record<Order["status"], string> = {
  PENDING: "订单待支付，付款确认后积分会自动到账。",
  PAID: "支付已确认，可在账户中心查看积分到账记录。",
  CLOSED: "订单已关闭，请前往套餐页重新下单。",
  CANCELED: "订单已取消，请前往套餐页重新下单。",
  REFUNDED: "订单退款成功，可在账户中心核对积分变动。"
};

type Notice = { tone: "success" | "danger" | "info"; text: string };

export default function OrdersPage() {
  return (
    <Suspense
      fallback={
        <WorkspacePage title={title} description={description}>
          <OrdersLoading />
        </WorkspacePage>
      }
    >
      <OrdersView />
    </Suspense>
  );
}

function OrdersLoading() {
  return (
    <Panel>
      <p className="text-sm text-white/65" role="status">
        订单加载中...
      </p>
    </Panel>
  );
}

function OrdersView() {
  const payments = usePaymentsEnabled();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [refreshing, setRefreshing] = useState(true);
  const [message, setMessage] = useState<Notice | null>(null);
  const [returnNotice, setReturnNotice] = useState<Notice | null>(null);
  const [status, setStatus] = useState<(typeof statuses)[number]>("ALL");
  const [query, setQuery] = useState("");
  const [payingOrderId, setPayingOrderId] = useState<string | null>(null);
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const listRequest = useRef<AbortController | null>(null);
  const paymentInProgress = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);

  const loadOrders = useCallback(async ({ background = false }: { background?: boolean } = {}) => {
    if (background && (listRequest.current || paymentInProgress.current)) return;
    listRequest.current?.abort();
    const controller = new AbortController();
    listRequest.current = controller;
    if (!background) {
      setRefreshing(true);
      setLoadError("");
    }
    try {
      const result = await apiFetch<{ orders: Order[] }>("/api/orders", { signal: controller.signal });
      if (!controller.signal.aborted) {
        setOrders(result.orders);
        setLoadError("");
      }
    } catch (error) {
      if (!controller.signal.aborted && !background) {
        setLoadError(error instanceof Error ? error.message : "订单加载失败，请稍后重试。");
      }
    } finally {
      if (listRequest.current === controller) {
        listRequest.current = null;
        if (!background) setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadOrders();
    function syncVisibleOrders() {
      if (document.visibilityState === "visible") void loadOrders({ background: true });
    }
    const intervalId = window.setInterval(syncVisibleOrders, ORDER_SYNC_INTERVAL_MS);
    window.addEventListener("focus", syncVisibleOrders);
    document.addEventListener("visibilitychange", syncVisibleOrders);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener("focus", syncVisibleOrders);
      document.removeEventListener("visibilitychange", syncVisibleOrders);
      listRequest.current?.abort();
      listRequest.current = null;
    };
  }, [loadOrders]);

  const paid = searchParams.get("paid");
  const canceled = searchParams.get("canceled");
  useEffect(() => {
    if (!payments || (paid !== "1" && canceled !== "1")) return;
    setReturnNotice(
      paid === "1"
        ? { tone: "info", text: "支付完成回跳成功。我们正在等待支付平台回调，积分到账后会在订单列表显示已支付。" }
        : { tone: "danger", text: "你在支付页面取消了支付，可从待支付订单重新发起付款。" }
    );
    const url = new URL(window.location.href);
    url.searchParams.delete("paid");
    url.searchParams.delete("canceled");
    router.replace(url.pathname + url.search, { scroll: false });
  }, [paid, canceled, router, payments]);

  async function continuePay(order: Order) {
    if (!payments || paymentInProgress.current) return;
    paymentInProgress.current = true;
    setPayingOrderId(order.id);
    setMessage(null);
    try {
      const result = await apiFetch<{ order: Order; balanceAfter?: number; checkoutUrl?: string | null }>(
        "/api/orders/" + order.id + "/pay",
        { method: "POST", body: {} }
      );
      if (result.checkoutUrl) {
        window.location.href = result.checkoutUrl;
        return;
      }
      setOrders((current) => current?.map((item) => (item.id === order.id ? result.order : item)) ?? null);
      if (result.order.status === "PAID") setReturnNotice(null);
      setMessage({
        tone: "success",
        text: typeof result.balanceAfter === "number" ? "订单已支付成功，当前余额已同步到账。" : "订单状态已同步。"
      });
      await loadOrders();
    } catch (error) {
      setMessage({ tone: "danger", text: error instanceof Error ? error.message : "订单支付失败，请稍后重试。" });
    } finally {
      paymentInProgress.current = false;
      setPayingOrderId(null);
    }
  }

  const keyword = query.trim().toLowerCase();
  const matches =
    orders?.filter(
      (order) => (status === "ALL" || order.status === status) && order.orderNo.toLowerCase().includes(keyword)
    ) ?? [];
  const counts = { PENDING: 0, PAID: 0, CLOSED: 0, CANCELED: 0, REFUNDED: 0 };
  orders?.forEach((order) => {
    counts[order.status] += 1;
  });
  const detailOrder = selectedOrder && (orders?.find((order) => order.id === selectedOrder.id) ?? selectedOrder);

  return (
    <WorkspacePage
      title={title}
      description={description}
      actions={
        <>
          <button
            className={workspaceButton}
            disabled={refreshing || Boolean(payingOrderId)}
            type="button"
            onClick={() => void loadOrders()}
          >
            <RefreshCw className="size-4" aria-hidden="true" />
            {refreshing ? "刷新中..." : "刷新订单"}
          </button>
          {payments && (
            <Link className={workspacePrimaryButton} href="/pricing">
              <Plus className="size-4" aria-hidden="true" />
              购买积分
            </Link>
          )}
        </>
      }
    >
      <div className="mb-4 space-y-3 empty:hidden">
        {returnNotice ? <InlineNotice tone={returnNotice.tone}>{returnNotice.text}</InlineNotice> : null}
        {message ? <InlineNotice tone={message.tone}>{message.text}</InlineNotice> : null}
        {loadError ? (
          <InlineNotice tone="danger">
            {loadError}{" "}
            <button className="focus-ring underline underline-offset-4" onClick={() => void loadOrders()} type="button">
              重新加载订单
            </button>
          </InlineNotice>
        ) : null}
      </div>
      {orders === null ? (
        refreshing ? (
          <OrdersLoading />
        ) : null
      ) : (
        <section aria-label="订单列表" className="overflow-hidden rounded-xl border border-white/10 bg-[#171c19]">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 p-3 sm:p-4">
            <div aria-label="订单状态" className="flex flex-wrap gap-1" role="group">
              {statuses.map((value) => (
                <button
                  key={value}
                  aria-pressed={status === value}
                  className="focus-ring min-h-10 rounded-md px-2.5 text-sm text-white/70 hover:bg-white/8 aria-pressed:bg-[#b7d8c3]/15 aria-pressed:text-[#d1e8d9]"
                  type="button"
                  onClick={() => setStatus(value)}
                >
                  {value === "ALL" ? "全部" : formatStatusLabel(value)}{" "}
                  <span className="text-xs tabular-nums">{value === "ALL" ? orders.length : counts[value]}</span>
                </button>
              ))}
            </div>
            <label className="relative flex w-full items-center sm:w-auto">
              <Search className="pointer-events-none absolute left-3 size-4 text-white/54" aria-hidden="true" />
              <span className="sr-only">搜索订单号</span>
              <input
                className={workspaceField + " w-full pl-9 sm:w-52"}
                type="search"
                value={query}
                placeholder="搜索订单号"
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
          </div>
          {matches.length ? (
            <ul className="divide-y divide-white/10">
              {matches.map((order) => (
                <li
                  key={order.id}
                  className="grid min-w-0 gap-3 px-4 py-4 md:grid-cols-[minmax(0,1fr)_6rem_7rem_11rem] md:items-center"
                >
                  <div className="min-w-0">
                    <p className="break-all text-sm font-semibold tabular-nums">{order.orderNo}</p>
                    <p className="mt-1 text-xs leading-5 text-white/60">
                      {formatPaymentProvider(order.paymentProvider)} ·{" "}
                      <time dateTime={order.createdAt}>{formatDate(order.createdAt)}</time>
                    </p>
                  </div>
                  <div>
                    <StatusPill>{order.status}</StatusPill>
                  </div>
                  <p className="text-sm font-semibold tabular-nums">{formatMoney(order.amountCents, order.currency)}</p>
                  <div className="flex flex-wrap gap-2 md:justify-end">
                    <button
                      className={workspaceButton}
                      type="button"
                      aria-label={"查看订单 " + order.orderNo + " 详情"}
                      onClick={() => {
                        setSelectedOrder(order);
                        dialog.current?.showModal();
                      }}
                    >
                      详情
                    </button>
                    <OrderAction order={order} payingOrderId={payingOrderId} onPay={continuePay} />
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <div className="p-4">
              {orders.length ? (
                <EmptyState
                  title="没有符合条件的订单"
                  description="可更换状态或搜索其他订单号。"
                  actionLabel="清空筛选"
                  onAction={() => {
                    setStatus("ALL");
                    setQuery("");
                  }}
                />
              ) : (
                <EmptyState
                  title="暂无订单记录"
                  description="这里会显示历史订单的状态、金额、支付渠道和创建时间。"
                  actionLabel={payments ? "查看积分套餐" : undefined}
                  actionHref={payments ? "/pricing" : undefined}
                />
              )}
            </div>
          )}
        </section>
      )}

      <dialog
        ref={dialog}
        aria-labelledby="order-detail-title"
        onClose={() => setSelectedOrder(null)}
        className="fixed inset-y-0 left-auto right-0 m-0 h-full max-h-none w-full max-w-md overflow-y-auto border-l border-white/12 bg-[#171c19] p-5 text-white backdrop:bg-black/65 sm:p-6"
      >
        <div className="mb-5 flex items-center justify-between gap-3 border-b border-white/10 pb-4">
          <h2 id="order-detail-title" className="text-xl font-semibold">
            订单详情
          </h2>
          <button
            className={workspaceButton}
            type="button"
            aria-label="关闭订单详情"
            autoFocus
            onClick={() => dialog.current?.close()}
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
        {detailOrder ? (
          <OrderDetails
            key={detailOrder.id}
            order={detailOrder}
            payingOrderId={payingOrderId}
            onPay={continuePay}
            notice={message}
          />
        ) : null}
      </dialog>
    </WorkspacePage>
  );
}

function OrderDetails({
  order,
  payingOrderId,
  onPay,
  notice
}: {
  order: Order;
  payingOrderId: string | null;
  onPay(order: Order): Promise<void>;
  notice: Notice | null;
}) {
  const [plan, setPlan] = useState<Plan | null>(null);
  const [phase, setPhase] = useState<"loading" | "failed" | "ready">("loading");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setPhase("loading");
    apiFetch<{ plan?: Plan }>("/api/orders/" + order.id, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        setPlan(result.plan ?? null);
        setPhase("ready");
      })
      .catch(() => {
        if (!controller.signal.aborted) setPhase("failed");
      });
    return () => controller.abort();
  }, [order.id, attempt]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 break-all text-lg font-semibold tabular-nums">{order.orderNo}</p>
        <StatusPill>{order.status}</StatusPill>
      </div>
      <p className="text-sm leading-6 text-white/68">{statusDescriptions[order.status]}</p>
      <dl className="divide-y divide-white/10 rounded-xl border border-white/10 px-4 text-sm">
        {[
          ["订单金额", formatMoney(order.amountCents, order.currency)],
          ["支付渠道", formatPaymentProvider(order.paymentProvider)],
          ["创建时间", formatDate(order.createdAt)],
          ["支付时间", order.paidAt ? formatDate(order.paidAt) : "—"],
          ["积分套餐", phase === "loading" ? "读取中..." : plan ? formatPlanName(plan.name) : "—"]
        ].map(([label, value]) => (
          <div key={label} className="flex flex-wrap justify-between gap-x-4 gap-y-1 py-3">
            <dt className="text-white/60">{label}</dt>
            <dd className="break-words font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {phase === "failed" ? (
        <InlineNotice tone="danger">
          套餐信息暂不可用。{" "}
          <button
            className="focus-ring underline underline-offset-4"
            type="button"
            onClick={() => setAttempt((current) => current + 1)}
          >
            重试
          </button>
        </InlineNotice>
      ) : null}
      {notice ? <InlineNotice tone={notice.tone}>{notice.text}</InlineNotice> : null}
      <div className="flex flex-wrap gap-2">
        <OrderAction order={order} payingOrderId={payingOrderId} onPay={onPay} />
        {order.status === "PAID" || order.status === "REFUNDED" ? (
          <Link className={workspaceButton} href="/account">
            查看积分明细
            <ArrowUpRight className="size-4" aria-hidden="true" />
          </Link>
        ) : null}
      </div>
    </div>
  );
}

function OrderAction({
  order,
  payingOrderId,
  onPay
}: {
  order: Order;
  payingOrderId: string | null;
  onPay(order: Order): Promise<void>;
}) {
  if (!usePaymentsEnabled()) return null;
  if (order.status === "PENDING") {
    return (
      <button
        className={workspacePrimaryButton}
        disabled={Boolean(payingOrderId)}
        type="button"
        onClick={() => void onPay(order)}
      >
        {payingOrderId === order.id ? "支付中..." : "继续支付"}
      </button>
    );
  }
  return order.status !== "PAID" ? (
    <Link className={workspaceButton} href="/pricing">
      重新购买
    </Link>
  ) : null;
}

function formatDate(value: string) {
  return new Date(value).toLocaleString("zh-CN");
}
