import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { z } from "zod";
import { JsonStore, PrismaStore } from "../packages/database/dist/index.js";
import { createEmptyStoreData, persistStoreDiff } from "../packages/database/dist/prisma-store-persistence.js";
import { AppError, publicGenerationTask, taskRefundedCredits } from "../packages/shared/dist/index.js";
import { registerGenerationRoutes } from "../apps/api/dist/routes/generation.js";
import { taskQuerySchema } from "../apps/api/dist/schemas.js";
import { imageChannelConfigStore, imageModelDiscovery } from "../apps/api/dist/image-model-discovery.js";

// 只验证应用事务，不连接供应商，也不读取开发者的线路配置。
imageChannelConfigStore.read = async () => [];
imageModelDiscovery.refresh = async () => {};
imageModelDiscovery.catalog = () => ({ channel: null });

test("聊天首轮原子保存、重复发送不重复建会话或扣费，并拒绝并发续作", async (t) => {
  const f = await fixture(t);
  const input = { userPrompt: "黑色相机产品摄影", prompt: "黑色相机产品摄影", clientRequestId: randomUUID() };
  const [first, duplicate] = await Promise.all([f.submit(input), f.submit(input)]);
  assert.deepEqual([first.statusCode, duplicate.statusCode].sort(), [200, 201]);
  const task = first.json().data.task;
  assert.equal(duplicate.json().data.task.id, task.id);
  assert.ok(task.conversationId);
  assert.equal(task.userPrompt, input.userPrompt);
  const data = await f.store.read();
  assert.equal(data.conversations.length, 1);
  assert.equal(data.generationTasks.length, 1);
  assert.equal(data.creditLedgerEntries.length, 1);
  assert.equal(data.creditAccounts[0].balance, 1000 - task.creditCost);
  const busy = await f.submit({
    conversationId: task.conversationId,
    parentTaskId: task.id,
    userPrompt: "白色",
    prompt: "白色"
  });
  assert.equal(busy.statusCode, 409, busy.body);
  assert.equal(busy.json().error.code, "CONVERSATION_BUSY");
  assert.equal((await f.store.read()).creditLedgerEntries.length, 1);
});

test("续作保留原话、上下文和旧轮次，刷新查询支持分页且不暴露其他用户", async (t) => {
  const f = await fixture(t);
  const first = (await f.submit({ userPrompt: "黑色相机产品摄影", prompt: "黑色相机产品摄影" })).json().data.task;
  await f.finish(first.id);
  const response = await f.submit({
    conversationId: first.conversationId,
    parentTaskId: first.id,
    userPrompt: "白色",
    prompt: "白色"
  });
  assert.equal(response.statusCode, 201, response.body);
  const second = response.json().data.task;
  assert.equal(second.userPrompt, "白色");
  assert.match(second.prompt, /黑色相机产品摄影/);
  assert.match(second.prompt, /本轮修改要求[\s\S]*白色/);
  assert.equal(second.parentTaskId, first.id);
  const loaded = await f.app.inject({ url: `/api/conversations/${first.conversationId}?limit=1` });
  assert.equal(loaded.statusCode, 200, loaded.body);
  assert.equal(loaded.json().data.tasks[0].id, second.id);
  assert.equal(loaded.json().data.pageInfo.total, 2);
  assert.equal(loaded.json().data.pageInfo.hasMore, true);
  const previous = await f.app.inject({ url: `/api/conversations/${first.conversationId}?limit=1&offset=1` });
  assert.equal(previous.json().data.tasks[0].id, first.id);
  const other = await f.app.inject({
    url: `/api/conversations/${first.conversationId}`,
    headers: { "x-test-user": "other" }
  });
  assert.equal(other.statusCode, 404);
  const foreign = await f.submit(
    { conversationId: first.conversationId, userPrompt: "外国请求", prompt: "外国请求" },
    "other"
  );
  assert.equal(foreign.statusCode, 404);
  assert.equal(
    (await f.app.inject({ url: "/api/conversations", headers: { "x-test-user": "other" } })).json().data.conversations
      .length,
    0
  );
});

