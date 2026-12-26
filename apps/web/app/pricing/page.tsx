"use client";

import { usePaymentsEnabled } from "../../components/PaymentAvailability";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpRight, Clock3, Coins, ReceiptText, Wallet } from "lucide-react";
import { EmptyState, InlineNotice, Panel } from "../../components/AppFrame";
import { WorkspacePage, workspaceButton, workspacePrimaryButton } from "../../components/WorkspacePage";
import {
  apiFetch,
  formatCredits,
  formatMoney,
  formatPaymentProvider,
  formatPlanDescription,
  formatPlanName,
  formatStatusLabel,
  getCurrentUser,
  type CreditAccount,
  type Plan
} from "../../lib/api";

const paymentProvider = process.env.NEXT_PUBLIC_PAYMENT_PROVIDER ?? "mock";
const title = "积分套餐";
const description = "对比价格、积分额度和有效期，按需购买一次性积分包。";

type Balance = number | "loading" | "guest" | "unavailable";

export default function PricingPage() {
  const payments = usePaymentsEnabled();
  if (payments !== true) {
    return (
      <WorkspacePage title={title} description={payments === null ? "正在读取服务状态…" : "当前暂未开放充值。"}>
        <Link className={workspaceButton} href="/account">
          返回账户中心
        </Link>
      </WorkspacePage>
    );
  }
  return (
    <Suspense
      fallback={
        <WorkspacePage title={title} description={description}>
          <PricingLoading />
        </WorkspacePage>
      }
    >
      <PricingView />
    </Suspense>
  );
}

function PricingLoading() {
  return (
    <Panel>
      <p className="text-sm text-white/65" role="status">
        套餐加载中...
      </p>
    </Panel>
  );
}

