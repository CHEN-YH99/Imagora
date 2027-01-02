import {
  CreditCard,
  FileText,
  Image,
  LayoutDashboard,
  Megaphone,
  Settings,
  ShieldCheck,
  ShoppingCart,
  Ticket,
  Users
} from "lucide-react";

export const adminSections = [
  { id: "overview", label: "概览", description: "查看关键指标，优先处理异常", icon: LayoutDashboard },
  { id: "users", label: "用户", description: "查找账号，查看详情与调整积分", icon: Users },
  { id: "invites", label: "邀请码", description: "生成并分发注册邀请码，查看使用状态与注册邮箱", icon: Ticket },
  { id: "generation", label: "生成与图片", description: "查询生成任务，管理图片可见性", icon: Image },
  { id: "orders", label: "订单", description: "查询订单，处理对账与退款", icon: ShoppingCart },
  { id: "plans", label: "套餐", description: "维护套餐价格、积分与上架状态", icon: CreditCard },
  { id: "models", label: "模型与线路", description: "管理生图模型与临时 API 线路", icon: Settings },
  { id: "announcement", label: "网站公告", description: "编辑访客进入网站时展示的公告", icon: Megaphone },
  { id: "moderation", label: "安全审核", description: "复核安全事件与用户申诉", icon: ShieldCheck },
  { id: "audit", label: "审计", description: "按操作人、动作和对象追踪记录", icon: FileText }
] as const;

export type AdminSection = (typeof adminSections)[number]["id"];

export function AdminNavigation({ active, onSelect }: { active: AdminSection; onSelect(section: AdminSection): void }) {
  return (
    <aside className="admin-sidebar">
      <label className="admin-mobile-navigation">
        <span>管理模块</span>
        <select value={active} onChange={(event) => onSelect(event.target.value as AdminSection)}>
          {adminSections.map(({ id, label }) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <nav aria-label="管理模块" className="admin-navigation">
        <p className="admin-navigation-label">工作区</p>
        {adminSections.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            aria-pressed={active === id}
            aria-controls="admin-workspace-content"
            onClick={() => onSelect(id)}
            className="focus-ring admin-navigation-item"
          >
            <Icon size={18} aria-hidden="true" />
            <span>{label}</span>
          </button>
        ))}
      </nav>
      <p className="admin-sidebar-note">退款、积分调整等操作需填写原因，可在审计中追踪。</p>
    </aside>
  );
}
