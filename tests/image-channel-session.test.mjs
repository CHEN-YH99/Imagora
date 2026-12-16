import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { AppError } from "../packages/shared/dist/index.js";

test("temporary image channel API lifecycle", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "imagora-channel-api-"));
  const environment = {
    NODE_ENV: "development",
    DATA_STORE: "json",
    IMAGORA_STORE_PATH: join(directory, "store.json"),
    IMAGE_MODEL_CATALOG_CACHE_PATH: join(directory, "catalog.json"),
    IMAGE_CHANNEL_CONFIG_KEY: undefined,
    IMAGE_CHANNELS: "[]",
    IMAGE_PROVIDER_DEFAULT: "openai",
    AI_PROVIDER: "openai",
    IMAGE_MODEL_DEFAULT: undefined,
    IMAGE_MODELS: undefined,
    IMAGE_MODEL_DISCOVERY: "true",
    IMAGE_MODEL_DISCOVERY_CHANNEL: undefined,
    OPENAI_API_KEY: undefined,
    OPENAI_BASE_URL: undefined
  };
  const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  setEnvironment(environment);

  const { registerAdminRoutes } = await import("../apps/api/dist/routes/admin.js");
  const { registerGenerationRoutes } = await import("../apps/api/dist/routes/generation.js");
  const { imageChannelConfigStore, imageModelDiscovery, imageChannelLeaseOwner, temporaryImageChannelName } =
    await import("../apps/api/dist/image-model-discovery.js");
  const { publishImageModelConfigs, resolveImageChannels, setManagedImageChannels } =
    await import("../packages/ai-providers/dist/index.js");
  const upstreamRequests = [];
  let slowProbe;
  const upstream = createServer(async (request, response) => {
    upstreamRequests.push({ path: request.url, authorization: request.headers.authorization });
    if (request.url === "/maintenance/v1/models") {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.end("<html>test-upstream-private-maintenance</html>");
      return;
    }
    if (request.url === "/unavailable/v1/models") {
      response.writeHead(503, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "test-upstream-private-error" } }));
      return;
    }
    if (request.url === "/unauthorized/v1/models" || request.url === "/forbidden/v1/models") {
      response.writeHead(request.url === "/unauthorized/v1/models" ? 401 : 403, {
        "Content-Type": "application/json"
      });
      response.end(JSON.stringify({ error: { message: "test-upstream-private-error" } }));
      return;
    }
    if (request.url === "/expired/v1/models") {
      response.writeHead(403, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { code: "key_expired", message: "test-expired-secret" } }));
      return;
    }
    if (request.url === "/slow/v1/models") {
      slowProbe.entered.resolve();
      await slowProbe.release.promise;
    }
    const models = request.url === "/empty/v1/models" ? [] : [{ id: "gpt-image-2" }];
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ data: models }));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/good/v1`;
  const audits = [];
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    reply.status(error.statusCode ?? (error.name === "ZodError" ? 400 : 500)).send({
      error: { code: error.code ?? "VALIDATION_ERROR", message: error.message }
    });
  });
  const requireSession = async (request) => {
    const id = request.headers["x-test-user"];
    if (!id) throw new AppError("UNAUTHORIZED", "Session required", 401);
    return { user: { id, role: request.headers["x-test-role"] ?? "ADMIN" } };
  };
  const context = {
    AppError,
    requireSession,
    requireAdmin: async (request) => {
      const session = await requireSession(request);
      if (session.user.role !== "ADMIN") throw new AppError("FORBIDDEN", "Admin required", 403);
      return session;
    },
    envelope: (_request, data) => ({ data }),
    store: { update: async (mutate) => mutate({}) },
    audit: (_data, adminId, action, targetType, targetId, reason, before, after) => {
      audits.push({ adminId, action, targetType, targetId, reason, before, after });
    },
    assertFeatureEnabled() {},
    uploadBodyLimitBytes: () => 1_000_000
  };
  t.after(async () => {
    slowProbe?.release.resolve();
    await app.close();
    await imageModelDiscovery.close();
    await imageChannelConfigStore.close();
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    setManagedImageChannels([]);
    publishImageModelConfigs(undefined);
    setEnvironment(previous);
    assert.ok(!relative(tmpdir(), directory).startsWith(".."));
    await rm(directory, { recursive: true, force: true });
  });

  context.requireAdminSession = context.requireAdmin;
  registerAdminRoutes(app, context);
  registerGenerationRoutes(app, context);
  await app.ready();

  const request = (method, url, leaseId, payload, userId = "admin-a", role = "ADMIN") =>
    app.inject({
      method,
      url,
      headers: {
        "x-test-user": userId,
        "x-test-role": role,
        ...(leaseId ? { "x-image-channel-lease": leaseId } : {})
      },
      ...(payload === undefined ? {} : { payload })
    });
  const activate = (leaseId, apiKey = "test-provider-secret", url = baseUrl, userId, model) =>
    request(
      "POST",
      "/api/admin/generation/channel",
      leaseId,
      { baseUrl: url, apiKey, leaseId, ...(model ? { model } : {}) },
      userId
    );
  const heartbeat = (leaseId, userId) =>
    request("POST", "/api/admin/generation/channel/heartbeat", leaseId, { leaseId }, userId);
  const close = (leaseId, userId) =>
    request("POST", "/api/admin/generation/channel/close", leaseId, { leaseId }, userId);
  const snapshot = (leaseId, userId) => request("GET", "/api/admin/generation/models", leaseId, undefined, userId);
  const channelName = (leaseId, userId = "admin-a") =>
    temporaryImageChannelName(imageChannelLeaseOwner(userId, leaseId));

  await t.test(
    "persistent protocol configuration validates paths, persists and freezes the selected task protocol",
    async () => {
      const path = "/api/admin/generation/channels";
      const protocol = {
        version: 1,
        generationPath: "/render",
        responseFormat: "url",
        extraBody: { async: true },
        result: { path: "items[0].results[*].url", format: "url" },
        polling: {
          path: "/api/image-tasks?ids={taskId}",
          taskIdPath: "task_id",
          statusPath: "items[0].status",
          pendingStatuses: ["queued", "running"],
          successStatuses: ["success", "partial_success"],
          failureStatuses: ["failed", "text_review", "cancelled"],
          intervalMs: 2000,
          timeoutMs: 300000
        }
      };
      const input = { name: "configured", baseUrl, apiKey: "test-configured-secret", protocol };
      const invalid = await request("POST", path, undefined, {
        ...input,
        protocol: { version: 1, generationPath: "//bad.example/render" }
      });
      assert.equal(invalid.statusCode, 400);
      const created = await request("POST", path, undefined, input);
      assert.equal(created.statusCode, 200, created.body);
      assert.deepEqual(created.json().data.channels[0].protocol, protocol);
      const savedSnapshot = imageModelDiscovery.snapshot("configured", "openai:gpt-image-2");
      assert.deepEqual(savedSnapshot.channels[0].protocol, protocol);
      assert.doesNotMatch(JSON.stringify(savedSnapshot), /test-configured-secret/);
      const editedProtocol = { ...protocol, generationPath: "/new-render", editPath: "/v1/images/edits" };
      const edited = await request("PATCH", path + "/configured", undefined, { protocol: editedProtocol });
      assert.equal(edited.statusCode, 200, edited.body);
      assert.deepEqual(edited.json().data.channels[0].protocol, editedProtocol);
      assert.equal(edited.json().data.channels[0].models[0].supportsImageEditing, true);
      const invalidEdit = await request("PATCH", path + "/configured", undefined, {
        protocol: { ...editedProtocol, editPath: "https://other.example/edits" }
      });
      assert.equal(invalidEdit.statusCode, 400);
      assert.deepEqual((await request("GET", path)).json().data.channels[0].protocol, editedProtocol);
      assert.equal(savedSnapshot.channels[0].protocol.generationPath, "/render");
      const reset = await request("PATCH", path + "/configured", undefined, { protocol: null });
      assert.equal(reset.statusCode, 200, reset.body);
      assert.equal(reset.json().data.channels[0].protocol, null);
      assert.equal((await request("DELETE", path + "/configured")).statusCode, 200);
    }
  );

  await t.test("page activation needs no local env key and never returns or audits provider credentials", async () => {
    const leaseId = randomUUID();
    const result = await activate(leaseId);
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.headers["cache-control"], "no-store");
    assert.deepEqual(result.json().data.customChannel, { baseUrl, apiKeyConfigured: true });
    assert.equal(result.json().data.customModels.length, 1);
    assert.doesNotMatch(result.body, /test-provider-secret|encryptedApiKey/);
    assert.doesNotMatch(JSON.stringify(audits), /test-provider-secret|encryptedApiKey/);
    const stored = await readFile(join(directory, "image-provider-channels.json"), "utf8");
    assert.doesNotMatch(stored, /test-provider-secret/);
    assert.ok(upstreamRequests.some((entry) => entry.authorization === "Bearer test-provider-secret"));
    assert.equal((await heartbeat(leaseId)).json().data.active, true);

    const cleared = await close(leaseId);
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.deepEqual(await imageChannelConfigStore.read(), []);
    assert.deepEqual((await snapshot()).json().data.customChannel, { baseUrl: "", apiKeyConfigured: false });
    assert.deepEqual((await snapshot(randomUUID())).json().data.customModels, []);
    assert.equal((await heartbeat(leaseId)).json().data.active, false);
    assert.equal((await activate(leaseId)).statusCode, 409);
  });

  await t.test(
    "persistent image channels require admin access, never return Keys, and test without changing enabled state",
    async () => {
      const path = "/api/admin/generation/channels";
      const forbidden = await request("GET", path, undefined, undefined, "user-a", "USER");
      assert.equal(forbidden.statusCode, 403, forbidden.body);

      const payload = {
        name: "Durable-Primary",
        baseUrl,
        apiKey: "test-persistent-provider-secret",
        priority: 4,
        enabled: false
      };
      const created = await request("POST", path, undefined, payload);
      assert.equal(created.statusCode, 200, created.body);
      assert.equal(created.headers["cache-control"], "no-store");
      assert.doesNotMatch(created.body, /test-persistent-provider-secret|encryptedApiKey/);
      let [stored] = await imageChannelConfigStore.read();
      assert.equal(stored.name, "durable-primary");
      assert.equal(stored.enabled, false);
      assert.ok(stored.lastVerifiedAt);

      const tested = await request("POST", `${path}/durable-primary/test`);
      assert.equal(tested.statusCode, 200, tested.body);
      assert.doesNotMatch(tested.body, /test-persistent-provider-secret|encryptedApiKey/);
      [stored] = await imageChannelConfigStore.read();
      assert.equal(stored.enabled, false);
      assert.ok(stored.lastVerifiedAt);

      const disabledEdit = await request("PATCH", `${path}/durable-primary`, undefined, {
        baseUrl: baseUrl.replace("/good/", "/unavailable/")
      });
      assert.equal(disabledEdit.statusCode, 200, disabledEdit.body);
      [stored] = await imageChannelConfigStore.read();
      assert.equal(stored.enabled, false);
      assert.equal(stored.lastVerifiedAt, undefined);
      const failedTest = await request("POST", `${path}/durable-primary/test`);
      assert.equal(failedTest.statusCode, 400, failedTest.body);
      [stored] = await imageChannelConfigStore.read();
      assert.equal(stored.enabled, false);
      assert.equal(stored.baseUrl, baseUrl.replace("/good/", "/unavailable/"));
      assert.equal(stored.lastVerifiedAt, undefined);

      const reconfigured = await request("PATCH", `${path}/durable-primary`, undefined, {
        baseUrl,
        enabled: true
      });
      assert.equal(reconfigured.statusCode, 200, reconfigured.body);
      [stored] = await imageChannelConfigStore.read();
      assert.equal(stored.enabled, true);
      assert.ok(stored.lastVerifiedAt);

      const deleted = await request("DELETE", `${path}/durable-primary`);
      assert.equal(deleted.statusCode, 200, deleted.body);
      assert.deepEqual(await imageChannelConfigStore.readMetadata(), []);
    }
  );

  await t.test(
    "persistent channels can enable an explicit image model while the directory is under maintenance",
    async () => {
      const path = "/api/admin/generation/channels";
      const model = "gpt-image-2.6-sunburst";
      const channelBaseUrl = baseUrl.replace("/good/", "/maintenance/");
      const created = await request("POST", path, undefined, {
        name: "gpt-group",
        baseUrl: channelBaseUrl,
        apiKey: "test-maintenance-provider-secret",
        model,
        enabled: false
      });
      assert.equal(created.statusCode, 200, created.body);
      const enabled = await request("PATCH", `${path}/gpt-group`, undefined, { enabled: true });
      assert.equal(enabled.statusCode, 200, enabled.body);
      const [channel] = enabled.json().data.channels;
      assert.equal(channel.enabled, true);
      assert.equal(channel.manualModel, model);
      assert.deepEqual(
        channel.models.map((entry) => entry.id),
        ["openai:" + model]
      );
      assert.doesNotMatch(enabled.body, /test-maintenance-provider-secret|test-upstream-private-maintenance/);
      assert.ok(upstreamRequests.some((entry) => entry.path === "/maintenance/v1/models"));
      const catalog = await request("GET", "/api/generation/models?channel=gpt-group");
      assert.equal(catalog.statusCode, 200, catalog.body);
      assert.deepEqual(
        catalog.json().data.models.map((entry) => entry.id),
        ["openai:" + model]
      );
      assert.equal((await request("DELETE", `${path}/gpt-group`)).statusCode, 200);
    }
  );

  await t.test(
    "concurrent case-insensitive persistent channel creates cannot overwrite or delete each other",
    async () => {
      const path = "/api/admin/generation/channels";
      const first = request("POST", path, undefined, {
        name: "race-channel",
        baseUrl,
        apiKey: "test-first-persistent-secret",
        enabled: false
      });
      const second = request("POST", path, undefined, {
        name: "RACE-CHANNEL",
        baseUrl,
        apiKey: "test-second-persistent-secret",
        enabled: false
      });
      const results = await Promise.all([first, second]);
      assert.deepEqual(results.map((result) => result.statusCode).sort(), [200, 409]);
      assert.ok(
        results.every((result) => !/test-(?:first|second)-persistent-secret|encryptedApiKey/.test(result.body))
      );
      const stored = await imageChannelConfigStore.read();
      assert.equal(stored.length, 1);
      assert.ok(["test-first-persistent-secret", "test-second-persistent-secret"].includes(stored[0].apiKey));
      await imageChannelConfigStore.deletePersistent("race-channel");
    }
  );

  await t.test("every activation requires a Key and matching page lease header", async () => {
    const leaseId = randomUUID();
    const before = upstreamRequests.length;
    const noKey = await request("POST", "/api/admin/generation/channel", leaseId, { baseUrl, leaseId });
    assert.equal(noKey.statusCode, 400);
    const mismatched = await request("POST", "/api/admin/generation/channel", randomUUID(), {
      baseUrl,
      leaseId,
      apiKey: "test-provider-secret"
    });
    assert.equal(mismatched.statusCode, 400);
    assert.equal(upstreamRequests.length, before);
    assert.deepEqual(await imageChannelConfigStore.read(), []);
  });

  await t.test("activation accepts a Bearer-prefixed Key without duplicating the scheme", async () => {
    const leaseId = randomUUID();
    const result = await activate(leaseId, "Bearer test-bearer-secret");
    assert.equal(result.statusCode, 200, result.body);
    assert.ok(upstreamRequests.some((entry) => entry.authorization === "Bearer test-bearer-secret"));
    assert.deepEqual(
      (await imageChannelConfigStore.read()).map((entry) => entry.apiKey),
      ["test-bearer-secret"]
    );
    await close(leaseId);
  });

  await t.test("another user or tab cannot read, renew, close or quote the first tab's channel", async () => {
    const leaseId = randomUUID();
    assert.equal((await activate(leaseId)).statusCode, 200);
    assert.equal((await snapshot(leaseId, "admin-b")).json().data.customChannel.apiKeyConfigured, false);
    assert.equal((await snapshot(randomUUID())).json().data.customChannel.apiKeyConfigured, false);
    assert.equal((await heartbeat(leaseId, "admin-b")).json().data.active, false);
    assert.equal((await close(leaseId, "admin-b")).statusCode, 200);
    assert.equal((await heartbeat(leaseId)).json().data.active, true);

    const ownCatalog = await request("GET", "/api/generation/models", leaseId);
    assert.equal(ownCatalog.statusCode, 200, ownCatalog.body);
    assert.deepEqual(
      ownCatalog.json().data.channels.map((entry) => entry.id),
      [channelName(leaseId)]
    );
    const foreignCatalog = await request("GET", "/api/generation/models", leaseId, undefined, "admin-b");
    assert.deepEqual(foreignCatalog.json().data.channels, []);
    const quoteInput = {
      prompt: "test image",
      style: "none",
      aspectRatio: "1:1",
      quantity: 1,
      quality: "standard",
      model: "openai:gpt-image-2",
      channel: channelName(leaseId)
    };
    const ownQuote = await request("POST", "/api/generation/quote", leaseId, quoteInput);
    assert.equal(ownQuote.statusCode, 200, ownQuote.body);
    assert.ok(ownQuote.json().data.creditCost > 0);
    const foreignQuote = await request("POST", "/api/generation/quote", randomUUID(), quoteInput);
    assert.equal(foreignQuote.statusCode, 400, foreignQuote.body);
    await close(leaseId);
  });

  await t.test("closing an old page leaves a newly opened page and its Key active", async () => {
    const first = randomUUID();
    const second = randomUUID();
    assert.equal((await activate(first, "test-old-key")).statusCode, 200);
    assert.equal((await activate(second, "test-new-key")).statusCode, 200);
    const [oldPage, newPage] = await Promise.all([snapshot(first), snapshot(second)]);
    assert.equal(oldPage.json().data.channels.length, 1);
    assert.equal(newPage.json().data.channels.length, 1);
    assert.equal(oldPage.json().data.channels[0].id, channelName(first));
    assert.equal(newPage.json().data.channels[0].id, channelName(second));
    await close(first);
    assert.equal((await heartbeat(second)).json().data.active, true);
    assert.deepEqual(
      (await imageChannelConfigStore.read()).map((entry) => entry.apiKey),
      ["test-new-key"]
    );
    await close(second);
  });

  await t.test("a closed page cannot be resurrected by a delayed model probe", async () => {
    const leaseId = randomUUID();
    slowProbe = { entered: deferred(), release: deferred() };
    const result = activate(leaseId, "test-slow-secret", baseUrl.replace("/good/", "/slow/")).then((value) => value);
    await within(slowProbe.entered.promise);
    try {
      // 关闭不能等待尚未完成的上游探测，内存池也应立即移除该凭据。
      const closeResponse = await within(close(leaseId));
      assert.equal(closeResponse.statusCode, 200, closeResponse.body);
      assert.deepEqual(await imageChannelConfigStore.read(), []);
      assert.deepEqual(resolveImageChannels(), []);
    } finally {
      slowProbe.release.resolve();
    }
    const savedResponse = await within(result);
    assert.equal(savedResponse.statusCode, 409, savedResponse.body);
    assert.deepEqual(await imageChannelConfigStore.read(), []);
    assert.equal((await heartbeat(leaseId)).json().data.active, false);
  });

  await t.test("a provider without image models leaves no saved API Key", async () => {
    const result = await activate(randomUUID(), "test-empty-secret", baseUrl.replace("/good/", "/empty/"));
    assert.equal(result.statusCode, 400, result.body);
    assert.match(result.json().error.message, /无法发现生图模型/);
    assert.deepEqual(await imageChannelConfigStore.read(), []);
  });

  await t.test("an explicit model enables a temporary channel when the directory returns 503", async () => {
    const leaseId = randomUUID();
    const url = baseUrl.replace("/good/", "/unavailable/");
    const result = await activate(leaseId, "test-manual-secret", url, undefined, "gpt-image-2.6");
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.json().data.manualModel, "gpt-image-2.6");
    assert.deepEqual(
      result.json().data.customModels.map((entry) => entry.id),
      ["openai:gpt-image-2.6"]
    );
    assert.equal(result.json().data.customChannel.apiKeyConfigured, true);
    assert.doesNotMatch(result.body, /test-manual-secret|test-upstream-private-error/);
    assert.deepEqual(
      (await imageChannelConfigStore.read()).map((entry) => entry.manualModel),
      ["gpt-image-2.6"]
    );
    const own = await request("GET", "/api/generation/models", leaseId);
    assert.equal(own.statusCode, 200, own.body);
    assert.deepEqual(
      own.json().data.models.map((entry) => entry.id),
      ["openai:gpt-image-2.6"]
    );
    assert.deepEqual((await request("GET", "/api/generation/models", randomUUID())).json().data.channels, []);
    await close(leaseId);
    assert.deepEqual(await imageChannelConfigStore.read(), []);
    assert.equal((await heartbeat(leaseId)).json().data.active, false);
  });

  await t.test("a 503 directory still rejects activation without an explicit model", async () => {
    const leaseId = randomUUID();
    const result = await activate(leaseId, "test-no-manual-secret", baseUrl.replace("/good/", "/unavailable/"));
    assert.equal(result.statusCode, 400, result.body);
    assert.doesNotMatch(result.body, /test-no-manual-secret|test-upstream-private-error/);
    assert.deepEqual(await imageChannelConfigStore.read(), []);
    assert.equal((await heartbeat(leaseId)).json().data.active, false);
  });

  await t.test("401 and 403 directories reject explicit models and clear the Key", async () => {
    for (const [path, expected] of [
      ["unauthorized", /API Key 无效/],
      ["forbidden", /API Key 无权访问/]
    ]) {
      const leaseId = randomUUID();
      const result = await activate(
        leaseId,
        "test-rejected-manual-secret",
        baseUrl.replace("/good/", `/${path}/`),
        undefined,
        "gpt-image-2.6"
      );
      assert.equal(result.statusCode, 400, result.body);
      assert.match(result.json().error.message, expected);
      assert.doesNotMatch(result.body, /test-rejected-manual-secret|test-upstream-private-error/);
      assert.deepEqual(await imageChannelConfigStore.read(), []);
      assert.equal((await heartbeat(leaseId)).json().data.active, false);
    }
  });

  await t.test("closing one manual channel cannot expose or remove another tab's channel", async () => {
    const first = randomUUID();
    const second = randomUUID();
    const url = baseUrl.replace("/good/", "/unavailable/");
    assert.equal((await activate(first, "test-first-manual-secret", url, undefined, "gpt-image-2.6")).statusCode, 200);
    assert.equal(
      (await activate(second, "test-second-manual-secret", url, undefined, "gpt-image-2.6")).statusCode,
      200
    );
    assert.equal((await snapshot(first)).json().data.channels[0].id, channelName(first));
    assert.equal((await snapshot(second)).json().data.channels[0].id, channelName(second));
    assert.equal((await snapshot(randomUUID())).json().data.customModels.length, 0);
    await close(first);
    assert.deepEqual(
      (await imageChannelConfigStore.read()).map((entry) => entry.apiKey),
      ["test-second-manual-secret"]
    );
    assert.equal((await heartbeat(first)).json().data.active, false);
    assert.equal((await heartbeat(second)).json().data.active, true);
    assert.deepEqual(
      (await request("GET", "/api/generation/models", second)).json().data.models.map((entry) => entry.id),
      ["openai:gpt-image-2.6"]
    );
    await close(second);
    assert.deepEqual(await imageChannelConfigStore.read(), []);
  });

  await t.test("expired provider credentials return an actionable error and are removed", async () => {
    const leaseId = randomUUID();
    const result = await activate(leaseId, "test-expired-secret", baseUrl.replace("/good/", "/expired/"));
    assert.equal(result.statusCode, 400, result.body);
    assert.deepEqual(result.json().error, {
      code: "VALIDATION_ERROR",
      message: "模型目录鉴权失败：API Key 已过期，请在服务商后台更换有效 Key。"
    });
    assert.doesNotMatch(result.body, /test-expired-secret/);
    assert.deepEqual(await imageChannelConfigStore.read(), []);
    assert.equal((await heartbeat(leaseId)).json().data.active, false);
  });

  await t.test("mock defaults allow a real temporary channel only in its owning tab", async () => {
    const leaseId = randomUUID();
    process.env.AI_PROVIDER = "mock";
    process.env.IMAGE_PROVIDER_DEFAULT = "mock";
    process.env.IMAGE_MODEL_DISCOVERY = "false";
    try {
      const result = await activate(leaseId, "test-mock-override-key");
      assert.equal(result.statusCode, 200, result.body);
      assert.equal(result.json().data.customChannel.apiKeyConfigured, true);
      assert.ok(result.json().data.customModels.some((model) => model.id === "openai:gpt-image-2"));
      const own = await request("GET", "/api/generation/models", leaseId);
      assert.equal(own.statusCode, 200, own.body);
      assert.equal(own.json().data.channel, channelName(leaseId));
      assert.equal(own.json().data.defaultModel, "openai:gpt-image-2");
      const other = await request("GET", "/api/generation/models", randomUUID());
      assert.equal(other.statusCode, 200, other.body);
      assert.equal(other.json().data.defaultModel, "mock:default");
      assert.deepEqual(other.json().data.channels, []);
    } finally {
      await close(leaseId);
      process.env.AI_PROVIDER = "openai";
      process.env.IMAGE_PROVIDER_DEFAULT = "openai";
      process.env.IMAGE_MODEL_DISCOVERY = "true";
    }
  });
});

function setEnvironment(values) {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function within(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("temporary channel operation did not settle")), 5_000);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}
