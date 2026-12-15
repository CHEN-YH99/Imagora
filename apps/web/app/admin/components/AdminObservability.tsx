import { useState } from "react";
import {
  Activity,
  ArrowRight,
  Bell,
  ChevronRight,
  CircleAlert,
  Coins,
  Gauge,
  Image,
  ReceiptText,
  ShieldCheck,
  Users,
  Wrench,
  type LucideIcon
} from "lucide-react";
import { StatusPill } from "../../../components/AppFrame";
import {
  formatMetricLabel,
  formatMoney,
  formatOperationalAlertMessage,
  formatOperationalRunbook,
  type AdminMetrics,
  type AdminOperationalMetrics
} from "../../../lib/api";
import { formatMilliseconds } from "../admin-utils";
import type { AdminSection } from "./AdminNavigation";

type AdminObservabilityProps = {
  metrics: AdminMetrics | null;
  operationalMetrics: AdminOperationalMetrics | null;
  onRefresh(): void;
  onNavigate(section: AdminSection, status?: "FAILED" | "PAID" | "REVIEW_REQUIRED"): void;
  onOpenTask(id: string): void;
  onOpenOrder(id: string): void;
};

const views = ["全部", "业务数据", "运行指标", "只看待处理"] as const;
type Metric = [label: string, value: number | string | undefined];
type MetricRow = {
  name: string;
  icon: LucideIcon;
  primary: Metric;
  related: Metric[];
  action?: [label: string, run: () => void];
  pending?: boolean;
};

function percentage(value: number | null | undefined) {
  return value == null ? "—" : value.toLocaleString("zh-CN", { style: "percent", maximumFractionDigits: 2 });
}

function money(cents?: number) {
  return cents == null ? "—" : formatMoney(cents, "CNY");
}

function MetricValue({ metric: [label, value] }: { metric: Metric }) {
  return (
    <span className="overview-value">
      <span>{label}</span>
      <strong>{value?.toLocaleString("zh-CN") ?? "—"}</strong>
    </span>
  );
}

