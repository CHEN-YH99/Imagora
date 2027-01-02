import { testInvite } from "./invite-fixture.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { TextDecoder } from "node:util";
import { basename, dirname, join, resolve, relative } from "node:path";
import test from "node:test";
import { JsonStore } from "../packages/database/dist/index.js";
import sharp from "sharp";

const onePixelPngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC";
const defaultWriteOrigin = "http://127.0.0.1:3100";

test("api and worker reject production demo seeding before connecting to storage", async (t) => {
  const port = await reserveUnusedPort();
  for (const entry of ["apps/api/dist/main.js", "apps/worker/dist/main.js"]) {
    for (const value of ["true", "1", "", " ", "synthetic-sensitive-flag"]) {
      await t.test(entry + " " + JSON.stringify(value), async () => {
        const env = productionApiEnv({
          IMAGORA_SEED_DEMO_DATA: value,
          IMAGORA_BOOTSTRAP_ADMIN_EMAIL: "seed-owner@example.test",
          IMAGORA_BOOTSTRAP_ADMIN_PASSWORD: "SyntheticBootstrap456!",
          DATABASE_URL: `postgresql://seed-test:seed-test@127.0.0.1:${port}/seed-test`,
          REDIS_URL: `redis://127.0.0.1:${port}`
        });
        const result = await runProcess(process.execPath, [entry], env);
        assert.notEqual(result.code, 0);
        assert.match(result.stderr, /IMAGORA_SEED_DEMO_DATA.*disabled/);
        assert.doesNotMatch(result.stderr, /SyntheticBootstrap456|seed-owner|synthetic-sensitive-flag/);
      });
    }
  }
});

test("api and worker only require safety endpoints for explicit http mode in production", async (t) => {
  for (const entry of ["apps/api/dist/main.js", "apps/worker/dist/main.js"]) {
    for (const [provider, expected] of [
      ["local", /IMAGORA_SEED_DEMO_DATA must be disabled/],
      ["http", /SAFETY_TEXT_ENDPOINT is required/],
      ["", /SAFETY_PROVIDER is required/],
      ["off", /SAFETY_PROVIDER must be http or local/]
    ]) {
      await t.test(entry + " " + JSON.stringify(provider), async () => {
        // 让通过全部生产配置校验的进程在连接数据库前停下来。
        const env = productionApiEnv({
          SAFETY_PROVIDER: provider,
          SAFETY_TEXT_ENDPOINT: "",
          SAFETY_IMAGE_ENDPOINT: "",
          IMAGORA_SEED_DEMO_DATA: "true"
        });
        const result = await runProcess(process.execPath, [entry], env);
        assert.notEqual(result.code, 0);
        assert.match(result.stderr, expected);
      });
    }
  }
});

test("api rejects bearer session auth in production config", async () => {
  const env = productionApiEnv({ ALLOW_BEARER_SESSION_AUTH: "true" });

  const result = await runProcess(process.execPath, ["apps/api/dist/main.js"], env);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /bearer session auth must be disabled/);
});

test("api rejects unsafe production captcha config before connecting to storage", async (t) => {
  const port = await reserveUnusedPort();
  for (const scenario of [
    {
      name: "missing provider",
      overrides: { CAPTCHA_PROVIDER: undefined },
      expected: /CAPTCHA_PROVIDER must be turnstile/
    },
    {
      name: "builtin provider",
      overrides: { CAPTCHA_PROVIDER: "builtin" },
      expected: /CAPTCHA_PROVIDER must be turnstile/
    },
    {
      name: "unknown provider",
      overrides: { CAPTCHA_PROVIDER: "synthetic-sensitive-provider" },
      expected: /CAPTCHA_PROVIDER must be turnstile/
    },
    {
      name: "missing site key",
      overrides: { TURNSTILE_SITE_KEY: undefined },
      expected: /TURNSTILE_SITE_KEY is required/
    },
    {
      name: "missing secret",
      overrides: { TURNSTILE_SECRET_KEY: undefined },
      expected: /TURNSTILE_SECRET_KEY is required/
    },
    {
      name: "public test site key",
      overrides: { TURNSTILE_SITE_KEY: "1x00000000000000000000AA" },
      expected: /TURNSTILE_SITE_KEY must be a real/
    },
    {
      name: "public test secret",
      overrides: { TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA" },
      expected: /TURNSTILE_SECRET_KEY must be a real/
    },
    {
      name: "placeholder",
      overrides: { TURNSTILE_SECRET_KEY: "0x4AAAAAAA-replace-secret-key" },
      expected: /TURNSTILE_SECRET_KEY must be a real/
    },
    {
      name: "invalid timeout",
      overrides: { TURNSTILE_TIMEOUT_MS: "0" },
      expected: /TURNSTILE_TIMEOUT_MS must be a positive integer/
    }
  ]) {
    await t.test(scenario.name, async () => {
      const env = productionApiEnv({
        DATABASE_URL: `postgresql://captcha:captcha@127.0.0.1:${port}/captcha`,
        REDIS_URL: `redis://127.0.0.1:${port}`,
        ...scenario.overrides
      });
      for (const [name, value] of Object.entries(scenario.overrides)) {
        if (value === undefined) delete env[name];
      }
      const result = await runProcess(process.execPath, ["apps/api/dist/main.js"], env);
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, scenario.expected);
      assert.doesNotMatch(
        result.stderr,
        /synthetic-sensitive-provider|0x4BBBBBBBB|replace-secret-key|1x0000000000000000000000000000000AA/
      );
    });
  }
});

test("api rejects in-memory runtime state in production config", async () => {
  const env = productionApiEnv({ RUNTIME_STATE_PROVIDER: "memory" });

  const result = await runProcess(process.execPath, ["apps/api/dist/main.js"], env);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /RUNTIME_STATE_PROVIDER must be redis/);
});

test("api rejects production config without any alert channel", async () => {
  const env = productionApiEnv();
  delete env.ALERT_WEBHOOK_URL;
  delete env.ALERT_EMAIL_TO;

  const result = await runProcess(process.execPath, ["apps/api/dist/main.js"], env);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /at least one alert channel is required/);
});

test("api rejects production session cookies unless SameSite is explicitly Strict", async (t) => {
  for (const scenario of [
    { name: "missing", value: undefined, expected: /SESSION_COOKIE_SAMESITE is required/ },
    { name: "Lax", value: "Lax", expected: /SESSION_COOKIE_SAMESITE must be Strict/ },
    { name: "None", value: "None", expected: /SESSION_COOKIE_SAMESITE must be Strict/ }
  ]) {
    await t.test(scenario.name, async () => {
      const env = productionApiEnv();
      if (scenario.value === undefined) {
        delete env.SESSION_COOKIE_SAMESITE;
      } else {
        env.SESSION_COOKIE_SAMESITE = scenario.value;
      }
      const result = await runProcess(process.execPath, ["apps/api/dist/main.js"], env);
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, scenario.expected);
    });
  }
});

test("auth remains usable in local development when prisma database is unavailable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "imagora-auth-fallback-"));
  const port = await reserveUnusedPort();
  const unavailableDbPort = await reserveUnusedPort();
  const storePath = join(dir, "fallback-store.json");
  const env = {
    ...process.env,
    NODE_ENV: "development",
    API_HOST: "127.0.0.1",
    API_PORT: String(port),
    ALLOW_BEARER_SESSION_AUTH: "false",
    DATA_STORE: "prisma",
    DATABASE_URL: `postgresql://imagora:imagora@127.0.0.1:${unavailableDbPort}/imagora`,
    IMAGORA_STORE_PATH: storePath,
    IMAGORA_SEED_DEMO_DATA: "true",
    EXPOSE_CAPTCHA_ANSWER_FOR_TESTS: "true",
    RATE_LIMIT_PROVIDER: "memory",
    WEB_ORIGIN: "http://127.0.0.1:3100",
    CSRF_ALLOWED_ORIGINS: "http://127.0.0.1:3100"
  };
  const api = spawn(process.execPath, ["apps/api/dist/main.js"], { env, stdio: "ignore" });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealth(baseUrl, 12000);

    const browserOrigin = "http://localhost:3100";
    const preflight = await fetch(`${baseUrl}/api/auth/register`, {
      method: "OPTIONS",
      headers: {
        Origin: browserOrigin,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type"
      }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), browserOrigin);

    const email = `local-${crypto.randomUUID()}@imagora.local`;
    const password = "LocalStrong123!";
    const registered = await authPost(
      baseUrl,
      "/api/auth/register",
      { email, password, inviteCode: await testInvite(storePath) },
      browserOrigin
    );
    assert.equal(registered.data.user.email, email);

    const firstFallbackProof = await verifyCaptcha(baseUrl, browserOrigin);
    const secondFallbackProof = await verifyCaptcha(baseUrl, browserOrigin);
    const loggedIn = await authPost(
      baseUrl,
      "/api/auth/login",
      {
        email,
        password,
        captchaVerificationIds: [firstFallbackProof.data.verificationId, secondFallbackProof.data.verificationId]
      },
      browserOrigin
    );
    assert.equal(loggedIn.data.user.email, email);
  } finally {
    api.kill();
    await rm(dir, { recursive: true, force: true });
  }
});

test("auth validates registration and login payloads at browser boundaries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "imagora-auth-validation-"));
  const port = await reserveUnusedPort();
  const storePath = join(dir, "store.json");
  const origin = "http://127.0.0.1:3100";
  const env = {
    ...process.env,
    NODE_ENV: "test",
    API_HOST: "127.0.0.1",
    API_PORT: String(port),
    ALLOW_BEARER_SESSION_AUTH: "false",
    DATA_STORE: "json",
    IMAGORA_STORE_PATH: storePath,
    EXPOSE_CAPTCHA_ANSWER_FOR_TESTS: "true",
    RATE_LIMIT_PROVIDER: "memory",
    WEB_ORIGIN: origin,
    CSRF_ALLOWED_ORIGINS: origin
  };
  const api = spawn(process.execPath, ["apps/api/dist/main.js"], { env, stdio: "ignore" });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealth(baseUrl, 12000);

    const inviteCode = await testInvite(storePath);
    const injectedNickname = await rawAuthPost(
      baseUrl,
      "/api/auth/register",
      {
        inviteCode,
        email: `nickname-${crypto.randomUUID()}@imagora.local`,
        password: "StrongLocal123!",
        nickname: "Injected"
      },
      origin
    );
    assert.equal(injectedNickname.status, 400);
    assert.equal(injectedNickname.payload.error.code, "VALIDATION_ERROR");

    const weakPassword = await rawAuthPost(
      baseUrl,
      "/api/auth/register",
      {
        inviteCode,
        email: `weak-${crypto.randomUUID()}@imagora.local`,
        password: "password"
      },
      origin
    );
    assert.equal(weakPassword.status, 400);
    assert.equal(weakPassword.payload.error.code, "VALIDATION_ERROR");

    const weakResetPassword = await rawAuthPost(
      baseUrl,
      "/api/auth/reset-password",
      {
        token: "missing-token",
        password: "password"
      },
      origin
    );
    assert.equal(weakResetPassword.status, 400);
    assert.equal(weakResetPassword.payload.error.code, "VALIDATION_ERROR");

    const email = `Mixed-${crypto.randomUUID()}@IMAGORA.LOCAL`;
    const registered = await authPost(
      baseUrl,
      "/api/auth/register",
      { inviteCode, email: `  ${email}  `, password: "StrongLocal123!" },
      origin
    );
    assert.equal(registered.data.user.email, email.toLowerCase());
    assert.notEqual(registered.data.user.nickname, "Injected");

    const firstValidationProof = await verifyCaptcha(baseUrl, origin);
    const secondValidationProof = await verifyCaptcha(baseUrl, origin);
    const loggedIn = await authPost(
      baseUrl,
      "/api/auth/login",
      {
        email: `  ${email.toUpperCase()}  `,
        password: "StrongLocal123!",
        captchaVerificationIds: [firstValidationProof.data.verificationId, secondValidationProof.data.verificationId]
      },
      origin
    );
    assert.equal(loggedIn.data.user.email, email.toLowerCase());

    const duplicate = await rawAuthPost(
      baseUrl,
      "/api/auth/register",
      { inviteCode: await testInvite(storePath), email: email.toLowerCase(), password: "StrongLocal123!" },
      origin
    );
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.payload.error.code, "CONFLICT");
    assert.equal(duplicate.payload.error.message, "Unable to create account with these credentials");
  } finally {
    api.kill();
    await rm(dir, { recursive: true, force: true });
  }
});

test("generation creation remains durable and idempotent when redis enqueue is unavailable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "imagora-generation-enqueue-fallback-"));
  const port = await reserveUnusedPort();
  const unavailableRedisPort = await reserveUnusedPort();
  const storePath = join(dir, "store.json");
  const origin = "http://127.0.0.1:3100";
  const env = {
    ...process.env,
    NODE_ENV: "test",
    API_HOST: "127.0.0.1",
    API_PORT: String(port),
    ALLOW_BEARER_SESSION_AUTH: "false",
    DATA_STORE: "json",
    IMAGORA_STORE_PATH: storePath,
    IMAGORA_SEED_DEMO_DATA: "true",
    EXPOSE_CAPTCHA_ANSWER_FOR_TESTS: "true",
    RATE_LIMIT_PROVIDER: "memory",
    QUEUE_PROVIDER: "bullmq",
    REDIS_URL: `redis://127.0.0.1:${unavailableRedisPort}`,
    GENERATION_QUEUE_COMMAND_TIMEOUT_MS: "100",
    GENERATION_ENQUEUE_RECONCILE_INTERVAL_MS: "60000",
    WEB_ORIGIN: origin,
    CSRF_ALLOWED_ORIGINS: origin
  };
  const api = spawn(process.execPath, ["apps/api/dist/main.js"], { env, stdio: "ignore" });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealth(baseUrl, 12000);

    const demo = await login(baseUrl, "demo@imagora.local", "Demo123!");
    const startingCredits = await get(baseUrl, "/api/users/me/credits", demo.session);
    const clientRequestId = randomUUID();
    const body = {
      clientRequestId,
      prompt: "A durable queue fallback test image",
      style: "realistic",
      aspectRatio: "1:1",
      quantity: 1,
      quality: "draft"
    };

    const firstResponse = await fetch(`${baseUrl}/api/generation/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...sessionHeaders(demo.session)
      },
      body: JSON.stringify(body)
    });
    const firstPayload = await firstResponse.json();
    assert.equal(firstResponse.status, 201, JSON.stringify(firstPayload));
    assert.equal(firstPayload.data.task.status, "PENDING");
    assert.equal(
      firstPayload.data.balanceAfter,
      startingCredits.data.account.balance - firstPayload.data.task.creditCost
    );

    const duplicateResponse = await fetch(`${baseUrl}/api/generation/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...sessionHeaders(demo.session)
      },
      body: JSON.stringify(body)
    });
    const duplicatePayload = await duplicateResponse.json();
    assert.equal(duplicateResponse.status, 200, JSON.stringify(duplicatePayload));
    assert.equal(duplicatePayload.data.task.id, firstPayload.data.task.id);
    assert.equal(duplicatePayload.data.task.status, "PENDING");
    assert.equal(duplicatePayload.data.balanceAfter, firstPayload.data.balanceAfter);

    const stored = await readStore(storePath);
    const matchingTasks = stored.generationTasks.filter(
      (task) => task.userId === demo.data.user.id && task.clientRequestId === clientRequestId
    );
    assert.equal(matchingTasks.length, 1);
    assert.equal(matchingTasks[0].status, "PENDING");
    assert.equal(
      stored.creditLedgerEntries.filter((entry) => entry.sourceId === matchingTasks[0].id && entry.type === "SPEND")
        .length,
      1
    );
    assert.equal(
      stored.creditLedgerEntries.filter((entry) => entry.sourceId === matchingTasks[0].id && entry.type === "REFUND")
        .length,
      0
    );
  } finally {
    api.kill();
    await rm(dir, { recursive: true, force: true });
  }
});

test("queued generation cancellation refunds once, hides foreign tasks and rejects running tasks", async (t) => {
  const fixture = await createRetryFixture(t);
  const other = await register(fixture.baseUrl, fixture.storePath, {
    email: `cancel-other-${randomUUID()}@imagora.local`,
    password: "CancelOther123!"
  });
  const startingCredits = (await get(fixture.baseUrl, "/api/users/me/credits", fixture.session)).data.account.balance;
  const created = await post(
    fixture.baseUrl,
    "/api/generation/tasks",
    {
      clientRequestId: randomUUID(),
      prompt: "Queued cancellation test image",
      style: "realistic",
      aspectRatio: "1:1",
      quantity: 1,
      quality: "draft"
    },
    fixture.session
  );
  const taskId = created.data.task.id;
  const cancelPath = `/api/generation/tasks/${taskId}/cancel`;

  const foreign = await postRaw(fixture.baseUrl, cancelPath, {}, other.session);
  assert.equal(foreign.status, 404);
  assert.equal(foreign.payload.error.code, "NOT_FOUND");

  const canceled = await postRaw(fixture.baseUrl, cancelPath, {}, fixture.session);
  assert.equal(canceled.status, 200, JSON.stringify(canceled.payload));
  assert.equal(canceled.payload.data.task.status, "CANCELED");
  assert.equal(canceled.payload.data.task.failureCode, "USER_CANCELED");
  assert.equal(canceled.payload.data.task.refundedCredits, created.data.task.creditCost);
  assert.equal(canceled.payload.data.balanceAfter, startingCredits);

  const repeated = await postRaw(fixture.baseUrl, cancelPath, {}, fixture.session);
  assert.equal(repeated.status, 200, JSON.stringify(repeated.payload));
  assert.equal(repeated.payload.data.task.refundedCredits, created.data.task.creditCost);
  const canceledStore = await readStore(fixture.storePath);
  assert.equal(
    canceledStore.creditLedgerEntries.filter(
      (entry) =>
        entry.sourceId === taskId && entry.type === "REFUND" && entry.idempotencyKey === `task-refund:${taskId}`
    ).length,
    1
  );

  const running = await post(
    fixture.baseUrl,
    "/api/generation/tasks",
    {
      clientRequestId: randomUUID(),
      prompt: "Running task must not be canceled",
      style: "realistic",
      aspectRatio: "1:1",
      quantity: 1,
      quality: "draft"
    },
    fixture.session
  );
  await updateStoreJson(fixture.storePath, (data) => {
    const task = data.generationTasks.find((item) => item.id === running.data.task.id);
    task.status = "RUNNING";
    task.startedAt = new Date().toISOString();
  });
  const runningCancel = await postRaw(
    fixture.baseUrl,
    `/api/generation/tasks/${running.data.task.id}/cancel`,
    {},
    fixture.session
  );
  assert.equal(runningCancel.status, 409);
  assert.equal(runningCancel.payload.error.code, "TASK_NOT_CANCELABLE");
  const finalStore = await readStore(fixture.storePath);
  assert.equal(finalStore.generationTasks.find((item) => item.id === running.data.task.id).status, "RUNNING");
  assert.equal(
    finalStore.creditLedgerEntries.filter((entry) => entry.sourceId === running.data.task.id && entry.type === "REFUND")
      .length,
    0
  );
});

test("queued generation cancellation succeeds when redis cannot remove the job", async (t) => {
  const redisPort = await reserveUnusedPort();
  const fixture = await createRetryFixture(t, {
    QUEUE_PROVIDER: "bullmq",
    REDIS_URL: `redis://127.0.0.1:${redisPort}`,
    GENERATION_QUEUE_COMMAND_TIMEOUT_MS: "100",
    GENERATION_ENQUEUE_RECONCILE_INTERVAL_MS: "60000"
  });
  const startingCredits = (await get(fixture.baseUrl, "/api/users/me/credits", fixture.session)).data.account.balance;
  const created = await post(
    fixture.baseUrl,
    "/api/generation/tasks",
    {
      clientRequestId: randomUUID(),
      prompt: "Cancel while redis is unavailable",
      style: "realistic",
      aspectRatio: "1:1",
      quantity: 1,
      quality: "draft"
    },
    fixture.session
  );

  const canceled = await postRaw(
    fixture.baseUrl,
    `/api/generation/tasks/${created.data.task.id}/cancel`,
    {},
    fixture.session
  );
  assert.equal(canceled.status, 200, JSON.stringify(canceled.payload));
  assert.equal(canceled.payload.data.task.status, "CANCELED");
  assert.equal(canceled.payload.data.balanceAfter, startingCredits);
  const stored = await readStore(fixture.storePath);
  assert.equal(stored.generationTasks.find((task) => task.id === created.data.task.id).status, "CANCELED");
  assert.equal(
    stored.creditLedgerEntries.filter((entry) => entry.sourceId === created.data.task.id && entry.type === "REFUND")
      .length,
    1
  );
});

test("generation retries are idempotent across API instances and recover from unavailable enqueue", async (t) => {
  const redisPort = await reserveUnusedPort();
  const fixture = await createRetryFixture(t, {
    QUEUE_PROVIDER: "bullmq",
    REDIS_URL: `redis://127.0.0.1:${redisPort}`,
    GENERATION_QUEUE_COMMAND_TIMEOUT_MS: "100",
    GENERATION_ENQUEUE_RECONCILE_INTERVAL_MS: "60000"
  });
  const secondBaseUrl = await fixture.startApi();
  const source = await fixture.seedFailed({ creditCost: 777 });
  const before = await readStore(fixture.storePath);
  const startingBalance = before.creditAccounts.find((account) => account.userId === fixture.userId).balance;
  const request = { clientRequestId: "concurrent-retry-" + "x".repeat(100) };
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, index) =>
      fixture.retry(source.id, request, index % 2 ? secondBaseUrl : fixture.baseUrl)
    )
  );
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 200, 200, 200, 200, 201]);
  const task = results[0].payload.data.task;
  assert.ok(results.every((result) => result.payload.data.task.id === task.id));
  assert.equal(task.status, "PENDING");
  assertPublicGenerationTask(task);
  assert.ok(task.clientRequestId.length <= 120);
  const quoted = await post(
    fixture.baseUrl,
    "/api/generation/quote",
    {
      prompt: source.prompt,
      style: source.style,
      aspectRatio: source.aspectRatio,
      quantity: source.quantity,
      quality: source.quality,
      model: source.modelName
    },
    fixture.session
  );
  assert.equal(task.creditCost, quoted.data.creditCost);
  assert.notEqual(task.creditCost, source.creditCost, "Retries must use the current quote");
  assert.equal(task.progress.stage, "QUEUED");
  assert.equal(task.refundedCredits, 0);

  const duplicate = await fixture.retry(source.id, request);
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.payload.data.task.id, task.id);
  let stored = await readStore(fixture.storePath);
  assert.equal(stored.generationTasks.length, before.generationTasks.length + 1);
  assert.equal(
    stored.creditLedgerEntries.filter((entry) => entry.sourceId === task.id && entry.type === "SPEND").length,
    1
  );
  assert.equal(
    stored.creditAccounts.find((account) => account.userId === fixture.userId).balance,
    startingBalance - task.creditCost
  );
  assert.equal(stored.generationTasks.find((entry) => entry.id === source.id).creditCost, 777);

  const legacySource = await fixture.seedFailed();
  const legacy = await fixture.retry(legacySource.id, {});
  const noBody = await fixture.retry(legacySource.id);
  assert.equal(legacy.status, 201);
  assert.equal(noBody.status, 200);
  assert.equal(noBody.payload.data.task.id, legacy.payload.data.task.id);
  const otherSource = await fixture.retry(legacySource.id, request);
  assert.equal(otherSource.status, 201);
  assert.notEqual(
    otherSource.payload.data.task.id,
    task.id,
    "Same request keys on different source tasks must not collide"
  );

  await updateStoreJson(fixture.storePath, (data) => {
    data.generationTasks.find((entry) => entry.id === task.id).status = "FAILED";
  });
  const nextAttempt = await fixture.retry(task.id, {});
  assert.equal(nextAttempt.status, 201);
  assert.notEqual(nextAttempt.payload.data.task.id, task.id);
  const replay = await fixture.retry(source.id, request);
  assert.equal(replay.status, 200);
  assert.equal(replay.payload.data.task.id, task.id);
  assert.equal(replay.payload.data.task.status, "FAILED");
  stored = await readStore(fixture.storePath);
  assert.equal(
    stored.creditLedgerEntries.filter((entry) => entry.sourceId === task.id && entry.type === "SPEND").length,
    1
  );
});

