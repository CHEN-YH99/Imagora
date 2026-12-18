import { issueInviteCode } from "../packages/database/dist/index.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { relative } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import Fastify from "fastify";
import { JsonStore, hashPassword, verifyPassword } from "../packages/database/dist/index.js";
import { createEmptyStoreData } from "../packages/database/dist/prisma-store-persistence.js";
import { AppError, publicUser } from "../packages/shared/dist/index.js";
import { z } from "zod";
import { addDays, envNumber } from "../apps/api/dist/runtime.js";
import { referenceUploadSchema } from "../apps/api/dist/schemas.js";
import { extensionForMime, inspectReferenceUpload } from "../apps/api/dist/image-upload.js";
import { registerGenerationRoutes } from "../apps/api/dist/routes/generation.js";
import { rateLimitRules } from "../apps/api/dist/rate-limit-runtime.js";
import { registerAuthRoutes } from "../apps/api/dist/routes/auth.js";
import * as authRuntime from "../apps/api/dist/auth-runtime.js";
import * as captchaRuntime from "../apps/api/dist/captcha-runtime.js";
import * as turnstileRuntime from "../apps/api/dist/turnstile-runtime.js";
import * as schemas from "../apps/api/dist/schemas.js";
import { envString } from "../apps/api/dist/runtime.js";
import { runtimeState } from "../apps/api/dist/runtime-state.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const root = process.cwd();

test("reference uploads and image-to-reference copies share one rate limit bucket", () => {
  const rule = rateLimitRules.find((item) => item.id === "reference-upload");
  assert.equal(rule.method, "POST");
  assert.ok(rule.pattern.test("/api/uploads/reference-images"));
  assert.ok(rule.pattern.test("/api/images/own-image/reference"));
  assert.ok(!rule.pattern.test("/api/images/own-image/preview-url"));
});

test("production auth hides SVG captcha and rejects proof bypasses before writing accounts or sessions", async (t) => {
  const fixture = await createTurnstileAuthFixture(t);
  const config = await fixture.app.inject({ method: "GET", url: "/api/auth/captcha-config" });
  assert.equal(config.statusCode, 200);
  assert.deepEqual(config.json().data, {
    mode: "turnstile",
    turnstile: { enabled: true, siteKey: "0x4AAAAAAAAAAAAAAAAAAAAA" }
  });
  assert.doesNotMatch(config.body, /0x4BBBBBBBB/);
  for (const request of [
    { method: "GET", url: "/api/auth/captcha" },
    { method: "POST", url: "/api/auth/captcha/verify", payload: {} }
  ]) {
    const response = await fixture.app.inject(request);
    assert.equal(response.statusCode, 404);
    assert.equal(response.json().error.code, "CAPTCHA_DISABLED");
    assert.doesNotMatch(response.body, /imageSvg|answerHash/);
  }
  assert.throws(captchaRuntime.createCaptchaChallenge, { code: "CAPTCHA_DISABLED" });
  await assert.rejects(captchaRuntime.verifyCaptchaVerifications([randomUUID(), randomUUID()]), {
    code: "CAPTCHA_DISABLED"
  });
  const bypasses = [
    fixture.register({}),
    fixture.login({ captchaVerificationIds: [randomUUID(), randomUUID()] }),
    fixture.register({ turnstileToken: "x".repeat(2049) }),
    fixture.login({ turnstileToken: "x".repeat(2049) })
  ];
  const responses = await Promise.all(bypasses);
  assert.deepEqual(
    responses.map((response) => response.statusCode),
    [400, 400, 400, 400]
  );
  assert.deepEqual(
    responses.map((response) => response.json().error.code),
    ["CAPTCHA_REQUIRED", "CAPTCHA_REQUIRED", "VALIDATION_ERROR", "VALIDATION_ERROR"]
  );
  assert.equal(fixture.writes(), 0);
  assert.equal(fixture.data.users.length, 0);
  assert.equal(fixture.data.sessions.length, 0);
  assert.equal(fixture.data.creditLedgerEntries.length, 0);
});

test("Turnstile auth rejects upstream failures safely and grants welcome credits once for a concurrent token", async (t) => {
  const fixture = await createTurnstileAuthFixture(t);
  const upstreamSecret = "synthetic-secret-never-expose";
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error(upstreamSecret);
  });
  const failed = await fixture.register({ turnstileToken: randomUUID() });
  assert.equal(failed.statusCode, 503);
  assert.equal(failed.json().error.code, "CAPTCHA_UNAVAILABLE");
  assert.doesNotMatch(failed.body, /synthetic-secret|0x4BBBBBBBB/);
  assert.equal(fixture.writes(), 0);
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(JSON.stringify({ success: true, hostname: "imagora.example", action: "auth" }))
  );
  const token = randomUUID();
  const responses = await Promise.all(Array.from({ length: 8 }, () => fixture.register({ turnstileToken: token })));
  assert.equal(responses.filter((response) => response.statusCode === 201).length, 1);
  assert.equal(responses.filter((response) => response.json().error?.code === "CAPTCHA_INVALID").length, 7);
  assert.equal(fixture.writes(), 1);
  assert.equal(fixture.data.users.length, 1);
  assert.equal(fixture.data.sessions.length, 0);
  assert.equal(fixture.data.creditAccounts[0].balance, 120);
  assert.equal(fixture.data.creditLedgerEntries.length, 1);
  const created = responses.find((response) => response.statusCode === 201);
  assert.equal(created.json().data.user.passwordHash, undefined);
  assert.equal(created.headers["set-cookie"], undefined);
  const replay = await fixture.login({ turnstileToken: token });
  assert.equal(replay.statusCode, 400);
  assert.equal(replay.json().error.code, "CAPTCHA_INVALID");
  assert.equal(fixture.writes(), 1);
});