export function AdminObservability({
  metrics,
  operationalMetrics,
  onRefresh,
  onNavigate,
  onOpenTask,
  onOpenOrder
}: AdminObservabilityProps) {
  const [view, setView] = useState<(typeof views)[number]>("全部");
  const pendingOnly = view === "只看待处理";
  const domain = operationalMetrics?.domain;
  const maintenance = operationalMetrics?.maintenance;
  const alerts = operationalMetrics?.alerts ?? [];
  const incidents =
    operationalMetrics?.recentIncidents.filter((incident) => !pendingOnly || incident.status !== "RESOLVED") ?? [];
  const notifications = operationalMetrics?.alertNotifications ?? [];
  const hasReviews = (metrics?.reviewRequiredSafetyEvents ?? 0) > 0;
  const business: MetricRow[] = [
    {
      name: "安全审核",
      icon: ShieldCheck,
      pending: hasReviews,
      primary: ["待复核事件", metrics?.reviewRequiredSafetyEvents],
      related: [["安全拦截", metrics?.blockedSafetyEvents]],
      action: hasReviews
        ? ["去复核", () => onNavigate("moderation", "REVIEW_REQUIRED")]
        : ["查看事件", () => onNavigate("moderation")]
    },
    {
      name: "用户与积分",
      icon: Users,
      primary: ["用户数", metrics?.users],
      related: [
        ["在途积分", domain?.creditsOutstanding],
        ["7 天内到期", domain?.creditsExpiringSoon],
        ["累计过期", domain?.creditsExpiredTotal]
      ],
      action: ["管理用户", () => onNavigate("users")]
    },
    {
      name: "生成与图片",
      icon: Image,
      primary: ["任务数", metrics?.tasks],
      related: [
        ["图片数", metrics?.images],
        ["参考图", domain?.referenceImagesTotal]
      ],
      action: ["查看任务", () => onNavigate("generation")]
    },
    {
      name: "订单与收入",
      icon: ReceiptText,
      primary: ["已支付订单", metrics?.paidOrders],
      related: [
        ["收入", money(metrics?.paidRevenueCents ?? domain?.paidRevenueCents)],
        ["AI 成本", money(metrics?.aiCostCents ?? domain?.aiCostCents)],
        ["毛利", money(metrics?.grossProfitCents ?? domain?.grossProfitCents)]
      ],
      action: ["已付订单", () => onNavigate("orders", "PAID")]
    }
  ];
  const operations: MetricRow[] = [
    {
      name: "生成质量",
      icon: Gauge,
      primary: ["生成成功率", percentage(domain?.generationSuccessRate)],
      related: [
        ["生成失败率", percentage(domain?.generationFailureRate)],
        ["平均耗时", formatMilliseconds(domain?.averageGenerationDurationMs)],
        ["平均排队", formatMilliseconds(domain?.averageQueueWaitMs)]
      ],
      action: ["失败任务", () => onNavigate("generation", "FAILED")]
    },
    {
      name: "支付与退回",
      icon: Coins,
      primary: ["支付事件", domain?.paymentEventsTotal],
      related: [
        ["支付失败", domain?.paymentFailuresTotal],
        ["积分退回异常", domain?.refundFailuresTotal]
      ],
      action: ["查询订单", () => onNavigate("orders")]
    },
    {
      name: "订单维护",
      icon: Wrench,
      primary: ["关闭过期订单", maintenance?.closedExpiredOrders],
      related: [
        ["补发积分订单", maintenance?.reconciledPaidOrders],
        ["补处理事件", maintenance?.reconciledPaymentEvents]
      ],
      action: ["前往对账", () => onNavigate("orders")]
    },
    {
      name: "接口运行",
      icon: Activity,
      primary: ["请求总数", operationalMetrics?.http.requestsTotal],
      related: [["接口失败", operationalMetrics?.http.failuresTotal]]
    }
  ];
  const rows = pendingOnly
    ? business.filter((row) => row.pending)
    : view === "业务数据"
      ? business
      : view === "运行指标"
        ? operations
        : [...business, ...operations];
  const showOperations = view !== "业务数据";
  const missingMetrics = [
    view !== "运行指标" && !metrics && "业务数据",
    showOperations && !operationalMetrics && "运行指标"
  ].filter(Boolean);
  return (
    <div className="admin-overview">
      <div className="admin-section-heading">
        <h2>运营概览</h2>
        <div className="overview-switch" role="group" aria-label="概览分类">
          {views.map((item) => (
            <button
              key={item}
              type="button"
              className="focus-ring"
              aria-pressed={view === item}
              onClick={() => setView(item)}
            >
              {item}
            </button>
          ))}
        </div>
      </div>
      {rows.length > 0 && (
        <div className="overview-table-wrap">
          <table aria-label="分类指标" className="overview-table overview-metrics">
            <thead>
              <tr>
                <th scope="col">分类</th>
                <th scope="col">核心指标</th>
                <th scope="col">关联指标</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ name, icon: Icon, primary, related, action, pending }) => (
                <tr key={name} data-pending={pending}>
                  <th scope="row">
                    <span className="overview-name">
                      <Icon size={16} aria-hidden="true" />
                      {name}
                    </span>
                  </th>
                  <td>
                    <MetricValue metric={primary} />
                  </td>
                  <td>
                    <div className="overview-related">
                      {related.map((metric) => (
                        <MetricValue key={metric[0]} metric={metric} />
                      ))}
                    </div>
                  </td>
                  <td>
                    {action ? (
                      <button className="focus-ring overview-link" type="button" onClick={action[1]}>
                        {action[0]}
                        <ArrowRight size={14} aria-hidden="true" />
                      </button>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {missingMetrics.length > 0 && (
        <p className="overview-empty" role="status">
          {missingMetrics.join("、")}暂不可用{" "}
          <button type="button" className="focus-ring overview-link" onClick={onRefresh}>
            刷新指标
          </button>
        </p>
      )}
      {pendingOnly && metrics && operationalMetrics && !rows.length && !alerts.length && !incidents.length && (
        <p className="overview-empty" role="status">
          暂无待处理事项
        </p>
      )}
      {showOperations && operationalMetrics && (
        <>
          {(!pendingOnly || alerts.length > 0) && (
            <section aria-label="运营告警">
              <h3>
                <Bell size={17} aria-hidden="true" />
                运营告警 <span aria-hidden="true">{alerts.length}</span>
              </h3>
              {alerts.length ? (
                <div className="overview-table-wrap">
                  <table className="overview-table overview-alerts" aria-label="运营告警">
                    <thead>
                      <tr>
                        <th scope="col">告警内容</th>
                        <th scope="col">当前值 / 阈值</th>
                        <th scope="col">处理建议</th>
                        <th scope="col">级别</th>
                      </tr>
                    </thead>
                    <tbody>
                      {alerts.map((alert) => {
                        const format = alert.metric.endsWith("Rate")
                          ? percentage
                          : (value: number) => value.toLocaleString("zh-CN");
                        return (
                          <tr key={alert.id}>
                            <th scope="row">{formatOperationalAlertMessage(alert.message)}</th>
                            <td>
                              <span className="sr-only">{formatMetricLabel(alert.metric)}：</span>
                              <strong>{format(alert.value)}</strong> / {format(alert.threshold)}
                            </td>
                            <td>{formatOperationalRunbook(alert.runbook)}</td>
                            <td>
                              <StatusPill>{alert.severity}</StatusPill>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="overview-empty">暂无运营告警</p>
              )}
            </section>
          )}
          {(!pendingOnly || incidents.length > 0) && (
            <section aria-label="最近异常">
              <h3>
                <CircleAlert size={17} aria-hidden="true" />
                最近异常 <span aria-hidden="true">{incidents.length}</span>
              </h3>
              {incidents.length ? (
                <div className="overview-table-wrap">
                  <table className="overview-table overview-incidents" aria-label="最近异常">
                    <thead>
                      <tr>
                        <th scope="col">异常信息</th>
                        <th scope="col">发生时间</th>
                        <th scope="col">处理状态</th>
                        <th scope="col">关联记录</th>
                      </tr>
                    </thead>
                    <tbody>
                      {incidents.map((incident) => (
                        <tr key={incident.id}>
                          <th scope="row">
                            <div className="overview-name">
                              <StatusPill>{incident.severity}</StatusPill>
                              {incident.message}
                            </div>
                            <details>
                              <summary>
                                {formatMetricLabel(incident.area)} · {incident.errorCode ?? "未知错误"}
                              </summary>
                              <p>requestId：{incident.requestId ?? "—"}</p>
                              <p>taskId：{incident.taskId ?? "—"}</p>
                              <p>orderId：{incident.orderId ?? "—"}</p>
                            </details>
                          </th>
                          <td>{new Date(incident.createdAt).toLocaleString("zh-CN")}</td>
                          <td>
                            <StatusPill>{incident.status}</StatusPill>
                          </td>
                          <td>
                            {incident.taskId && (
                              <button
                                type="button"
                                className="focus-ring overview-link"
                                onClick={() => onOpenTask(incident.taskId!)}
                              >
                                任务详情
                                <ChevronRight size={14} aria-hidden="true" />
                              </button>
                            )}
                            {incident.orderId && (
                              <button
                                type="button"
                                className="focus-ring overview-link"
                                onClick={() => onOpenOrder(incident.orderId!)}
                              >
                                订单详情
                                <ChevronRight size={14} aria-hidden="true" />
                              </button>
                            )}
                            {!incident.taskId && !incident.orderId && "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="overview-empty">暂无最近异常</p>
              )}
            </section>
          )}
          {!pendingOnly && (
            <details className="admin-disclosure">
              <summary>告警通知（{notifications.length}）</summary>
              {notifications.length ? (
                <div className="overview-table-wrap">
                  <table className="overview-table overview-notifications" aria-label="告警通知">
                    <thead>
                      <tr>
                        <th scope="col">通知内容</th>
                        <th scope="col">发送时间</th>
                        <th scope="col">通道</th>
                        <th scope="col">发送状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {notifications.map((notification) => (
                        <tr key={notification.id}>
                          <th scope="row">
                            {formatOperationalAlertMessage(notification.message)}
                            <details>
                              <summary>{notification.alertId}</summary>
                              <p>dedupeKey：{notification.dedupeKey}</p>
                            </details>
                          </th>
                          <td>{new Date(notification.sentAt).toLocaleString("zh-CN")}</td>
                          <td>本地通道</td>
                          <td>
                            <StatusPill>{notification.status}</StatusPill>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="overview-empty">暂无告警通知</p>
              )}
            </details>
          )}
        </>
      )}
    </div>
  );
}