test("reference uploads require verified email and enforce account capacity", async (t) => {
  const fixture = await createRetryFixture(t, { REQUIRE_EMAIL_VERIFICATION: "true" });
  async function imageBody(color, fileName) {
    const bytes = await sharp({
      create: { width: 1, height: 1, channels: 3, background: color }
    })
      .png()
      .toBuffer();
    return { fileName, mimeType: "image/png", contentBase64: bytes.toString("base64") };
  }
  async function uploadAt(baseUrl, body) {
    const response = await fetch(`${baseUrl}/api/uploads/reference-images`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...sessionHeaders(fixture.session) },
      body: JSON.stringify(body)
    });
    return { status: response.status, payload: await response.json() };
  }

  await updateStoreJson(fixture.storePath, (data) => {
    data.users.find((user) => user.id === fixture.userId).emailVerifiedAt = null;
  });
  const unverifiedUpload = await uploadAt(fixture.baseUrl);
  assert.equal(unverifiedUpload.status, 403);
  assert.equal(unverifiedUpload.payload.error.code, "EMAIL_NOT_VERIFIED");
  const unverifiedCopy = await fetch(`${fixture.baseUrl}/api/images/${randomUUID()}/reference`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...sessionHeaders(fixture.session) },
    body: "{}"
  });
  assert.equal(unverifiedCopy.status, 403);
  assert.equal((await unverifiedCopy.json()).error.code, "EMAIL_NOT_VERIFIED");

  await updateStoreJson(fixture.storePath, (data) => {
    data.users.find((user) => user.id === fixture.userId).emailVerifiedAt = new Date().toISOString();
  });
  const countLimitedUrl = await fixture.startApi({
    UPLOAD_REFERENCE_MAX_COUNT: "1",
    UPLOAD_REFERENCE_MAX_BYTES: "1048576"
  });
  const raceBodies = await Promise.all([
    imageBody({ r: 10, g: 20, b: 30 }, "reference-a.png"),
    imageBody({ r: 40, g: 50, b: 60 }, "reference-b.png")
  ]);
  const [raceA, raceB] = await Promise.all([
    uploadAt(countLimitedUrl, raceBodies[0]),
    uploadAt(countLimitedUrl, raceBodies[1])
  ]);
  assert.deepEqual([raceA.status, raceB.status].sort(), [201, 409]);
  const persistedAfterRace = await readStore(fixture.storePath);
  assert.equal(persistedAfterRace.referenceImages.length, 1);
  const winningBody = raceA.status === 201 ? raceBodies[0] : raceBodies[1];
  const duplicate = await uploadAt(countLimitedUrl, { ...winningBody, fileName: "same-reference.png" });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.payload.data.duplicate, true);
  assert.equal((await readStore(fixture.storePath)).referenceImages.length, 1);

  const countExceeded = await uploadAt(countLimitedUrl, await imageBody({ r: 70, g: 80, b: 90 }, "over-count.png"));
  assert.equal(countExceeded.status, 409);
  assert.equal(countExceeded.payload.error.code, "UPLOAD_QUOTA_EXCEEDED");

  const bytesLimitedUrl = await fixture.startApi({
    UPLOAD_REFERENCE_MAX_COUNT: "10",
    UPLOAD_REFERENCE_MAX_BYTES: "1"
  });
  const bytesExceeded = await uploadAt(bytesLimitedUrl, await imageBody({ r: 100, g: 110, b: 120 }, "over-bytes.png"));
  assert.equal(bytesExceeded.status, 409);
  assert.equal(bytesExceeded.payload.error.code, "UPLOAD_QUOTA_EXCEEDED");
  assert.equal((await readStore(fixture.storePath)).referenceImages.length, 1);
});

test("generation retries enforce creation guards without charging rejected requests", async (t) => {
  const fixture = await createRetryFixture(t, { REQUIRE_EMAIL_VERIFICATION: "true" });
  await updateStoreJson(fixture.storePath, (data) => {
    data.users.find((user) => user.id === fixture.userId).emailVerifiedAt = new Date().toISOString();
  });
  const source = await fixture.seedFailed();
  async function rejectRetry(taskId, status, code, body = {}, baseUrl = fixture.baseUrl, session = fixture.session) {
    const before = await readStore(fixture.storePath);
    const result = await fixture.retry(taskId, body, baseUrl, session);
    assert.equal(result.status, status, JSON.stringify(result.payload));
    assert.equal(result.payload.error.code, code);
    const after = await readStore(fixture.storePath);
    assert.deepEqual(after.generationTasks, before.generationTasks);
    assert.deepEqual(after.creditAccounts, before.creditAccounts);
    assert.deepEqual(after.creditLedgerEntries, before.creditLedgerEntries);
    return { before, after };
  }

  await t.test("feature switch blocks both first and duplicate retries", async () => {
    const request = { clientRequestId: randomUUID() };
    assert.equal((await fixture.retry(source.id, request)).status, 201);
    const disabledUrl = await fixture.startApi({ FEATURE_GENERATION_ENABLED: "false" });
    await rejectRetry(source.id, 503, "FEATURE_DISABLED", request, disabledUrl);
    await rejectRetry(source.id, 503, "FEATURE_DISABLED", {}, disabledUrl);
  });
  await t.test("email verification cannot be bypassed", async () => {
    await updateStoreJson(fixture.storePath, (data) => {
      data.users.find((user) => user.id === fixture.userId).emailVerifiedAt = null;
    });
    await rejectRetry(source.id, 403, "EMAIL_NOT_VERIFIED");
    await updateStoreJson(fixture.storePath, (data) => {
      data.users.find((user) => user.id === fixture.userId).emailVerifiedAt = new Date().toISOString();
    });
  });
  await t.test("ownership, state and retry payload are validated", async () => {
    await rejectRetry(source.id, 401, "UNAUTHORIZED", {}, fixture.baseUrl, "");
    const foreign = await fixture.seedFailed({ userId: randomUUID() });
    await rejectRetry(foreign.id, 404, "NOT_FOUND");
    for (const status of ["PENDING", "RUNNING", "SUCCEEDED", "CANCELED"]) {
      const task = await fixture.seedFailed({ status });
      await rejectRetry(task.id, 400, "TASK_NOT_RETRYABLE");
    }
    await rejectRetry(source.id, 400, "VALIDATION_ERROR", { clientRequestId: "short" });
    await rejectRetry(source.id, 400, "VALIDATION_ERROR", { clientRequestId: "x".repeat(121) });
    await rejectRetry(source.id, 400, "VALIDATION_ERROR", { creditCost: 0, prompt: "replacement" });
  });
  await t.test("current prompt rules and parameter constraints apply", async () => {
    for (const action of ["BLOCK", "REVIEW"]) {
      const term = "retry-policy-" + action.toLowerCase();
      const task = await fixture.seedFailed({ prompt: term, status: "BLOCKED" });
      await updateStoreJson(fixture.storePath, (data) => {
        data.safetyRules.push({
          id: randomUUID(),
          term,
          action,
          status: "ACTIVE",
          createdAt: new Date().toISOString()
        });
      });
      const { before, after } = await rejectRetry(
        task.id,
        400,
        action === "BLOCK" ? "CONTENT_BLOCKED" : "CONTENT_REVIEW_REQUIRED"
      );
      assert.equal(after.safetyEvents.length, before.safetyEvents.length + 1, "Safety events must survive rejection");
    }
    const invalidQuantity = await fixture.seedFailed({ quantity: 99 });
    await rejectRetry(invalidQuantity.id, 400, "VALIDATION_ERROR");
    const unavailableModel = await fixture.seedFailed({ modelName: "openai:removed-model" });
    await rejectRetry(unavailableModel.id, 400, "VALIDATION_ERROR");
  });
  await t.test("expired, deleted and blocked reference images cannot be reused", async () => {
    const upload = await post(
      fixture.baseUrl,
      "/api/uploads/reference-images",
      {
        fileName: "reference.png",
        mimeType: "image/png",
        contentBase64: onePixelPngBase64
      },
      fixture.session
    );
    const reference = upload.data.referenceImage;
    const task = await fixture.seedFailed({ referenceImageId: reference.id });
    for (const scenario of [
      { changes: { expiresAt: new Date(0).toISOString() }, status: 400, code: "VALIDATION_ERROR" },
      { changes: { deletedAt: new Date().toISOString() }, status: 404, code: "NOT_FOUND" },
      { changes: { safetyStatus: "BLOCKED" }, status: 400, code: "CONTENT_BLOCKED" },
      { changes: { userId: randomUUID() }, status: 404, code: "NOT_FOUND" }
    ]) {
      await updateStoreJson(fixture.storePath, (data) => {
        Object.assign(
          data.referenceImages.find((image) => image.id === reference.id),
          reference,
          scenario.changes
        );
      });
      await rejectRetry(task.id, scenario.status, scenario.code);
    }
  });
  await t.test("insufficient balance does not create a task or ledger entry", async () => {
    await updateStoreJson(fixture.storePath, (data) => {
      data.creditAccounts.find((account) => account.userId === fixture.userId).balance = 0;
    });
    await rejectRetry(source.id, 402, "INSUFFICIENT_CREDITS");
  });
});

test("generation retries share the creation rate limit without charging rejected requests", async (t) => {
  const fixture = await createRetryFixture(t, {
    RATE_LIMIT_GENERATION_MAX: "2",
    RATE_LIMIT_WINDOW_MS: "60000"
  });
  const source = await fixture.seedFailed();
  const input = {
    clientRequestId: randomUUID(),
    prompt: source.prompt,
    style: source.style,
    aspectRatio: source.aspectRatio,
    quantity: source.quantity,
    quality: source.quality,
    model: source.modelName
  };
  await post(fixture.baseUrl, "/api/generation/tasks", input, fixture.session);
  const request = { clientRequestId: randomUUID() };
  assert.equal((await fixture.retry(source.id, request)).status, 201);
  const before = await readStore(fixture.storePath);
  for (const body of [request, { clientRequestId: randomUUID() }]) {
    const result = await fixture.retry(source.id, body);
    assert.equal(result.status, 429, JSON.stringify(result.payload));
    assert.equal(result.payload.error.code, "RATE_LIMITED");
  }
  const create = await fetch(`${fixture.baseUrl}/api/generation/tasks`, {
    method: "POST",
    headers: { ...sessionHeaders(fixture.session), "Content-Type": "application/json" },
    body: JSON.stringify({ ...input, clientRequestId: randomUUID() })
  });
  assert.equal(create.status, 429);
  assert.equal((await create.json()).error.code, "RATE_LIMITED");
  const after = await readStore(fixture.storePath);
  assert.deepEqual(after.generationTasks, before.generationTasks);
  assert.deepEqual(after.creditAccounts, before.creditAccounts);
  assert.deepEqual(after.creditLedgerEntries, before.creditLedgerEntries);
});

test("generation retries preserve the selected channel and use current model availability and pricing", async (t) => {
  const gatewayPort = await reserveUnusedPort();
  const channels = ["main", "backup"].map((name) => ({
    name,
    baseUrl: `http://127.0.0.1:${gatewayPort}/v1`,
    apiKey: "fake-retry-key"
  }));
  const selectedModel = {
    id: "openai:retry-image",
    label: "Retry image",
    upstreamModel: "gpt-image-2",
    apiFormat: "gpt-image",
    channels: ["main", "backup"],
    creditsPerImage: 7,
    costCentsPerImage: 4
  };
  const fallbackModel = { ...selectedModel, id: "openai:fallback-image", channels: ["main"] };
  const fixture = await createRetryFixture(t, {
    IMAGE_PROVIDER_DEFAULT: "openai",
    IMAGE_MODEL_DEFAULT: fallbackModel.id,
    IMAGE_MODEL_DISCOVERY_CHANNEL: "main",
    IMAGE_MODELS: JSON.stringify([selectedModel, fallbackModel]),
    IMAGE_CHANNELS: JSON.stringify(channels)
  });
  const input = {
    clientRequestId: randomUUID(),
    prompt: "A calm coastal landscape",
    aspectRatio: "1:1",
    quality: "standard",
    quantity: 1,
    model: selectedModel.id,
    channel: "backup"
  };
  const created = await post(fixture.baseUrl, "/api/generation/tasks", input, fixture.session);
  const source = created.data.task;
  await updateStoreJson(fixture.storePath, (data) => {
    data.generationTasks.find((task) => task.id === source.id).status = "FAILED";
  });
  const currentModel = { ...selectedModel, creditsPerImage: 11 };
  const updatedUrl = await fixture.startApi({ IMAGE_MODELS: JSON.stringify([currentModel, fallbackModel]) });
  const quote = await post(updatedUrl, "/api/generation/quote", input, fixture.session);
  const retried = await fixture.retry(source.id, {}, updatedUrl);
  assert.equal(retried.status, 201, JSON.stringify(retried.payload));
  const task = retried.payload.data.task;
  assert.equal(task.channel, "backup", "Retries must preserve the original channel instead of the current default");
  assert.equal(task.modelName, selectedModel.id);
  assert.equal(task.creditCost, quote.data.creditCost);
  assert.equal(task.creditCost, 10);
  assertPublicGenerationTask(task);
  const stored = await readStore(fixture.storePath);
  const persisted = stored.generationTasks.find((entry) => entry.id === task.id);
  assert.equal(persisted.modelSnapshot.model.primaryChannel, "backup");
  assert.equal(persisted.modelSnapshot.model.quantityMultiplier, 11);
  assert.deepEqual(
    persisted.modelSnapshot.channels.map((channel) => channel.name),
    ["backup"]
  );

  for (const extra of [
    { IMAGE_CHANNELS: JSON.stringify(channels.map((channel) => ({ ...channel, enabled: channel.name !== "backup" }))) },
    { IMAGE_MODELS: JSON.stringify([{ ...currentModel, enabled: false }, fallbackModel]) }
  ]) {
    const unavailableUrl = await fixture.startApi(extra);
    const before = await readStore(fixture.storePath);
    const rejected = await fixture.retry(source.id, { clientRequestId: randomUUID() }, unavailableUrl);
    assert.equal(rejected.status, 400, JSON.stringify(rejected.payload));
    assert.equal(rejected.payload.error.code, "VALIDATION_ERROR");
    const after = await readStore(fixture.storePath);
    assert.deepEqual(after.generationTasks, before.generationTasks);
    assert.deepEqual(after.creditAccounts, before.creditAccounts);
    assert.deepEqual(after.creditLedgerEntries, before.creditLedgerEntries);
  }
});

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "close");
  child.kill();
  await closed;
}

async function createRetryFixture(t, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), "imagora-generation-retry-"));
  const storePath = join(dir, "store.json");
  const processes = [];
  const env = {
    ...process.env,
    NODE_ENV: "test",
    API_HOST: "127.0.0.1",
    DATA_STORE: "json",
    IMAGORA_STORE_PATH: storePath,
    IMAGORA_SEED_DEMO_DATA: "true",
    EXPOSE_CAPTCHA_ANSWER_FOR_TESTS: "true",
    ALLOW_BEARER_SESSION_AUTH: "false",
    RUNTIME_STATE_PROVIDER: "memory",
    RATE_LIMIT_PROVIDER: "memory",
    RATE_LIMIT_GENERATION_MAX: "1000",
    STORAGE_PROVIDER: "inline",
    QUEUE_PROVIDER: "inline",
    SAFETY_PROVIDER: "local",
    MAILER_PROVIDER: "console",
    IMAGE_PROVIDER_DEFAULT: "mock",
    IMAGE_MODEL_DEFAULT: "mock:default",
    IMAGE_MODEL_DISCOVERY: "false",
    IMAGE_MODELS: "",
    IMAGE_CHANNELS: "",
    REQUIRE_EMAIL_VERIFICATION: "false",
    FEATURE_GENERATION_ENABLED: "true",
    TRUST_PROXY: "false",
    WEB_ORIGIN: defaultWriteOrigin,
    CSRF_ALLOWED_ORIGINS: defaultWriteOrigin,
    ...overrides
  };
  t.after(async () => {
    await Promise.all(processes.map(stopChild));
    assert.ok(!relative(tmpdir(), dir).startsWith(".."), "Cleanup must stay inside the test temp directory");
    await rm(dir, { recursive: true, force: true });
  });
  async function startApi(extra = {}) {
    const port = await reserveUnusedPort();
    const child = spawn(process.execPath, ["apps/api/dist/main.js"], {
      env: { ...env, ...extra, API_PORT: String(port) },
      stdio: "ignore",
      windowsHide: true
    });
    processes.push(child);
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealth(baseUrl, 12000);
    return baseUrl;
  }
  const baseUrl = await startApi();
  const demo = await login(baseUrl, "demo@imagora.local", "Demo123!");
  return {
    baseUrl,
    storePath,
    startApi,
    startWorker(extra = {}) {
      const child = spawn(process.execPath, ["apps/worker/dist/main.js"], {
        env: { ...env, WORKER_POLL_INTERVAL_MS: "100", ...extra },
        stdio: "ignore",
        windowsHide: true
      });
      processes.push(child);
      return child;
    },
    session: demo.session,
    userId: demo.data.user.id,
    async seedFailed(changes = {}) {
      const now = new Date().toISOString();
      const task = { ...createPaginationTask(randomUUID(), demo.data.user.id, now), status: "FAILED", ...changes };
      await updateStoreJson(storePath, (data) => {
        data.generationTasks.push(task);
      });
      return task;
    },
    async retry(taskId, body, url = baseUrl, session = demo.session) {
      const response = await fetch(`${url}/api/generation/tasks/${taskId}/retry`, {
        method: "POST",
        headers: { ...sessionHeaders(session), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      return { status: response.status, payload: await response.json() };
    }
  };
}

test("auth login requires a valid one-time image captcha", async () => {
  const dir = await mkdtemp(join(tmpdir(), "imagora-auth-captcha-"));
  const port = await reserveUnusedPort();
  const storePath = join(dir, "store.json");
  const origin = "http://127.0.0.1:3100";
  const env = {
    ...process.env,
    NODE_ENV: "test",
    API_HOST: "127.0.0.1",
    API_PORT: String(port),
    ALLOW_BEARER_SESSION_AUTH: "false",
    DATA_STORE: "json",
    IMAGORA_STORE_PATH: storePath,
    EXPOSE_CAPTCHA_ANSWER_FOR_TESTS: "true",
    RATE_LIMIT_PROVIDER: "memory",
    WEB_ORIGIN: origin,
    CSRF_ALLOWED_ORIGINS: origin
  };
  const api = spawn(process.execPath, ["apps/api/dist/main.js"], { env, stdio: "ignore" });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealth(baseUrl);

    const missingCaptcha = await rawAuthPost(
      baseUrl,
      "/api/auth/login",
      { email: "demo@imagora.local", password: "Demo123!" },
      origin
    );
    assert.equal(missingCaptcha.status, 400);
    assert.equal(missingCaptcha.payload.error.code, "CAPTCHA_REQUIRED");

    const captcha = await getCaptcha(baseUrl, origin);
    assert.match(captcha.data.imageSvg, /^<svg/);
    assert.match(captcha.data.instruction, /^请点击图中所有/);
    assert.ok(captcha.data.requiredSelections >= 2);
    assert.ok(captcha.data.requiredSelections <= 4);
    assert.ok(captcha.data.optionCount >= 12);
    assert.equal(captcha.data.answer.length, captcha.data.requiredSelections);

    const wrongCaptcha = await rawApiPost(
      baseUrl,
      "/api/auth/captcha/verify",
      {
        captchaId: captcha.data.captchaId,
        captchaSelections: [{ x: 0.01, y: 0.01 }]
      },
      origin
    );
    assert.equal(wrongCaptcha.status, 400);
    assert.equal(wrongCaptcha.payload.error.code, "CAPTCHA_INVALID");

    const duplicateCaptcha = await getCaptcha(baseUrl, origin);
    const repeatedSelection = duplicateCaptcha.data.answer[0];
    const duplicateSelectionLogin = await rawApiPost(
      baseUrl,
      "/api/auth/captcha/verify",
      {
        captchaId: duplicateCaptcha.data.captchaId,
        captchaSelections: Array.from({ length: duplicateCaptcha.data.requiredSelections }, () => repeatedSelection)
      },
      origin
    );
    assert.equal(duplicateSelectionLogin.status, 400);
    assert.equal(duplicateSelectionLogin.payload.error.code, "CAPTCHA_INVALID");

    const firstProof = await verifyCaptcha(baseUrl, origin);
    const secondProof = await verifyCaptcha(baseUrl, origin);
    assert.notEqual(firstProof.data.verificationId, secondProof.data.verificationId);

    const oneProofLogin = await rawAuthPost(
      baseUrl,
      "/api/auth/login",
      {
        email: "demo@imagora.local",
        password: "Demo123!",
        captchaVerificationIds: [firstProof.data.verificationId]
      },
      origin
    );
    assert.equal(oneProofLogin.status, 400);
    assert.equal(oneProofLogin.payload.error.code, "CAPTCHA_REQUIRED");

    const loggedIn = await authPost(
      baseUrl,
      "/api/auth/login",
      {
        email: "demo@imagora.local",
        password: "Demo123!",
        captchaVerificationIds: [firstProof.data.verificationId, secondProof.data.verificationId]
      },
      origin
    );
    assert.equal(loggedIn.data.user.email, "demo@imagora.local");

    const reusedCaptcha = await rawAuthPost(
      baseUrl,
      "/api/auth/login",
      {
        email: "demo@imagora.local",
        password: "Demo123!",
        captchaVerificationIds: [firstProof.data.verificationId, secondProof.data.verificationId]
      },
      origin
    );
    assert.equal(reusedCaptcha.status, 400);
    assert.equal(reusedCaptcha.payload.error.code, "CAPTCHA_INVALID");
  } finally {
    api.kill();
    await rm(dir, { recursive: true, force: true });
  }
});

test("user image and generation task lists expose filtered offset pagination", async () => {
  const dir = await mkdtemp(join(tmpdir(), "imagora-user-pagination-"));
  const port = await reserveUnusedPort();
  const storePath = join(dir, "store.json");
  const env = {
    ...process.env,
    NODE_ENV: "test",
    API_HOST: "127.0.0.1",
    API_PORT: String(port),
    ALLOW_BEARER_SESSION_AUTH: "false",
    DATA_STORE: "json",
    IMAGORA_STORE_PATH: storePath,
    IMAGORA_SEED_DEMO_DATA: "true",
    EXPOSE_CAPTCHA_ANSWER_FOR_TESTS: "true",
    RATE_LIMIT_PROVIDER: "memory",
    WEB_ORIGIN: defaultWriteOrigin,
    CSRF_ALLOWED_ORIGINS: defaultWriteOrigin
  };
  const api = spawn(process.execPath, ["apps/api/dist/main.js"], { env, stdio: "ignore" });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealth(baseUrl, 12000);
    const demo = await login(baseUrl, "demo@imagora.local", "Demo123!");
    const userId = demo.data.user.id;
    const taskIds = Array.from({ length: 55 }, (_, index) => `pagination-task-${index + 1}`);
    const newerImageIds = Array.from({ length: 105 }, (_, index) => `pagination-new-image-${index + 1}`);
    const favoriteImageIds = Array.from({ length: 3 }, (_, index) => `pagination-favorite-image-${index + 1}`);

    await updateStoreJson(storePath, (store) => {
      store.generationTasks = store.generationTasks.filter((task) => task.userId !== userId);
      store.generatedImages = store.generatedImages.filter((image) => image.userId !== userId);
      store.imageFavorites = store.imageFavorites.filter((favorite) => favorite.userId !== userId);

      for (const [index, taskId] of taskIds.entries()) {
        const createdAt = new Date(Date.UTC(2026, 6, 17, 12, 0, index)).toISOString();
        store.generationTasks.push(createPaginationTask(taskId, userId, createdAt));
      }

      for (const [index, imageId] of newerImageIds.entries()) {
        const createdAt = new Date(Date.UTC(2026, 6, 17, 10, index, 0)).toISOString();
        store.generatedImages.push(createPaginationImage(imageId, taskIds[0], userId, createdAt));
      }
      for (const [index, imageId] of favoriteImageIds.entries()) {
        const createdAt = new Date(Date.UTC(2025, 0, index + 1, 10, 0, 0)).toISOString();
        store.generatedImages.push(createPaginationImage(imageId, taskIds[0], userId, createdAt));
        store.imageFavorites.push({ userId, imageId, createdAt });
      }
    });

    const unfilteredImages = await get(baseUrl, "/api/images?limit=100&offset=0", demo.session);
    assert.equal(unfilteredImages.data.images.length, 100);
    assert.equal(unfilteredImages.data.pageInfo.total, 108);
    assert.equal(unfilteredImages.data.pageInfo.hasMore, true);
    assert.equal(
      unfilteredImages.data.images.some((image) => favoriteImageIds.includes(image.id)),
      false,
      "older favorites should be outside the unfiltered first page"
    );

    const favoriteFirstPage = await get(baseUrl, "/api/images?favorite=true&limit=2&offset=0", demo.session);
    const favoriteSecondPage = await get(baseUrl, "/api/images?favorite=true&limit=2&offset=2", demo.session);
    assert.deepEqual(favoriteFirstPage.data.pageInfo, {
      offset: 0,
      limit: 2,
      total: 3,
      hasMore: true
    });
    assert.deepEqual(favoriteSecondPage.data.pageInfo, {
      offset: 2,
      limit: 2,
      total: 3,
      hasMore: false
    });
    const returnedFavoriteImages = [...favoriteFirstPage.data.images, ...favoriteSecondPage.data.images];
    const returnedFavoriteIds = returnedFavoriteImages.map((image) => image.id);
    assert.equal(new Set(returnedFavoriteIds).size, favoriteImageIds.length);
    assert.deepEqual(new Set(returnedFavoriteIds), new Set(favoriteImageIds));
    assert.ok(returnedFavoriteImages.every((image) => image.favorite));

    const nonFavoriteImages = await get(baseUrl, "/api/images?favorite=false&limit=5&offset=0", demo.session);
    assert.equal(nonFavoriteImages.data.pageInfo.total, newerImageIds.length);
    assert.ok(nonFavoriteImages.data.images.every((image) => image.favorite === false));

    const firstTaskPage = await get(baseUrl, "/api/generation/tasks?limit=50&offset=0", demo.session);
    const secondTaskPage = await get(baseUrl, "/api/generation/tasks?limit=50&offset=50", demo.session);
    assert.deepEqual(firstTaskPage.data.pageInfo, {
      offset: 0,
      limit: 50,
      total: taskIds.length,
      hasMore: true
    });
    assert.deepEqual(secondTaskPage.data.pageInfo, {
      offset: 50,
      limit: 50,
      total: taskIds.length,
      hasMore: false
    });
    assert.equal(secondTaskPage.data.tasks.length, 5);
    const returnedTaskIds = [...firstTaskPage.data.tasks, ...secondTaskPage.data.tasks].map((task) => task.id);
    assert.equal(new Set(returnedTaskIds).size, taskIds.length);
    assert.deepEqual(new Set(returnedTaskIds), new Set(taskIds));
  } finally {
    api.kill();
    await rm(dir, { recursive: true, force: true });
  }
});