test("old login retry cookies cannot bypass Turnstile and newly verified retries keep a finite allowance", async (t) => {
  const fixture = await createTurnstileAuthFixture(t);
  const legacyToken = randomUUID();
  await runtimeState.setLoginAttempt(legacyToken, 5, 300_000);
  const oldCookie = "imagora_login_attempt=" + legacyToken;
  const legacy = await fixture.login({}, oldCookie);
  assert.equal(legacy.statusCode, 400);
  assert.equal(legacy.json().error.code, "CAPTCHA_REQUIRED");
  assert.equal(fixture.writes(), 0);
  const fetchMock = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(JSON.stringify({ success: true, hostname: "imagora.example", action: "auth" }))
  );
  assert.equal((await fixture.register({ turnstileToken: randomUUID() })).statusCode, 201);
  const firstFailure = await fixture.login({ password: "WrongPassword123", turnstileToken: randomUUID() });
  assert.equal(firstFailure.statusCode, 401);
  assert.equal(firstFailure.json().error.code, "INVALID_CREDENTIALS");
  const cookie = String(firstFailure.headers["set-cookie"]).split(";")[0];
  assert.match(cookie, /^imagora_login_attempt=[0-9a-f-]{36}$/);
  for (let index = 0; index < 2; index += 1) {
    const retry = await fixture.login({ password: "WrongPassword123" }, cookie);
    assert.equal(retry.statusCode, 401);
    assert.equal(retry.json().error.code, "INVALID_CREDENTIALS");
  }
  const exhausted = await fixture.login({}, cookie);
  assert.equal(exhausted.statusCode, 400);
  assert.equal(exhausted.json().error.code, "CAPTCHA_REQUIRED");
  assert.equal(
    fetchMock.mock.callCount(),
    2,
    "finite password retries should reuse only the verified server-side allowance"
  );
  const sessionCount = fixture.data.sessions.length;
  const success = await fixture.login({ turnstileToken: randomUUID() }, cookie);
  assert.equal(success.statusCode, 200);
  assert.equal(fixture.data.sessions.length, sessionCount + 1);
  assert.match(String(success.headers["set-cookie"]), /imagora_login_attempt=;/);
  assert.match(String(success.headers["set-cookie"]), /imagora_session=/);
  for (const flag of ["HttpOnly", "Secure", "SameSite=Strict"])
    assert.ok(String(success.headers["set-cookie"]).includes(flag));
  assert.equal(fetchMock.mock.callCount(), 3);
});

