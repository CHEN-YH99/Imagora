import assert from "node:assert/strict";
import Fastify from "fastify";
import { AppError } from "../packages/shared/dist/index.js";
import { registerAdminRoutes } from "../apps/api/dist/routes/admin.js";
import { registerSystemRoutes } from "../apps/api/dist/routes/system.js";
import test from "node:test";
import { z } from "zod";

test("site announcement is public to read and admin-only to update", async (context) => {
  let announcement = {
    enabled: false,
    title: "",
    content: "",
    updatedAt: null
  };
  let authorized = true;
  const auditLogs = [];
  const announcementStore = {
    async read() {
      return structuredClone(announcement);
    },
    async update(draft) {
      announcement = { ...draft, updatedAt: "2027-01-02T00:00:00.000Z" };
      return structuredClone(announcement);
    }
  };
  const app = Fastify();
  context.after(() => app.close());
  app.setErrorHandler((error, _request, reply) => {
    const validationError = error instanceof z.ZodError;
    reply
      .status(validationError ? 400 : (error.statusCode ?? 500))
      .send({ error: { code: validationError ? "VALIDATION_ERROR" : error.code, message: error.message } });
  });
  registerSystemRoutes(app, {
    siteAnnouncementStore: announcementStore,
    envelope: (_request, data) => ({ data })
  });
  registerAdminRoutes(app, {
    siteAnnouncementStore: announcementStore,
    AppError,
    requireAdminSession: async () => {
      if (!authorized) throw new AppError("UNAUTHORIZED", "Sign in required", 401);
      return { user: { id: "admin" } };
    },
    store: {
      update: async (mutate) => mutate({ adminAuditLogs: [] })
    },
    audit: (_data, adminUserId, action, targetType, targetId, reason, before, after) => {
      auditLogs.push({ adminUserId, action, targetType, targetId, reason, before, after });
    },
    envelope: (_request, data) => ({ data })
  });
  await app.ready();

  const publicBefore = await app.inject({ url: "/api/site-announcement" });
  assert.equal(publicBefore.statusCode, 200);
  assert.equal(publicBefore.json().data.announcement.enabled, false);

  const saved = await app.inject({
    method: "PATCH",
    url: "/api/admin/site-announcement",
    payload: { enabled: true, title: "服务通知", content: "服务将于今晚维护。" }
  });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().data.announcement.title, "服务通知");
  assert.equal(auditLogs.length, 1);
  assert.equal(auditLogs[0].action, "site-announcement.update");

  const publicAfter = await app.inject({ url: "/api/site-announcement" });
  assert.deepEqual(publicAfter.json().data.announcement, saved.json().data.announcement);

  const invalid = await app.inject({
    method: "PATCH",
    url: "/api/admin/site-announcement",
    payload: { enabled: true, title: "", content: "" }
  });
  assert.equal(invalid.statusCode, 400);

  authorized = false;
  const denied = await app.inject({ url: "/api/admin/site-announcement" });
  assert.equal(denied.statusCode, 401);
});