test("api and worker complete generation and enforce admin safety rules", async () => {
  const dir = await mkdtemp(join(tmpdir(), "imagora-api-"));
  const port = 4700 + Math.floor(Math.random() * 400);
  const storePath = join(dir, "store.json");
  const env = {
    ...process.env,
    NODE_ENV: "test",
    API_HOST: "127.0.0.1",
    API_PORT: String(port),
    ALLOW_BEARER_SESSION_AUTH: "false",
    IMAGORA_STORE_PATH: storePath,
    EXPOSE_CAPTCHA_ANSWER_FOR_TESTS: "true",
    ORDER_PENDING_TTL_MINUTES: "30",
    RATE_LIMIT_ORDER_MAX: "1000",
    RATE_LIMIT_ORDER_PAY_MAX: "1000",
    GENERATION_RUNNING_TIMEOUT_MS: "600000",
    WORKER_MAINTENANCE_INTERVAL_MS: "0",
    WORKER_POLL_INTERVAL_MS: "300"
  };
  const api = spawn(process.execPath, ["apps/api/dist/main.js"], { env, stdio: "ignore" });
  const worker = spawn(process.execPath, ["apps/worker/dist/main.js"], { env, stdio: "ignore" });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealth(baseUrl);

    const demo = await login(baseUrl, "demo@imagora.local", "Demo123!");
    const demoSession = demo.session;

    const bearerDenied = await fetch(`${baseUrl}/api/users/me/credits`, {
      headers: {
        Authorization: `Bearer ${demo.sessionValue}`
      }
    });
    const bearerDeniedPayload = await bearerDenied.json();
    assert.equal(bearerDenied.status, 401);
    assert.equal(bearerDeniedPayload.error.code, "UNAUTHORIZED");

    const cookieAuthenticated = await get(baseUrl, "/api/users/me/credits", demoSession);
    assert.ok(cookieAuthenticated.data.account.balance >= 0);

    const blockedOrigin = await fetch(`${baseUrl}/api/generation/quote`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: demoSession,
        Origin: "https://evil.example"
      },
      body: JSON.stringify({
        prompt: "blocked cross origin write",
        style: "poster",
        aspectRatio: "1:1",
        quantity: 1,
        quality: "draft"
      })
    });
    const blockedOriginPayload = await blockedOrigin.json();
    assert.equal(blockedOrigin.status, 403);
    assert.equal(blockedOriginPayload.error.code, "FORBIDDEN");

    const missingOrigin = await fetch(`${baseUrl}/api/generation/quote`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: demoSession
      },
      body: JSON.stringify({
        prompt: "missing origin write",
        style: "poster",
        aspectRatio: "1:1",
        quantity: 1,
        quality: "draft"
      })
    });
    const missingOriginPayload = await missingOrigin.json();
    assert.equal(missingOrigin.status, 403);
    assert.equal(missingOriginPayload.error.code, "FORBIDDEN");

    const nestedWebhookPath = await fetch(`${baseUrl}/api/payments/webhooks/mock/nested`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: "{}"
    });
    const nestedWebhookPayload = await nestedWebhookPath.json();
    assert.equal(nestedWebhookPath.status, 403);
    assert.equal(nestedWebhookPayload.error.code, "FORBIDDEN");

    const invalidUpload = await fetch(`${baseUrl}/api/uploads/reference-images`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: demoSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({
        fileName: "fake.png",
        mimeType: "image/png",
        contentBase64: Buffer.from("not an image").toString("base64")
      })
    });
    const invalidUploadPayload = await invalidUpload.json();
    assert.equal(invalidUpload.status, 400);
    assert.equal(invalidUploadPayload.error.code, "VALIDATION_ERROR");

    const oversizedInvalidUpload = await fetch(`${baseUrl}/api/uploads/reference-images`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: demoSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({
        fileName: "large-invalid.png",
        mimeType: "image/png",
        contentBase64: Buffer.from("not an image".repeat(20_000)).toString("base64")
      })
    });
    const oversizedInvalidUploadPayload = await oversizedInvalidUpload.json();
    assert.equal(oversizedInvalidUpload.status, 400);
    assert.equal(oversizedInvalidUploadPayload.error.code, "VALIDATION_ERROR");

    const uploadedReference = await post(
      baseUrl,
      "/api/uploads/reference-images",
      {
        fileName: "reference.png",
        mimeType: "image/png",
        contentBase64: onePixelPngBase64
      },
      demoSession
    );
    const duplicateReference = await post(
      baseUrl,
      "/api/uploads/reference-images",
      {
        fileName: "reference-copy.png",
        mimeType: "image/png",
        contentBase64: onePixelPngBase64
      },
      demoSession
    );
    assert.equal(uploadedReference.data.referenceImage.width, 1);
    assert.equal(uploadedReference.data.referenceImage.height, 1);
    assert.equal(duplicateReference.data.duplicate, true);
    assert.equal(duplicateReference.data.referenceImage.id, uploadedReference.data.referenceImage.id);

    const otherUser = await register(baseUrl, storePath, {
      email: `intruder-${crypto.randomUUID()}@imagora.local`,
      password: "Intruder123!"
    });
    const otherUserSession = otherUser.session;
    const forbiddenAdminUsers = await fetch(`${baseUrl}/api/admin/users`, {
      headers: {
        Cookie: demoSession
      }
    });
    const forbiddenAdminUsersPayload = await forbiddenAdminUsers.json();
    assert.equal(forbiddenAdminUsers.status, 403);
    assert.equal(forbiddenAdminUsersPayload.error.code, "FORBIDDEN");
    const forbiddenRoleChange = await fetch(`${baseUrl}/api/admin/users/${otherUser.data.user.id}/role`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Cookie: otherUserSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({ role: "ADMIN", reason: "越权测试" })
    });
    assert.equal(forbiddenRoleChange.status, 403);

    const foreignReferenceUse = await fetch(`${baseUrl}/api/generation/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: otherUserSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({
        clientRequestId: crypto.randomUUID(),
        referenceImageId: uploadedReference.data.referenceImage.id,
        prompt: "Use another user reference",
        style: "poster",
        aspectRatio: "1:1",
        quantity: 1,
        quality: "draft"
      })
    });
    const foreignReferencePayload = await foreignReferenceUse.json();
    assert.equal(foreignReferenceUse.status, 404);
    assert.equal(foreignReferencePayload.error.code, "NOT_FOUND");

    const startingCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    const clientRequestId = crypto.randomUUID();
    const generationPayload = {
      clientRequestId,
      prompt: "A clean isometric creative dashboard",
      negativePrompt: "low quality",
      style: "illustration",
      aspectRatio: "1:1",
      quantity: 1,
      quality: "draft",
      model: "gpt-image-2"
    };
    const created = await post(baseUrl, "/api/generation/tasks", generationPayload, demoSession);
    const duplicateCreated = await post(baseUrl, "/api/generation/tasks", generationPayload, demoSession);

    assert.equal(duplicateCreated.data.task.id, created.data.task.id);
    assert.equal(created.data.task.referenceImageId, null);
    assert.equal(created.data.task.modelProvider, "mock");
    assert.equal(created.data.task.modelName, "mock:default");
    assert.equal(duplicateCreated.data.balanceAfter, created.data.balanceAfter);
    assert.equal(created.data.balanceAfter, startingCredits.data.account.balance - created.data.task.creditCost);

    const taskId = created.data.task.id;
    const completed = await waitForTask(baseUrl, demoSession, taskId);
    assert.equal(completed.data.task.status, "SUCCEEDED");
    assert.equal(completed.data.task.modelProvider, "mock");
    assert.equal(completed.data.task.modelName, "mock:default");
    assert.equal(completed.data.images.length, 1);
    const generatedImageId = completed.data.images[0].id;
    assert.equal(completed.data.images[0].publicUrl, "");
    assert.deepEqual(completed.data.images[0].generationMetadata, {
      taskId,
      prompt: generationPayload.prompt,
      negativePrompt: generationPayload.negativePrompt,
      style: generationPayload.style,
      aspectRatio: generationPayload.aspectRatio,
      quality: generationPayload.quality,
      quantity: generationPayload.quantity,
      modelProvider: "mock",
      modelName: "mock:default",
      width: completed.data.task.width,
      height: completed.data.task.height,
      creditCost: completed.data.task.creditCost,
      createdAt: completed.data.task.createdAt
    });
    assert.equal(completed.data.images[0].projectId, null);

    const projectCreated = await post(
      baseUrl,
      "/api/image-projects",
      {
        name: "品牌视觉资产",
        description: "用于管理已确认可复用的品牌生成图"
      },
      demoSession
    );
    assert.equal(projectCreated.data.project.name, "品牌视觉资产");
    assert.equal(projectCreated.data.project.description, "用于管理已确认可复用的品牌生成图");
    assert.equal(projectCreated.data.project.archivedAt, null);
    assert.equal(projectCreated.data.project.imageCount, 0);

    const movedToProject = await post(
      baseUrl,
      `/api/images/${generatedImageId}/project`,
      { projectId: projectCreated.data.project.id },
      demoSession
    );
    assert.equal(movedToProject.data.image.projectId, projectCreated.data.project.id);

    const projectImages = await get(
      baseUrl,
      `/api/images?projectId=${projectCreated.data.project.id}&limit=50`,
      demoSession
    );
    assert.deepEqual(
      projectImages.data.images.map((image) => image.id),
      [generatedImageId]
    );
    assert.equal(projectImages.data.images[0].generationMetadata.prompt, generationPayload.prompt);

    const projectUpdated = await patch(
      baseUrl,
      `/api/image-projects/${projectCreated.data.project.id}`,
      { name: "品牌主视觉", coverImageId: generatedImageId },
      demoSession
    );
    assert.equal(projectUpdated.data.project.name, "品牌主视觉");
    assert.equal(projectUpdated.data.project.coverImageId, generatedImageId);
    assert.equal(projectUpdated.data.project.imageCount, 1);

    const projectList = await get(baseUrl, "/api/image-projects", demoSession);
    assert.ok(projectList.data.projects.some((project) => project.id === projectCreated.data.project.id));
    assert.equal(
      projectList.data.projects.find((project) => project.id === projectCreated.data.project.id).imageCount,
      1
    );

    const foreignMove = await fetch(`${baseUrl}/api/images/${generatedImageId}/project`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: otherUserSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({ projectId: projectCreated.data.project.id })
    });
    const foreignMovePayload = await foreignMove.json();
    assert.equal(foreignMove.status, 404);
    assert.equal(foreignMovePayload.error.code, "NOT_FOUND");

    const archivedProject = await deleteRequest(
      baseUrl,
      `/api/image-projects/${projectCreated.data.project.id}`,
      demoSession
    );
    assert.equal(archivedProject.data.archived, true);
    const projectsAfterArchive = await get(baseUrl, "/api/image-projects", demoSession);
    assert.equal(
      projectsAfterArchive.data.projects.some((project) => project.id === projectCreated.data.project.id),
      false
    );

    const previewUrl = await post(baseUrl, `/api/images/${generatedImageId}/preview-url`, {}, demoSession);
    assert.match(previewUrl.data.url, /^data:image\/svg\+xml/);
    assert.ok(previewUrl.data.expiresAt);

    const downloadUrl = await post(baseUrl, `/api/images/${generatedImageId}/download-url`, {}, demoSession);
    assert.match(downloadUrl.data.url, /^mock-signed:\/\//);
    assert.match(downloadUrl.data.fileName, /^imagora-.+\.svg$/);
    assert.ok(downloadUrl.data.expiresAt);
    const foreignDownload = await fetch(`${baseUrl}/api/images/${generatedImageId}/download-url`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: otherUserSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({})
    });
    const foreignDownloadPayload = await foreignDownload.json();
    assert.equal(foreignDownload.status, 404);
    assert.equal(foreignDownloadPayload.error.code, "NOT_FOUND");
    const foreignPreview = await fetch(`${baseUrl}/api/images/${generatedImageId}/preview-url`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: otherUserSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({})
    });
    const foreignPreviewPayload = await foreignPreview.json();
    assert.equal(foreignPreview.status, 404);
    assert.equal(foreignPreviewPayload.error.code, "NOT_FOUND");
    const foreignFavoriteRemoval = await fetch(`${baseUrl}/api/images/${generatedImageId}/favorite`, {
      method: "DELETE",
      headers: {
        Cookie: otherUserSession,
        Origin: defaultWriteOrigin
      }
    });
    const foreignFavoriteRemovalPayload = await foreignFavoriteRemoval.json();
    assert.equal(foreignFavoriteRemoval.status, 404);
    assert.equal(foreignFavoriteRemovalPayload.error.code, "NOT_FOUND");

    const beforeFailedCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    const failedCreated = await post(
      baseUrl,
      "/api/generation/tasks",
      {
        clientRequestId: crypto.randomUUID(),
        prompt: "A mock provider fail scenario",
        style: "poster",
        aspectRatio: "1:1",
        quantity: 1,
        quality: "draft"
      },
      demoSession
    );
    const failed = await waitForTask(baseUrl, demoSession, failedCreated.data.task.id);
    assert.equal(failed.data.task.status, "FAILED");
    assert.equal(failed.data.task.failureCode, "PROVIDER_FAILED");

    const afterFailedCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    assert.equal(afterFailedCredits.data.account.balance, beforeFailedCredits.data.account.balance);

    await forceStaleRunningTask(storePath, failedCreated.data.task.id);
    const failedAgain = await waitForTask(baseUrl, demoSession, failedCreated.data.task.id);
    assert.equal(failedAgain.data.task.status, "FAILED");

    const storeAfterRefund = await readStore(storePath);
    assert.equal(
      storeAfterRefund.creditLedgerEntries.filter(
        (entry) => entry.sourceId === failedCreated.data.task.id && entry.type === "REFUND"
      ).length,
      1
    );
    assert.equal(
      storeAfterRefund.creditLedgerEntries.filter(
        (entry) => entry.sourceId === failedCreated.data.task.id && entry.type === "SPEND"
      ).length,
      1
    );

    const beforePaymentCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    const missingOrderClientRequestId = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: demoSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({ planId: "starter", paymentProvider: "mock" })
    });
    const missingOrderClientRequestPayload = await missingOrderClientRequestId.json();
    assert.equal(missingOrderClientRequestId.status, 400);
    assert.equal(missingOrderClientRequestPayload.error.code, "VALIDATION_ERROR");

    const orderClientRequestId = crypto.randomUUID();
    const orderCreated = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "mock", clientRequestId: orderClientRequestId },
      demoSession
    );
    const duplicateOrderCreate = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "mock", clientRequestId: orderClientRequestId },
      demoSession
    );
    assert.equal(duplicateOrderCreate.data.order.id, orderCreated.data.order.id);
    const conflictingOrderCreate = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: demoSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({ planId: "creator", paymentProvider: "mock", clientRequestId: orderClientRequestId })
    });
    const conflictingOrderPayload = await conflictingOrderCreate.json();
    assert.equal(conflictingOrderCreate.status, 409);
    assert.equal(conflictingOrderPayload.error.code, "CONFLICT");

    const sharedOrderClientRequestId = crypto.randomUUID();
    const demoSharedOrder = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "mock", clientRequestId: sharedOrderClientRequestId },
      demoSession
    );
    const otherSharedOrder = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "mock", clientRequestId: sharedOrderClientRequestId },
      otherUserSession
    );
    assert.notEqual(otherSharedOrder.data.order.id, demoSharedOrder.data.order.id);
    const demoSharedRetry = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "mock", clientRequestId: sharedOrderClientRequestId },
      demoSession
    );
    assert.equal(demoSharedRetry.data.order.id, demoSharedOrder.data.order.id);

    const providerEventId = `evt_${crypto.randomUUID()}`;
    const webhookPayload = {
      providerEventId,
      orderId: orderCreated.data.order.id,
      orderNo: orderCreated.data.order.orderNo,
      amountCents: orderCreated.data.order.amountCents,
      currency: orderCreated.data.order.currency
    };
    const webhookPaid = await post(baseUrl, "/api/payments/webhooks/mock", webhookPayload);
    const webhookDuplicate = await post(baseUrl, "/api/payments/webhooks/mock", webhookPayload);

    assert.equal(webhookPaid.data.credited, true);
    assert.equal(webhookPaid.data.duplicateEvent, false);
    assert.equal(webhookPaid.data.order.status, "PAID");
    assert.equal(
      webhookPaid.data.balanceAfter,
      beforePaymentCredits.data.account.balance + orderCreated.data.plan.credits
    );
    assert.equal(webhookDuplicate.data.credited, false);
    assert.equal(webhookDuplicate.data.duplicateEvent, true);
    assert.equal(webhookDuplicate.data.balanceAfter, webhookPaid.data.balanceAfter);

    const beforeMismatchCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    const mismatchOrder = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "mock", clientRequestId: crypto.randomUUID() },
      demoSession
    );
    const mismatchWebhook = await post(baseUrl, "/api/payments/webhooks/mock", {
      providerEventId: `evt_${crypto.randomUUID()}`,
      orderId: mismatchOrder.data.order.id,
      orderNo: mismatchOrder.data.order.orderNo,
      amountCents: mismatchOrder.data.order.amountCents + 1,
      currency: mismatchOrder.data.order.currency
    });
    const afterMismatchCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    assert.equal(mismatchWebhook.data.credited, false);
    assert.equal(mismatchWebhook.data.reason, "AMOUNT_MISMATCH");
    assert.equal(mismatchWebhook.data.order.status, "PENDING");
    assert.equal(afterMismatchCredits.data.account.balance, beforeMismatchCredits.data.account.balance);

    const beforeCurrencyMismatchCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    const currencyMismatchOrder = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "mock", clientRequestId: crypto.randomUUID() },
      demoSession
    );
    const currencyMismatchWebhook = await post(baseUrl, "/api/payments/webhooks/mock", {
      providerEventId: `evt_${crypto.randomUUID()}`,
      orderId: currencyMismatchOrder.data.order.id,
      orderNo: currencyMismatchOrder.data.order.orderNo,
      amountCents: currencyMismatchOrder.data.order.amountCents,
      currency: "EUR"
    });
    const afterCurrencyMismatchCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    assert.equal(currencyMismatchWebhook.data.credited, false);
    assert.equal(currencyMismatchWebhook.data.reason, "CURRENCY_MISMATCH");
    assert.equal(currencyMismatchWebhook.data.order.status, "PENDING");
    assert.equal(afterCurrencyMismatchCredits.data.account.balance, beforeCurrencyMismatchCredits.data.account.balance);

    const beforeOrderNoMismatchCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    const orderNoMismatchOrder = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "mock", clientRequestId: crypto.randomUUID() },
      demoSession
    );
    const orderNoMismatchWebhook = await post(baseUrl, "/api/payments/webhooks/mock", {
      providerEventId: `evt_${crypto.randomUUID()}`,
      orderId: orderNoMismatchOrder.data.order.id,
      orderNo: "IM-TAMPERED-ORDER-NO",
      amountCents: orderNoMismatchOrder.data.order.amountCents,
      currency: orderNoMismatchOrder.data.order.currency
    });
    const afterOrderNoMismatchCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    assert.equal(orderNoMismatchWebhook.data.credited, false);
    assert.equal(orderNoMismatchWebhook.data.reason, "ORDER_NO_MISMATCH");
    assert.equal(orderNoMismatchWebhook.data.order.status, "PENDING");
    assert.equal(afterOrderNoMismatchCredits.data.account.balance, beforeOrderNoMismatchCredits.data.account.balance);

    const storeAfterPayment = await readStore(storePath);
    assert.equal(
      storeAfterPayment.paymentEvents.filter((event) => event.providerEventId === providerEventId).length,
      1
    );
    assert.equal(
      storeAfterPayment.creditLedgerEntries.filter(
        (entry) =>
          entry.sourceId === orderCreated.data.order.id &&
          entry.idempotencyKey === `order-grant:${orderCreated.data.order.id}`
      ).length,
      1
    );

    const admin = await login(baseUrl, "admin@imagora.local", "Admin123!");
    const adminSession = admin.session;

    const refundOrder = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "mock", clientRequestId: crypto.randomUUID() },
      demoSession
    );
    const refundWebhookPayload = {
      providerEventId: `evt_${crypto.randomUUID()}`,
      orderId: refundOrder.data.order.id,
      orderNo: refundOrder.data.order.orderNo,
      amountCents: refundOrder.data.order.amountCents,
      currency: refundOrder.data.order.currency
    };
    const refundOrderPaid = await post(baseUrl, "/api/payments/webhooks/mock", refundWebhookPayload);
    assert.equal(refundOrderPaid.data.order.status, "PAID");

    const nonAdminRefund = await fetch(`${baseUrl}/api/admin/orders/${refundOrder.data.order.id}/refund`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: demoSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({
        reason: "QA non admin refund",
        confirm: true,
        clientRequestId: crypto.randomUUID()
      })
    });
    const nonAdminRefundPayload = await nonAdminRefund.json();
    assert.equal(nonAdminRefund.status, 403);
    assert.equal(nonAdminRefundPayload.error.code, "FORBIDDEN");

    const pendingRefundOrder = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "mock", clientRequestId: crypto.randomUUID() },
      demoSession
    );
    const pendingRefund = await fetch(`${baseUrl}/api/admin/orders/${pendingRefundOrder.data.order.id}/refund`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({
        reason: "QA pending refund",
        confirm: true,
        clientRequestId: crypto.randomUUID()
      })
    });
    const pendingRefundPayload = await pendingRefund.json();
    assert.equal(pendingRefund.status, 400);
    assert.equal(pendingRefundPayload.error.code, "ORDER_NOT_REFUNDABLE");

    await markOrderExpired(storePath, pendingRefundOrder.data.order.id);
    await get(baseUrl, "/api/orders", demoSession);
    const closedRefund = await fetch(`${baseUrl}/api/admin/orders/${pendingRefundOrder.data.order.id}/refund`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({
        reason: "QA closed refund",
        confirm: true,
        clientRequestId: crypto.randomUUID()
      })
    });
    const closedRefundPayload = await closedRefund.json();
    assert.equal(closedRefund.status, 400);
    assert.equal(closedRefundPayload.error.code, "ORDER_NOT_REFUNDABLE");

    const beforeAdminRefundCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    const refundedOrder = await post(
      baseUrl,
      `/api/admin/orders/${refundOrder.data.order.id}/refund`,
      {
        reason: "QA order refund",
        confirm: true,
        clientRequestId: crypto.randomUUID()
      },
      adminSession
    );
    assert.equal(refundedOrder.data.order.status, "REFUNDED");
    assert.equal(refundedOrder.data.refundId, `mock_re_${refundOrder.data.order.id}`);
    assert.equal(refundedOrder.data.refundedAmountCents, refundOrder.data.order.amountCents);
    assert.equal(
      refundedOrder.data.balanceAfter,
      beforeAdminRefundCredits.data.account.balance - refundOrder.data.plan.credits
    );

    const storeAfterAdminRefund = await readStore(storePath);
    const storedRefundedOrder = storeAfterAdminRefund.orders.find((order) => order.id === refundOrder.data.order.id);
    assert.ok(storedRefundedOrder);
    assert.equal(storedRefundedOrder.status, "REFUNDED");
    const refundLedgerEntries = storeAfterAdminRefund.creditLedgerEntries.filter(
      (entry) =>
        entry.sourceId === refundOrder.data.order.id &&
        entry.idempotencyKey === `order-refund:${refundOrder.data.order.id}`
    );
    assert.equal(refundLedgerEntries.length, 1);
    assert.equal(refundLedgerEntries[0].type, "GRANT");
    assert.equal(refundLedgerEntries[0].sourceType, "ORDER");
    assert.equal(refundLedgerEntries[0].amount, -refundOrder.data.plan.credits);
    assert.equal(refundLedgerEntries[0].balanceAfter, refundedOrder.data.balanceAfter);
    const refundPaymentEvents = storeAfterAdminRefund.paymentEvents.filter(
      (event) => event.orderId === refundOrder.data.order.id && event.eventType === "payment.refunded"
    );
    assert.equal(refundPaymentEvents.length, 1);
    assert.equal(refundPaymentEvents[0].provider, "mock");
    assert.equal(refundPaymentEvents[0].payload.reason, "QA order refund");
    assert.equal(refundPaymentEvents[0].payload.refundId, `mock_re_${refundOrder.data.order.id}`);
    assert.equal(refundPaymentEvents[0].payload.amountCents, refundOrder.data.order.amountCents);
    assert.equal(refundPaymentEvents[0].payload.refundedCredits, refundOrder.data.plan.credits);
    const refundAuditEntries = storeAfterAdminRefund.adminAuditLogs.filter(
      (entry) =>
        entry.action === "order.refund" &&
        entry.targetType === "ORDER" &&
        entry.targetId === refundOrder.data.order.id &&
        entry.reason === "QA order refund"
    );
    assert.equal(refundAuditEntries.length, 1);

    const duplicateRefund = await fetch(`${baseUrl}/api/admin/orders/${refundOrder.data.order.id}/refund`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({
        reason: "QA duplicate refund",
        confirm: true,
        clientRequestId: crypto.randomUUID()
      })
    });
    const duplicateRefundPayload = await duplicateRefund.json();
    assert.equal(duplicateRefund.status, 400);
    assert.equal(duplicateRefundPayload.error.code, "ORDER_ALREADY_REFUNDED");
    const storeAfterDuplicateRefund = await readStore(storePath);
    assert.equal(
      storeAfterDuplicateRefund.creditLedgerEntries.filter(
        (entry) =>
          entry.sourceId === refundOrder.data.order.id &&
          entry.idempotencyKey === `order-refund:${refundOrder.data.order.id}`
      ).length,
      refundLedgerEntries.length
    );
    assert.equal(
      storeAfterDuplicateRefund.paymentEvents.filter(
        (event) => event.orderId === refundOrder.data.order.id && event.eventType === "payment.refunded"
      ).length,
      refundPaymentEvents.length
    );
    assert.equal(
      storeAfterDuplicateRefund.adminAuditLogs.filter(
        (entry) => entry.action === "order.refund" && entry.targetId === refundOrder.data.order.id
      ).length,
      refundAuditEntries.length
    );

    await removeOrderCreditGrant(storePath, orderCreated.data.order.id);
    const corruptedPaymentCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    assert.equal(
      corruptedPaymentCredits.data.account.balance,
      webhookPaid.data.balanceAfter - orderCreated.data.plan.credits
    );

    const paidOrderReconciliation = await post(
      baseUrl,
      "/api/admin/maintenance/reconcile",
      { reason: "补发已支付订单积分" },
      adminSession
    );
    assert.equal(paidOrderReconciliation.data.maintenance.reconciledPaidOrders, 1);
    const restoredPaymentCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    assert.equal(restoredPaymentCredits.data.account.balance, webhookPaid.data.balanceAfter);
    const storeAfterPaidOrderReconcile = await readStore(storePath);
    assert.equal(
      storeAfterPaidOrderReconcile.orders.find((order) => order.id === refundOrder.data.order.id).status,
      "REFUNDED",
      "Historical payment success events must not reopen a refunded order"
    );
    assert.equal(
      storeAfterPaidOrderReconcile.creditLedgerEntries.filter(
        (entry) =>
          entry.sourceId === orderCreated.data.order.id &&
          entry.idempotencyKey === `order-grant:${orderCreated.data.order.id}`
      ).length,
      1
    );
    assert.ok(
      storeAfterPaidOrderReconcile.adminAuditLogs.some(
        (entry) => entry.action === "maintenance.reconcile" && entry.reason === "补发已支付订单积分"
      )
    );

    const duplicateReconciliation = await post(
      baseUrl,
      "/api/admin/maintenance/reconcile",
      { reason: "确认没有重复补发" },
      adminSession
    );
    assert.equal(duplicateReconciliation.data.maintenance.reconciledPaidOrders, 0);

    const eventBackfillOrder = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "mock", clientRequestId: crypto.randomUUID() },
      demoSession
    );
    const beforeEventBackfillCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    await seedSucceededPaymentEvent(
      storePath,
      eventBackfillOrder.data.order.id,
      `evt_${crypto.randomUUID()}`,
      eventBackfillOrder.data.order.amountCents
    );
    const eventBackfillReconciliation = await post(
      baseUrl,
      "/api/admin/maintenance/reconcile",
      { reason: "回补漏记支付事件" },
      adminSession
    );
    assert.equal(eventBackfillReconciliation.data.maintenance.reconciledPaymentEvents, 1);
    assert.equal(eventBackfillReconciliation.data.maintenance.reconciledPaidOrders, 1);
    const afterEventBackfillCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    assert.equal(
      afterEventBackfillCredits.data.account.balance,
      beforeEventBackfillCredits.data.account.balance + eventBackfillOrder.data.plan.credits
    );

    const expiredOrder = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "mock", clientRequestId: crypto.randomUUID() },
      demoSession
    );
    await markOrderExpired(storePath, expiredOrder.data.order.id);
    const ordersAfterExpiry = await get(baseUrl, "/api/orders", demoSession);
    assert.ok(ordersAfterExpiry.data.maintenance.closedExpiredOrders >= 1);
    const expiredAfterMaintenance = ordersAfterExpiry.data.orders.find(
      (order) => order.id === expiredOrder.data.order.id
    );
    assert.ok(expiredAfterMaintenance);
    assert.equal(expiredAfterMaintenance.status, "CLOSED");
    const closedPay = await fetch(`${baseUrl}/api/orders/${expiredOrder.data.order.id}/pay`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: demoSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({})
    });
    const closedPayPayload = await closedPay.json();
    assert.equal(closedPay.status, 400);
    assert.equal(closedPayPayload.error.code, "ORDER_NOT_PAYABLE");

    const lateWebhookOrder = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "mock", clientRequestId: crypto.randomUUID() },
      demoSession
    );
    const beforeLateWebhookCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    await markOrderExpired(storePath, lateWebhookOrder.data.order.id);
    await get(baseUrl, "/api/orders", demoSession);
    const lateWebhookPaid = await post(baseUrl, "/api/payments/webhooks/mock", {
      providerEventId: `evt_${crypto.randomUUID()}`,
      orderId: lateWebhookOrder.data.order.id,
      orderNo: lateWebhookOrder.data.order.orderNo,
      amountCents: lateWebhookOrder.data.order.amountCents,
      currency: lateWebhookOrder.data.order.currency
    });
    assert.equal(lateWebhookPaid.data.credited, true);
    assert.equal(lateWebhookPaid.data.order.status, "PAID");
    assert.equal(
      lateWebhookPaid.data.balanceAfter,
      beforeLateWebhookCredits.data.account.balance + lateWebhookOrder.data.plan.credits
    );

    const adminUserSearch = await get(baseUrl, "/api/admin/users?search=demo%40imagora.local&limit=5", adminSession);
    assert.ok(adminUserSearch.data.users.some((user) => user.id === demo.data.user.id));
    assert.equal(adminUserSearch.data.total, 1);
    const sortedUsers = await get(baseUrl, "/api/admin/users?limit=100&sortBy=balance&direction=asc", adminSession);
    const nextUser = await get(baseUrl, "/api/admin/users?offset=1&limit=1&sortBy=balance&direction=asc", adminSession);
    assert.ok(sortedUsers.data.total >= 3);
    assert.equal(nextUser.data.total, sortedUsers.data.total);
    assert.deepEqual(nextUser.data.users, sortedUsers.data.users.slice(1, 2));
    assert.ok(sortedUsers.data.users.every((user, i, all) => i === 0 || all[i - 1].balance <= user.balance));
    const idSearch = `/api/admin/users?role=USER&status=ACTIVE&search=${demo.data.user.id.toUpperCase()}`;
    const verified = Boolean(adminUserSearch.data.users[0].emailVerifiedAt);
    const matchingUsers = await get(baseUrl, `${idSearch}&emailVerified=${verified}`, adminSession);
    assert.equal(matchingUsers.data.total, 1);
    assert.equal(matchingUsers.data.users[0].id, demo.data.user.id);
    const unmatchingUsers = await get(baseUrl, `${idSearch}&emailVerified=${!verified}`, adminSession);
    assert.deepEqual(unmatchingUsers.data, { users: [], total: 0 });
    const emptyPage = await get(baseUrl, `${idSearch}&offset=1`, adminSession);
    assert.deepEqual(emptyPage.data, { users: [], total: 1 });

    const promotedOtherUser = await patch(
      baseUrl,
      `/api/admin/users/${otherUser.data.user.id}/role`,
      { role: "ADMIN", reason: "授予管理员权限测试" },
      adminSession
    );
    assert.equal(promotedOtherUser.data.user.role, "ADMIN");
    const promotedAdminAccess = await fetch(`${baseUrl}/api/admin/users`, {
      headers: { Cookie: otherUserSession }
    });
    assert.equal(promotedAdminAccess.status, 200);

    for (const target of [admin.data.user, otherUser.data.user]) {
      const path = `/api/admin/users/${target.id}/credits/adjust`;
      const expectedBalance = sortedUsers.data.users.find((user) => user.id === target.id).balance;
      const change = { expectedBalance, amount: 5, reason: "测试管理员余额修改", clientRequestId: crypto.randomUUID() };
      assert.equal((await postRaw(baseUrl, path, change, demoSession)).status, 403);
      const adjusted = await post(baseUrl, path, change, adminSession);
      assert.equal(adjusted.data.account.balance, expectedBalance + 5);
      const replay = await post(baseUrl, path, change, adminSession);
      assert.equal(replay.data.account.balance, expectedBalance + 5);
      const stale = await postRaw(baseUrl, path, { ...change, clientRequestId: crypto.randomUUID() }, adminSession);
      assert.equal(stale.status, 409);
      assert.equal(stale.payload.error.code, "CONFLICT");
      const details = await get(baseUrl, `/api/admin/users/${target.id}`, adminSession);
      assert.equal(details.data.account.balance, expectedBalance + 5);
    }

    const selfRoleChange = await fetch(`${baseUrl}/api/admin/users/${admin.data.user.id}/role`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({ role: "USER", reason: "防止管理员自行降权" })
    });
    const selfRoleChangePayload = await selfRoleChange.json();
    assert.equal(selfRoleChange.status, 400);
    assert.equal(selfRoleChangePayload.error.code, "VALIDATION_ERROR");

    const demotedOtherUser = await patch(
      baseUrl,
      `/api/admin/users/${otherUser.data.user.id}/role`,
      { role: "USER", reason: "撤销管理员权限测试" },
      adminSession
    );
    assert.equal(demotedOtherUser.data.user.role, "USER");
    const revokedAdminAccess = await fetch(`${baseUrl}/api/admin/users`, {
      headers: { Cookie: otherUserSession }
    });
    assert.equal(revokedAdminAccess.status, 403);

    const suspendedUser = await patch(
      baseUrl,
      `/api/admin/users/${otherUser.data.user.id}/status`,
      { status: "SUSPENDED", reason: "账号异常需要暂停" },
      adminSession
    );
    assert.equal(suspendedUser.data.user.status, "SUSPENDED");
    const suspendedUsers = await get(baseUrl, "/api/admin/users?status=SUSPENDED&limit=10", adminSession);
    assert.ok(suspendedUsers.data.users.some((user) => user.id === otherUser.data.user.id));
    assert.ok(suspendedUsers.data.users.every((user) => user.status === "SUSPENDED"));
    await patch(
      baseUrl,
      `/api/admin/users/${otherUser.data.user.id}/status`,
      { status: "ACTIVE", reason: "确认恢复正常使用" },
      adminSession
    );

    const beforeAdminAdjustment = await get(baseUrl, "/api/users/me/credits", demoSession);
    const adjustRequestId = "qa-adjust-idem-0001";
    const adjustedCredits = await post(
      baseUrl,
      `/api/admin/users/${demo.data.user.id}/credits/adjust`,
      { amount: 17, reason: "QA manual adjustment", clientRequestId: adjustRequestId },
      adminSession
    );
    assert.equal(adjustedCredits.data.account.balance, beforeAdminAdjustment.data.account.balance + 17);
    const adjustedList = await get(baseUrl, `/api/admin/users?search=${demo.data.user.id}`, adminSession);
    assert.equal(adjustedList.data.users[0].balance, adjustedCredits.data.account.balance);
    const ledgerAfterAdjustment = await get(baseUrl, "/api/users/me/credit-ledger?limit=100", demoSession);
    assert.ok(
      ledgerAfterAdjustment.data.entries.some(
        (entry) =>
          entry.type === "ADJUST" &&
          entry.amount === 17 &&
          entry.balanceAfter === adjustedCredits.data.account.balance &&
          entry.remark === "QA manual adjustment"
      )
    );

    // 重复提交同一 clientRequestId 不得叠加扣加积分，也不得重复写审计
    const replayedAdjustment = await post(
      baseUrl,
      `/api/admin/users/${demo.data.user.id}/credits/adjust`,
      { amount: 17, reason: "QA manual adjustment", clientRequestId: adjustRequestId },
      adminSession
    );
    assert.equal(replayedAdjustment.data.account.balance, adjustedCredits.data.account.balance);
    const ledgerAfterReplay = await get(baseUrl, "/api/users/me/credit-ledger?limit=100", demoSession);
    const adjustEntriesForKey = ledgerAfterReplay.data.entries.filter(
      (entry) => entry.type === "ADJUST" && entry.amount === 17 && entry.remark === "QA manual adjustment"
    );
    assert.equal(adjustEntriesForKey.length, 1);
    const adjustAuditLogs = await get(
      baseUrl,
      `/api/admin/audit-logs?action=user.credits.adjust&targetId=${demo.data.user.id}&limit=100`,
      adminSession
    );
    assert.equal(adjustAuditLogs.data.logs.filter((log) => log.reason === "QA manual adjustment").length, 1);

    const createdPlan = await post(
      baseUrl,
      "/api/admin/plans",
      {
        name: "QA Pack",
        description: "Automated admin plan",
        priceCents: 1234,
        currency: "CNY",
        credits: 345,
        validDays: 45,
        status: "ACTIVE",
        sortOrder: 77,
        reason: "新增测试套餐"
      },
      adminSession
    );
    assert.equal(createdPlan.data.plan.status, "ACTIVE");
    const publicPlansAfterCreate = await get(baseUrl, "/api/plans", demoSession);
    assert.ok(publicPlansAfterCreate.data.plans.some((plan) => plan.id === createdPlan.data.plan.id));

    const disabledPlan = await patch(
      baseUrl,
      `/api/admin/plans/${createdPlan.data.plan.id}`,
      { priceCents: 1599, credits: 420, status: "INACTIVE", sortOrder: 8, reason: "更新套餐定价" },
      adminSession
    );
    assert.equal(disabledPlan.data.plan.priceCents, 1599);
    assert.equal(disabledPlan.data.plan.credits, 420);
    assert.equal(disabledPlan.data.plan.status, "INACTIVE");
    const publicPlansAfterDisable = await get(baseUrl, "/api/plans", demoSession);
    assert.ok(!publicPlansAfterDisable.data.plans.some((plan) => plan.id === createdPlan.data.plan.id));
    const reactivatedPlan = await patch(
      baseUrl,
      `/api/admin/plans/${createdPlan.data.plan.id}`,
      { status: "ACTIVE", reason: "恢复套餐售卖" },
      adminSession
    );
    assert.equal(reactivatedPlan.data.plan.status, "ACTIVE");

    const succeededTasks = await get(baseUrl, "/api/admin/generation/tasks?status=SUCCEEDED&limit=5", adminSession);
    assert.ok(succeededTasks.data.tasks.some((task) => task.id === taskId));
    assert.ok(succeededTasks.data.tasks.every((task) => task.status === "SUCCEEDED"));

    const adminTaskDetail = await get(baseUrl, `/api/admin/generation/tasks/${taskId}`, adminSession);
    assert.equal(adminTaskDetail.data.task.id, taskId);
    assert.equal(adminTaskDetail.data.user.id, demo.data.user.id);
    assert.ok(adminTaskDetail.data.images.some((image) => image.id === generatedImageId));

    const futureCreatedFrom = encodeURIComponent("2999-01-01T00:00:00.000Z");
    const futureTasks = await get(
      baseUrl,
      `/api/admin/generation/tasks?status=SUCCEEDED&userId=${demo.data.user.id}&createdFrom=${futureCreatedFrom}&limit=10`,
      adminSession
    );
    assert.equal(futureTasks.data.tasks.length, 0);

    const paidOrders = await get(baseUrl, "/api/admin/orders?status=PAID&limit=10", adminSession);
    assert.ok(paidOrders.data.orders.every((order) => order.status === "PAID"));

    const paidOrderByNumber = await get(
      baseUrl,
      `/api/admin/orders?status=PAID&userId=${demo.data.user.id}&orderNo=${encodeURIComponent(orderCreated.data.order.orderNo)}&limit=20`,
      adminSession
    );
    assert.deepEqual(
      paidOrderByNumber.data.orders.map((order) => order.id),
      [orderCreated.data.order.id]
    );

    const adminOrderDetail = await get(baseUrl, `/api/admin/orders/${orderCreated.data.order.id}`, adminSession);
    assert.equal(adminOrderDetail.data.order.id, orderCreated.data.order.id);
    assert.equal(adminOrderDetail.data.user.id, demo.data.user.id);
    assert.equal(adminOrderDetail.data.plan.id, orderCreated.data.plan.id);

    const hiddenImage = await patch(
      baseUrl,
      `/api/admin/images/${generatedImageId}/visibility`,
      { visibility: "HIDDEN", reason: "隐藏测试图片" },
      adminSession
    );
    assert.equal(hiddenImage.data.image.visibility, "HIDDEN");
    const hiddenImages = await get(baseUrl, "/api/admin/images?visibility=HIDDEN&limit=10", adminSession);
    assert.ok(hiddenImages.data.images.some((image) => image.id === generatedImageId));
    assert.ok(hiddenImages.data.images.every((image) => image.visibility === "HIDDEN"));
    const adminImageDetail = await get(baseUrl, `/api/admin/images/${generatedImageId}`, adminSession);
    assert.equal(adminImageDetail.data.image.id, generatedImageId);
    assert.equal(adminImageDetail.data.user.id, demo.data.user.id);
    assert.equal(adminImageDetail.data.task.id, taskId);
    const futureHiddenImages = await get(
      baseUrl,
      `/api/admin/images?visibility=HIDDEN&userId=${demo.data.user.id}&createdFrom=${futureCreatedFrom}&limit=10`,
      adminSession
    );
    assert.equal(futureHiddenImages.data.images.length, 0);
    const visibleImagesAfterHide = await get(baseUrl, "/api/images?limit=50", demoSession);
    assert.ok(!visibleImagesAfterHide.data.images.some((image) => image.id === generatedImageId));
    const hiddenTaskDetail = await get(baseUrl, `/api/generation/tasks/${taskId}`, demoSession);
    assert.ok(!hiddenTaskDetail.data.images.some((image) => image.id === generatedImageId));
    for (const [method, path] of [
      ["GET", `/api/images/${generatedImageId}`],
      ["POST", `/api/images/${generatedImageId}/preview-url`],
      ["POST", `/api/images/${generatedImageId}/download-url`]
    ]) {
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          ...sessionHeaders(demoSession),
          ...(method === "POST" ? { "Content-Type": "application/json", Origin: defaultWriteOrigin } : {})
        },
        ...(method === "POST" ? { body: JSON.stringify({}) } : {})
      });
      const payload = await response.json();
      assert.equal(response.status, 404, `${method} ${path} should hide the image`);
      assert.equal(payload.error.code, "NOT_FOUND");
    }

    const selfSuspend = await fetch(`${baseUrl}/api/admin/users/${admin.data.user.id}/status`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({ status: "SUSPENDED", reason: "防止误封自己" })
    });
    const selfSuspendPayload = await selfSuspend.json();
    assert.equal(selfSuspend.status, 400);
    assert.equal(selfSuspendPayload.error.code, "VALIDATION_ERROR");

    const auditLogs = await get(baseUrl, "/api/admin/audit-logs", adminSession);
    for (const action of [
      "user.role.update",
      "user.status.update",
      "user.credits.adjust",
      "plan.create",
      "plan.update",
      "image.visibility.update"
    ]) {
      assert.ok(
        auditLogs.data.logs.some((entry) => entry.action === action),
        `Missing audit action: ${action}`
      );
    }
    for (const [action, reason] of [
      ["maintenance.reconcile", "补发已支付订单积分"],
      ["maintenance.reconcile", "回补漏记支付事件"],
      ["user.role.update", "授予管理员权限测试"],
      ["user.role.update", "撤销管理员权限测试"],
      ["user.status.update", "确认恢复正常使用"],
      ["user.credits.adjust", "QA manual adjustment"],
      ["plan.create", "新增测试套餐"],
      ["plan.update", "恢复套餐售卖"],
      ["image.visibility.update", "隐藏测试图片"]
    ]) {
      assert.ok(
        auditLogs.data.logs.some((entry) => entry.action === action && entry.reason === reason),
        `Missing audit reason for ${action}: ${reason}`
      );
    }
    const imageAuditLogs = await get(
      baseUrl,
      `/api/admin/audit-logs?action=image.visibility.update&targetType=IMAGE&targetId=${generatedImageId}&limit=20`,
      adminSession
    );
    assert.ok(imageAuditLogs.data.logs.length >= 1);
    assert.ok(
      imageAuditLogs.data.logs.every(
        (entry) =>
          entry.action === "image.visibility.update" &&
          entry.targetType === "IMAGE" &&
          entry.targetId === generatedImageId
      )
    );

    const metrics = await get(baseUrl, "/api/admin/metrics", adminSession);
    assert.ok(metrics.data.http.requestsTotal > 0);
    assert.ok(metrics.data.domain.tasksByStatus.SUCCEEDED >= 1);
    assert.ok(metrics.data.domain.generationFailureRate > 0);
    assert.ok(metrics.data.domain.averageQueueWaitMs >= 0);
    assert.ok(metrics.data.domain.referenceImagesTotal >= 1);
    assert.ok(metrics.data.domain.paymentEventsTotal >= 2);
    assert.ok(metrics.data.domain.paymentFailuresTotal >= 3);
    assert.ok(metrics.data.domain.refundFailuresTotal >= 0);
    assert.ok(metrics.data.alerts.some((alert) => alert.id === "generation.failure-rate"));
    assert.ok(metrics.data.alerts.some((alert) => alert.id === "payments.amount-mismatch"));
    assert.ok(
      metrics.data.alertNotifications.some(
        (notification) =>
          notification.alertId === "generation.failure-rate" &&
          notification.channel === "local" &&
          notification.status === "SENT"
      )
    );
    assert.ok(
      metrics.data.alertNotifications.some(
        (notification) =>
          notification.alertId === "payments.amount-mismatch" &&
          notification.channel === "local" &&
          notification.status === "SENT"
      )
    );
    const generationIncident = metrics.data.recentIncidents.find(
      (incident) => incident.taskId === failedCreated.data.task.id && incident.errorCode === "PROVIDER_FAILED"
    );
    assert.ok(generationIncident);
    assert.equal(generationIncident.area, "generation");
    assert.equal(generationIncident.status, "OPEN");
    assert.equal(generationIncident.errorCode, "PROVIDER_FAILED");
    assert.equal(generationIncident.userId, demo.data.user.id);
    const paymentIncident = metrics.data.recentIncidents.find(
      (incident) => incident.orderId === mismatchOrder.data.order.id
    );
    assert.ok(paymentIncident);
    assert.equal(paymentIncident.area, "payments");
    assert.equal(paymentIncident.status, "OPEN");
    assert.equal(paymentIncident.errorCode, "AMOUNT_MISMATCH");
    assert.equal(paymentIncident.requestId, mismatchWebhook.requestId);
    assert.equal(JSON.stringify(metrics.data.recentIncidents).includes("Demo123!"), false);
    assert.equal(JSON.stringify(metrics.data.recentIncidents).includes("Admin123!"), false);
    assert.equal(JSON.stringify(selfSuspendPayload).includes("stack"), false);

    await post(
      baseUrl,
      "/api/admin/safety-rules",
      { term: "blockedtest", action: "BLOCK", status: "ACTIVE" },
      adminSession
    );
    const blocked = await fetch(`${baseUrl}/api/generation/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: demoSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({
        clientRequestId: crypto.randomUUID(),
        prompt: "blockedtest creative brief",
        style: "poster",
        aspectRatio: "1:1",
        quantity: 1,
        quality: "draft"
      })
    });
    const blockedPayload = await blocked.json();
    assert.equal(blocked.status, 400);
    assert.equal(blockedPayload.error.code, "CONTENT_BLOCKED");

    await post(
      baseUrl,
      "/api/admin/safety-rules",
      { term: "reviewtest", action: "REVIEW", status: "ACTIVE" },
      adminSession
    );
    const reviewRequired = await fetch(`${baseUrl}/api/generation/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: demoSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({
        clientRequestId: crypto.randomUUID(),
        prompt: "reviewtest creative brief",
        style: "poster",
        aspectRatio: "1:1",
        quantity: 1,
        quality: "draft"
      })
    });
    const reviewRequiredPayload = await reviewRequired.json();
    assert.equal(reviewRequired.status, 400);
    assert.equal(reviewRequiredPayload.error.code, "CONTENT_REVIEW_REQUIRED");
    assert.equal(reviewRequiredPayload.error.details.status, "REVIEW_REQUIRED");

    const reviewQueue = await get(baseUrl, "/api/admin/safety-events?status=REVIEW_REQUIRED&limit=10", adminSession);
    const reviewEvent = reviewQueue.data.events.find((event) => event.reasonCode === "LOCAL_REVIEW_HIT");
    assert.ok(reviewEvent, `Missing review event in ${JSON.stringify(reviewQueue.data.events)}`);
    assert.equal(reviewEvent.status, "REVIEW_REQUIRED");
    assert.equal(reviewEvent.provider, "local-rules");

    const submittedAppeal = await post(
      baseUrl,
      "/api/safety-appeals",
      { safetyEventId: reviewEvent.id, reason: "这是合规产品海报测试内容，请人工复核误判。" },
      demoSession
    );
    assert.equal(submittedAppeal.data.appeal.status, "PENDING");
    assert.equal(submittedAppeal.data.appeal.safetyEventId, reviewEvent.id);

    const duplicateAppeal = await fetch(`${baseUrl}/api/safety-appeals`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: demoSession,
        Origin: defaultWriteOrigin
      },
      body: JSON.stringify({
        safetyEventId: reviewEvent.id,
        reason: "重复提交同一个待处理申诉应该被拒绝。"
      })
    });
    const duplicateAppealPayload = await duplicateAppeal.json();
    assert.equal(duplicateAppeal.status, 409);
    assert.equal(duplicateAppealPayload.error.code, "CONFLICT");

    const ownAppeals = await get(baseUrl, "/api/safety-appeals", demoSession);
    assert.ok(ownAppeals.data.appeals.some((appeal) => appeal.id === submittedAppeal.data.appeal.id));

    const pendingAppeals = await get(baseUrl, "/api/admin/safety-appeals?status=PENDING&limit=10", adminSession);
    assert.ok(pendingAppeals.data.appeals.some((appeal) => appeal.id === submittedAppeal.data.appeal.id));

    const reviewedAppeal = await patch(
      baseUrl,
      `/api/admin/safety-appeals/${submittedAppeal.data.appeal.id}`,
      { status: "APPROVED", adminNote: "确认是误判，允许后续调整提示词重试。" },
      adminSession
    );
    assert.equal(reviewedAppeal.data.appeal.status, "APPROVED");
    assert.ok(reviewedAppeal.data.appeal.resolvedAt);

    const appealAuditLogs = await get(
      baseUrl,
      `/api/admin/audit-logs?action=safety-appeal.review&targetType=SAFETY_APPEAL&targetId=${submittedAppeal.data.appeal.id}&limit=5`,
      adminSession
    );
    assert.ok(appealAuditLogs.data.logs.some((entry) => entry.reason === "确认是误判，允许后续调整提示词重试。"));

    const reviewedEvent = await patch(
      baseUrl,
      `/api/admin/safety-events/${reviewEvent.id}`,
      { status: "PASSED", reason: "人工复核通过" },
      adminSession
    );
    assert.equal(reviewedEvent.data.event.status, "PASSED");
    const reviewAuditLogs = await get(
      baseUrl,
      `/api/admin/audit-logs?action=safety-event.review&targetType=SAFETY_EVENT&targetId=${reviewEvent.id}&limit=5`,
      adminSession
    );
    assert.ok(reviewAuditLogs.data.logs.some((entry) => entry.reason === "人工复核通过"));
  } finally {
    api.kill();
    worker.kill();
    await rm(dir, { recursive: true, force: true });
  }
});

test("动态目录任务跨进程固化计费与路由，按张数固定 10 积分且错误分辨率全额退款", async () => {
  const dir = await mkdtemp(join(tmpdir(), "imagora-api-discovery-"));
  const port = await reserveUnusedPort();
  const { createRequire } = await import("node:module");
  const sharp = createRequire(new URL("../apps/worker/package.json", import.meta.url))("sharp");
  const fourK = (
    await sharp({ create: { width: 4096, height: 4096, channels: 3, background: "#999999" } })
      .png()
      .toBuffer()
  ).toString("base64");
  const modelNames = [
    "Nano Banana 2",
    "Nano Banana 2 Lite",
    "Nano Banana Pro",
    "gpt-image-2",
    "gpt-image-2-4k",
    "grok-imagine-image-2.0",
    "grok-imagine-image-pro"
  ];
  const gateway = createFakeOpenAiServer(
    [
      ...modelNames.map(() => ({
        status: 200,
        body: (request) => ({ data: [{ b64_json: request.model === "gpt-image-2-4k" ? fourK : onePixelPngBase64 }] })
      })),
      { status: 200, body: { data: [{ b64_json: onePixelPngBase64 }] } }
    ],
    {
      data: modelNames.map((id) => ({
        id,
        supported_endpoint_types: ["image-generation", "openai"],
        supported_aspect_ratios: ["1:1"]
      }))
    }
  );
  await gateway.listen();
  const backupGateway = createFakeOpenAiServer([{ status: 200, body: { data: [{ b64_json: onePixelPngBase64 }] } }], {
    data: [
      {
        id: "Backup Image Model",
        supported_endpoint_types: ["image-generation"],
        supported_aspect_ratios: ["1:1", "4:5"]
      }
    ]
  });
  await backupGateway.listen();
  const config = [
    {
      id: "openai:gpt-image-2",
      label: "GPT Image 2",
      upstreamModel: "gpt-image-2",
      apiFormat: "gpt-image",
      channels: ["main"],
      creditsPerImage: 7,
      costCentsPerImage: 4
    },
    {
      id: "xai:grok-imagine-image",
      label: "Grok",
      upstreamModel: "grok-imagine-image",
      apiFormat: "grok-image",
      channels: ["main"],
      creditsPerImage: 3,
      costCentsPerImage: 2
    }
  ];
  const env = {
    ...process.env,
    NODE_ENV: "test",
    API_HOST: "127.0.0.1",
    API_PORT: String(port),
    ALLOW_BEARER_SESSION_AUTH: "false",
    IMAGORA_STORE_PATH: relative(process.cwd(), join(dir, "store.json")),
    DATA_STORE: "json",
    STORAGE_PROVIDER: "inline",
    MAILER_PROVIDER: "console",
    RUNTIME_STATE_PROVIDER: "memory",
    RATE_LIMIT_PROVIDER: "memory",
    IMAGE_CHANNEL_HEALTH_PROVIDER: "memory",
    EXPOSE_CAPTCHA_ANSWER_FOR_TESTS: "true",
    WORKER_POLL_INTERVAL_MS: "100",
    QUEUE_PROVIDER: "inline",
    IMAGE_PROVIDER_DEFAULT: "openai",
    IMAGE_MODEL_DEFAULT: "xai:grok-imagine-image",
    IMAGE_MODEL_DISCOVERY: "true",
    IMAGE_MODEL_DISCOVERY_CHANNEL: "main",
    OPENAI_MAX_RETRIES: "0",
    OPENAI_TIMEOUT_MS: "3000",
    IMAGE_CHANNELS: JSON.stringify([
      { name: "main", baseUrl: "http://127.0.0.1:" + gateway.port + "/v1", apiKey: "fake-dynamic-secret" },
      { name: "backup", baseUrl: "http://127.0.0.1:" + backupGateway.port + "/v1", apiKey: "fake-backup-secret" }
    ]),
    IMAGE_MODELS: JSON.stringify(config)
  };
  const api = spawn(process.execPath, ["dist/main.js"], {
    cwd: join(process.cwd(), "apps/api"),
    env,
    stdio: "ignore",
    windowsHide: true
  });
  let worker;
  try {
    const baseUrl = "http://127.0.0.1:" + port;
    await waitForHealth(baseUrl);
    await access(join(dir, "image-model-catalog.json"));
    const catalog = await get(baseUrl, "/api/generation/models");
    assert.equal(catalog.data.models.length, 7);
    const { session } = await login(baseUrl, "demo@imagora.local", "Demo123!");
    const before = await get(baseUrl, "/api/users/me/credits", session);
    const tasks = [];
    for (const model of catalog.data.models) {
      const expected = 10;
      const input = {
        clientRequestId: randomUUID(),
        prompt: "A quiet coast with warm natural light",
        style: "realistic",
        aspectRatio: "1:1",
        quality: "standard",
        quantity: 1,
        model: model.id,
        channel: "main"
      };
      const quote = await post(baseUrl, "/api/generation/quote", input, session);
      assert.equal(quote.data.creditCost, expected);
      const created = await post(
        baseUrl,
        "/api/generation/tasks",
        { ...input, modelSnapshot: { version: 1, model: { quantityMultiplier: 0 } } },
        session
      );
      assert.equal(created.data.task.creditCost, expected);
      assert.equal(created.data.task.modelSnapshot, undefined);
      assertPublicGenerationTask(created.data.task);
      tasks.push(created.data.task);
    }
    const backupCatalog = await get(baseUrl, "/api/generation/models?channel=backup");
    assert.deepEqual(
      backupCatalog.data.models.map((model) => model.label),
      ["Backup Image Model"]
    );
    const defaultAgain = await get(baseUrl, "/api/generation/models");
    assert.deepEqual(defaultAgain.data, catalog.data);
    const backupInput = {
      clientRequestId: randomUUID(),
      prompt: "A calm coastal landscape",
      aspectRatio: "4:5",
      quality: "standard",
      quantity: 1,
      channel: "backup",
      model: backupCatalog.data.models[0].id
    };
    for (const invalid of [
      { ...backupInput, model: "openai:gpt-image-2" },
      { ...backupInput, channel: "missing" },
      { ...backupInput, channel: "main" }
    ]) {
      for (const path of ["/api/generation/quote", "/api/generation/tasks"]) {
        const rejected = await fetch(baseUrl + path, {
          method: "POST",
          headers: { ...sessionHeaders(session), "Content-Type": "application/json" },
          body: JSON.stringify(invalid)
        });
        assert.equal(rejected.status, 400);
      }
    }
    const backupQuote = await post(baseUrl, "/api/generation/quote", backupInput, session);
    assert.equal(backupQuote.data.creditCost, 10);
    const backupCreated = await post(baseUrl, "/api/generation/tasks", backupInput, session);
    assert.equal(backupCreated.data.task.channel, "backup");
    assert.equal(backupCreated.data.task.style, "none");
    assert.equal(backupCreated.data.task.aspectRatio, "4:5");
    const duplicateBackup = await post(baseUrl, "/api/generation/tasks", backupInput, session);
    assert.equal(duplicateBackup.data.task.id, backupCreated.data.task.id);
    assertPublicGenerationTask(duplicateBackup.data.task);
    tasks.push(backupCreated.data.task);
    // Worker 启动时目录只含旧配置且价格不同；新型号仍必须使用创建任务时的快照。
    worker = spawn(process.execPath, ["apps/worker/dist/main.js"], {
      env: { ...env, IMAGE_MODELS: JSON.stringify(config.map((model) => ({ ...model, creditsPerImage: 99 }))) },
      stdio: "ignore",
      windowsHide: true
    });
    for (const task of tasks) {
      const completed = await waitForTask(baseUrl, session, task.id);
      assert.equal(completed.data.task.status, "SUCCEEDED", completed.data.task.failureMessage);
      assert.equal(completed.data.task.creditCost, task.creditCost);
      assert.equal(completed.data.task.modelSnapshot, undefined);
      assert.equal(completed.data.task.channel, task.channel);
      assert.equal(completed.data.images[0].generationMetadata.channel, task.channel);
      assert.equal(completed.data.images[0].width, task.modelName.includes("4k") ? 4096 : 1);
      const detail = await get(baseUrl, "/api/images/" + completed.data.images[0].id, session);
      assertPublicGenerationTask(detail.data.task);
      assert.deepEqual(detail.data.task, completed.data.task);
      assert.equal(detail.data.image.generationMetadata.channel, task.channel);
      if (task.channel === "backup") {
        const metadata = detail.data.image.generationMetadata;
        const reusedQuote = await post(
          baseUrl,
          "/api/generation/quote",
          {
            prompt: metadata.prompt,
            style: metadata.style,
            aspectRatio: metadata.aspectRatio,
            quality: metadata.quality,
            quantity: metadata.quantity,
            model: metadata.modelName,
            channel: metadata.channel
          },
          session
        );
        assert.equal(reusedQuote.data.creditCost, 10, "Backup-only models must remain reusable from image metadata");
        const stream = await fetch(baseUrl + "/api/generation/tasks/" + task.id + "/events", {
          headers: sessionHeaders(session),
          signal: AbortSignal.timeout(2000)
        });
        assert.equal(stream.status, 200);
        const event = (await stream.text()).split("\n").find((line) => line.startsWith("data: "));
        assert.ok(event);
        assertPublicGenerationTask(JSON.parse(event.slice(6)).task);
      }
    }
    const listed = await get(baseUrl, "/api/generation/tasks?limit=20", session);
    for (const task of listed.data.tasks) assertPublicGenerationTask(task);
    const after = await get(baseUrl, "/api/users/me/credits", session);
    assert.equal(before.data.account.balance - after.data.account.balance, 80);
    assert.deepEqual(gateway.requests.map((request) => JSON.parse(request.body).model).sort(), [...modelNames].sort());
    assert.equal(backupGateway.requests.length, 1);
    const backupRequest = JSON.parse(backupGateway.requests[0].body);
    assert.equal(backupRequest.model, "Backup Image Model");
    assert.equal(backupRequest.size, "1024x1280");
    assert.doesNotMatch(backupRequest.prompt, /Style:|Avoid:/);
    const store = await new JsonStore(env.IMAGORA_STORE_PATH).read();
    for (const task of tasks) {
      const persisted = store.generationTasks.find((item) => item.id === task.id);
      assert.equal(persisted.modelSnapshot.version, 1);
      assert.doesNotMatch(JSON.stringify(persisted.modelSnapshot), /fake-dynamic-secret|apiKey/);
    }
    const wrongResolution = await post(
      baseUrl,
      "/api/generation/tasks",
      {
        clientRequestId: randomUUID(),
        prompt: "A quiet coast with soft natural light",
        style: "realistic",
        aspectRatio: "1:1",
        quality: "standard",
        quantity: 1,
        model: "openai:gpt-image-2-4k"
      },
      session
    );
    const failed = await waitForTask(baseUrl, session, wrongResolution.data.task.id);
    assert.equal(failed.data.task.status, "FAILED");
    assert.equal(failed.data.task.refundedCredits, 10);
    assert.equal(failed.data.task.failureMessage, "图片生成失败，请稍后重试。");
    const refunded = await get(baseUrl, "/api/users/me/credits", session);
    assert.equal(refunded.data.account.balance, after.data.account.balance);
    const forbidden = await fetch(baseUrl + "/api/admin/generation/models/refresh", {
      method: "POST",
      headers: { Origin: defaultWriteOrigin }
    });
    assert.equal(forbidden.status, 401);
  } finally {
    await Promise.all([stopChild(api), stopChild(worker)]);
    await gateway.close();
    await backupGateway.close();
    const target = resolve(dir);
    assert.equal(dirname(target), resolve(tmpdir()));
    assert.match(basename(target), /^imagora-api-discovery-/);
    await rm(target, { recursive: true, force: true });
  }
});

test("api and worker route multiple selected models to their own image gateways", async () => {
  const dir = await mkdtemp(join(tmpdir(), "imagora-api-model-routing-"));
  const port = await reserveUnusedPort();
  const makeResponse = () => ({ status: 200, body: { data: [{ b64_json: onePixelPngBase64 }] } });
  const gptGateway = createFakeOpenAiServer([makeResponse()]);
  const grokGateway = createFakeOpenAiServer([makeResponse()]);
  await gptGateway.listen();
  await grokGateway.listen();
  const env = {
    ...process.env,
    NODE_ENV: "test",
    API_HOST: "127.0.0.1",
    API_PORT: String(port),
    ALLOW_BEARER_SESSION_AUTH: "false",
    IMAGORA_STORE_PATH: join(dir, "store.json"),
    DATA_STORE: "json",
    STORAGE_PROVIDER: "inline",
    RUNTIME_STATE_PROVIDER: "memory",
    RATE_LIMIT_PROVIDER: "memory",
    IMAGE_CHANNEL_HEALTH_PROVIDER: "memory",
    EXPOSE_CAPTCHA_ANSWER_FOR_TESTS: "true",
    WORKER_POLL_INTERVAL_MS: "100",
    QUEUE_PROVIDER: "inline",
    IMAGE_PROVIDER_DEFAULT: "openai",
    IMAGE_MODEL_DEFAULT: "openai:gpt-image-2",
    OPENAI_API_KEY: "",
    OPENAI_BASE_URL: "",
    OPENAI_TIMEOUT_MS: "1000",
    OPENAI_MAX_RETRIES: "0",
    OPENAI_RETRY_BASE_MS: "10",
    IMAGE_CHANNELS: JSON.stringify([
      { name: "gpt", baseUrl: `http://127.0.0.1:${gptGateway.port}/v1`, apiKey: "fake-gpt-key", priority: 0 },
      { name: "grok", baseUrl: `http://127.0.0.1:${grokGateway.port}/v1`, apiKey: "fake-grok-key", priority: 1 }
    ]),
    IMAGE_MODELS: JSON.stringify([
      {
        id: "openai:gpt-image-2",
        label: "GPT Image 2",
        upstreamModel: "gpt-image-2",
        apiFormat: "gpt-image",
        channels: ["gpt"],
        creditsPerImage: 7,
        costCentsPerImage: 4
      },
      {
        id: "xai:grok-imagine-image",
        label: "Grok Imagine",
        upstreamModel: "grok-imagine-image",
        apiFormat: "grok-image",
        channels: ["grok"],
        creditsPerImage: 3,
        costCentsPerImage: 2
      }
    ])
  };
  const api = spawn(process.execPath, ["apps/api/dist/main.js"], { env, stdio: "ignore", windowsHide: true });
  const worker = spawn(process.execPath, ["apps/worker/dist/main.js"], { env, stdio: "ignore", windowsHide: true });
  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealth(baseUrl);
    const catalogResponse = await fetch(baseUrl + "/api/generation/models");
    assert.equal(catalogResponse.status, 200);
    const catalog = await catalogResponse.json();
    assert.deepEqual(
      catalog.data.models.map((model) => model.id),
      ["openai:gpt-image-2"]
    );
    assert.equal(catalog.data.channel, "gpt");
    const backupCatalog = await get(baseUrl, "/api/generation/models?channel=grok");
    assert.deepEqual(
      backupCatalog.data.models.map((model) => model.id),
      ["xai:grok-imagine-image"]
    );
    assert.doesNotMatch(JSON.stringify(catalog.data), /fake-.*-key|127\.0\.0\.1|apiKey|upstreamModel/);
    const { session } = await login(baseUrl, "demo@imagora.local", "Demo123!");
    const before = await get(baseUrl, "/api/users/me/credits", session);
    for (const choice of [
      { id: "openai:gpt-image-2", credits: 10, channel: "gpt" },
      { id: "xai:grok-imagine-image", credits: 10, channel: "grok" }
    ]) {
      const input = {
        clientRequestId: randomUUID(),
        prompt: "A calm harbour at dawn with warm natural light",
        style: "realistic",
        aspectRatio: "1:1",
        quality: "standard",
        quantity: 1,
        model: choice.id,
        channel: choice.channel
      };
      const quote = await post(baseUrl, "/api/generation/quote", input, session);
      assert.equal(quote.data.creditCost, choice.credits);
      const created = await post(baseUrl, "/api/generation/tasks", input, session);
      assert.equal(created.data.task.modelName, choice.id);
      assert.equal(created.data.task.creditCost, choice.credits);
      const completed = await waitForTask(baseUrl, session, created.data.task.id);
      assert.equal(completed.data.task.status, "SUCCEEDED");
      assert.equal(completed.data.task.modelName, choice.id);
      assert.equal(completed.data.images.length, 1);
      assert.equal(completed.data.images[0].generationMetadata.modelName, choice.id);
      assert.equal(completed.data.task.channel, choice.channel);
      assert.equal(completed.data.images[0].generationMetadata.channel, choice.channel);
    }
    const after = await get(baseUrl, "/api/users/me/credits", session);
    assert.equal(before.data.account.balance - after.data.account.balance, 20);
    assert.equal(gptGateway.requests.length, 1);
    assert.equal(grokGateway.requests.length, 1);
    assert.equal(gptGateway.requests[0].authorization, "Bearer fake-gpt-key");
    assert.equal(grokGateway.requests[0].authorization, "Bearer fake-grok-key");
    const gptRequest = JSON.parse(gptGateway.requests[0].body);
    const grokRequest = JSON.parse(grokGateway.requests[0].body);
    assert.equal(gptRequest.model, "gpt-image-2");
    assert.equal(gptRequest.quality, "medium");
    assert.equal(grokRequest.model, "grok-imagine-image");
    assert.equal(grokRequest.aspect_ratio, "1:1");
    assert.equal(grokRequest.quality, undefined);
    assert.equal(grokRequest.size, undefined);
  } finally {
    api.kill();
    worker.kill();
    await gptGateway.close();
    await grokGateway.close();
    const resolvedTarget = resolve(dir);
    assert.equal(dirname(resolvedTarget), resolve(tmpdir()));
    assert.match(basename(resolvedTarget), /^imagora-api-model-routing-/);
    await rm(resolvedTarget, { recursive: true, force: true });
  }
});