async function createTurnstileAuthFixture(t) {
  const values = {
    NODE_ENV: "production",
    CAPTCHA_PROVIDER: "turnstile",
    TURNSTILE_SITE_KEY: "0x4AAAAAAAAAAAAAAAAAAAAA",
    TURNSTILE_SECRET_KEY: "0x4BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
    WEB_ORIGIN: "https://imagora.example",
    LOGIN_ATTEMPT_MAX_TRIES: "2",
    LOGIN_ATTEMPT_COOKIE_NAME: "imagora_login_attempt",
    SESSION_COOKIE_NAME: "imagora_session",
    SESSION_COOKIE_SAMESITE: "Strict",
    SESSION_COOKIE_SECURE: "true",
    EXPOSE_CAPTCHA_ANSWER_FOR_TESTS: "true"
  };
  const previous = new Map(Object.keys(values).map((name) => [name, process.env[name]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const app = Fastify();
  t.after(() => app.close());
  const data = createEmptyStoreData();
  const issued = issueInviteCode(randomUUID());
  data.inviteCodes.push(issued.invite);
  let writes = 0;
  const store = {
    update: async (mutate) => {
      writes += 1;
      return mutate(data);
    }
  };
  app.setErrorHandler((error, request, reply) => {
    const validationError = error instanceof z.ZodError;
    reply
      .status(validationError ? 400 : (error.statusCode ?? 500))
      .send({ error: { code: validationError ? "VALIDATION_ERROR" : error.code, message: error.message } });
  });
  registerAuthRoutes(app, {
    ...authRuntime,
    ...captchaRuntime,
    ...turnstileRuntime,
    ...schemas,
    AppError,
    addDays,
    createHash,
    envNumber,
    envString,
    hashPassword,
    publicUser,
    randomUUID,
    verifyPassword,
    z,
    store,
    envelope: (request, data) => ({ data }),
    buildVerificationEmail: (input) => input,
    mailer: { sendEmail: async () => undefined }
  });
  const credentials = { email: randomUUID() + "@example.test", password: "SecurePass123" };
  return {
    app,
    data,
    writes: () => writes,
    register: (overrides) =>
      app.inject({
        method: "POST",
        url: "/api/auth/register",
        payload: { ...credentials, inviteCode: issued.code, ...overrides }
      }),
    login: (overrides, cookie) =>
      app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { ...credentials, ...overrides },
        headers: cookie ? { cookie } : {}
      })
  };
}

async function readProjectFile(path) {
  return readFile(join(root, path), "utf8");
}

test("api routes are registered through domain modules instead of main.ts", async () => {
  const main = await readProjectFile("apps/api/src/main.ts");
  const routeIndex = await readProjectFile("apps/api/src/routes/index.ts");
  const systemRoutes = await readProjectFile("apps/api/src/routes/system.ts");
  const authRoutes = await readProjectFile("apps/api/src/routes/auth.ts");
  const generationRoutes = await readProjectFile("apps/api/src/routes/generation.ts");
  const imageRoutes = await readProjectFile("apps/api/src/routes/images.ts");
  const imageProjectRoutes = await readProjectFile("apps/api/src/routes/image-projects.ts");
  const orderRoutes = await readProjectFile("apps/api/src/routes/orders.ts");
  const adminRoutes = await readProjectFile("apps/api/src/routes/admin.ts");

  assert.match(main, /import \{ registerApiRoutes \} from "\.\/routes\/index\.js";/);
  assert.match(main, /registerApiRoutes\(app, createRouteContext\(\)\);/);
  assert.doesNotMatch(main, /app\.(get|post|patch|delete)\("\/api\/auth\//);
  assert.doesNotMatch(main, /app\.(get|post|patch|delete)\("\/api\/generation\//);
  assert.doesNotMatch(main, /app\.(get|post|patch|delete)\("\/api\/images/);
  assert.doesNotMatch(main, /app\.(get|post|patch|delete)\("\/api\/orders/);
  assert.doesNotMatch(main, /app\.(get|post|patch|delete)\("\/api\/admin\//);

  assert.match(routeIndex, /export function registerApiRoutes/);
  for (const registrar of [
    "registerSystemRoutes",
    "registerAuthRoutes",
    "registerGenerationRoutes",
    "registerImageRoutes",
    "registerImageProjectRoutes",
    "registerOrderRoutes",
    "registerAdminRoutes"
  ]) {
    assert.match(routeIndex, new RegExp(`${registrar}\\(app, context\\)`));
  }

  assert.match(systemRoutes, /\/health/);
  assert.match(systemRoutes, /\/api\/features/);
  assert.match(systemRoutes, /\/api\/files\/\*/);
  assert.match(authRoutes, /\/api\/auth\/captcha/);
  assert.match(authRoutes, /\/api\/auth\/register/);
  assert.match(authRoutes, /\/api\/auth\/login/);
  assert.match(authRoutes, /\/api\/auth\/verify-email/);
  assert.match(authRoutes, /\/api\/users\/me\/credits/);
  assert.match(generationRoutes, /\/api\/generation\/quote/);
  assert.match(generationRoutes, /\/api\/generation\/tasks/);
  assert.match(generationRoutes, /\/api\/uploads\/reference-images/);
  assert.match(imageRoutes, /\/api\/images\/:imageId\/download-url/);
  assert.match(imageRoutes, /\/api\/images\/:imageId\/project/);
  assert.match(imageProjectRoutes, /\/api\/image-projects/);
  assert.match(imageProjectRoutes, /\/api\/image-projects\/:projectId/);
  assert.match(orderRoutes, /\/api\/orders\/:orderId\/pay/);
  assert.match(orderRoutes, /\/api\/payments\/webhooks\/:provider/);
  assert.match(adminRoutes, /\/api\/admin\/dashboard/);
  assert.match(adminRoutes, /\/api\/admin\/users/);
  assert.match(adminRoutes, /\/api\/admin\/safety-events/);
  assert.match(adminRoutes, /\/api\/safety-appeals/);
});

test("api runtime helpers are split out of main entrypoint", async () => {
  const main = await readProjectFile("apps/api/src/main.ts");
  const runtime = await readProjectFile("apps/api/src/runtime.ts");

  assert.match(main, /from "\.\/runtime\.js"/);
  for (const helper of [
    "addDays",
    "descCreated",
    "descUpdated",
    "envBool",
    "envNumber",
    "envString",
    "errorMessage",
    "headerValue",
    "pathOnly",
    "payloadRecord",
    "round",
    "webhookSignature"
  ]) {
    assert.match(runtime, new RegExp(`export function ${helper}\\b`));
    assert.doesNotMatch(main, new RegExp(`function ${helper}\\b`));
  }
});

test("api generation, upload, order, and observability runtimes are split out of main entrypoint", async () => {
  const main = await readProjectFile("apps/api/src/main.ts");
  const generationRuntime = await readProjectFile("apps/api/src/generation-runtime.ts");
  const imageUpload = await readProjectFile("apps/api/src/image-upload.ts");
  const orderMaintenance = await readProjectFile("apps/api/src/order-maintenance.ts");
  const observability = await readProjectFile("apps/api/src/observability.ts");

  assert.match(main, /from "\.\/generation-runtime\.js"/);
  assert.match(main, /from "\.\/image-upload\.js"/);
  assert.match(main, /from "\.\/order-maintenance\.js"/);
  assert.match(main, /from "\.\/observability\.js"/);
  assert.match(generationRuntime, /export function createGenerationRuntime\b/);
  assert.match(imageUpload, /export function inspectReferenceUpload\b/);
  assert.match(orderMaintenance, /export function createOrderMaintenanceRuntime\b/);
  assert.match(observability, /export function createObservabilityRuntime\b/);
});

test("api production readiness checks are isolated from main entrypoint", async () => {
  const main = await readProjectFile("apps/api/src/main.ts");
  const productionConfig = await readProjectFile("apps/api/src/production-config.ts");

  assert.match(main, /from "\.\/production-config\.js"/);
  assert.match(productionConfig, /export function validateProductionConfig\b/);
  for (const helper of [
    "requireProductionValue",
    "requireProductionSetting",
    "requireProductionNumber",
    "requireProductionImageProvider",
    "requireProductionImageModel",
    "requireProductionImageChannels",
    "requireProductionImageChannelEncryptionKey",
    "requireProductionGenerationRunningTimeout",
    "requireProductionRuntimeStateProvider",
    "requireProductionSessionCookieSameSite",
    "rejectLocalhostProductionValue"
  ]) {
    assert.match(productionConfig, new RegExp(`function ${helper}\\b`));
    assert.doesNotMatch(main, new RegExp(`function ${helper}\\b`));
  }
});

test("API and Worker load persisted image channels before validating production availability", async () => {
  const apiMain = await readProjectFile("apps/api/src/main.ts");
  const workerMain = await readProjectFile("apps/worker/src/main.ts");

  assert.match(
    apiMain,
    /await refreshManagedImageChannels\(\{ syncDiscovery: false \}\);\s*validateProductionImageChannels\(isProduction\);/
  );
  assert.match(
    workerMain,
    /setManagedImageChannels\(await imageChannelConfigStore\.read\(\)\);\s*if \(isProduction\) requireProductionImageChannels\(\);/
  );
});

test("api request schemas are isolated from main entrypoint", async () => {
  const main = await readProjectFile("apps/api/src/main.ts");
  const schemas = await readProjectFile("apps/api/src/schemas.ts");

  assert.match(main, /from "\.\/schemas\.js"/);
  for (const schema of [
    "registerSchema",
    "loginSchema",
    "generationInputSchema",
    "referenceUploadSchema",
    "adminUserQuerySchema",
    "adminTaskQuerySchema",
    "adminImageQuerySchema",
    "adminOrderQuerySchema",
    "safetyAppealReviewSchema"
  ]) {
    assert.match(schemas, new RegExp(`export const ${schema}\\b`));
    assert.doesNotMatch(main, new RegExp(`const ${schema}\\b`));
  }
});

test("api auth and session helpers are isolated from main entrypoint", async () => {
  const main = await readProjectFile("apps/api/src/main.ts");
  const authRuntime = await readProjectFile("apps/api/src/auth-runtime.ts");

  assert.match(main, /from "\.\/auth-runtime\.js"/);
  assert.match(authRuntime, /export function createAuthRuntime\b/);
  for (const helper of [
    "allowBearerSessionAuth",
    "appendSetCookie",
    "assertEmailVerified",
    "clearSessionCookie",
    "cookieValue",
    "defaultNicknameForEmail",
    "requireEmailVerification",
    "serializeCookie",
    "sessionCookieName",
    "sessionCookieSameSite",
    "sessionToken",
    "setSessionCookie"
  ]) {
    assert.match(authRuntime, new RegExp(`export function ${helper}\\b`));
    assert.doesNotMatch(main, new RegExp(`function ${helper}\\b`));
  }
  for (const helper of ["requireAuth", "requireAdmin"]) {
    assert.match(authRuntime, new RegExp(`async function ${helper}\\b`));
    assert.doesNotMatch(main, new RegExp(`async function ${helper}\\b`));
  }
});

test("api captcha and login attempt helpers are isolated from main entrypoint", async () => {
  const main = await readProjectFile("apps/api/src/main.ts");
  const captchaRuntime = await readProjectFile("apps/api/src/captcha-runtime.ts");
  const runtimeState = await readProjectFile("apps/api/src/runtime-state.ts");

  assert.match(main, /from "\.\/captcha-runtime\.js"/);
  for (const exported of [
    "captchaOptions",
    "createCaptchaChallenge",
    "hashCaptchaAnswer",
    "issueLoginAttempt",
    "saveCaptchaChallenge",
    "saveCaptchaVerification",
    "verifyCaptchaChallenge",
    "verifyCaptchaVerifications"
  ]) {
    assert.match(captchaRuntime, new RegExp(`export (?:async )?(?:const|function) ${exported}\\b`));
  }
  assert.match(runtimeState, /export class RuntimeState\b/);
  assert.match(runtimeState, /export function createRuntimeState\b/);
  assert.match(runtimeState, /export const runtimeState\b/);
  assert.doesNotMatch(captchaRuntime, /new Map/);
  for (const helper of [
    "createCaptchaChallenge",
    "createCaptchaSvg",
    "createCaptchaAnimalSvg",
    "verifyCaptchaChallenge",
    "verifyCaptchaVerifications",
    "hashCaptchaAnswer",
    "normalizeCaptchaSelections",
    "captchaSelectionKey",
    "pickUniqueIndexes",
    "randomNonTargetCaptchaOption",
    "exposeCaptchaAnswerForTests",
    "loginAttemptCookieName",
    "loginAttemptMaxTries",
    "loginAttemptTtlMs",
    "issueLoginAttempt",
    "consumeLoginAttempt",
    "clearLoginAttempt"
  ]) {
    assert.doesNotMatch(main, new RegExp(`function ${helper}\\b`));
  }
});

test("api rate limit helpers are isolated from main entrypoint", async () => {
  const main = await readProjectFile("apps/api/src/main.ts");
  const rateLimitRuntime = await readProjectFile("apps/api/src/rate-limit-runtime.ts");

  assert.match(main, /from "\.\/rate-limit-runtime\.js"/);
  assert.match(rateLimitRuntime, /export function createRateLimitRuntime\b/);
  for (const exported of ["rateLimitBuckets", "rateLimitRules", "redisFixedWindowIncrement"]) {
    assert.match(rateLimitRuntime, new RegExp(`export (?:async )?(?:const|function) ${exported}\\b`));
    assert.doesNotMatch(main, new RegExp(`const ${exported}\\b`));
  }
  for (const helper of [
    "enforceRateLimit",
    "rateLimitScope",
    "redisFixedWindowIncrement",
    "redisCommand",
    "encodeRedisCommand",
    "parseRedisResponse",
    "pruneRateLimitBuckets"
  ]) {
    assert.doesNotMatch(main, new RegExp(`function ${helper}\\b`));
  }
});

test("p2 rate limits cover email verification and payment webhooks", async () => {
  const rateLimitRuntime = await readProjectFile("apps/api/src/rate-limit-runtime.ts");

  assert.match(rateLimitRuntime, /id: "auth-verify-email"/);
  assert.ok(rateLimitRuntime.includes("pattern: /^\\/api\\/auth\\/verify-email$/"));
  assert.match(rateLimitRuntime, /id: "payment-webhook"/);
  assert.ok(rateLimitRuntime.includes("pattern: /^\\/api\\/payments\\/webhooks\\/[^/]+$/"));
  assert.match(rateLimitRuntime, /RATE_LIMIT_WEBHOOK_MAX/);
});

test("p2 admin list endpoints authenticate before parsing query strings", async () => {
  const adminRoutes = await readProjectFile("apps/api/src/routes/admin.ts");
  const protectedListRoutes = [
    { route: "/api/admin/users", schema: "adminUserQuerySchema" },
    { route: "/api/admin/generation/tasks", schema: "adminTaskQuerySchema" },
    { route: "/api/admin/images", schema: "adminImageQuerySchema" },
    { route: "/api/admin/orders", schema: "adminOrderQuerySchema" },
    { route: "/api/admin/audit-logs", schema: "adminAuditQuerySchema" },
    { route: "/api/admin/safety-events", schema: "safetyEventQuerySchema" },
    { route: "/api/admin/safety-appeals", schema: "safetyAppealAdminQuerySchema" }
  ];

  for (const { route, schema } of protectedListRoutes) {
    const block = routeBlock(adminRoutes, `app.get("${route}"`);
    const authIndex = block.indexOf("requireAdmin(request)");
    const queryIndex = block.indexOf(`${schema}.parse(request.query)`);
    assert.ok(authIndex >= 0, `${route} should call requireAdmin`);
    assert.ok(queryIndex >= 0, `${route} should parse ${schema}`);
    assert.ok(authIndex < queryIndex, `${route} should authenticate before parsing query`);
  }
});

test("admin lists, details and user appeals work when full-store reads are forbidden", async (t) => {
  const { registerAdminRoutes } = await import("../apps/api/dist/routes/admin.js");
  const { registerInviteRoutes } = await import("../apps/api/dist/routes/invites.js");
  const directory = await mkdtemp(join(tmpdir(), "imagora-admin-reads-"));
  const store = new JsonStore(join(directory, "store.json"));
  const data = createEmptyStoreData();
  const now = "2026-12-01T00:00:00.000Z";
  const user = {
    id: "owner",
    email: "owner@example.invalid",
    nickname: "Owner 100%_",
    passwordHash: "synthetic-never-return",
    avatarUrl: null,
    status: "ACTIVE",
    role: "USER",
    emailVerifiedAt: now,
    lastLoginAt: null,
    createdAt: now,
    updatedAt: now
  };
  data.users = [user, { ...user, id: "admin", email: "admin@example.invalid", role: "ADMIN" }];
  data.creditAccounts = [{ userId: user.id, balance: 20, totalEarned: 20, totalSpent: 0, updatedAt: now }];
  data.sessions = data.users.map((item) => ({
    token: item.id,
    userId: item.id,
    createdAt: now,
    expiresAt: new Date(Date.now() + 60_000).toISOString()
  }));
  const task = {
    id: "task-1",
    userId: user.id,
    prompt: "synthetic prompt",
    status: "SUCCEEDED",
    style: "photographic",
    aspectRatio: "1:1",
    quality: "standard",
    width: 1024,
    height: 1024,
    quantity: 1,
    creditCost: 10,
    modelProvider: "mock",
    modelName: "mock",
    createdAt: now,
    updatedAt: now
  };
  data.generationTasks = [task, { ...task, id: "task-foreign", userId: "admin" }];
  const image = {
    id: "image-1",
    userId: user.id,
    taskId: task.id,
    storageKey: "fixture/image.png",
    thumbnailKey: "fixture/thumbnail.png",
    thumbnailUrl: "https://example.invalid/thumbnail.png",
    publicUrl: "https://example.invalid/image.png",
    width: 1024,
    height: 1024,
    fileSize: 1,
    mimeType: "image/png",
    safetyStatus: "PASSED",
    visibility: "HIDDEN",
    deletedAt: null,
    createdAt: now
  };
  data.generatedImages = [image, { ...image, id: "image-deleted", deletedAt: now }];
  data.plans = [{ id: "plan-1", name: "Fixture", sortOrder: 0, createdAt: now, updatedAt: now }];
  data.orders = [
    {
      id: "order-1",
      userId: user.id,
      planId: "plan-1",
      orderNo: "ORDER_100%",
      status: "PAID",
      createdAt: now,
      updatedAt: now
    }
  ];
  data.paymentEvents = [{ id: "payment-1", orderId: "order-1", createdAt: now }];
  data.safetyEvents = [{ id: "event-1", userId: user.id, status: "BLOCKED", createdAt: now }];
  const appeal = {
    id: "appeal-1",
    userId: user.id,
    safetyEventId: "event-1",
    reason: "fixture appeal",
    status: "PENDING",
    adminNote: null,
    createdAt: now,
    resolvedAt: null
  };
  data.safetyAppeals = [appeal, { ...appeal, id: "foreign-appeal", userId: "admin" }];
  data.adminAuditLogs = [
    { id: "log-1", adminUserId: "admin", action: "fixture", targetType: "USER", targetId: user.id, createdAt: now }
  ];
  data.inviteCodes = [
    {
      id: "invite-1",
      codeHash: "synthetic-invite-hash",
      suffix: "1234",
      createdById: "admin",
      boundUserId: user.id,
      boundAt: now,
      revokedAt: null,
      createdAt: now
    }
  ];
  await store.write(data);
  const app = Fastify();
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  t.mock.method(store, "read", () => assert.fail("The endpoint read the full store"));
  const context = {
    ...schemas,
    ...authRuntime.createAuthRuntime(store),
    AppError,
    store,
    envelope: (_request, result) => ({ data: result }),
    withSignedImageThumbnail: (item) => item
  };
  registerAdminRoutes(app, context);
  registerInviteRoutes(app, context);
  const get = async (url, session = "admin") => {
    const response = await app.inject({ url, headers: { cookie: authRuntime.sessionCookieName() + "=" + session } });
    assert.equal(response.statusCode, 200, response.body);
    assert.doesNotMatch(response.body, /passwordHash|synthetic-never-return|codeHash|synthetic-invite-hash/);
    return response.json().data;
  };
  const users = await get("/api/admin/users?sortBy=balance&direction=asc&limit=1");
  assert.equal(users.total, 2);
  assert.equal(users.users[0].balance, 0);
  assert.equal((await get("/api/admin/users?search=100%25_")).total, 2);
  const details = await get("/api/admin/users/owner");
  assert.deepEqual(details.stats, { totalOrders: 1, paidOrders: 1, totalTasks: 1, succeededTasks: 1, totalImages: 2 });
  assert.equal((await get("/api/admin/generation/tasks?userId=owner&limit=1")).tasks[0].id, task.id);
  assert.equal((await get("/api/admin/generation/tasks/task-1")).images.length, 2);
  assert.equal((await get("/api/admin/images?visibility=HIDDEN&limit=1")).images.length, 1);
  assert.equal((await get("/api/admin/images/image-1")).image.visibility, "HIDDEN");
  assert.equal(
    (
      await app.inject({
        url: "/api/admin/images/image-deleted",
        headers: { cookie: authRuntime.sessionCookieName() + "=admin" }
      })
    ).statusCode,
    404
  );
  assert.equal((await get("/api/admin/orders?orderNo=_100%25")).orders[0].id, "order-1");
  assert.equal((await get("/api/admin/orders/order-1")).paymentEvents[0].id, "payment-1");
  assert.equal((await get("/api/admin/plans")).plans.length, 1);
  assert.equal((await get("/api/admin/audit-logs?action=fixture&targetId=owner")).logs.length, 1);
  assert.equal((await get("/api/admin/safety-rules")).rules.length, 0);
  assert.equal((await get("/api/admin/safety-events?status=BLOCKED")).events.length, 1);
  assert.equal((await get("/api/admin/safety-appeals?status=PENDING&limit=1")).appeals.length, 1);
  assert.deepEqual(
    (await get("/api/safety-appeals", "owner")).appeals.map((item) => item.id),
    [appeal.id]
  );
  assert.equal((await get("/api/admin/invite-codes")).invites[0].boundEmail, user.email);
  for (const url of ["/api/admin/users?limit=invalid", "/api/admin/generation/tasks/task-1"]) {
    assert.equal(
      (await app.inject({ url, headers: { cookie: authRuntime.sessionCookieName() + "=owner" } })).statusCode,
      403
    );
    assert.equal((await app.inject({ url })).statusCode, 401);
  }
});

function routeBlock(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `${signature} should exist`);
  const next = source.indexOf("\n  app.", start + signature.length);
  return source.slice(start, next === -1 ? source.length : next);
}

test("reference upload releases the store lock while storage is pending", async (t) => {
  const fixture = await createUploadTransactionFixture(t);
  const entered = uploadGate();
  const release = uploadGate();
  const put = fixture.storage.putObject;
  fixture.storage.putObject = async (input) => {
    entered.resolve();
    await release.promise;
    return put(input);
  };
  const pending = fixture.upload();
  try {
    await uploadDeadline(entered.promise);
    const otherStore = new JsonStore(fixture.store.filePath);
    await uploadDeadline(otherStore.update((data) => data.users.push({ id: "unrelated-writer" })));
  } finally {
    release.resolve();
  }
  assert.equal((await pending).statusCode, 201);
});

test("concurrent reference uploads keep one record and delete only the losing request object", async (t) => {
  const fixture = await createUploadTransactionFixture(t);
  const entered = uploadGate();
  const release = uploadGate();
  const put = fixture.storage.putObject;
  let uploads = 0;
  fixture.storage.putObject = async (input) => {
    if (++uploads === 2) entered.resolve();
    await release.promise;
    return put(input);
  };
  const requests = [fixture.upload(), fixture.upload()];
  try {
    await uploadDeadline(entered.promise);
  } finally {
    release.resolve();
  }
  const responses = await Promise.all(requests);
  assert.deepEqual(responses.map((response) => response.statusCode).sort(), [200, 201]);
  const records = (await fixture.store.read()).referenceImages;
  assert.equal(records.length, 1);
  assert.equal(responses[0].json().data.referenceImage.id, responses[1].json().data.referenceImage.id);
  assert.equal(fixture.deleted.length, 1);
  assert.notEqual(fixture.deleted[0], records[0].storageKey);
  assert.deepEqual([...fixture.objects.keys()], [records[0].storageKey]);
  assert.equal((await fixture.upload()).statusCode, 200);
  assert.equal(uploads, 2, "a committed duplicate must not upload again");
});

test("reference upload rollback compensates the new object and preserves the database error", async (t) => {
  for (const deleteFails of [false, true]) {
    await t.test(deleteFails ? "cleanup failure" : "cleanup succeeds", async (t) => {
      const fixture = await createUploadTransactionFixture(t);
      const update = fixture.store.updateScoped.bind(fixture.store);
      fixture.store.updateScoped = (scope, mutate) =>
        update(scope, (data) => {
          const result = mutate(data);
          if (result?.created) throw new Error("reference commit failed");
          return result;
        });
      if (deleteFails) {
        fixture.storage.deleteObject = async (key) => {
          fixture.deleted.push(key);
          throw new Error("storage cleanup failed");
        };
      }
      const response = await fixture.upload();
      assert.equal(response.statusCode, 500);
      assert.equal(response.json().message, "reference commit failed");
      assert.equal((await fixture.store.read()).referenceImages.length, 0);
      assert.equal(fixture.deleted.length, 1);
      if (!deleteFails) assert.equal(fixture.objects.size, 0);
    });
  }
});

test("reference upload retains committed or unverifiable objects after a lost commit response", async (t) => {
  for (const verificationFails of [false, true]) {
    await t.test(verificationFails ? "verification unavailable" : "commit confirmed", async (t) => {
      const fixture = await createUploadTransactionFixture(t);
      const update = fixture.store.updateScoped.bind(fixture.store);
      fixture.store.updateScoped = async (scope, mutate) => {
        if (verificationFails && scope.referenceImages?.ids) throw new Error("database unavailable");
        const result = await update(scope, mutate);
        if (result?.created) throw new Error("commit response lost");
        return result;
      };
      const response = await fixture.upload();
      assert.equal(response.statusCode, 500);
      assert.equal(response.json().message, "commit response lost");
      const records = (await fixture.store.read()).referenceImages;
      assert.equal(records.length, 1);
      assert.equal(fixture.deleted.length, 0);
      assert.ok(fixture.objects.has(records[0].storageKey));
      assert.equal((await fixture.upload()).statusCode, 200);
    });
  }
});

test("reference upload cleans up a partial PUT and rechecks the feature switch after upload", async (t) => {
  for (const putFails of [false, true]) {
    await t.test(putFails ? "PUT response lost" : "uploads disabled during PUT", async (t) => {
      const fixture = await createUploadTransactionFixture(t);
      const put = fixture.storage.putObject;
      fixture.storage.putObject = async (input) => {
        const result = await put(input);
        if (putFails) throw new Error("PUT response lost");
        fixture.flags.uploads = false;
        return result;
      };
      const response = await fixture.upload();
      assert.equal(response.statusCode, putFails ? 500 : 503);
      assert.equal((await fixture.store.read()).referenceImages.length, 0);
      assert.equal(fixture.objects.size, 0);
      assert.equal(fixture.deleted.length, 1);
    });
  }
});

test("reference image moderation persists refusals without uploading and ignores stale or foreign duplicates", async (t) => {
  const fixture = await createUploadTransactionFixture(t);
  for (const status of ["BLOCKED", "REVIEW_REQUIRED"]) {
    fixture.safety.checkImage = async () => ({ status, reasonCode: "TEST", reasonMessage: "review", provider: "test" });
    assert.equal((await fixture.upload()).statusCode, 400);
  }
  assert.equal((await fixture.store.read()).safetyEvents.length, 2);
  assert.equal(fixture.objects.size, 0);
  fixture.safety.checkImage = async () => ({ status: "PASSED" });
  const first = (await fixture.upload()).json().data.referenceImage;
  await fixture.store.update((data) => {
    data.referenceImages[0].userId = "another-user";
  });
  const owned = (await fixture.upload()).json().data.referenceImage;
  assert.notEqual(owned.id, first.id);
  for (const mutation of [
    (image) => {
      image.expiresAt = new Date(0).toISOString();
    },
    (image) => {
      image.deletedAt = new Date().toISOString();
    },
    (image) => {
      image.safetyStatus = "BLOCKED";
    }
  ]) {
    await fixture.store.update((data) => mutation(data.referenceImages.at(-1)));
    assert.equal((await fixture.upload()).statusCode, 201);
  }
});

async function createUploadTransactionFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "imagora-upload-transaction-"));
  const store = new JsonStore(join(directory, "store.json"));
  await store.write(createEmptyStoreData());
  const objects = new Map();
  const deleted = [];
  const flags = { uploads: true };
  const storage = {
    async getSignedUrl(key) {
      return "https://test-storage.example/" + key;
    },
    async putObject(input) {
      objects.set(input.key, input.body);
      return { key: input.key, publicUrl: "test://" + input.key };
    },
    async deleteObject(key) {
      deleted.push(key);
      objects.delete(key);
    }
  };
  const safety = {
    async checkImage() {
      return { status: "PASSED" };
    }
  };
  const app = Fastify();
  registerGenerationRoutes(app, {
    store,
    storage,
    safetyProvider: safety,
    AppError,
    addDays,
    envNumber,
    randomUUID,
    referenceUploadSchema,
    inspectReferenceUpload,
    extensionForMime,
    uploadBodyLimitBytes: () => 1024 * 1024,
    requireSession: async () => ({ user: { id: "upload-user", emailVerifiedAt: new Date().toISOString() } }),
    assertEmailVerified: authRuntime.assertEmailVerified,
    assertFeatureEnabled: (feature) => {
      if (!flags[feature]) throw new AppError("FEATURE_DISABLED", "Feature disabled", 503);
    },
    envelope: (_request, data) => ({ data })
  });
  t.after(async () => {
    await app.close();
    assert.ok(!relative(tmpdir(), directory).startsWith(".."));
    await rm(directory, { recursive: true, force: true });
  });
  await app.ready();
  return {
    store,
    storage,
    safety,
    objects,
    deleted,
    flags,
    upload: () =>
      app.inject({
        method: "POST",
        url: "/api/uploads/reference-images",
        payload: {
          fileName: "reference.png",
          mimeType: "image/png",
          contentBase64:
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC"
        }
      })
  };
}

function uploadGate() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function uploadDeadline(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("external call retained the store lock")), 2500);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}