test("旧任务仅在续作成功时归入会话，重试保持关联，归档可恢复", async (t) => {
  const f = await fixture(t);
  const legacy = (await f.submit({ prompt: "旧版独立任务" })).json().data.task;
  assert.equal(legacy.conversationId, null);
  await f.finish(legacy.id);
  const continued = await f.submit({ legacyTaskId: legacy.id, userPrompt: "增加暖光", prompt: "增加暖光" });
  assert.equal(continued.statusCode, 201, continued.body);
  const task = continued.json().data.task;
  assert.equal(
    (await f.store.read()).generationTasks.find((item) => item.id === legacy.id).conversationId,
    task.conversationId
  );
  assert.equal((await f.app.inject({ url: "/api/generation/tasks?legacyOnly=true" })).json().data.tasks.length, 0);
  await f.finish(task.id, "FAILED");
  const key = randomUUID();
  const retry = await f.app.inject({
    method: "POST",
    url: `/api/generation/tasks/${task.id}/retry`,
    payload: { clientRequestId: key }
  });
  assert.equal(retry.statusCode, 201, retry.body);
  const retried = retry.json().data.task;
  assert.equal(retried.conversationId, task.conversationId);
  assert.equal(retried.retryOfTaskId, task.id);
  assert.equal(retried.prompt, task.prompt);
  assert.equal(retried.userPrompt, task.userPrompt);
  const replay = await f.app.inject({
    method: "POST",
    url: `/api/generation/tasks/${task.id}/retry`,
    payload: { clientRequestId: key }
  });
  assert.equal(replay.json().data.task.id, retried.id);
  await f.finish(retried.id);
  const patch = (payload) =>
    f.app.inject({ method: "PATCH", url: `/api/conversations/${task.conversationId}`, payload });
  assert.equal((await patch({ title: "产品摄影", archived: true })).statusCode, 200);
  assert.equal((await f.app.inject({ url: "/api/conversations" })).json().data.conversations.length, 0);
  const archived = await f.submit({ conversationId: task.conversationId, userPrompt: "再来一张", prompt: "再来一张" });
  assert.equal(archived.json().error.code, "CONVERSATION_ARCHIVED");
  await patch({ archived: false });
  assert.equal((await f.app.inject({ url: "/api/conversations?search=产品" })).json().data.conversations.length, 1);
});

test("旧记录清除关联后仍归入会话，但不将旧描述合并到新一轮", async (t) => {
  const f = await fixture(t);
  const legacy = (await f.submit({ prompt: "旧版相机产品摄影" })).json().data.task;
  await f.finish(legacy.id);
  const response = await f.submit({
    legacyTaskId: legacy.id,
    parentTaskId: null,
    userPrompt: "全新海边小屋摄影",
    prompt: "全新海边小屋摄影"
  });
  assert.equal(response.statusCode, 201, response.body);
  const created = response.json().data.task;
  assert.equal(created.parentTaskId, null);
  assert.equal(created.prompt, "全新海边小屋摄影");
  assert.equal(created.userPrompt, created.prompt);
  assert.ok(created.conversationId);
  assert.equal(
    (await f.store.read()).generationTasks.find((task) => task.id === legacy.id).conversationId,
    created.conversationId
  );
});