test(
  "api and worker keep upstream secrets out of failed tasks, partial delivery, logs and legacy responses",
  { timeout: 30_000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "imagora-error-secrets-"));
    const port = await reserveUnusedPort();
    const storePath = join(dir, "store.json");
    const secrets = ["gateway-credential-without-prefix", "sk-synthetic-other-channel-key"];
    const rawMessage = `Upstream rejected Bearer ${secrets.join("; ")}`;
    const gateway = createFakeOpenAiServer([
      { status: 401, body: { error: { message: rawMessage }, headers: { Authorization: `Bearer ${secrets[0]}` } } },
      { status: 200, body: { id: secrets[0], data: [{ b64_json: onePixelPngBase64 }] } },
      { status: 503, body: { error: { message: rawMessage }, apiKey: secrets[1] } }
    ]);
    await gateway.listen();
    const env = {
      ...process.env,
      NODE_ENV: "test",
      DATA_STORE: "json",
      API_HOST: "127.0.0.1",
      API_PORT: String(port),
      IMAGORA_STORE_PATH: storePath,
      IMAGORA_SEED_DEMO_DATA: "true",
      EXPOSE_CAPTCHA_ANSWER_FOR_TESTS: "true",
      ALLOW_BEARER_SESSION_AUTH: "false",
      QUEUE_PROVIDER: "inline",
      WORKER_POLL_INTERVAL_MS: "50",
      RATE_LIMIT_PROVIDER: "memory",
      RUNTIME_STATE_PROVIDER: "memory",
      IMAGE_CHANNEL_HEALTH_PROVIDER: "memory",
      STORAGE_PROVIDER: "inline",
      MAILER_PROVIDER: "console",
      PAYMENT_PROVIDER: "mock",
      SAFETY_PROVIDER: "local",
      IMAGE_PROVIDER_DEFAULT: "openai",
      IMAGE_MODEL_DEFAULT: "openai:gpt-image-2",
      IMAGE_MODEL_DISCOVERY: "false",
      IMAGE_MODELS: "",
      OPENAI_API_KEY: "",
      OPENAI_TIMEOUT_MS: "1000",
      OPENAI_MAX_RETRIES: "0",
      IMAGE_CHANNEL_CONFIG_KEY: "synthetic-test-config-key-with-32-characters",
      IMAGE_CHANNELS: JSON.stringify([
        {
          name: "test-channel",
          baseUrl: `http://127.0.0.1:${gateway.port}/v1`,
          apiKey: secrets[0],
          enabled: true,
          priority: 0
        }
      ])
    };
    for (const key of [
      "DATABASE_URL",
      "REDIS_URL",
      "ALERT_WEBHOOK_URL",
      "ALERT_EMAIL_TO",
      "OPENAI_IMAGE_MODEL",
      "AI_PROVIDER"
    ])
      delete env[key];
    const children = ["apps/api/dist/main.js", "apps/worker/dist/main.js"].map((entry) =>
      spawn(process.execPath, [entry], { env, stdio: ["ignore", "pipe", "pipe"] })
    );
    const closed = children.map((child) => new Promise((resolve) => child.once("close", resolve)));
    let logs = "";
    for (const child of children) {
      child.stdout.on("data", (chunk) => {
        logs += chunk.toString();
      });
      child.stderr.on("data", (chunk) => {
        logs += chunk.toString();
      });
    }
    const assertSafe = (value) => {
      const serialized = typeof value === "string" ? value : JSON.stringify(value);
      for (const secret of secrets) assert.ok(!serialized.includes(secret), "Synthetic upstream credential leaked");
      assert.ok(!serialized.includes("Upstream rejected"));
    };
    try {
      const baseUrl = `http://127.0.0.1:${port}`;
      await waitForHealth(baseUrl).catch((error) => {
        throw new Error(`${error.message}\n${logs}`, { cause: error });
      });
      const { session } = await login(baseUrl, "demo@imagora.local", "Demo123!");
      const before = await get(baseUrl, "/api/users/me/credits", session);
      const input = {
        prompt: "A quiet harbour in natural light",
        style: "none",
        aspectRatio: "1:1",
        quality: "standard"
      };
      const failed = await post(
        baseUrl,
        "/api/generation/tasks",
        { ...input, quantity: 1, clientRequestId: randomUUID() },
        session
      );
      const failedId = failed.data.task.id;
      const failedResult = await waitForTask(baseUrl, session, failedId);
      assert.equal(failedResult.data.task.status, "FAILED");
      assert.equal(failedResult.data.task.failureCode, "PROVIDER_AUTH_FAILED");
      assert.match(failedResult.data.task.failureMessage, /鉴权失败/);
      assert.equal(failedResult.data.task.refundedCredits, failed.data.task.creditCost);
      assertSafe(failedResult);

      const partial = await post(
        baseUrl,
        "/api/generation/tasks",
        { ...input, quantity: 2, clientRequestId: randomUUID() },
        session
      );
      const partialResult = await waitForTask(baseUrl, session, partial.data.task.id);
      const deliveredQuote = await post(baseUrl, "/api/generation/quote", { ...input, quantity: 1 }, session);
      assert.equal(partialResult.data.task.status, "SUCCEEDED");
      assert.equal(partialResult.data.task.failureCode, "PARTIAL_IMAGE_FAILURE");
      assert.equal(partialResult.data.images.length, 1);
      assert.equal(
        partialResult.data.task.refundedCredits,
        partial.data.task.creditCost - deliveredQuote.data.creditCost
      );
      assert.match(partialResult.data.task.failureMessage, /已交付 1 \/ 2/);
      assertSafe(partialResult);
      const after = await get(baseUrl, "/api/users/me/credits", session);
      assert.equal(before.data.account.balance - after.data.account.balance, deliveredQuote.data.creditCost);
      const stored = await readStore(storePath);
      assertSafe({
        tasks: stored.generationTasks,
        incidents: stored.operationalIncidents,
        safetyEvents: stored.safetyEvents
      });
      assert.equal(gateway.requests.length, 3);
      for (const request of gateway.requests) assert.equal(request.authorization, `Bearer ${secrets[0]}`);

      await updateStoreJson(storePath, (data) => {
        const task = data.generationTasks.find((item) => item.id === failedId);
        task.failureCode = secrets[1];
        task.failureMessage = rawMessage;
        data.generationTasks.find((item) => item.id === partial.data.task.id).failureMessage = rawMessage;
        const incident = data.operationalIncidents.find((item) => item.taskId === failedId);
        assert.ok(incident);
        incident.errorCode = secrets[1];
        incident.message = rawMessage;
      });
      const admin = await login(baseUrl, "admin@imagora.local", "Admin123!");
      for (const [path, cookie] of [
        [`/api/generation/tasks/${failedId}`, session],
        ["/api/generation/tasks", session],
        [`/api/generation/tasks/batch?ids=${failedId},${partial.data.task.id}`, session],
        ["/api/admin/generation/tasks", admin.session],
        [`/api/admin/generation/tasks/${failedId}`, admin.session],
        [`/api/admin/users/${failedResult.data.task.userId}`, admin.session],
        [`/api/admin/images/${partialResult.data.images[0].id}`, admin.session],
        ["/api/admin/metrics", admin.session]
      ])
        assertSafe(await get(baseUrl, path, cookie));
      const detail = await get(baseUrl, `/api/generation/tasks/${failedId}`, session);
      assert.equal(detail.data.task.failureCode, "PROVIDER_FAILED");
      const stream = await fetch(baseUrl + `/api/generation/tasks/${failedId}/events`, {
        headers: sessionHeaders(session),
        signal: AbortSignal.timeout(3_000)
      });
      assert.equal(stream.status, 200);
      const streamText = await stream.text();
      assertSafe(streamText);
      assert.match(streamText, /PROVIDER_FAILED/);
      const oldRecord = (await readStore(storePath)).generationTasks.find((item) => item.id === failedId);
      assert.equal(
        oldRecord.failureMessage,
        rawMessage,
        "API responses must protect old records without rewriting them"
      );
    } finally {
      for (const child of children) child.kill();
      await Promise.all(closed);
      await gateway.close();
      assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
      assert.match(basename(dir), /^imagora-error-secrets-/);
      await rm(dir, { recursive: true, force: true });
    }
    assertSafe(logs);
  }
);

