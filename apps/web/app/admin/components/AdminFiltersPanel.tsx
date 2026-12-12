import type { Dispatch, SetStateAction } from "react";
import { Panel } from "../../../components/AppFrame";
import type { User } from "../../../lib/api";
import { Field } from "./AdminPrimitives";

type AdminFiltersPanelProps = {
  users: User[];
  createdFrom: string;
  setCreatedFrom: Dispatch<SetStateAction<string>>;
  createdTo: string;
  setCreatedTo: Dispatch<SetStateAction<string>>;
  userIdFilter: string;
  setUserIdFilter: Dispatch<SetStateAction<string>>;
  onReset(): void;
};

export function AdminFiltersPanel({
  users,
  createdFrom,
  setCreatedFrom,
  createdTo,
  setCreatedTo,
  userIdFilter,
  setUserIdFilter,
  onReset
}: AdminFiltersPanelProps) {
  return (
    <Panel className="mb-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">时间范围与用户</h2>
        <button
          className="focus-ring rounded-full border border-white/12 bg-white/8 px-4 py-2 text-sm font-semibold text-white transition-colors hover:border-mint/70"
          onClick={onReset}
          type="button"
        >
          重置范围
        </button>
      </div>
      <div className="grid gap-3 xl:grid-cols-3">
        <Field label="开始时间">
          <input
            className="focus-ring w-full rounded-full border border-white/12 bg-black/28 px-3 py-2 text-sm text-white"
            type="datetime-local"
            value={createdFrom}
            max={createdTo || undefined}
            onChange={(event) => setCreatedFrom(event.target.value)}
          />
        </Field>
        <Field label="结束时间">
          <input
            className="focus-ring w-full rounded-full border border-white/12 bg-black/28 px-3 py-2 text-sm text-white"
            type="datetime-local"
            value={createdTo}
            min={createdFrom || undefined}
            onChange={(event) => setCreatedTo(event.target.value)}
          />
        </Field>
        <Field label="用户筛选">
          <select
            className="focus-ring w-full rounded-full border border-white/12 bg-black/28 px-3 py-2 text-sm text-white"
            value={userIdFilter}
            onChange={(event) => setUserIdFilter(event.target.value)}
          >
            <option value="">全部用户</option>
            {users.map((user) => (
              <option key={user.id} value={user.id}>
                {user.email}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <p className="mt-3 text-xs leading-5 text-white/60">
        时间与用户条件在生成、图片和订单之间共用，切换模块会保留。用户选项来自最近加载的 30 个账号。
      </p>
    </Panel>
  );
}