test("余额不足和跨会话引用不产生空会话、任务或费用", async (t) => {
  const f = await fixture(t);
  const source = (await f.submit({ userPrompt: "参考图描述", prompt: "参考图描述" })).json().data.task;
  await f.finish(source.id);
  const invalid = await f.submit({ parentTaskId: source.id, userPrompt: "跨会话引用", prompt: "跨会话引用" });
  assert.equal(invalid.statusCode, 400, invalid.body);
  await f.store.update((data) => {
    data.creditAccounts[0].balance = 0;
  });
  const noFunds = await f.submit({ userPrompt: "新的独立图片", prompt: "新的独立图片" });
  assert.equal(noFunds.statusCode, 402, noFunds.body);
  const data = await f.store.read();
  assert.equal(data.conversations.length, 1);
  assert.equal(data.generationTasks.length, 1);
  assert.equal(data.creditLedgerEntries.length, 1);
});

test("Prisma 会话读取按用户分页，关联任务只查询对应会话", async () => {
  const calls = [];
  const date = new Date("2026-12-09T00:00:00Z");
  const tx = {
    conversation: {
      findMany: async (input) => {
        calls.push(["conversations", input]);
        return [{ id: "c", userId: "owner", title: "相机", createdAt: date, updatedAt: date, archivedAt: null }];
      },
      count: async () => 1
    },
    generationTask: {
      findMany: async (input) => {
        calls.push(["tasks", input]);
        return [];
      },
      count: async () => 0
    }
  };
  const store = new PrismaStore({ $transaction: (run) => run(tx) });
  const result = await store.readConversations({ userId: "owner", search: "相机", offset: 3, limit: 5 });
  assert.equal(result.conversations[0].createdAt, date.toISOString());
  assert.equal(calls[0][1].where.userId, "owner");
  assert.equal(calls[0][1].where.archivedAt, null);
  assert.equal(calls[0][1].skip, 3);
  assert.equal(calls[0][1].take, 5);
  await store.readGenerationTasks({ userId: "owner", conversationId: "c", offset: 0, limit: 30, includeImages: true });
  assert.deepEqual(calls[1][1].where, { userId: "owner", conversationId: "c" });
});

test("Prisma 先保存会话再保存任务，并保留原始输入及来源关系", async () => {
  const before = createEmptyStoreData();
  const after = createEmptyStoreData();
  const now = new Date().toISOString();
  after.conversations.push({
    id: "c",
    userId: "owner",
    title: "相机",
    createdAt: now,
    updatedAt: now,
    archivedAt: null
  });
  after.generationTasks.push({
    id: "t",
    userId: "owner",
    conversationId: "c",
    userPrompt: "白色",
    parentTaskId: "p",
    retryOfTaskId: "r",
    createdAt: now,
    updatedAt: now
  });
  const calls = [];
  await persistStoreDiff(
    {
      conversation: { upsert: async (input) => calls.push(["conversation", input]) },
      generationTask: { upsert: async (input) => calls.push(["task", input]) }
    },
    before,
    after
  );
  assert.deepEqual(
    calls.map(([name]) => name),
    ["conversation", "task"]
  );
  assert.equal(calls[1][1].create.conversationId, "c");
  assert.equal(calls[1][1].create.userPrompt, "白色");
  assert.equal(calls[1][1].create.parentTaskId, "p");
  assert.equal(calls[1][1].create.retryOfTaskId, "r");
});