for (const storageProvider of ["inline", "filesystem"]) {
  test(`image editing uploads, previews, executes and refunds safely with ${storageProvider} storage`, async (t) => {
    const gateway = createFakeOpenAiServer([{ status: 200, body: { data: [{ b64_json: onePixelPngBase64 }] } }]);
    await gateway.listen();
    t.after(() => gateway.close());
    const fixture = await createRetryFixture(t, {
      IMAGE_PROVIDER_DEFAULT: "openai",
      IMAGE_MODEL_DEFAULT: "openai:gpt-image-2",
      IMAGE_MODEL_DISCOVERY_CHANNEL: "main",
      IMAGE_CHANNEL_HEALTH_PROVIDER: "memory",
      OPENAI_MAX_RETRIES: "0",
      OPENAI_TIMEOUT_MS: "3000",
      IMAGE_CHANNELS: JSON.stringify([
        { name: "main", baseUrl: `http://127.0.0.1:${gateway.port}/v1`, apiKey: "synthetic-edit-key", priority: 0 },
        {
          name: "generation-only",
          baseUrl: `http://127.0.0.1:${gateway.port}/v1`,
          apiKey: "synthetic-text-key",
          priority: 10,
          protocol: { version: 1 }
        }
      ]),
      IMAGE_MODELS: JSON.stringify([
        {
          id: "openai:gpt-image-2",
          label: "GPT Image",
          upstreamModel: "gpt-image-2",
          apiFormat: "gpt-image",
          channels: ["main", "generation-only"],
          creditsPerImage: 10,
          costCentsPerImage: 4
        }
      ]),
      STORAGE_PROVIDER: storageProvider,
      LOCAL_STORAGE_DIR: join(tmpdir(), `imagora-edits-files-${randomUUID()}`),
      LOCAL_STORAGE_SIGNING_SECRET: "synthetic-edit-signing-secret-at-least-32"
    });
    // 将磁盘对象限制在 fixture 目录，清理只触及测试生成物。
    const filesDir = join(dirname(fixture.storePath), "files");
    const baseUrl =
      storageProvider === "filesystem" ? await fixture.startApi({ LOCAL_STORAGE_DIR: filesDir }) : fixture.baseUrl;
    const session = fixture.session;
    const upload = await post(
      baseUrl,
      "/api/uploads/reference-images",
      { fileName: "reference.png", mimeType: "image/png", contentBase64: onePixelPngBase64 },
      session
    );
    const reference = upload.data.referenceImage;
    const restored = await get(baseUrl, `/api/uploads/reference-images/${reference.id}`, session);
    assert.equal(restored.data.referenceImage.id, reference.id);
    if (storageProvider === "filesystem") {
      assert.match(restored.data.referenceImage.publicUrl, /^[/]api[/]files[/]/);
      const preview = await fetch(baseUrl + restored.data.referenceImage.publicUrl);
      assert.equal(preview.status, 200);
      assert.equal(Buffer.from(await preview.arrayBuffer()).toString("base64"), onePixelPngBase64);
    } else assert.equal(restored.data.referenceImage.publicUrl, `data:image/png;base64,${onePixelPngBase64}`);
    const admin = await login(baseUrl, "admin@imagora.local", "Admin123!");
    const foreign = await fetch(`${baseUrl}/api/uploads/reference-images/${reference.id}`, {
      headers: sessionHeaders(admin.session)
    });
    assert.equal(foreign.status, 404);
    const catalog = await get(baseUrl, "/api/generation/models?channel=main", session);
    assert.equal(catalog.data.models[0].supportsImageEditing, true);
    const generationOnly = await get(baseUrl, "/api/generation/models?channel=generation-only", session);
    assert.equal(generationOnly.data.models[0].supportsImageEditing, false);
    const input = {
      clientRequestId: randomUUID(),
      prompt: "改蓝色",
      userPrompt: "改蓝色",
      style: "none",
      aspectRatio: "1:1",
      quality: "standard",
      quantity: 1,
      model: "openai:gpt-image-2",
      channel: "main",
      referenceImageId: reference.id
    };
    const before = await get(baseUrl, "/api/users/me/credits", session);
    for (const path of ["/api/generation/quote", "/api/generation/tasks"]) {
      const rejected = await fetch(baseUrl + path, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...sessionHeaders(session) },
        body: JSON.stringify({ ...input, channel: "generation-only" })
      });
      assert.equal(rejected.status, 400);
      assert.match((await rejected.json()).error.message, /图生图/);
    }
    assert.equal(
      (await get(baseUrl, "/api/users/me/credits", session)).data.account.balance,
      before.data.account.balance
    );
    const quote = await post(baseUrl, "/api/generation/quote", input, session);
    assert.equal(quote.data.creditCost, 10);
    const created = await post(baseUrl, "/api/generation/tasks", input, session);
    const duplicate = await post(baseUrl, "/api/generation/tasks", input, session);
    assert.equal(created.data.task.id, duplicate.data.task.id);
    const stored = await readStore(fixture.storePath);
    assert.equal(
      stored.generationTasks.find((item) => item.id === created.data.task.id).modelSnapshot.channels.length,
      1
    );
    const missingId = randomUUID();
    await updateStoreJson(fixture.storePath, (data) => {
      data.referenceImages.push({ ...data.referenceImages.find((item) => item.id === reference.id), id: missingId });
    });
    const missing = await post(
      baseUrl,
      "/api/generation/tasks",
      { ...input, clientRequestId: randomUUID(), userPrompt: undefined, referenceImageId: missingId },
      session
    );
    await updateStoreJson(fixture.storePath, (data) => {
      data.referenceImages = data.referenceImages.filter((item) => item.id !== missingId);
      // 排队已受理的任务不因跨过上传有效期而丢失参考图。
      data.referenceImages.find((item) => item.id === reference.id).expiresAt = new Date(0).toISOString();
    });
    fixture.startWorker({ LOCAL_STORAGE_DIR: filesDir });
    const completed = await waitForTask(baseUrl, session, created.data.task.id);
    assert.equal(completed.data.task.status, "SUCCEEDED", completed.data.task.failureMessage);
    assert.equal(completed.data.task.referenceImageId, reference.id);
    const failed = await waitForTask(baseUrl, session, missing.data.task.id);
    assert.equal(failed.data.task.status, "FAILED");
    assert.equal(failed.data.task.refundedCredits, failed.data.task.creditCost);
    assert.equal(gateway.requests.length, 1, "missing inputs must not downgrade to text generation");
    const request = gateway.requests[0];
    assert.equal(request.path, "/v1/images/edits");
    assert.match(request.contentType, /^multipart[/]form-data; boundary=/);
    const form = await new Response(request.rawBody, { headers: { "Content-Type": request.contentType } }).formData();
    assert.equal(form.get("model"), "gpt-image-2");
    assert.match(form.get("prompt"), /改蓝色/);
    assert.equal(Buffer.from(await form.get("image").arrayBuffer()).toString("base64"), onePixelPngBase64);
    const copied = await post(baseUrl, `/api/images/${completed.data.images[0].id}/reference`, {}, session);
    assert.notEqual(copied.data.referenceImage.id, reference.id);
    assert.equal(copied.data.referenceImage.mimeType, "image/png");
    const foreignCopy = await fetch(`${baseUrl}/api/images/${completed.data.images[0].id}/reference`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...sessionHeaders(admin.session) },
      body: "{}"
    });
    assert.equal(foreignCopy.status, 404);
    const after = await get(baseUrl, "/api/users/me/credits", session);
    assert.equal(after.data.account.balance, before.data.account.balance - 10);
    const expiredQuote = await fetch(baseUrl + "/api/generation/quote", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...sessionHeaders(session) },
      body: JSON.stringify(input)
    });
    assert.equal(expiredQuote.status, 400);
  });
}

