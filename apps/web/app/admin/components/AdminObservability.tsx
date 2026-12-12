import { AlertTriangle } from "lucide-react";
import { EmptyState, Panel, StatusPill } from "../../../components/AppFrame";
import {
  formatMetricLabel,
  formatMoney,
  formatOperationalAlertMessage,
  formatOperationalRunbook,
  formatStatusLabel,
  type AdminMetrics,
  type AdminOperationalMetrics
} from "../../../lib/api";
import { formatMilliseconds } from "../admin-utils";
import { Metric } from "./AdminPrimitives";
import { workspaceButton } from "../../../components/WorkspacePage";
import type { AdminSection } from "./AdminNavigation";

type AdminObservabilityProps = {
  metrics: AdminMetrics | null;
  operationalMetrics: AdminOperationalMetrics | null;
  onRefresh(): void;
  onNavigate(section: AdminSection): void;
};

function percentage(value: number | null | undefined): string {
  return value === null || value === undefined ? "-" : `${Math.round(value * 100)}%`;
}

export function AdminObservability({ metrics, operationalMetrics, onRefresh, onNavigate }: AdminObservabilityProps) {
  return (
    <>
      <h2 className="sr-only">运营概览</h2>
      <div className="admin-metrics">
        {[
          ["用户数", metrics?.users ?? "—"],
          ["已支付订单", metrics?.paidOrders ?? "—"],
          ["收入", metrics ? formatMoney(metrics.paidRevenueCents, "CNY") : "—"],
          ["生成成功率", percentage(operationalMetrics?.domain.generationSuccessRate)],
          ["生成失败率", percentage(operationalMetrics?.domain.generationFailureRate)]
        ].map(([label, value]) => (
          <div className="admin-metric" key={label}>
            <p>{label}</p>
            <strong>{value}</strong>
          </div>
        ))}
      </div>
      <div className="admin-quick-actions" aria-label="常用操作">
        <button className={workspaceButton} onClick={() => onNavigate("moderation")} type="button">
          待复核事件 · {metrics?.reviewRequiredSafetyEvents ?? "—"}
        </button>
        <button className={workspaceButton} onClick={() => onNavigate("orders")} type="button">
          查询订单
        </button>
        <button className={workspaceButton} onClick={() => onNavigate("generation")} type="button">
          查看生成任务
        </button>
      </div>
      {!operationalMetrics ? (
        <Panel className="mt-5">
          <EmptyState
            title="运行指标暂不可用"
            description="暂时无法判断告警与服务状态，请重新加载。"
            actionLabel="刷新指标"
            onAction={onRefresh}
          />
        </Panel>
      ) : (
        <>
          <Panel className="mt-5">
            <h2 className="mb-4 flex items-center gap-2 text-xl font-semibold">
              <AlertTriangle className="size-5 text-volt" aria-hidden="true" />
              运营告警
            </h2>
            {operationalMetrics?.alerts.length ? (
              <div className="grid gap-3 lg:grid-cols-2">
                {operationalMetrics.alerts.map((alert) => (
                  <article key={alert.id} className="rounded-2xl border border-white/10 bg-black/20 p-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <p className="font-medium">{formatOperationalAlertMessage(alert.message)}</p>
                        <p className="mt-1 text-sm text-white/50">
                          {formatMetricLabel(alert.metric)}：{alert.value} / {alert.threshold}
                        </p>
                      </div>
                      <StatusPill>{alert.severity}</StatusPill>
                    </div>
                    <p className="mt-3 text-sm text-white/60">{formatOperationalRunbook(alert.runbook)}</p>
                  </article>
                ))}
              </div>
            ) : (
              <EmptyState
                title="暂无运营告警"
                description="当前服务指标没有触发阈值告警，继续关注失败率、积压和支付异常即可。"
                actionLabel="刷新指标"
                onAction={onRefresh}
              />
            )}
          </Panel>

          <div className="mt-5 grid gap-5 xl:grid-cols-2">
            <Panel>
              <h2 className="mb-4 flex items-center gap-2 text-xl font-semibold">
                <AlertTriangle className="size-5 text-volt" aria-hidden="true" />
                最近异常
              </h2>
              {operationalMetrics?.recentIncidents.length ? (
                <div className="space-y-3">
                  {operationalMetrics.recentIncidents.map((incident) => (
                    <article key={incident.id} className="rounded-2xl border border-white/10 bg-black/20 p-4">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                          <p className="font-medium">{incident.message}</p>
                          <p className="mt-1 text-sm text-white/50">
                            {formatMetricLabel(incident.area)} · {incident.errorCode ?? "UNKNOWN"} ·{" "}
                            {new Date(incident.createdAt).toLocaleString("zh-CN")}
                          </p>
                        </div>
                        <StatusPill>{incident.severity}</StatusPill>
                      </div>
                      <div className="mt-3 grid gap-2 text-xs text-white/50 sm:grid-cols-2">
                        <p>处理状态：{formatStatusLabel(incident.status)}</p>
                        <p className="break-all">requestId：{incident.requestId ?? "-"}</p>
                        <p className="break-all">taskId：{incident.taskId ?? "-"}</p>
                        <p className="break-all">orderId：{incident.orderId ?? "-"}</p>
                      </div>
                    </article>
                  ))}
                </div>
              ) : (
                <EmptyState
                  title="暂无最近异常"
                  description="生成、支付和接口错误会在这里保留最近记录，便于按 requestId、taskId 或 orderId 追踪。"
                  actionLabel="刷新异常"
                  onAction={onRefresh}
                />
              )}
            </Panel>

            <Panel>
              <h2 className="mb-4 flex items-center gap-2 text-xl font-semibold">
                <AlertTriangle className="size-5 text-mint" aria-hidden="true" />
                告警通知
              </h2>
              {operationalMetrics?.alertNotifications.length ? (
                <div className="space-y-3">
                  {operationalMetrics.alertNotifications.map((notification) => (
                    <article key={notification.id} className="rounded-2xl border border-white/10 bg-black/20 p-4">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                          <p className="font-medium">{formatOperationalAlertMessage(notification.message)}</p>
                          <p className="mt-1 text-sm text-white/50">
                            本地通道 · {notification.alertId} · {new Date(notification.sentAt).toLocaleString("zh-CN")}
                          </p>
                        </div>
                        <StatusPill>{notification.status}</StatusPill>
                      </div>
                      <p className="mt-3 break-all text-xs text-white/42">dedupeKey：{notification.dedupeKey}</p>
                    </article>
                  ))}
                </div>
              ) : (
                <EmptyState
                  title="暂无告警通知"
                  description="当运营告警触发时，本地通知通道会记录发送状态和去重键。"
                  actionLabel="刷新通知"
                  onAction={onRefresh}
                />
              )}
            </Panel>
          </div>
        </>
      )}
      <details className="admin-disclosure">
        <summary>更多业务与运行指标</summary>
        <div className="mt-4">
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            <Metric label="用户数" value={metrics?.users ?? "—"} />
            <Metric label="任务数" value={metrics?.tasks ?? "—"} />
            <Metric label="图片数" value={metrics?.images ?? "—"} />
            <Metric label="已支付订单" value={metrics?.paidOrders ?? "—"} />
            <Metric label="收入" value={metrics ? formatMoney(metrics.paidRevenueCents, "CNY") : "—"} />
            <Metric label="安全拦截" value={metrics?.blockedSafetyEvents ?? "—"} />
            <Metric label="待复核" value={metrics?.reviewRequiredSafetyEvents ?? "—"} />
          </div>

          <div className="mt-4 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            <Metric label="请求总数" value={operationalMetrics?.http.requestsTotal ?? "—"} />
            <Metric label="接口失败" value={operationalMetrics?.http.failuresTotal ?? "—"} />
            <Metric label="生成成功率" value={percentage(operationalMetrics?.domain.generationSuccessRate)} />
            <Metric label="生成失败率（详细）" value={percentage(operationalMetrics?.domain.generationFailureRate)} />
            <Metric
              label="平均生成耗时"
              value={formatMilliseconds(operationalMetrics?.domain.averageGenerationDurationMs)}
            />
            <Metric label="平均排队等待" value={formatMilliseconds(operationalMetrics?.domain.averageQueueWaitMs)} />
            <Metric label="支付失败" value={operationalMetrics?.domain.paymentFailuresTotal ?? "—"} />
            <Metric label="退回异常" value={operationalMetrics?.domain.refundFailuresTotal ?? "—"} />
            <Metric label="参考图" value={operationalMetrics?.domain.referenceImagesTotal ?? "—"} />
            <Metric label="支付事件" value={operationalMetrics?.domain.paymentEventsTotal ?? "—"} />
          </div>

          <div className="mt-4 grid gap-4 md:grid-cols-3">
            <Metric label="关闭过期订单" value={operationalMetrics?.maintenance.closedExpiredOrders ?? "—"} />
            <Metric label="补发积分订单" value={operationalMetrics?.maintenance.reconciledPaidOrders ?? "—"} />
            <Metric label="补处理事件" value={operationalMetrics?.maintenance.reconciledPaymentEvents ?? "—"} />
          </div>

          <div className="mt-4 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            <Metric label="在途积分" value={operationalMetrics?.domain.creditsOutstanding ?? "—"} />
            <Metric label="7天内到期积分" value={operationalMetrics?.domain.creditsExpiringSoon ?? "—"} />
            <Metric label="累计已过期积分" value={operationalMetrics?.domain.creditsExpiredTotal ?? "—"} />
            <Metric
              label="AI成本"
              value={operationalMetrics ? formatMoney(operationalMetrics.domain.aiCostCents, "CNY") : "—"}
            />
            <Metric
              label="毛利"
              value={operationalMetrics ? formatMoney(operationalMetrics.domain.grossProfitCents, "CNY") : "—"}
            />
          </div>
        </div>
      </details>
    </>
  );
}
