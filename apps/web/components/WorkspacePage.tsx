import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { User } from "../lib/api";
import { AppFrame } from "./AppFrame";

export const workspaceButton =
  "focus-ring inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-white/12 px-3.5 py-2 text-sm font-medium text-white/85 transition-colors hover:border-mint/35 hover:bg-white/8 disabled:cursor-not-allowed disabled:opacity-50";

export const workspacePrimaryButton =
  "focus-ring inline-flex min-h-10 items-center justify-center gap-2 rounded-lg bg-[#b7d8c3] px-3.5 py-2 text-sm font-semibold text-[#101912] transition-colors hover:bg-[#cee9d8] disabled:cursor-not-allowed disabled:opacity-50";

export const workspaceField =
  "focus-ring min-h-10 min-w-0 rounded-lg border border-white/15 bg-black/25 px-3 py-2 text-sm text-white placeholder:text-white/50";

export function WorkspacePage({
  title,
  description,
  accountUser,
  actions,
  children
}: {
  title: string;
  description: string;
  accountUser?: User | null;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <AppFrame compact accountUser={accountUser} title={title} subtitle={description}>
      <div className="mx-auto max-w-7xl px-4 pb-12 pt-6 sm:px-6 sm:pt-8 lg:px-8">
        <div className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-4 border-b border-white/10 pb-5 sm:mb-8">
          <div className="min-w-0">
            <h1 className="text-[1.75rem] font-semibold leading-tight sm:text-4xl">{title}</h1>
            <p className="mt-2 max-w-xl text-sm leading-6 text-white/65">{description}</p>
          </div>
          {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
        </div>
        {children}
      </div>
    </AppFrame>
  );
}

export function WorkspaceNavigation<T extends string>({
  label,
  items,
  selected,
  onSelect
}: {
  label: string;
  items: readonly { id: T; label: string; icon: LucideIcon }[];
  selected: T;
  onSelect: (id: T) => void;
}) {
  return (
    <nav
      aria-label={label}
      className="grid grid-cols-2 gap-1 rounded-xl border border-white/10 bg-black/15 p-1.5 sm:grid-cols-4 lg:sticky lg:top-20 lg:grid-cols-1"
    >
      {items.map(({ id, label: itemLabel, icon: Icon }) => (
        <button
          key={id}
          aria-pressed={selected === id}
          className="focus-ring flex min-h-11 items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm font-medium text-white/70 hover:bg-white/8 hover:text-white aria-pressed:bg-[#b7d8c3]/15 aria-pressed:text-[#d1e8d9]"
          onClick={() => onSelect(id)}
          type="button"
        >
          <Icon className="size-4 shrink-0" aria-hidden="true" />
          {itemLabel}
        </button>
      ))}
    </nav>
  );
}