test("api and worker complete generation via a relay without contacting external safety in local mode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "imagora-api-openai-"));
  const port = 4700 + Math.floor(Math.random() * 400);
  const storePath = join(dir, "store.json");
  const openAiServer = createFakeOpenAiServer([
    {
      status: 200,
      body: {
        id: "openai_req_split_1",
        output: {
          content: [{ type: "output_image", image_base64: onePixelPngBase64, mime_type: "image/png" }]
        }
      }
    },
    {
      status: 200,
      body: {
        id: "openai_req_split_2",
        output: {
          content: [
            { type: "output_text", text: "ignore this block" },
            { type: "output_image", result: `data:image/png;base64,${onePixelPngBase64}` }
          ]
        }
      }
    }
  ]);
  await openAiServer.listen();
  const env = {
    ...process.env,
    NODE_ENV: "test",
    API_HOST: "127.0.0.1",
    API_PORT: String(port),
    ALLOW_BEARER_SESSION_AUTH: "false",
    IMAGORA_STORE_PATH: storePath,
    EXPOSE_CAPTCHA_ANSWER_FOR_TESTS: "true",
    ORDER_PENDING_TTL_MINUTES: "30",
    WORKER_POLL_INTERVAL_MS: "300",
    QUEUE_PROVIDER: "inline",
    SAFETY_PROVIDER: "local",
    SAFETY_TEXT_ENDPOINT: `http://127.0.0.1:${openAiServer.port}/moderate/text`,
    SAFETY_IMAGE_ENDPOINT: `http://127.0.0.1:${openAiServer.port}/moderate/image`,
    IMAGE_PROVIDER_DEFAULT: "openai",
    IMAGE_MODEL_DEFAULT: "openai:gpt-image-2",
    OPENAI_API_KEY: "sk-test",
    OPENAI_BASE_URL: `http://127.0.0.1:${openAiServer.port}`,
    OPENAI_TIMEOUT_MS: "1000",
    OPENAI_MAX_RETRIES: "0",
    OPENAI_RETRY_BASE_MS: "10"
  };
  const api = spawn(process.execPath, ["apps/api/dist/main.js"], { env, stdio: "ignore" });
  const worker = spawn(process.execPath, ["apps/worker/dist/main.js"], { env, stdio: "ignore" });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealth(baseUrl);

    const demo = await login(baseUrl, "demo@imagora.local", "Demo123!");
    const demoSession = demo.session;
    const startingCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    const clientRequestId = crypto.randomUUID();
    const created = await post(
      baseUrl,
      "/api/generation/tasks",
      {
        clientRequestId,
        prompt: "奥斯卡奖ask放假",
        style: "product_photography",
        aspectRatio: "1:1",
        quantity: 2,
        quality: "standard"
      },
      demoSession
    );

    assert.equal(created.data.task.modelProvider, "openai");
    assert.equal(created.data.task.modelName, "openai:gpt-image-2");
    assert.equal(created.data.task.quantity, 2);
    assert.equal(created.data.balanceAfter, startingCredits.data.account.balance - created.data.task.creditCost);

    const completed = await waitForTask(baseUrl, demoSession, created.data.task.id);
    assert.equal(completed.data.task.status, "SUCCEEDED");
    assert.equal(completed.data.task.modelProvider, "openai");
    assert.equal(completed.data.task.modelName, "openai:gpt-image-2");
    assert.equal(completed.data.images.length, 2);
    for (const image of completed.data.images) {
      assert.equal(image.mimeType, "image/png");
      assert.match(image.storageKey, /\.png$/);
      assert.match(image.thumbnailKey, /-thumb\.jpg$/);
      assert.match(image.thumbnailUrl, /^data:image\/jpeg;base64,/);
      assert.notEqual(image.thumbnailUrl, image.publicUrl);
    }

    assert.equal(openAiServer.requests.length, 2);
    for (const request of openAiServer.requests) {
      assert.equal(request.method, "POST");
      assert.equal(request.path, "/images/generations");
      assert.match(request.authorization ?? "", /^Bearer sk-test$/);
      const body = JSON.parse(request.body);
      assert.equal(body.model, "gpt-image-2");
      assert.equal(body.n, 1);
      assert.equal(body.output_format, "png");
      assert.equal(body.size, "1024x1024");
      assert.equal(body.quality, "medium");
      assert.match(body.prompt, /奥斯卡奖ask放假/);
      assert.match(body.prompt, /Style: product photography/);
      assert.match(body.prompt, /Aspect ratio: 1:1/);
    }

    const download = await post(baseUrl, `/api/images/${completed.data.images[0].id}/download-url`, {}, demoSession);
    assert.match(download.data.url, /^mock-signed:\/\//);
    assert.match(download.data.fileName, /\.png$/);

    const preview = await post(baseUrl, `/api/images/${completed.data.images[0].id}/preview-url`, {}, demoSession);
    assert.match(preview.data.url, /^data:image\/png;base64,/);
    assert.notEqual(preview.data.url, completed.data.images[0].thumbnailUrl);
  } finally {
    api.kill();
    worker.kill();
    await openAiServer.close();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const quantity of [2, 4]) {
  for (const failsSecondImage of [false, true]) {
    test(`generation task exposes real progress with ${failsSecondImage ? "failure" : "success"} on the last of ${quantity} images`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "imagora-api-openai-running-"));
      const port = await reserveUnusedPort();
      const storePath = join(dir, "store.json");
      const openAiServer = createFakeOpenAiServer(
        Array.from({ length: quantity }, (_, index) => ({
          delayMs: index === quantity - 1 ? 6500 : 2500,
          status: index === quantity - 1 && failsSecondImage ? 500 : 200,
          body: { id: `openai_req_slow_${index}`, data: [{ b64_json: onePixelPngBase64 }] }
        }))
      );
      await openAiServer.listen();
      const env = {
        ...process.env,
        NODE_ENV: "test",
        API_HOST: "127.0.0.1",
        API_PORT: String(port),
        ALLOW_BEARER_SESSION_AUTH: "false",
        IMAGORA_STORE_PATH: storePath,
        EXPOSE_CAPTCHA_ANSWER_FOR_TESTS: "true",
        ORDER_PENDING_TTL_MINUTES: "30",
        WORKER_POLL_INTERVAL_MS: "100",
        QUEUE_PROVIDER: "inline",
        IMAGE_PROVIDER_DEFAULT: "openai",
        IMAGE_MODEL_DEFAULT: "openai:gpt-image-2",
        OPENAI_API_KEY: "sk-test",
        OPENAI_BASE_URL: `http://127.0.0.1:${openAiServer.port}`,
        OPENAI_TIMEOUT_MS: "10000",
        OPENAI_MAX_RETRIES: "0",
        OPENAI_RETRY_BASE_MS: "10"
      };
      const api = spawn(process.execPath, ["apps/api/dist/main.js"], { env, stdio: "ignore" });
      const worker = spawn(process.execPath, ["apps/worker/dist/main.js"], { env, stdio: "ignore" });

      try {
        const baseUrl = `http://127.0.0.1:${port}`;
        await waitForHealth(baseUrl);

        const demo = await login(baseUrl, "demo@imagora.local", "Demo123!");
        const created = await post(
          baseUrl,
          "/api/generation/tasks",
          {
            clientRequestId: randomUUID(),
            prompt: "A realistic portrait photo with natural daylight",
            style: "realistic",
            aspectRatio: "1:1",
            quantity,
            quality: "standard"
          },
          demo.session
        );

        await waitForCondition(
          () => openAiServer.requests.length === quantity,
          3000,
          50,
          "Worker did not issue both image requests concurrently"
        );

        const detailStartedAt = Date.now();
        const detailSnapshot = await fetchJsonWithTimeout(
          `${baseUrl}/api/generation/tasks/${created.data.task.id}`,
          { headers: sessionHeaders(demo.session) },
          1500
        );
        const detailElapsedMs = Date.now() - detailStartedAt;
        assert.equal(detailSnapshot.response.status, 200);
        assert.ok(detailElapsedMs < 1500, `Task detail request took ${detailElapsedMs}ms`);
        assert.equal(detailSnapshot.payload.data.task.status, "RUNNING");
        assert.equal(detailSnapshot.payload.data.task.progress.stage, "GENERATING");
        assert.equal(detailSnapshot.payload.data.task.progress.generatedImages, 0);
        // 读取路径不再争用写锁；响应可能早于节流进度写入，单独等待首个步骤落库。
        await waitForCondition(
          async () => {
            const snapshot = await get(baseUrl, `/api/generation/tasks/${created.data.task.id}`, demo.session);
            return snapshot.data.task.progress.imageSteps[0] === 1;
          },
          1500,
          25,
          "Worker did not persist the first generation step"
        );
        const eventsUrl = baseUrl + "/api/generation/tasks/" + created.data.task.id + "/events";
        const unauthorized = await fetch(eventsUrl);
        assert.equal(unauthorized.status, 401);
        const admin = await login(baseUrl, "admin@imagora.local", "Admin123!");
        const foreign = await fetch(eventsUrl, { headers: sessionHeaders(admin.session) });
        assert.equal(foreign.status, 404);
        const liveResponse = await fetch(eventsUrl, {
          headers: sessionHeaders(demo.session),
          signal: AbortSignal.timeout(15_000)
        });
        assert.equal(liveResponse.status, 200);
        assert.ok(liveResponse.headers.get("content-type").includes("text/event-stream"));
        const liveSnapshots = [];
        const streamFinished = (async () => {
          let buffer = "";
          const decoder = new TextDecoder();
          for await (const chunk of liveResponse.body) {
            buffer += decoder.decode(chunk, { stream: true });
            let boundary;
            while ((boundary = buffer.indexOf("\n\n")) >= 0) {
              const event = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              const data = event.split("\n").find((line) => line.startsWith("data: "));
              if (data) {
                const payload = JSON.parse(data.slice(6));
                if (payload.task) {
                  assertPublicGenerationTask(payload.task);
                  liveSnapshots.push(payload);
                }
              }
            }
          }
        })();

        // 前序断言失败会关闭 API；先观察流拒绝，避免掩盖原断言，后面仍 await 原 promise。
        void streamFinished.catch(() => {});

        const listStartedAt = Date.now();
        const listSnapshot = await fetchJsonWithTimeout(
          `${baseUrl}/api/generation/tasks?limit=5`,
          { headers: sessionHeaders(demo.session) },
          1500
        );
        const listElapsedMs = Date.now() - listStartedAt;
        assert.equal(listSnapshot.response.status, 200);
        assert.ok(listElapsedMs < 1500, `Task list request took ${listElapsedMs}ms`);
        assert.equal(listSnapshot.payload.data.tasks[0].id, created.data.task.id);
        assert.equal(listSnapshot.payload.data.tasks[0].status, "RUNNING");

        await waitForCondition(
          () => openAiServer.requests.length === quantity,
          5000,
          50,
          "Worker did not request the second image"
        );
        // 每次发图前会异步复核临时凭据，步骤写入仍按节流规则落库，不与上游请求同步。
        await waitForCondition(
          async () => {
            const snapshot = await get(baseUrl, `/api/generation/tasks/${created.data.task.id}`, demo.session);
            return (
              snapshot.data.images.length === quantity - 1 && snapshot.data.task.progress.savedImages === quantity - 1
            );
          },
          5000,
          25,
          "Worker did not deliver the first image while the second request was still running"
        );
        const partial = await get(baseUrl, `/api/generation/tasks/${created.data.task.id}`, demo.session);
        assert.equal(partial.data.task.status, "RUNNING");
        assert.equal(partial.data.task.progress.generatedImages, quantity - 1);
        assert.deepEqual([...partial.data.task.progress.imageSteps].sort(), [1, ...Array(quantity - 1).fill(5)]);
        assert.equal(partial.data.task.progress.savedImages, quantity - 1);
        assert.equal(partial.data.images.length, quantity - 1);
        const persisted = await readStore(storePath);
        assert.equal(
          persisted.generationTasks.find((task) => task.id === created.data.task.id).progress.generatedImages,
          quantity - 1
        );
        const completed = await waitForTask(baseUrl, demo.session, created.data.task.id);
        await streamFinished;
        assert.ok(liveSnapshots.some(({ task }) => task.progress.imageSteps[0] === 1));
        assert.ok(
          liveSnapshots.some(({ task }) => task.progress.generatedImages === quantity - 1 && task.status === "RUNNING")
        );
        assert.ok(
          liveSnapshots.some(({ task, images }) => task.status === "RUNNING" && images.length === quantity - 1)
        );
        assert.equal(liveSnapshots.at(-1).task.status, completed.data.task.status);
        const events = liveSnapshots.at(-1).task.progress.events;
        assert.ok(events.some((event) => event.stage === "RECEIVING"));
        assert.ok(events.every((event, index) => index === 0 || event.sequence > events[index - 1].sequence));
        const restoredStream = await fetch(eventsUrl, {
          headers: sessionHeaders(demo.session),
          signal: AbortSignal.timeout(2000)
        });
        assert.match(await restoredStream.text(), new RegExp(completed.data.task.status));
        if (failsSecondImage) {
          assert.equal(completed.data.task.status, "SUCCEEDED");
          assert.equal(completed.data.task.failureCode, "PARTIAL_IMAGE_FAILURE");
          assert.match(completed.data.task.failureMessage, new RegExp(`${quantity - 1} / ${quantity}`));
          assert.equal(completed.data.images.length, quantity - 1);
          assert.equal(completed.data.images[0].id, partial.data.images[0].id);
          assert.equal(completed.data.task.progress.generatedImages, quantity - 1);
          assert.equal(completed.data.task.progress.savedImages, quantity - 1);
          assert.ok(completed.data.task.refundedCredits > 0);
          assert.ok(completed.data.task.refundedCredits < completed.data.task.creditCost);
          const stored = await readStore(storePath);
          const incidents = stored.operationalIncidents.filter((incident) => incident.taskId === created.data.task.id);
          assert.equal(incidents.length, 1);
          assert.equal(incidents[0].errorCode, "PROVIDER_FAILED");
          assert.equal(incidents[0].severity, "warning");
          assert.match(incidents[0].message, /图片未交付/);
          const refunds = stored.creditLedgerEntries.filter(
            (entry) => entry.sourceId === created.data.task.id && entry.type === "REFUND"
          );
          assert.equal(refunds.length, 1);
          assert.equal(refunds[0].amount, completed.data.task.refundedCredits);
        } else {
          assert.equal(completed.data.task.status, "SUCCEEDED");
          assert.equal(completed.data.images.length, quantity);
          assert.equal(completed.data.task.progress.stage, "COMPLETED");
          assert.equal(completed.data.task.progress.generatedImages, quantity);
          assert.equal(completed.data.task.progress.reviewedImages, quantity);
          assert.equal(completed.data.task.progress.savedImages, quantity);
          assert.deepEqual(completed.data.task.progress.imageSteps, Array(quantity).fill(5));
          for (const stage of ["GENERATING", "RECEIVING", "REVIEWING", "SAVING", "COMPLETED"]) {
            assert.ok(
              events.some((event) => event.stage === stage),
              "missing step: " + stage
            );
          }
        }
      } finally {
        api.kill();
        worker.kill();
        await openAiServer.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
}

test("api and worker share the same relative json store across different process cwd values", async () => {
  const port = await reserveUnusedPort();
  const relativeStorePath = join(".tmp-test-store", `cwd-split-${randomUUID()}`, "store.json");
  const absoluteStorePath = join(process.cwd(), relativeStorePath);
  const absoluteStoreRoot = dirname(absoluteStorePath);
  const apiLocalStorePath = join(process.cwd(), "apps", "api", relativeStorePath);
  const workerLocalStorePath = join(process.cwd(), "apps", "worker", relativeStorePath);
  const env = {
    ...process.env,
    NODE_ENV: "test",
    API_HOST: "127.0.0.1",
    API_PORT: String(port),
    ALLOW_BEARER_SESSION_AUTH: "false",
    DATA_STORE: "json",
    IMAGORA_STORE_PATH: relativeStorePath,
    IMAGORA_SEED_DEMO_DATA: "true",
    EXPOSE_CAPTCHA_ANSWER_FOR_TESTS: "true",
    ORDER_PENDING_TTL_MINUTES: "30",
    WORKER_POLL_INTERVAL_MS: "200",
    QUEUE_PROVIDER: "inline",
    IMAGE_PROVIDER_DEFAULT: "mock",
    STORAGE_PROVIDER: "inline",
    PAYMENT_PROVIDER: "mock",
    SAFETY_PROVIDER: "local"
  };
  const api = spawn(process.execPath, ["dist/main.js"], {
    cwd: join(process.cwd(), "apps", "api"),
    env,
    stdio: "ignore"
  });
  const worker = spawn(process.execPath, ["dist/main.js"], {
    cwd: join(process.cwd(), "apps", "worker"),
    env,
    stdio: "ignore"
  });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealth(baseUrl);

    const demo = await login(baseUrl, "demo@imagora.local", "Demo123!");
    const created = await post(
      baseUrl,
      "/api/generation/tasks",
      {
        clientRequestId: randomUUID(),
        prompt: "A realistic studio product photo with clean lighting",
        style: "product_photography",
        aspectRatio: "16:9",
        quantity: 1,
        quality: "standard"
      },
      demo.session
    );

    const completed = await waitForTask(baseUrl, demo.session, created.data.task.id);
    assert.equal(completed.data.task.status, "SUCCEEDED");
    assert.equal(completed.data.images.length, 1);

    const store = await readStore(absoluteStorePath);
    const storedTask = store.generationTasks.find((task) => task.id === created.data.task.id);
    assert.ok(storedTask);
    assert.equal(storedTask.status, "SUCCEEDED");
    assert.equal(await pathExists(apiLocalStorePath), false);
    assert.equal(await pathExists(workerLocalStorePath), false);
  } finally {
    api.kill();
    worker.kill();
    await rm(absoluteStoreRoot, { recursive: true, force: true });
    await rm(dirname(apiLocalStorePath), { recursive: true, force: true });
    await rm(dirname(workerLocalStorePath), { recursive: true, force: true });
  }
});

test("order creation and payment limits are enforced per user", async () => {
  const dir = await mkdtemp(join(tmpdir(), "imagora-order-rate-limit-"));
  const port = await reserveUnusedPort();
  const storePath = join(dir, "store.json");
  const origin = "http://127.0.0.1:3100";
  const env = {
    ...process.env,
    NODE_ENV: "test",
    API_HOST: "127.0.0.1",
    API_PORT: String(port),
    DATA_STORE: "json",
    IMAGORA_STORE_PATH: storePath,
    IMAGORA_SEED_DEMO_DATA: "true",
    EXPOSE_CAPTCHA_ANSWER_FOR_TESTS: "true",
    ALLOW_BEARER_SESSION_AUTH: "false",
    WEB_ORIGIN: origin,
    CSRF_ALLOWED_ORIGINS: origin,
    PAYMENT_PROVIDER: "mock",
    RATE_LIMIT_PROVIDER: "memory",
    RATE_LIMIT_ORDER_MAX: "2",
    RATE_LIMIT_ORDER_PAY_MAX: "1",
    RATE_LIMIT_WINDOW_MS: "60000"
  };
  const api = spawn(process.execPath, ["apps/api/dist/main.js"], { env, stdio: "ignore" });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealth(baseUrl);
    const firstUser = await login(baseUrl, "demo@imagora.local", "Demo123!");
    const firstOrder = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "mock", clientRequestId: randomUUID() },
      firstUser.session
    );
    const secondOrder = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "mock", clientRequestId: randomUUID() },
      firstUser.session
    );
    const limitedCreate = await postRaw(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "mock", clientRequestId: randomUUID() },
      firstUser.session
    );
    assert.equal(limitedCreate.status, 429);
    assert.equal(limitedCreate.payload.error.code, "RATE_LIMITED");

    const secondUser = await register(baseUrl, storePath, {
      email: "order-rate-limit-second@example.com",
      password: "OrderRateLimitPass123"
    });
    const otherUserOrder = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "mock", clientRequestId: randomUUID() },
      secondUser.session
    );
    assert.ok(otherUserOrder.data.order.id, "another user should have an independent order limit bucket");

    await post(baseUrl, `/api/orders/${firstOrder.data.order.id}/pay`, {}, firstUser.session);
    const limitedPay = await postRaw(baseUrl, `/api/orders/${secondOrder.data.order.id}/pay`, {}, firstUser.session);
    assert.equal(limitedPay.status, 429);
    assert.equal(limitedPay.payload.error.code, "RATE_LIMITED");
    await post(baseUrl, `/api/orders/${otherUserOrder.data.order.id}/pay`, {}, secondUser.session);
  } finally {
    api.kill();
    await rm(dir, { recursive: true, force: true });
  }
});