function PricingView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [plans, setPlans] = useState<Plan[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [balance, setBalance] = useState<Balance>("loading");
  const [notice, setNotice] = useState<{ tone: "danger" | "success"; text: string } | null>(null);
  const [returnNotice, setReturnNotice] = useState("");
  const [buyingPlanId, setBuyingPlanId] = useState<string | null>(null);
  const purchaseInProgress = useRef(false);
  const balanceRequest = useRef(0);

  const loadPlans = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setLoadError("");
    try {
      const result = await apiFetch<{ plans: Plan[] }>("/api/plans", { signal });
      if (!signal?.aborted) setPlans(result.plans);
    } catch (error) {
      if (!signal?.aborted) setLoadError(error instanceof Error ? error.message : "套餐加载失败，请稍后重试。");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadPlans(controller.signal);
    const sequence = ++balanceRequest.current;
    void (async () => {
      try {
        const user = await getCurrentUser();
        const value = user
          ? (await apiFetch<{ account: CreditAccount }>("/api/users/me/credits", { signal: controller.signal })).account
              .balance
          : "guest";
        if (!controller.signal.aborted && balanceRequest.current === sequence) setBalance(value);
      } catch {
        if (!controller.signal.aborted && balanceRequest.current === sequence) setBalance("unavailable");
      }
    })();
    return () => controller.abort();
  }, [loadPlans]);

  const canceled = searchParams.get("canceled");
  useEffect(() => {
    if (canceled !== "1") return;
    setReturnNotice("你在支付页面取消了支付，可以在订单页继续完成付款。");
    const url = new URL(window.location.href);
    url.searchParams.delete("canceled");
    router.replace(url.pathname + url.search, { scroll: false });
  }, [canceled, router]);

  async function buy(planId: string) {
    if (purchaseInProgress.current) return;
    purchaseInProgress.current = true;
    setBuyingPlanId(planId);
    setNotice(null);
    setReturnNotice("");
    try {
      const order = await apiFetch<{ order: { id: string }; checkoutUrl: string | null }>("/api/orders", {
        method: "POST",
        body: { planId, paymentProvider, clientRequestId: crypto.randomUUID() }
      });
      if (order.checkoutUrl) {
        window.location.href = order.checkoutUrl;
        return;
      }
      const paid = await apiFetch<{ order: { status: string }; balanceAfter: number }>(
        "/api/orders/" + order.order.id + "/pay",
        { method: "POST", body: {} }
      );
      balanceRequest.current += 1;
      setBalance(paid.balanceAfter);
      setNotice({
        tone: "success",
        text:
          "订单" + formatStatusLabel(paid.order.status) + "，支付后余额为 " + formatCredits(paid.balanceAfter) + "。"
      });
    } catch (error) {
      setNotice({ tone: "danger", text: error instanceof Error ? error.message : "支付失败，请稍后重试。" });
    } finally {
      purchaseInProgress.current = false;
      setBuyingPlanId(null);
    }
  }

  return (
    <WorkspacePage
      title={title}
      description={description}
      actions={
        <Link className={workspaceButton} href="/orders">
          <ReceiptText className="size-4" aria-hidden="true" />
          订单记录
        </Link>
      }
    >
      <Panel className="mb-5 flex flex-wrap items-center justify-between gap-4 border-[#304439] bg-[#18211c]">
        <div className="flex items-center gap-3">
          <span className="grid size-11 shrink-0 place-items-center rounded-lg bg-[#b7d8c3]/[0.12] text-[#c6e1cf]">
            <Wallet className="size-5" aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-sm text-white/70">可用积分</h2>
            <p className="mt-0.5 text-lg font-semibold tabular-nums" aria-live="polite">
              {typeof balance === "number"
                ? formatCredits(balance)
                : {
                    loading: "读取中...",
                    guest: "登录后查看",
                    unavailable: "暂时无法读取"
                  }[balance]}
            </p>
          </div>
        </div>
        <Link className={workspaceButton} href={balance === "guest" ? "/login?next=%2Fpricing" : "/account"}>
          {balance === "guest" ? "登录后查看余额" : "查看积分明细"}
          <ArrowUpRight className="size-4" aria-hidden="true" />
        </Link>
      </Panel>

      {returnNotice ? (
        <div className="mb-5">
          <InlineNotice tone="info">
            {returnNotice}{" "}
            <Link className="focus-ring underline underline-offset-4" href="/orders">
              查看订单
            </Link>
          </InlineNotice>
        </div>
      ) : null}
      {notice ? (
        <div className="mb-5">
          <InlineNotice tone={notice.tone}>
            {notice.text}{" "}
            <Link className="focus-ring underline underline-offset-4" href="/orders">
              查看订单
            </Link>
          </InlineNotice>
        </div>
      ) : null}

      {loading ? (
        <PricingLoading />
      ) : loadError ? (
        <div className="space-y-3">
          <InlineNotice tone="danger">{loadError}</InlineNotice>
          <button className={workspaceButton} type="button" onClick={() => void loadPlans()}>
            重新加载套餐
          </button>
        </div>
      ) : !plans.length ? (
        <EmptyState
          title="暂无可购买套餐"
          description="当前没有启用的积分套餐。"
          actionLabel="重新加载套餐"
          onAction={() => void loadPlans()}
        />
      ) : (
        <section aria-labelledby="available-plans-title">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h2 id="available-plans-title" className="text-lg font-semibold">
              可购买套餐
            </h2>
            <span className="text-sm text-white/60">支付方式：{formatPaymentProvider(paymentProvider)}</span>
          </div>
          <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {plans.map((plan) => (
              <li
                key={plan.id}
                className="flex min-w-0 flex-col rounded-xl border border-white/12 bg-[#181d1a] p-5 sm:p-6"
              >
                <h3 className="break-words text-xl font-semibold">{formatPlanName(plan.name)}</h3>
                <p className="mt-1 flex-1 break-words text-sm leading-6 text-white/65">
                  {formatPlanDescription(plan.description)}
                </p>
                <p className="mt-6 break-words text-[clamp(1.65rem,4vw,2.5rem)] font-semibold leading-tight tabular-nums">
                  {formatMoney(plan.priceCents, plan.currency)}
                </p>
                <dl className="my-5 space-y-2 border-y border-white/10 py-4 text-sm">
                  <div className="flex flex-wrap justify-between gap-x-3 gap-y-1">
                    <dt className="flex items-center gap-2 text-white/65">
                      <Coins className="size-4" aria-hidden="true" />
                      到账积分
                    </dt>
                    <dd className="font-semibold text-[#c8e2d1] tabular-nums">{formatCredits(plan.credits)}</dd>
                  </div>
                  <div className="flex flex-wrap justify-between gap-x-3 gap-y-1">
                    <dt className="flex items-center gap-2 text-white/65">
                      <Clock3 className="size-4" aria-hidden="true" />
                      有效期
                    </dt>
                    <dd>{plan.validDays ? plan.validDays + " 天" : "长期有效"}</dd>
                  </div>
                </dl>
                {balance === "guest" ? (
                  <Link className={workspacePrimaryButton} href="/login?next=%2Fpricing">
                    登录后购买
                  </Link>
                ) : (
                  <button
                    className={workspacePrimaryButton}
                    disabled={Boolean(buyingPlanId)}
                    type="button"
                    onClick={() => void buy(plan.id)}
                  >
                    {buyingPlanId === plan.id ? "处理中..." : "购买积分"}
                  </button>
                )}
              </li>
            ))}
          </ul>
          <p className="mt-4 text-sm leading-6 text-white/60">
            支付确认后积分到账。因系统原因失败的生成任务会自动退回相应积分。
          </p>
        </section>
      )}
    </WorkspacePage>
  );
}