test("Prisma 定向事务同时加载父轮及会话活跃任务，避免并发续作绕过检查", async () => {
  const calls = [];
  const now = new Date("2026-12-09T00:00:00Z");
  const row = (id, status) => ({
    id,
    userId: "owner",
    clientRequestId: id,
    conversationId: "c",
    status,
    createdAt: now,
    updatedAt: now,
    referenceImageId: null
  });
  const tx = {
    $executeRawUnsafe: async () => {},
    user: { count: async () => 1 },
    generationTask: {
      findMany: async (input) => {
        calls.push(["tasks", input]);
        return input.where.status ? [row("running", "RUNNING")] : [row("parent", "SUCCEEDED")];
      }
    },
    conversation: {
      findMany: async (input) => {
        calls.push(["conversations", input]);
        return [{ id: "c", userId: "owner", title: "相机", createdAt: now, updatedAt: now, archivedAt: null }];
      }
    }
  };
  const store = new PrismaStore({ $transaction: (run) => Promise.resolve(run(tx)) });
  const scope = {
    generationTasks: { userId: "owner", ids: ["parent"], includeConversationActive: true },
    conversations: { userId: "owner", loadedTasks: true }
  };
  const result = await store.updateScoped(scope, (data) => ({
    tasks: data.generationTasks.map((task) => task.id),
    conversation: data.conversations[0].id
  }));
  assert.deepEqual(result, { tasks: ["parent", "running"], conversation: "c" });
  assert.deepEqual(calls[1][1].where, {
    userId: "owner",
    conversationId: { in: ["c"] },
    status: { in: ["PENDING", "RUNNING"] }
  });
  assert.deepEqual(calls[2][1].where, { userId: "owner", id: { in: ["c"] } });
});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "imagora-conversations-"));
  const store = new JsonStore(join(directory, "store.json"));
  const data = createEmptyStoreData();
  const now = new Date().toISOString();
  for (const userId of ["owner", "other"])
    data.creditAccounts.push({
      userId,
      balance: 1000,
      totalSpent: 0,
      totalGranted: 1000,
      totalRefunded: 0,
      updatedAt: now
    });
  await store.write(data);
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) =>
    reply.code(error.statusCode ?? 500).send({ error: { code: error.code, message: error.message } })
  );
  const ownTask = (data, userId, id) => {
    const task = data.generationTasks.find((item) => item.id === id && item.userId === userId);
    if (!task) throw new AppError("NOT_FOUND", "Task was not found", 404);
    return task;
  };
  registerGenerationRoutes(app, {
    store,
    AppError,
    randomUUID,
    requireSession: async (request) => ({ user: { id: request.headers["x-test-user"] ?? "owner" } }),
    assertEmailVerified: () => {},
    assertFeatureEnabled: () => {},
    envelope: (_request, value) => ({ data: value }),
    safetyProvider: { checkText: async () => ({ status: "PASSED" }) },
    resolveGenerationProviderSelection: () => ({ model: "mock:default" }),
    quote: () => {},
    enqueueGenerationTask: async () => {},
    removeGenerationTask: async () => false,
    uploadBodyLimitBytes: () => 1024,
    idParamSchema: z.object({ taskId: z.string() }),
    taskQuerySchema,
    mustFindOwnTask: ownTask,
    mustFindCreditAccount: (data, id) => data.creditAccounts.find((account) => account.userId === id),
    taskWithRefund: (data, task) => ({
      ...publicGenerationTask(task),
      refundedCredits: taskRefundedCredits(data, task.id)
    }),
    withoutImagePublicUrl: (image) => {
      const { publicUrl: _url, ...rest } = image;
      return rest;
    },
    spendCredits: (data, userId, amount, sourceType, sourceId, idempotencyKey) => {
      const account = data.creditAccounts.find((item) => item.userId === userId);
      account.balance -= amount;
      account.totalSpent += amount;
      data.creditLedgerEntries.push({
        id: randomUUID(),
        userId,
        amount: -amount,
        type: "SPEND",
        sourceType,
        sourceId,
        idempotencyKey,
        balanceAfter: account.balance,
        createdAt: new Date().toISOString()
      });
    }
  });
  t.after(() => app.close());
  return {
    app,
    store,
    submit: (input, userId = "owner") =>
      app.inject({
        method: "POST",
        url: "/api/generation/tasks",
        headers: { "x-test-user": userId },
        payload: {
          clientRequestId: randomUUID(),
          style: "none",
          aspectRatio: "1:1",
          quantity: 1,
          quality: "standard",
          model: "mock:default",
          ...input
        }
      }),
    finish: (id, status = "SUCCEEDED") =>
      store.update((data) => {
        const task = data.generationTasks.find((item) => item.id === id);
        task.status = status;
        task.completedAt = new Date().toISOString();
      })
  };
}