test("api wires stripe provider into checkout, webhook signing and credit grant", async () => {
  const dir = await mkdtemp(join(tmpdir(), "imagora-api-stripe-"));
  const port = await reserveUnusedPort();
  const storePath = join(dir, "store.json");
  const origin = "http://127.0.0.1:3100";
  const stripeServer = createFakeStripeServer();
  await stripeServer.listen();
  const stripeSecret = "sk_test_local_e2e";
  const webhookSecret = "whsec_local_e2e";
  const env = {
    ...process.env,
    NODE_ENV: "test",
    API_HOST: "127.0.0.1",
    API_PORT: String(port),
    ALLOW_BEARER_SESSION_AUTH: "false",
    IMAGORA_STORE_PATH: storePath,
    EXPOSE_CAPTCHA_ANSWER_FOR_TESTS: "true",
    ORDER_PENDING_TTL_MINUTES: "30",
    WORKER_POLL_INTERVAL_MS: "300",
    PAYMENT_PROVIDER: "stripe",
    STRIPE_SECRET_KEY: stripeSecret,
    STRIPE_WEBHOOK_SECRET: webhookSecret,
    STRIPE_API_BASE_URL: `http://127.0.0.1:${stripeServer.port}`,
    STRIPE_SUCCESS_URL: `${origin}/orders?paid=1`,
    STRIPE_CANCEL_URL: `${origin}/pricing?canceled=1`,
    STRIPE_TIMEOUT_MS: "5000",
    STRIPE_WEBHOOK_TOLERANCE_SECONDS: "300",
    RATE_LIMIT_ORDER_MAX: "100",
    RATE_LIMIT_ORDER_PAY_MAX: "100",
    WEB_ORIGIN: origin,
    CSRF_ALLOWED_ORIGINS: origin
  };
  const api = spawn(process.execPath, ["apps/api/dist/main.js"], { env, stdio: "ignore" });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitForHealth(baseUrl);

    const demo = await login(baseUrl, "demo@imagora.local", "Demo123!");
    const demoSession = demo.session;
    const otherUser = await register(baseUrl, storePath, {
      email: "stripe-lock-checkin@example.com",
      password: "StripeLockCheckinPass123"
    });

    const wrongProviderReject = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: demoSession,
        Origin: origin
      },
      body: JSON.stringify({ planId: "starter", paymentProvider: "mock", clientRequestId: crypto.randomUUID() })
    });
    const wrongProviderPayload = await wrongProviderReject.json();
    assert.equal(wrongProviderReject.status, 400);
    assert.equal(wrongProviderPayload.error.code, "VALIDATION_ERROR");

    const missingStripeOrderClientRequestId = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: demoSession,
        Origin: origin
      },
      body: JSON.stringify({ planId: "starter", paymentProvider: "stripe" })
    });
    const missingStripeOrderClientRequestPayload = await missingStripeOrderClientRequestId.json();
    assert.equal(missingStripeOrderClientRequestId.status, 400);
    assert.equal(missingStripeOrderClientRequestPayload.error.code, "VALIDATION_ERROR");

    const beforeCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    const stripeOrderClientRequestId = crypto.randomUUID();
    const createGate = stripeServer.blockNextCheckout();
    const pendingCreate = postRaw(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "stripe", clientRequestId: stripeOrderClientRequestId },
      demoSession
    );
    let gateTimer;
    try {
      await Promise.race([
        createGate.started,
        new Promise((_, reject) => {
          gateTimer = setTimeout(() => reject(new Error("Stripe checkout request did not start")), 3000);
        })
      ]);
      clearTimeout(gateTimer);
      await post(baseUrl, "/api/users/me/checkin", {}, otherUser.session);
    } finally {
      clearTimeout(gateTimer);
      createGate.release();
    }
    const createResponse = await pendingCreate;
    assert.equal(createResponse.status, 201, JSON.stringify(createResponse.payload));
    const orderCreated = createResponse.payload;
    assert.equal(orderCreated.data.order.paymentProvider, "stripe");
    assert.equal(orderCreated.data.order.status, "PENDING");
    assert.ok(orderCreated.data.checkoutUrl);
    assert.match(orderCreated.data.checkoutUrl, /^https:\/\/checkout\.stripe\.test\//);
    assert.equal(stripeServer.requests.length, 1);
    assert.equal(stripeServer.requests[0].path, "/v1/checkout/sessions");
    assert.match(stripeServer.requests[0].authorization ?? "", new RegExp(`^Bearer ${stripeSecret}$`));
    assert.equal(stripeServer.requests[0].idempotencyKey, `checkout_${orderCreated.data.order.id}`);
    const checkoutBody = new URLSearchParams(stripeServer.requests[0].body);
    assert.equal(checkoutBody.get("metadata[orderId]"), orderCreated.data.order.id);
    assert.equal(checkoutBody.get("metadata[orderNo]"), orderCreated.data.order.orderNo);
    assert.equal(
      checkoutBody.get("line_items[0][price_data][unit_amount]"),
      String(orderCreated.data.order.amountCents)
    );
    assert.equal(
      checkoutBody.get("line_items[0][price_data][currency]"),
      orderCreated.data.order.currency.toLowerCase()
    );
    const duplicateOrderCreated = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "stripe", clientRequestId: stripeOrderClientRequestId },
      demoSession
    );
    assert.equal(duplicateOrderCreated.data.order.id, orderCreated.data.order.id);
    assert.equal(stripeServer.requests.length, 1);

    const sessionId = stripeServer.lastSessionId();
    const eventId = `evt_${crypto.randomUUID()}`;
    const payload = stripeEventPayload({
      eventId,
      sessionId,
      orderId: orderCreated.data.order.id,
      orderNo: orderCreated.data.order.orderNo,
      amountCents: orderCreated.data.order.amountCents,
      currency: orderCreated.data.order.currency
    });

    const missingSignature = await fetch(`${baseUrl}/api/payments/webhooks/stripe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload
    });
    assert.equal(missingSignature.status, 400);

    const tamperedPayload = stripeEventPayload({
      eventId,
      sessionId,
      orderId: orderCreated.data.order.id,
      orderNo: orderCreated.data.order.orderNo,
      amountCents: orderCreated.data.order.amountCents + 1,
      currency: orderCreated.data.order.currency
    });
    const tamperedWebhook = await fetch(`${baseUrl}/api/payments/webhooks/stripe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Stripe-Signature": stripeSignatureHeader(webhookSecret, payload)
      },
      body: tamperedPayload
    });
    assert.equal(tamperedWebhook.status, 400);

    const webhookResponse = await postStripeWebhook(baseUrl, webhookSecret, payload);
    assert.equal(webhookResponse.status, 200);
    const webhookBody = await webhookResponse.json();
    assert.equal(webhookBody.data.credited, true);
    assert.equal(webhookBody.data.order.status, "PAID");
    assert.equal(webhookBody.data.order.paymentProvider, "stripe");
    assert.equal(webhookBody.data.balanceAfter, beforeCredits.data.account.balance + orderCreated.data.plan.credits);

    const duplicateWebhook = await postStripeWebhook(baseUrl, webhookSecret, payload);
    assert.equal(duplicateWebhook.status, 200);
    const duplicateBody = await duplicateWebhook.json();
    assert.equal(duplicateBody.data.credited, false);
    assert.equal(duplicateBody.data.duplicateEvent, true);
    assert.equal(duplicateBody.data.balanceAfter, webhookBody.data.balanceAfter);

    const afterCredits = await get(baseUrl, "/api/users/me/credits", demoSession);
    assert.equal(afterCredits.data.account.balance, webhookBody.data.balanceAfter);

    const orderAfterPay = await get(baseUrl, `/api/orders/${orderCreated.data.order.id}`, demoSession);
    assert.equal(orderAfterPay.data.order.status, "PAID");
    assert.equal(orderAfterPay.data.order.paymentProvider, "stripe");
    assert.equal(orderAfterPay.data.order.paymentIntentId, sessionId);

    const requestCountBeforePaidRetry = stripeServer.requests.length;
    const repayPaidOrder = await post(baseUrl, `/api/orders/${orderCreated.data.order.id}/pay`, {}, demoSession);
    assert.equal(repayPaidOrder.data.order.status, "PAID");
    assert.equal(repayPaidOrder.data.checkoutUrl, null);
    assert.equal(repayPaidOrder.data.balanceAfter, webhookBody.data.balanceAfter);
    assert.equal(stripeServer.requests.length, requestCountBeforePaidRetry);

    const amountMismatchOrder = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "stripe", clientRequestId: crypto.randomUUID() },
      demoSession
    );
    const amountMismatchSession = stripeServer.lastSessionId();
    const amountMismatchPayload = stripeEventPayload({
      eventId: `evt_${crypto.randomUUID()}`,
      sessionId: amountMismatchSession,
      orderId: amountMismatchOrder.data.order.id,
      orderNo: amountMismatchOrder.data.order.orderNo,
      amountCents: amountMismatchOrder.data.order.amountCents + 1,
      currency: amountMismatchOrder.data.order.currency
    });
    const amountMismatchResponse = await postStripeWebhook(baseUrl, webhookSecret, amountMismatchPayload);
    assert.equal(amountMismatchResponse.status, 200);
    const amountMismatchBody = await amountMismatchResponse.json();
    assert.equal(amountMismatchBody.data.credited, false);
    assert.equal(amountMismatchBody.data.reason, "AMOUNT_MISMATCH");
    const amountMismatchAfter = await get(baseUrl, `/api/orders/${amountMismatchOrder.data.order.id}`, demoSession);
    assert.equal(amountMismatchAfter.data.order.status, "PENDING");

    const orderNoMismatchOrder = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "stripe", clientRequestId: crypto.randomUUID() },
      demoSession
    );
    const orderNoMismatchSession = stripeServer.lastSessionId();
    const orderNoMismatchPayload = stripeEventPayload({
      eventId: `evt_${crypto.randomUUID()}`,
      sessionId: orderNoMismatchSession,
      orderId: orderNoMismatchOrder.data.order.id,
      orderNo: "IM-STRIPE-TAMPER",
      amountCents: orderNoMismatchOrder.data.order.amountCents,
      currency: orderNoMismatchOrder.data.order.currency
    });
    const orderNoMismatchResponse = await postStripeWebhook(baseUrl, webhookSecret, orderNoMismatchPayload);
    const orderNoMismatchBody = await orderNoMismatchResponse.json();
    assert.equal(orderNoMismatchBody.data.credited, false);
    assert.equal(orderNoMismatchBody.data.reason, "ORDER_NO_MISMATCH");

    const continueOrder = await post(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "stripe", clientRequestId: crypto.randomUUID() },
      demoSession
    );
    const continuePayResponse = await post(baseUrl, `/api/orders/${continueOrder.data.order.id}/pay`, {}, demoSession);
    assert.equal(continuePayResponse.data.order.status, "PENDING");
    assert.ok(continuePayResponse.data.checkoutUrl);
    assert.match(continuePayResponse.data.checkoutUrl, /^https:\/\/checkout\.stripe\.test\//);

    const retryClientRequestId = randomUUID();
    stripeServer.failNextCheckout();
    const failedCreate = await postRaw(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "stripe", clientRequestId: retryClientRequestId },
      demoSession
    );
    assert.equal(failedCreate.status, 500);
    const afterFailedCreate = await readStore(storePath);
    const reservedOrder = afterFailedCreate.orders.find((order) =>
      afterFailedCreate.paymentEvents.some(
        (event) =>
          event.orderId === order.id &&
          event.eventType === "checkout.requested" &&
          event.payload.clientRequestId === retryClientRequestId
      )
    );
    assert.ok(reservedOrder, "the order reservation should survive a payment provider failure");
    assert.equal(reservedOrder.paymentIntentId, null);
    const failedRequest = stripeServer.requests.at(-1);
    const retryResponse = await postRaw(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "stripe", clientRequestId: retryClientRequestId },
      demoSession
    );
    assert.equal(retryResponse.status, 200);
    assert.equal(retryResponse.payload.data.order.id, reservedOrder.id);
    assert.equal(stripeServer.requests.at(-1).idempotencyKey, failedRequest.idempotencyKey);
    const afterRetry = await readStore(storePath);
    assert.equal(
      afterRetry.orders.filter((order) => order.id === reservedOrder.id).length,
      1,
      "retry should reuse the original order"
    );

    const payRetryClientRequestId = randomUUID();
    stripeServer.failNextCheckout();
    const failedPaySetup = await postRaw(
      baseUrl,
      "/api/orders",
      { planId: "starter", paymentProvider: "stripe", clientRequestId: payRetryClientRequestId },
      demoSession
    );
    assert.equal(failedPaySetup.status, 500);
    const afterFailedPaySetup = await readStore(storePath);
    const payRetryOrder = afterFailedPaySetup.orders.find((order) =>
      afterFailedPaySetup.paymentEvents.some(
        (event) =>
          event.orderId === order.id &&
          event.eventType === "checkout.requested" &&
          event.payload.clientRequestId === payRetryClientRequestId
      )
    );
    assert.ok(payRetryOrder);
    const payGate = stripeServer.blockNextCheckout();
    const pendingPay = postRaw(baseUrl, `/api/orders/${payRetryOrder.id}/pay`, {}, demoSession);
    let payGateTimer;
    try {
      await Promise.race([
        payGate.started,
        new Promise((_, reject) => {
          payGateTimer = setTimeout(() => reject(new Error("pay retry did not reach Stripe")), 3000);
        })
      ]);
      clearTimeout(payGateTimer);
      const checkinDuringPayment = await post(baseUrl, "/api/users/me/checkin", {}, demoSession);
      assert.ok(checkinDuringPayment.data.credits >= 30);
    } finally {
      clearTimeout(payGateTimer);
      payGate.release();
    }
    const payResponse = await pendingPay;
    assert.equal(payResponse.status, 200);
    assert.ok(payResponse.payload.data.checkoutUrl);

    const storeAfter = await readStore(storePath);
    const stripeEvents = storeAfter.paymentEvents.filter((event) => event.provider === "stripe");
    assert.ok(stripeEvents.some((event) => event.providerEventId === eventId));
    assert.equal(stripeEvents.filter((event) => event.providerEventId === eventId).length, 1);
  } finally {
    api.kill();
    await stripeServer.close();
    await rm(dir, { recursive: true, force: true });
  }
});

