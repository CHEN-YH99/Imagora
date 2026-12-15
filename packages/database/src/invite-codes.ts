import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { InviteCode } from "@imagora/shared";

function codeHash(code: string): string {
  const normalized = code.trim().toUpperCase().replace(/[ -]/g, "");
  return createHash("sha256").update(normalized).digest("hex");
}

export function issueInviteCode(createdById: string) {
  const raw = randomBytes(12).toString("hex").toUpperCase();
  const code = raw.match(/.{6}/g)!.join("-");
  const createdAt = new Date().toISOString();
  const invite: InviteCode = {
    id: randomUUID(),
    codeHash: codeHash(code),
    suffix: raw.slice(-6),
    createdById,
    createdAt,
    boundUserId: null,
    boundAt: null,
    revokedAt: null
  };
  return { invite, code };
}

// 在创建账号的写事务内核销，注册失败时一起回滚。
export function redeemInviteCode(invites: InviteCode[], code: string, userId: string, now: string): boolean {
  const hash = codeHash(code);
  const invite = invites.find((item) => item.codeHash === hash);
  if (!invite || invite.revokedAt || invite.boundAt || invite.boundUserId) return false;
  invite.boundUserId = userId;
  invite.boundAt = now;
  return true;
}
