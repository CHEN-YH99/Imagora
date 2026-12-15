import { issueInviteCode } from "@imagora/database";
import { AppError, type InviteCode, type StoreData } from "@imagora/shared";
import { z } from "zod";
import type { ApiRouteApp, ApiRouteContext } from "./types.js";

const batchSchema = z.object({ count: z.number().int().min(1).max(50) }).strict();
const idSchema = z.object({ id: z.string().uuid() });

function describe(invite: InviteCode, emails: Map<string, string>) {
  return {
    id: invite.id,
    suffix: invite.suffix,
    createdAt: invite.createdAt,
    boundAt: invite.boundAt,
    boundEmail: invite.boundUserId ? (emails.get(invite.boundUserId) ?? "已注销账号") : null,
    revokedAt: invite.revokedAt
  };
}

function ensureAdmin(data: StoreData, id: string) {
  if (!data.users.some((u) => u.id === id && u.role === "ADMIN" && u.status === "ACTIVE")) {
    throw new AppError("FORBIDDEN", "Admin role is required", 403);
  }
}

export function registerInviteRoutes(app: ApiRouteApp, context: ApiRouteContext) {
  const { requireAdmin, requireAdminSession, store, audit, envelope } = context;

  app.get("/api/admin/invite-codes", async (request, reply) => {
    const { data, user } = await requireAdmin(request);
    ensureAdmin(data, user.id);
    const emails = new Map(data.users.filter((u) => u.status !== "DELETED").map((u) => [u.id, u.email]));
    reply.header("Cache-Control", "no-store");
    return envelope(request, {
      invites: data.inviteCodes
        .map((invite) => describe(invite, emails))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    });
  });

  app.post("/api/admin/invite-codes", async (request, reply) => {
    const { user } = await requireAdminSession(request);
    const { count } = batchSchema.parse(request.body);
    const codes = await store.update((data) => {
      ensureAdmin(data, user.id);
      return Array.from({ length: count }, () => {
        const { invite, code } = issueInviteCode(user.id);
        data.inviteCodes.push(invite);
        audit(data, user.id, "invite.create", "INVITE_CODE", invite.id, null, null, { suffix: invite.suffix }, request);
        return { id: invite.id, code };
      });
    });
    reply.status(201).header("Cache-Control", "no-store");
    return envelope(request, { codes });
  });

  app.post("/api/admin/invite-codes/:id/revoke", async (request) => {
    const { user } = await requireAdminSession(request);
    const { id } = idSchema.parse(request.params);
    return store.update((data) => {
      ensureAdmin(data, user.id);
      const invite = data.inviteCodes.find((item) => item.id === id);
      if (!invite) throw new AppError("NOT_FOUND", "Invitation code was not found", 404);
      if (invite.boundAt) throw new AppError("CONFLICT", "Invitation code has already been used", 409);
      if (!invite.revokedAt) {
        invite.revokedAt = new Date().toISOString();
        audit(
          data,
          user.id,
          "invite.revoke",
          "INVITE_CODE",
          id,
          null,
          { suffix: invite.suffix },
          { revokedAt: invite.revokedAt },
          request
        );
      }
      return envelope(request, { ok: true });
    });
  });
}