function productionApiEnv(overrides = {}) {
  return {
    ...process.env,
    NODE_ENV: "production",
    WEB_ORIGIN: "https://imagora.example",
    CAPTCHA_PROVIDER: "turnstile",
    TURNSTILE_SITE_KEY: "0x4AAAAAAAAAAAAAAAAAAAAA",
    TURNSTILE_SECRET_KEY: "0x4BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
    TURNSTILE_TIMEOUT_MS: "10000",
    DATABASE_URL: "postgresql://imagora:imagora@db.example:5432/imagora",
    REDIS_URL: "redis://redis.example:6379",
    OPENAI_API_KEY: "sk-test",
    OPENAI_BASE_URL: "https://relay.example/v1",
    IMAGE_CHANNEL_CONFIG_KEY: "production-test-key-with-32-characters",
    S3_ENDPOINT: "https://s3.example",
    S3_BUCKET: "imagora",
    S3_ACCESS_KEY_ID: "test-access-key",
    S3_SECRET_ACCESS_KEY: "test-secret-key",
    S3_PUBLIC_BASE_URL: "https://cdn.example",
    STRIPE_SECRET_KEY: "sk_test",
    STRIPE_WEBHOOK_SECRET: "whsec_test",
    STRIPE_SUCCESS_URL: "https://imagora.example/payment/success",
    STRIPE_CANCEL_URL: "https://imagora.example/payment/cancel",
    OPENAI_TIMEOUT_MS: "300000",
    OPENAI_MAX_RETRIES: "1",
    GENERATION_RUNNING_TIMEOUT_MS: "1500000",
    MAILER_PROVIDER: "smtp",
    SMTP_HOST: "smtp.example",
    SMTP_USER: "imagora",
    SMTP_PASSWORD: "smtp-secret",
    SMTP_FROM: "noreply@imagora.example",
    SAFETY_PROVIDER: "http",
    SAFETY_TEXT_ENDPOINT: "https://safety.example/text",
    SAFETY_IMAGE_ENDPOINT: "https://safety.example/image",
    DATA_STORE: "prisma",
    QUEUE_PROVIDER: "bullmq",
    IMAGE_PROVIDER_DEFAULT: "openai",
    IMAGE_MODEL_DEFAULT: "openai:gpt-image-2",
    STORAGE_PROVIDER: "s3",
    PAYMENT_PROVIDER: "stripe",
    RATE_LIMIT_PROVIDER: "redis",
    RUNTIME_STATE_PROVIDER: "redis",
    SESSION_COOKIE_SECURE: "true",
    SESSION_COOKIE_SAMESITE: "Strict",
    ALERT_EMAIL_TO: "ops@imagora.example",
    ALLOW_BEARER_SESSION_AUTH: "false",
    ...overrides
  };
}

function runProcess(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill();
      const detail = stderr.trim() ? `\nstderr:\n${stderr.trim()}` : "";
      reject(new Error(`${command} ${args.join(" ")} timed out after 15000ms${detail}`));
    }, 15000);

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      resolve({ code, stderr });
    });
  });
}

async function login(baseUrl, email, password) {
  const firstProof = await verifyCaptcha(baseUrl);
  const secondProof = await verifyCaptcha(baseUrl);
  return authPost(baseUrl, "/api/auth/login", {
    email,
    password,
    captchaVerificationIds: [firstProof.data.verificationId, secondProof.data.verificationId]
  });
}

async function register(baseUrl, storePath, body) {
  await authPost(baseUrl, "/api/auth/register", { ...body, inviteCode: await testInvite(storePath) });
  return login(baseUrl, body.email, body.password);
}

async function authPost(baseUrl, path, body, origin) {
  const response = await authFetch(baseUrl, path, body, origin);
  const payload = await response.json();
  assert.equal(response.ok, true, JSON.stringify(payload));
  assert.ok(payload.data);
  assert.equal("token" in payload.data, false);

  if (path === "/api/auth/register") {
    assert.equal(response.headers.has("set-cookie"), false);
    return payload;
  }
  const setCookie = readSetCookie(response);
  assert.match(setCookie, /^imagora_session=/);
  assert.match(setCookie, /;\s*HttpOnly/i);
  assert.match(setCookie, /;\s*SameSite=Strict/i);
  const session = setCookie.split(";")[0];
  const sessionValue = session.split("=").slice(1).join("=");
  assert.ok(sessionValue);
  return { ...payload, session, sessionValue };
}

async function rawAuthPost(baseUrl, path, body, origin) {
  const response = await authFetch(baseUrl, path, body, origin);
  return {
    status: response.status,
    payload: await response.json()
  };
}

async function rawApiPost(baseUrl, path, body, origin = defaultWriteOrigin) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(origin ? { Origin: origin } : {})
    },
    body: JSON.stringify(body)
  });
  return {
    status: response.status,
    payload: await response.json()
  };
}

async function verifyCaptcha(baseUrl, origin = defaultWriteOrigin) {
  const captcha = await getCaptcha(baseUrl, origin);
  const response = await fetch(`${baseUrl}/api/auth/captcha/verify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(origin ? { Origin: origin } : {})
    },
    body: JSON.stringify({
      captchaId: captcha.data.captchaId,
      captchaSelections: captcha.data.answer
    })
  });
  const payload = await response.json();
  assert.equal(response.ok, true, JSON.stringify(payload));
  assert.ok(payload.data?.verificationId);
  assert.ok(payload.data?.expiresAt);
  return payload;
}

async function getCaptcha(baseUrl, origin = defaultWriteOrigin) {
  const response = await fetch(`${baseUrl}/api/auth/captcha`, {
    headers: origin ? { Origin: origin } : undefined
  });
  const payload = await response.json();
  assert.equal(response.ok, true, JSON.stringify(payload));
  assert.ok(payload.data?.captchaId);
  assert.ok(payload.data?.imageSvg);
  assert.ok(payload.data?.instruction);
  assert.ok(payload.data?.requiredSelections);
  assert.ok(payload.data?.optionCount >= 12);
  assert.ok(payload.data?.expiresAt);
  return payload;
}

async function authFetch(baseUrl, path, body, origin = defaultWriteOrigin) {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(origin ? { Origin: origin } : {})
    },
    body: JSON.stringify(body)
  });
}

function reserveUnusedPort() {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const port = address.port;
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(port);
      });
    });
  });
}

function readSetCookie(response) {
  const getSetCookie = response.headers.getSetCookie?.bind(response.headers);
  const setCookie = getSetCookie ? getSetCookie()[0] : response.headers.get("set-cookie");
  assert.ok(setCookie);
  return setCookie;
}

async function waitForHealth(baseUrl, timeoutMs = 6000) {
  const attempts = Math.max(1, Math.ceil(timeoutMs / 200));
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) {
        return;
      }
    } catch {
      // keep polling
    }
    await sleep(200);
  }
  throw new Error("API health check timed out");
}

async function waitForCondition(check, timeoutMs = 3000, intervalMs = 50, message = "Condition not met") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await sleep(intervalMs);
  }
  throw new Error(message);
}

async function waitForTask(baseUrl, session, taskId) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const response = await get(baseUrl, `/api/generation/tasks/${taskId}`, session);
    if (["SUCCEEDED", "FAILED", "BLOCKED"].includes(response.data.task.status)) {
      return response;
    }
    await sleep(300);
  }
  throw new Error("Task did not complete");
}

async function post(baseUrl, path, body, session) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...sessionHeaders(session)
    },
    body: JSON.stringify(body)
  });
  const payload = await response.json();
  assert.equal(response.ok, true, JSON.stringify(payload));
  return payload;
}

async function postRaw(baseUrl, path, body, session) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...sessionHeaders(session)
    },
    body: JSON.stringify(body)
  });
  return { status: response.status, payload: await response.json() };
}

async function patch(baseUrl, path, body, session) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...sessionHeaders(session)
    },
    body: JSON.stringify(body)
  });
  const payload = await response.json();
  assert.equal(response.ok, true, JSON.stringify(payload));
  return payload;
}

async function deleteRequest(baseUrl, path, session) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "DELETE",
    headers: sessionHeaders(session)
  });
  const payload = await response.json();
  assert.equal(response.ok, true, JSON.stringify(payload));
  return payload;
}

async function get(baseUrl, path, session) {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: sessionHeaders(session)
  });
  const payload = await response.json();
  assert.equal(response.ok, true, JSON.stringify(payload));
  return payload;
}

async function fetchJsonWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    return {
      response,
      payload: await response.json()
    };
  } finally {
    clearTimeout(timeout);
  }
}

function assertPublicGenerationTask(task) {
  const allowed = new Set([
    "id",
    "userId",
    "clientRequestId",
    "conversationId",
    "userPrompt",
    "parentTaskId",
    "retryOfTaskId",
    "referenceImageId",
    "prompt",
    "negativePrompt",
    "style",
    "aspectRatio",
    "width",
    "height",
    "quantity",
    "quality",
    "modelProvider",
    "modelName",
    "channel",
    "status",
    "progress",
    "creditCost",
    "refundedCredits",
    "failureCode",
    "failureMessage",
    "startedAt",
    "completedAt",
    "createdAt",
    "updatedAt"
  ]);
  assert.ok(task);
  for (const key of Object.keys(task)) assert.ok(allowed.has(key), "Unexpected public task field: " + key);
  assert.equal(typeof task.refundedCredits, "number");
  assert.doesNotMatch(
    JSON.stringify(task),
    /modelSnapshot|providerCostCents|baseUrl|costCentsPerImage|quantityMultiplier/
  );
}

function sessionHeaders(session) {
  return {
    Origin: defaultWriteOrigin,
    ...(session ? { Cookie: session } : {})
  };
}

async function pathExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function readStore(storePath) {
  return new JsonStore(storePath).read();
}

async function updateStoreJson(storePath, updater) {
  return new JsonStore(storePath).update((store) => updater(store));
}

function createPaginationTask(id, userId, createdAt) {
  return {
    id,
    userId,
    clientRequestId: `client-${id}`,
    referenceImageId: null,
    prompt: `pagination prompt ${id}`,
    negativePrompt: null,
    style: "illustration",
    aspectRatio: "1:1",
    width: 1024,
    height: 1024,
    quantity: 1,
    quality: "draft",
    modelProvider: "mock",
    modelName: "mock:default",
    status: "SUCCEEDED",
    creditCost: 1,
    providerCostCents: 0,
    failureCode: null,
    failureMessage: null,
    startedAt: createdAt,
    completedAt: createdAt,
    createdAt,
    updatedAt: createdAt
  };
}

function createPaginationImage(id, taskId, userId, createdAt) {
  return {
    id,
    taskId,
    userId,
    projectId: null,
    storageKey: `generated/${userId}/${id}.svg`,
    thumbnailKey: `generated/${userId}/${id}-thumb.svg`,
    thumbnailUrl: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>",
    publicUrl: "",
    width: 1024,
    height: 1024,
    fileSize: 128,
    mimeType: "image/svg+xml",
    safetyStatus: "PASSED",
    visibility: "PRIVATE",
    generationMetadata: {
      taskId,
      prompt: `pagination image ${id}`,
      negativePrompt: null,
      style: "illustration",
      aspectRatio: "1:1",
      quality: "draft",
      quantity: 1,
      modelProvider: "mock",
      modelName: "mock:default",
      width: 1024,
      height: 1024,
      creditCost: 1,
      createdAt
    },
    deletedAt: null,
    createdAt
  };
}

async function forceStaleRunningTask(storePath, taskId) {
  await updateStoreJson(storePath, (store) => {
    const task = store.generationTasks.find((item) => item.id === taskId);
    assert.ok(task);
    task.status = "RUNNING";
    task.startedAt = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    task.completedAt = null;
    task.updatedAt = task.startedAt;
  });
}

async function removeOrderCreditGrant(storePath, orderId) {
  await updateStoreJson(storePath, (store) => {
    const entryIndex = store.creditLedgerEntries.findIndex(
      (entry) => entry.sourceId === orderId && entry.idempotencyKey === `order-grant:${orderId}`
    );
    assert.notEqual(entryIndex, -1);
    const [entry] = store.creditLedgerEntries.splice(entryIndex, 1);
    const account = store.creditAccounts.find((item) => item.userId === entry.userId);
    assert.ok(account);
    account.balance -= entry.amount;
    account.totalEarned -= entry.amount;
    account.updatedAt = new Date().toISOString();
  });
}

async function seedSucceededPaymentEvent(storePath, orderId, providerEventId, amountCents) {
  await updateStoreJson(storePath, (store) => {
    const order = store.orders.find((item) => item.id === orderId);
    assert.ok(order);
    const now = new Date().toISOString();
    store.paymentEvents.push({
      id: crypto.randomUUID(),
      provider: "mock",
      providerEventId,
      orderId,
      eventType: "payment.succeeded",
      payload: {
        providerEventId,
        orderId,
        orderNo: order.orderNo,
        amountCents,
        currency: order.currency
      },
      processedAt: now,
      createdAt: now
    });
  });
}

async function markOrderExpired(storePath, orderId) {
  await updateStoreJson(storePath, (store) => {
    const order = store.orders.find((item) => item.id === orderId);
    assert.ok(order);
    const expiredAt = new Date(Date.now() - 31 * 60 * 1000).toISOString();
    order.createdAt = expiredAt;
    order.updatedAt = expiredAt;
  });
}

function createFakeStripeServer() {
  const requests = [];
  let port = 0;
  let lastSessionId = null;
  let nextCheckoutGate = null;
  let checkoutFailures = 0;
  const server = createHttpServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => {
      chunks.push(chunk);
    });
    request.on("end", async () => {
      requests.push({
        method: request.method,
        path: request.url,
        authorization: request.headers.authorization,
        idempotencyKey: request.headers["idempotency-key"],
        body: Buffer.concat(chunks).toString("utf8")
      });
      const isCheckoutRequest = request.method === "POST" && request.url === "/v1/checkout/sessions";
      if (isCheckoutRequest && nextCheckoutGate) {
        const gate = nextCheckoutGate;
        nextCheckoutGate = null;
        gate.markStarted();
        await gate.released;
      }
      if (isCheckoutRequest && checkoutFailures > 0) {
        checkoutFailures -= 1;
        response.statusCode = 503;
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ error: { message: "simulated Stripe outage" } }));
        return;
      }
      const sessionId = `cs_test_${requests.length}_${Math.random().toString(36).slice(2, 10)}`;
      lastSessionId = sessionId;
      response.statusCode = 200;
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          id: sessionId,
          url: `https://checkout.stripe.test/pay/${sessionId}`
        })
      );
    });
  });

  return {
    requests,
    get port() {
      return port;
    },
    lastSessionId() {
      return lastSessionId;
    },
    blockNextCheckout() {
      if (nextCheckoutGate) throw new Error("A Stripe checkout request is already blocked");
      let markStarted;
      let release;
      const started = new Promise((resolve) => {
        markStarted = resolve;
      });
      const released = new Promise((resolve) => {
        release = resolve;
      });
      nextCheckoutGate = { markStarted, released };
      return { started, release };
    },
    failNextCheckout() {
      checkoutFailures += 1;
    },
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          const address = server.address();
          assert.ok(address && typeof address === "object");
          port = address.port;
          resolve();
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  };
}

function stripeEventPayload({ eventId, sessionId, orderId, orderNo, amountCents, currency }) {
  return JSON.stringify({
    id: eventId,
    type: "checkout.session.completed",
    data: {
      object: {
        id: sessionId,
        amount_total: amountCents,
        currency: currency.toLowerCase(),
        client_reference_id: orderId,
        payment_intent: sessionId,
        payment_status: "paid",
        metadata: {
          orderId,
          orderNo
        }
      }
    }
  });
}

function stripeSignatureHeader(secret, payload, timestamp = Math.floor(Date.now() / 1000)) {
  const signature = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  return `t=${timestamp},v1=${signature}`;
}

async function postStripeWebhook(baseUrl, secret, payload) {
  return fetch(`${baseUrl}/api/payments/webhooks/stripe`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Stripe-Signature": stripeSignatureHeader(secret, payload)
    },
    body: payload
  });
}

function createFakeOpenAiServer(responses, modelDirectory) {
  const requests = [];
  let port = 0;
  const server = createHttpServer((request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.statusCode = modelDirectory ? 200 : 404;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(modelDirectory ?? {}));
      return;
    }
    const next = responses.shift();
    assert.ok(next, "Unexpected OpenAI request");
    const chunks = [];
    request.on("data", (chunk) => {
      chunks.push(chunk);
    });
    request.on("end", async () => {
      requests.push({
        method: request.method,
        path: request.url,
        authorization: request.headers.authorization,
        contentType: request.headers["content-type"],
        rawBody: Buffer.concat(chunks),
        body: Buffer.concat(chunks).toString("utf8")
      });
      if (next.delayMs) {
        await sleep(next.delayMs);
      }
      response.statusCode = next.status;
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify(
          typeof next.body === "function" ? next.body(JSON.parse(Buffer.concat(chunks).toString("utf8"))) : next.body
        )
      );
    });
  });

  return {
    requests,
    get port() {
      return port;
    },
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          const address = server.address();
          assert.ok(address && typeof address === "object");
          port = address.port;
          resolve();
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  };
}

test("generation moderation releases the write lock and rejects changed rules, balances and retry inputs", async (t) => {
  for (const scenario of ["rules", "balance", "input", "unrelated"]) {
    await t.test(scenario, async (t) => {
      let entered;
      let release;
      const started = new Promise((resolve) => {
        entered = resolve;
      });
      const resumed = new Promise((resolve) => {
        release = resolve;
      });
      const server = createHttpServer(async (request, response) => {
        for await (const _chunk of request) {
          /* drain the moderation payload */
        }
        entered();
        await resumed;
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ status: "PASSED", reasonCode: "OK", reasonMessage: "passed", provider: "test" }));
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      t.after(async () => {
        release();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      });
      const endpoint = "http://127.0.0.1:" + server.address().port;
      const fixture = await createRetryFixture(t, {
        SAFETY_PROVIDER: "http",
        SAFETY_TEXT_ENDPOINT: endpoint,
        SAFETY_IMAGE_ENDPOINT: endpoint,
        SAFETY_PROVIDER_TIMEOUT_MS: "10000"
      });
      const source = await fixture.seedFailed();
      const before = await readStore(fixture.storePath);
      const pending = fixture.retry(source.id, {});
      let timer;
      try {
        await Promise.race([
          started,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("moderation did not start")), 3000);
          })
        ]);
        clearTimeout(timer);
        const write = updateStoreJson(fixture.storePath, (data) => {
          if (scenario === "rules")
            data.safetyRules.push({
              id: randomUUID(),
              term: source.prompt,
              action: "BLOCK",
              status: "ACTIVE",
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            });
          if (scenario === "balance") data.creditAccounts.find((item) => item.userId === fixture.userId).balance = 0;
          if (scenario === "input")
            data.generationTasks.find((item) => item.id === source.id).prompt = "Changed while moderating";
          if (scenario === "unrelated")
            data.users.find((item) => item.id === fixture.userId).nickname = "Unrelated write";
        });
        await Promise.race([
          write,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("moderation retained the store lock")), 2500);
          })
        ]);
      } finally {
        clearTimeout(timer);
        release();
      }
      const response = await pending;
      if (scenario === "unrelated") {
        assert.equal(response.status, 201);
      } else {
        assert.equal(response.status, scenario === "balance" ? 402 : 409);
        assert.equal(
          response.payload.error.code,
          scenario === "balance" ? "INSUFFICIENT_CREDITS" : "GENERATION_CHANGED"
        );
        const after = await readStore(fixture.storePath);
        assert.equal(after.generationTasks.length, before.generationTasks.length);
        assert.equal(after.creditLedgerEntries.length, before.creditLedgerEntries.length);
      }
    });
  }
});
