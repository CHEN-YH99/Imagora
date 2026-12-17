import { testInvite } from "./invite-fixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 全链路 auth 测试：用 app.inject 跑注册→登录→改密→令牌重试→登出其他设备→注销。
// 关键前置（必须在 import main.js 之前设好，因为很多副作用在模块加载时就触发）：
// - API_NO_LISTEN：只构建 app、不监听端口、不起后台定时器
// - IMAGORA_STORE_PATH：把数据指向临时文件，不污染真实 data
// - EXPOSE_CAPTCHA_ANSWER_FOR_TESTS：让 captcha 接口吐出答案，测试才能过图片验证
// - MAILER_PROVIDER=console：避免真连 SMTP
//
// 用例隔离原则：任何会改密码/注销的用例都用自己的独立邮箱注册，绝不共享密码状态；
// 只有纯读取（登录、令牌重试）的用例才复用 TEST_EMAIL，且 delete-account 放最后。

const storeDir = await mkdtemp(join(tmpdir(), "imagora-auth-test-"));
const defaultWriteOrigin = "http://127.0.0.1:3100";
process.env.API_NO_LISTEN = "true";
process.env.NODE_ENV = "test";
process.env.IMAGORA_STORE_PATH = join(storeDir, "store.json");
process.env.EXPOSE_CAPTCHA_ANSWER_FOR_TESTS = "true";
process.env.MAILER_PROVIDER = "console";
process.env.RATE_LIMIT_PROVIDER = "memory";
// 限流额度调高，避免多用例跑下来撞到限流。
process.env.RATE_LIMIT_AUTH_MAX = "1000";
process.env.RATE_LIMIT_CAPTCHA_MAX = "1000";
process.env.RATE_LIMIT_PASSWORD_RESET_MAX = "1000";
// 重发冷却缩到 1 秒，测试才能在窗口过后验证“能再次重发”。
process.env.RESEND_VERIFICATION_COOLDOWN_SECONDS = "1";

const { app } = await import("../apps/api/dist/main.js");
await app.ready();

test.after(async () => {
  await app.close();
  await rm(storeDir, { recursive: true, force: true });
});

test("read endpoints and SSE never load the full Store through logging or authentication", async () => {
  const { JsonStore } = await import("../packages/database/dist/index.js");
  const store = new JsonStore(process.env.IMAGORA_STORE_PATH);
  const source = await store.read();
  const user = source.users.find((user) => user.status === "ACTIVE");
  assert.ok(user);
  const now = new Date().toISOString();
  const taskId = "scoped-task-" + crypto.randomUUID();
  const orderId = "scoped-order-" + crypto.randomUUID();
  const token = "scoped-session-" + crypto.randomUUID();
  const imageId = "scoped-image-" + crypto.randomUUID();
  await store.update((data) => {
    data.sessions.push({
      token,
      userId: user.id,
      createdAt: now,
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    });
    data.generationTasks.push({
      id: taskId,
      userId: user.id,
      clientRequestId: taskId,
      referenceImageId: null,
      prompt: "targeted read fixture",
      negativePrompt: null,
      style: "none",
      aspectRatio: "1:1",
      width: 1024,
      height: 1024,
      quantity: 1,
      quality: "standard",
      modelProvider: "mock",
      modelName: "mock:default",
      status: "SUCCEEDED",
      creditCost: 1,
      providerCostCents: 0,
      failureCode: null,
      failureMessage: null,
      startedAt: now,
      completedAt: now,
      createdAt: now,
      updatedAt: now
    });
    data.generatedImages.push({
      id: imageId,
      userId: user.id,
      taskId,
      projectId: null,
      storageKey: "fixture.png",
      thumbnailKey: "fixture-thumb.png",
      thumbnailUrl: "data:image/png;base64,AA==",
      publicUrl: "",
      width: 1024,
      height: 1024,
      fileSize: 10,
      mimeType: "image/png",
      safetyStatus: "PASSED",
      visibility: "PRIVATE",
      deletedAt: null,
      createdAt: now
    });
    data.orders.push({
      id: orderId,
      userId: user.id,
      planId: data.plans[0].id,
      orderNo: orderId,
      amountCents: 100,
      currency: "USD",
      paymentProvider: "mock",
      paymentIntentId: null,
      status: "PENDING",
      paidAt: null,
      createdAt: now,
      updatedAt: now
    });
  });
  const originalRead = JsonStore.prototype.read;
  // SSE 使用真实连接，避免注入测试的模拟 socket 缺少 setTimeout。
  const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
  const originalSession = JsonStore.prototype.readSession;
  const originalUpdate = JsonStore.prototype.update;
  let sessionReads = 0,
    writes = 0;
  JsonStore.prototype.read = async () => assert.fail("Unexpected full Store read");
  JsonStore.prototype.readSession = function (...args) {
    sessionReads++;
    return originalSession.apply(this, args);
  };
  JsonStore.prototype.update = function (...args) {
    writes++;
    return originalUpdate.apply(this, args);
  };
  try {
    const paths = [
      "/api/auth/me",
      "/api/users/me",
      "/api/users/me/credits",
      "/api/users/me/credit-ledger?limit=1",
      "/api/users/me/safety-events?limit=1",
      "/api/auth/sessions",
      "/api/plans",
      "/api/images?offset=0&limit=1",
      "/api/images/" + imageId,
      "/api/image-projects",
      "/api/generation/tasks?status=SUCCEEDED&offset=0&limit=1",
      "/api/generation/tasks/" + taskId,
      "/api/generation/tasks/batch?ids=" + taskId,
      "/api/orders?limit=1",
      "/api/orders/" + orderId,
      "/api/generation/tasks/" + taskId + "/events"
    ];
    for (const path of paths) {
      const before = sessionReads;
      const response = await fetch(baseUrl + path, {
        headers: { cookie: "imagora_session=" + token },
        signal: AbortSignal.timeout(5000)
      });
      const content = await response.text();
      assert.equal(response.status, 200, path + ": " + content);
      assert.equal(sessionReads, before + 1, "Logger and route must share the session query");
      if (path.endsWith("/events")) assert.match(content, /SUCCEEDED/);
    }
    assert.equal(writes, 0, "Read endpoints without expired orders must not open Store write transactions");
  } finally {
    JsonStore.prototype.read = originalRead;
    JsonStore.prototype.readSession = originalSession;
    JsonStore.prototype.update = originalUpdate;
  }
});

// ---- 辅助 ----

// inject 不带 cookie jar，自己维护一个简单的 name=value 映射。
function makeJar() {
  return new Map();
}

function cookieHeader(jar) {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}

// 把响应的 set-cookie 合并进 jar，处理过期（Expires=1970 或空值视为删除）。
function absorbCookies(jar, response) {
  const raw = response.headers["set-cookie"];
  if (!raw) {
    return;
  }
  const list = Array.isArray(raw) ? raw : [raw];
  for (const line of list) {
    const [pair, ...attrs] = line.split(";");
    const eq = pair.indexOf("=");
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const expired = attrs.some((a) => /expires=/i.test(a) && /1970/.test(a));
    if (expired || value === "") {
      jar.delete(name);
    } else {
      jar.set(name, value);
    }
  }
}

async function inject(jar, opts) {
  const headers = { "content-type": "application/json", ...(opts.headers ?? {}) };
  const method = opts.method.toUpperCase();
  const hasOrigin = Object.keys(headers).some((name) => name.toLowerCase() === "origin");
  if (!["GET", "HEAD", "OPTIONS"].includes(method) && opts.origin !== null && !hasOrigin) {
    headers.origin = opts.origin ?? defaultWriteOrigin;
  }
  const cookies = cookieHeader(jar);
  if (cookies) {
    headers.cookie = cookies;
  }
  const response = await app.inject({
    method: opts.method,
    url: opts.url,
    headers,
    payload: opts.payload
  });
  absorbCookies(jar, response);
  return response;
}

function body(response) {
  return response.json();
}

function setCookieLines(response) {
  const raw = response.headers["set-cookie"];
  return raw ? (Array.isArray(raw) ? raw : [raw]) : [];
}

// 走完整两轮图片验证，返回两个 verificationId。
async function solveCaptcha(jar) {
  const ids = [];
  for (let round = 0; round < 2; round += 1) {
    const challengeRes = await inject(jar, { method: "GET", url: "/api/auth/captcha" });
    assert.equal(challengeRes.statusCode, 200, "captcha challenge should return 200");
    const challenge = body(challengeRes).data;
    assert.ok(Array.isArray(challenge.answer), "test mode must expose captcha answer");
    const verifyRes = await inject(jar, {
      method: "POST",
      url: "/api/auth/captcha/verify",
      payload: { captchaId: challenge.captchaId, captchaSelections: challenge.answer }
    });
    assert.equal(verifyRes.statusCode, 200, "captcha verify should return 200");
    ids.push(body(verifyRes).data.verificationId);
  }
  return ids;
}

// 注册一个独立用户并返回其已登录的 jar（携带 session cookie）。
async function registerUser(email, password) {
  const jar = makeJar();
  const res = await inject(jar, {
    method: "POST",
    url: "/api/auth/register",
    payload: { inviteCode: await testInvite(process.env.IMAGORA_STORE_PATH), email, password }
  });
  assert.equal(res.statusCode, 201, `register ${email} should return 201`);
  assert.equal(jar.has("imagora_session"), false);
  return loginUser(email, password);
}

// 用邮箱+密码走完整验证码流程登录，返回带 session cookie 的 jar。
async function loginUser(email, password) {
  const jar = makeJar();
  const ids = await solveCaptcha(jar);
  const res = await inject(jar, {
    method: "POST",
    url: "/api/auth/login",
    payload: { email, password, captchaVerificationIds: ids }
  });
  assert.equal(res.statusCode, 200, `login ${email} should succeed`);
  assert.ok(jar.has("imagora_session"), "login should set a session cookie");
  return jar;
}

// ---- 共享账号（只被“不改密码”的用例读取；delete-account 用例最后回收）----

const TEST_EMAIL = "flow-user@example.com";
const PASSWORD_1 = "FlowPass123abc";

// ---- 用例 ----

test("write requests without Origin are rejected before route handling", async () => {
  const response = await inject(makeJar(), {
    method: "POST",
    url: "/api/auth/register",
    origin: null,
    payload: { email: "missing-origin@example.com", password: PASSWORD_1 }
  });
  assert.equal(response.statusCode, 403);
  assert.equal(body(response).error.code, "FORBIDDEN");
});

test("registration never creates an authenticated session", async () => {
  const jar = makeJar();
  const res = await inject(jar, {
    method: "POST",
    url: "/api/auth/register",
    payload: { inviteCode: await testInvite(process.env.IMAGORA_STORE_PATH), email: TEST_EMAIL, password: PASSWORD_1 }
  });
  assert.equal(res.statusCode, 201, "register should return 201");
  const data = body(res).data;
  assert.equal(data.user.email, TEST_EMAIL);
  assert.equal(jar.has("imagora_session"), false);
  assert.equal(data.user.lastLoginAt, null);
  assert.equal((await inject(jar, { method: "GET", url: "/api/auth/me" })).statusCode, 401);
  assert.ok(!(await readStoreData()).sessions.some((session) => session.userId === data.user.id));
});

test("login requires captcha and succeeds with valid rounds", async () => {
  const jar = makeJar();
  const ids = await solveCaptcha(jar);
  const res = await inject(jar, {
    method: "POST",
    url: "/api/auth/login",
    payload: { email: TEST_EMAIL, password: PASSWORD_1, captchaVerificationIds: ids }
  });
  assert.equal(res.statusCode, 200, "login should succeed");
  assert.ok(
    setCookieLines(res).some((line) => line.startsWith("imagora_session=") && line.includes("SameSite=Strict"))
  );
  assert.ok(jar.has("imagora_session"), "login should set a session cookie");
});

test("login without captcha is rejected", async () => {
  const jar = makeJar();
  const res = await inject(jar, {
    method: "POST",
    url: "/api/auth/login",
    payload: { email: TEST_EMAIL, password: PASSWORD_1 }
  });
  assert.equal(res.statusCode, 400, "login without captcha should be 400");
  assert.equal(body(res).error.code, "CAPTCHA_REQUIRED");
});

test("login attempt token lets a wrong password retry without redoing captcha", async () => {
  const jar = makeJar();
  const ids = await solveCaptcha(jar);
  // 第一次：验证码验过 + 密码错 → 401，但应签发尝试令牌 cookie
  const wrongRes = await inject(jar, {
    method: "POST",
    url: "/api/auth/login",
    payload: { email: TEST_EMAIL, password: "WrongPass999zzz", captchaVerificationIds: ids }
  });
  assert.equal(wrongRes.statusCode, 401, "wrong password should return 401");
  assert.equal(body(wrongRes).error.code, "INVALID_CREDENTIALS");
  assert.ok(jar.has("imagora_login_attempt"), "a login attempt token should be issued");
  assert.ok(
    setCookieLines(wrongRes).some(
      (cookie) => /^imagora_login_attempt=/.test(cookie) && /;\s*SameSite=Strict/i.test(cookie)
    ),
    "login attempt cookie should use SameSite=Strict"
  );

  // 第二次：不带任何 verificationId，仅凭尝试令牌重试正确密码 → 应成功
  const retryRes = await inject(jar, {
    method: "POST",
    url: "/api/auth/login",
    payload: { email: TEST_EMAIL, password: PASSWORD_1 }
  });
  assert.equal(retryRes.statusCode, 200, "retry with attempt token should succeed without captcha");
  assert.ok(jar.has("imagora_session"), "successful retry should set a session cookie");
});

test("admins and existing users log in without invitations, only admins can distribute them", async () => {
  const admin = await loginUser("admin@imagora.local", "Admin123!");
  const user = await loginUser("demo@imagora.local", "Demo123!");
  const endpoint = "/api/admin/invite-codes";
  const generate = (jar, count) => inject(jar, { method: "POST", url: endpoint, payload: { count } });
  const list = (jar) => inject(jar, { method: "GET", url: endpoint });
  const revoke = (jar, id) => inject(jar, { method: "POST", url: endpoint + "/" + id + "/revoke", payload: {} });
  assert.equal((await generate(admin, 51)).statusCode, 400);
  const generated = await generate(admin, 2);
  assert.equal(generated.statusCode, 201);
  assert.equal(generated.headers["cache-control"], "no-store");
  const { codes } = body(generated).data;
  assert.equal(codes.length, 2);
  const [first, second] = codes;
  assert.notEqual(first.code, second.code);
  for (const [jar, status] of [
    [makeJar(), 401],
    [user, 403]
  ]) {
    assert.equal((await list(jar)).statusCode, status);
    assert.equal((await generate(jar, 1)).statusCode, status);
    assert.equal((await revoke(jar, first.id)).statusCode, status);
  }
  const initial = body(await list(admin)).data.invites;
  assert.equal(initial.find((item) => item.id === first.id).boundAt, null);
  assert.ok(!JSON.stringify(initial).includes(first.code));
  assert.ok(!JSON.stringify(initial).includes("codeHash"));
  assert.equal((await revoke(admin, first.id)).statusCode, 200);
  const register = (email, inviteCode) =>
    inject(makeJar(), {
      method: "POST",
      url: "/api/auth/register",
      payload: { email, password: PASSWORD_1, inviteCode }
    });
  const email = "invited@example.com";
  for (const missing of [undefined, "   "]) {
    assert.equal((await register(email, missing)).statusCode, 400);
  }
  for (const invalid of ["invalid", first.code]) {
    const response = await register(email, invalid);
    assert.equal(response.statusCode, 403);
    assert.equal(body(response).error.code, "INVALID_INVITE_CODE");
  }
  assert.equal((await register("demo@imagora.local", second.code)).statusCode, 409);
  const success = await register(email, second.code.toLowerCase());
  assert.equal(success.statusCode, 201);
  assert.equal(success.headers["set-cookie"], undefined);
  const used = body(await list(admin)).data.invites.find((item) => item.id === second.id);
  assert.equal(used.boundEmail, email);
  assert.ok(used.boundAt);
  assert.equal((await revoke(admin, second.id)).statusCode, 409);
  assert.equal(body(await register("reuse@example.com", second.code)).error.code, "INVALID_INVITE_CODE");
  await loginUser(email, PASSWORD_1);
  await loginUser(email, PASSWORD_1);
  const data = await readStoreData();
  assert.ok(data.inviteCodes.find((item) => item.id === first.id).revokedAt);
  assert.ok(data.adminAuditLogs.some((log) => log.action === "invite.revoke" && log.targetId === first.id));
  assert.ok(!JSON.stringify(data).includes(first.code));
});

test("concurrent registrations with the same invitation create one account and one welcome grant", async () => {
  const inviteCode = await testInvite(process.env.IMAGORA_STORE_PATH);
  const emails = ["invite-a@example.com", "invite-b@example.com"];
  const responses = await Promise.all(
    emails.map((email) =>
      inject(makeJar(), {
        method: "POST",
        url: "/api/auth/register",
        payload: { email, password: PASSWORD_1, inviteCode }
      })
    )
  );
  assert.deepEqual(responses.map((response) => response.statusCode).sort(), [201, 403]);
  const data = await readStoreData();
  const created = data.users.filter((user) => emails.includes(user.email));
  assert.equal(created.length, 1);
  assert.equal(data.inviteCodes.filter((code) => code.boundUserId === created[0].id).length, 1);
  assert.equal(
    data.creditLedgerEntries.filter((entry) => entry.userId === created[0].id && entry.sourceId === "welcome").length,
    1
  );
});

test("account profiles and email changes only return the signed-in account", async () => {
  const ordinaryEmail = "account-user@example.com";
  const updatedEmail = "account-updated@example.com";
  const adminEmail = "admin@imagora.local";
  const admin = await loginUser(adminEmail, "Admin123!");
  const ordinary = await registerUser(ordinaryEmail, PASSWORD_1);
  async function checkProfile(jar, email, otherEmail) {
    for (const url of ["/api/auth/me", "/api/users/me"]) {
      const response = await inject(jar, { method: "GET", url });
      assert.equal(response.statusCode, 200);
      const { user } = body(response).data;
      assert.equal(user.email, email);
      assert.equal(response.payload.includes(otherEmail), false);
      assert.equal("password" in user || "passwordHash" in user, false);
    }
  }
  await checkProfile(ordinary, ordinaryEmail, adminEmail);
  const changed = await inject(ordinary, {
    method: "POST",
    url: "/api/auth/change-email",
    payload: { currentPassword: PASSWORD_1, newEmail: updatedEmail }
  });
  assert.equal(changed.statusCode, 200);
  assert.equal(body(changed).data.user.email, updatedEmail);
  assert.equal(body(changed).data.user.emailVerifiedAt, null);
  await checkProfile(ordinary, updatedEmail, adminEmail);
  await checkProfile(admin, adminEmail, updatedEmail);
});

test("change-password rejects wrong current password and rotates sessions on success", async () => {
  // 自包含：独立邮箱，不碰共享账号密码。
  const email = "changepw-user@example.com";
  const pass1 = "ChangePass123abc";
  const pass2 = "ChangePass456xyz";
  await registerUser(email, pass1);
  const jar = await loginUser(email, pass1);

  // 错误旧密码 → 拒绝（接口对错误旧密码返回 400 INVALID_CURRENT_PASSWORD）
  const badRes = await inject(jar, {
    method: "POST",
    url: "/api/auth/change-password",
    payload: { currentPassword: "TotallyWrong123", newPassword: pass2 }
  });
  assert.equal(badRes.statusCode, 400);
  assert.equal(body(badRes).error.code, "INVALID_CURRENT_PASSWORD");

  // 正确旧密码 → 成功，且当前会话被换新（仍然有效）
  const okRes = await inject(jar, {
    method: "POST",
    url: "/api/auth/change-password",
    payload: { currentPassword: pass1, newPassword: pass2 }
  });
  assert.equal(okRes.statusCode, 200, "change-password should succeed");

  // 换密后当前会话（新签发的）仍能访问 me
  const meRes = await inject(jar, { method: "GET", url: "/api/auth/me" });
  assert.equal(meRes.statusCode, 200, "rotated current session should still work");
});

test("old sessions are invalidated after password change", async () => {
  // 自包含：注册独立用户，两个会话（stale + active），active 改密后 stale 应失效。
  const email = "invalidate-user@example.com";
  const pass1 = "InvalidatePass123abc";
  const pass2 = "InvalidatePass456xyz";
  await registerUser(email, pass1);

  const staleJar = await loginUser(email, pass1);
  const activeJar = await loginUser(email, pass1);

  const changeRes = await inject(activeJar, {
    method: "POST",
    url: "/api/auth/change-password",
    payload: { currentPassword: pass1, newPassword: pass2 }
  });
  assert.equal(changeRes.statusCode, 200, "change-password should succeed");

  const staleMe = await inject(staleJar, { method: "GET", url: "/api/auth/me" });
  assert.equal(staleMe.statusCode, 401, "stale session should be invalidated after password change");
});

test("logout-others keeps current session and drops the rest", async () => {
  // 自包含：独立邮箱，两个会话，B 登出其他设备后 A 应失效。
  const email = "logout-others-user@example.com";
  const pass = "LogoutPass123abc";
  await registerUser(email, pass);

  const jarA = await loginUser(email, pass);
  const jarB = await loginUser(email, pass);

  const res = await inject(jarB, { method: "POST", url: "/api/auth/logout-others" });
  assert.equal(res.statusCode, 200);
  assert.ok(body(res).data.removed >= 1, "should remove at least one other session");

  // B 仍有效、A 失效
  assert.equal((await inject(jarB, { method: "GET", url: "/api/auth/me" })).statusCode, 200);
  assert.equal((await inject(jarA, { method: "GET", url: "/api/auth/me" })).statusCode, 401);
});

test("resend-verification enforces a per-user cooldown and sends the link outside the response", async (t) => {
  const { ConsoleMailer } = await import("../packages/mailer/dist/index.js");
  const messages = [];
  t.mock.method(ConsoleMailer.prototype, "sendEmail", async (message) => {
    messages.push(message);
  });
  // 自包含：独立邮箱。注册时已签发一条 token（createdAt=now），
  // 立即重发必然落在冷却窗口内 → 应被 429 RESEND_TOO_SOON 挡下，不新发邮件。
  const email = "resend-cooldown-user@example.com";
  const pass = "ResendPass123abc";
  const jar = await registerUser(email, pass);
  const registeredMessageCount = messages.length;

  const res = await inject(jar, { method: "POST", url: "/api/auth/resend-verification" });
  assert.equal(res.statusCode, 429, "resend right after register should hit the cooldown");
  assert.equal(body(res).error.code, "RESEND_TOO_SOON");

  // 冷却窗口（测试环境 1s）过后应能再次重发。
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const okRes = await inject(jar, { method: "POST", url: "/api/auth/resend-verification" });
  assert.equal(okRes.statusCode, 200, "resend after cooldown window should succeed");
  assert.deepEqual(body(okRes).data, { ok: true, message: "Verification email sent" });
  assert.equal(messages.length, registeredMessageCount + 1);
  assert.equal(messages.at(-1).to, email);
  assert.match(messages.at(-1).text, /\/verify-email\?token=/);
  assert.doesNotMatch(JSON.stringify(body(okRes)), /verify-email\?token=/);
});

test("a blocked password-reset email does not block another user's check-in", async (t) => {
  const resetEmail = "reset-mail-lock-user@example.com";
  const checkinEmail = "reset-mail-lock-checkin@example.com";
  const password = "ResetMailLockPass123";
  await registerUser(resetEmail, password);
  const checkinJar = await registerUser(checkinEmail, password);

  const { ConsoleMailer } = await import("../packages/mailer/dist/index.js");
  let markStarted;
  let releaseMail;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const mailReleased = new Promise((resolve) => {
    releaseMail = resolve;
  });
  t.mock.method(ConsoleMailer.prototype, "sendEmail", async (message) => {
    if (message.subject.includes("重置")) {
      markStarted();
      await mailReleased;
    }
  });

  const resetRequest = inject(makeJar(), {
    method: "POST",
    url: "/api/auth/request-password-reset",
    payload: { email: resetEmail }
  });
  let timer;
  let checkinResponse;
  try {
    await Promise.race([
      started,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("password-reset email did not start")), 3000);
      })
    ]);
    clearTimeout(timer);
    const checkin = inject(checkinJar, { method: "POST", url: "/api/users/me/checkin", payload: {} });
    checkinResponse = await Promise.race([
      checkin,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("blocked email retained the global store write lock")), 2500);
      })
    ]);
  } finally {
    clearTimeout(timer);
    releaseMail();
  }

  assert.equal(checkinResponse.statusCode, 200);
  const resetResponse = await resetRequest;
  assert.equal(resetResponse.statusCode, 200);
  assert.deepEqual(body(resetResponse).data, {
    ok: true,
    message: "If email exists, reset link will be sent"
  });
});

test("request-password-reset invalidates older unused reset tokens", async () => {
  const email = "reset-token-rotation-user@example.com";
  const pass = "ResetRotatePass123abc";
  await registerUser(email, pass);

  const firstRes = await inject(makeJar(), {
    method: "POST",
    url: "/api/auth/request-password-reset",
    payload: { email }
  });
  assert.equal(firstRes.statusCode, 200);

  let storeData = await readStoreData();
  const user = storeData.users.find((item) => item.email === email);
  assert.ok(user, "registered user should exist");
  let resetTokens = storeData.passwordResetTokens.filter((token) => token.userId === user.id);
  assert.equal(resetTokens.length, 1);
  assert.equal(resetTokens[0].usedAt, null);

  const secondRes = await inject(makeJar(), {
    method: "POST",
    url: "/api/auth/request-password-reset",
    payload: { email }
  });
  assert.equal(secondRes.statusCode, 200);

  storeData = await readStoreData();
  resetTokens = storeData.passwordResetTokens.filter((token) => token.userId === user.id);
  assert.equal(resetTokens.length, 2);
  assert.equal(resetTokens.filter((token) => token.usedAt === null).length, 1);
  assert.equal(resetTokens.filter((token) => token.usedAt !== null).length, 1);
});

for (const action of ["change-password", "change-email"]) {
  test(`${action} invalidates earlier reset links without affecting other accounts`, async (t) => {
    const { ConsoleMailer } = await import("../packages/mailer/dist/index.js");
    const messages = [];
    t.mock.method(ConsoleMailer.prototype, "sendEmail", async (message) => {
      messages.push(message);
    });

    async function requestResetToken(email) {
      const response = await inject(makeJar(), {
        method: "POST",
        url: "/api/auth/request-password-reset",
        payload: { email }
      });
      assert.equal(response.statusCode, 200);
      const message = messages.at(-1);
      assert.equal(message?.to, email, "reset link should be sent to the current email");
      const token = message.text.match(/\/reset-password\?token=([^\s]+)/)?.[1];
      assert.ok(token, "reset email should contain a token");
      return token;
    }

    async function resetPassword(token, password) {
      const response = await inject(makeJar(), {
        method: "POST",
        url: "/api/auth/reset-password",
        payload: { token, password }
      });
      if (response.statusCode === 200) {
        assert.deepEqual(body(response).data, {
          ok: true,
          message: "Password reset successfully. Please login with your new password."
        });
      }
      return response;
    }

    const email = `reset-${action}@example.com`;
    const nextEmail = `updated-${action}@example.com`;
    const otherEmail = `other-${action}@example.com`;
    const initialPassword = "TokenGuardStart123";
    const nextPassword = "TokenGuardChanged456";
    const resetPasswordValue = "TokenGuardReset789";
    let jar = await registerUser(email, initialPassword);
    await registerUser(otherEmail, initialPassword);
    const payload = action === "change-password" ? { newPassword: nextPassword } : { newEmail: nextEmail };

    const tokenBeforeFailure = await requestResetToken(email);
    const failedChange = await inject(jar, {
      method: "POST",
      url: `/api/auth/${action}`,
      payload: { ...payload, currentPassword: "IncorrectPassword123" }
    });
    assert.equal(failedChange.statusCode, 400);
    assert.equal(body(failedChange).error.code, "INVALID_CURRENT_PASSWORD");
    assert.equal(
      (await resetPassword(tokenBeforeFailure, initialPassword)).statusCode,
      200,
      "a rejected change must leave the existing reset link usable"
    );
    jar = await loginUser(email, initialPassword);

    const oldToken = await requestResetToken(email);
    const otherToken = await requestResetToken(otherEmail);
    const changed = await inject(jar, {
      method: "POST",
      url: `/api/auth/${action}`,
      payload: { ...payload, currentPassword: initialPassword }
    });
    assert.equal(changed.statusCode, 200);

    const replay = await resetPassword(oldToken, resetPasswordValue);
    assert.equal(replay.statusCode, 400, "a reset link issued before the change must be rejected");
    assert.equal(body(replay).error.code, "INVALID_RESET_TOKEN");
    assert.equal((await inject(jar, { method: "GET", url: "/api/auth/me" })).statusCode, 200);
    const currentEmail = action === "change-email" ? nextEmail : email;
    const currentPassword = action === "change-password" ? nextPassword : initialPassword;
    await loginUser(currentEmail, currentPassword);

    assert.equal((await resetPassword(otherToken, resetPasswordValue)).statusCode, 200);
    await loginUser(otherEmail, resetPasswordValue);
    const freshToken = await requestResetToken(currentEmail);
    assert.equal((await resetPassword(freshToken, resetPasswordValue)).statusCode, 200);
    await loginUser(currentEmail, resetPasswordValue);
  });
}

test("reset-password consumes token atomically under concurrent requests", async () => {
  const email = "reset-concurrent-user@example.com";
  const initialPass = "InitialResetPass123";
  const passA = "ConcurrentPassA123";
  const passB = "ConcurrentPassB456";
  await registerUser(email, initialPass);

  const { JsonStore } = await import("../packages/database/dist/index.js");
  const store = new JsonStore(process.env.IMAGORA_STORE_PATH);
  const rawToken = crypto.randomUUID();
  const tokenHash = createHash("sha256").update(rawToken).digest("hex");
  const now = new Date().toISOString();

  await store.update((data) => {
    const user = data.users.find((item) => item.email === email);
    assert.ok(user, "registered user should exist");
    data.passwordResetTokens.push({
      id: crypto.randomUUID(),
      userId: user.id,
      tokenHash,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      usedAt: null,
      createdAt: now
    });
  });

  const [resA, resB] = await Promise.all([
    inject(makeJar(), {
      method: "POST",
      url: "/api/auth/reset-password",
      payload: { token: rawToken, password: passA }
    }),
    inject(makeJar(), {
      method: "POST",
      url: "/api/auth/reset-password",
      payload: { token: rawToken, password: passB }
    })
  ]);

  const results = [
    { res: resA, password: passA },
    { res: resB, password: passB }
  ];
  const succeeded = results.filter((item) => item.res.statusCode === 200);
  const failed = results.filter((item) => item.res.statusCode === 400);

  assert.equal(succeeded.length, 1, "exactly one concurrent reset-password request should succeed");
  assert.equal(failed.length, 1, "the other concurrent reset-password request should be rejected");
  assert.equal(body(failed[0].res).error.code, "INVALID_RESET_TOKEN");

  const storeData = await readStoreData();
  const tokenRecord = storeData.passwordResetTokens.find((item) => item.tokenHash === tokenHash);
  assert.ok(tokenRecord?.usedAt, "reset token should be marked as used");

  // 胜出请求的新密码应可登录，被拒请求的密码应不可登录
  await loginUser(email, succeeded[0].password);
  const failJar = makeJar();
  const ids = await solveCaptcha(failJar);
  const badLogin = await inject(failJar, {
    method: "POST",
    url: "/api/auth/login",
    payload: { email, password: failed[0].password, captchaVerificationIds: ids }
  });
  assert.equal(badLogin.statusCode, 401, "rejected concurrent password must not overwrite the winning password");
});

test("verify-email consumes token atomically under concurrent requests", async () => {
  const email = "verify-concurrent-user@example.com";
  await registerUser(email, "VerifyConcurrent123");

  const { JsonStore } = await import("../packages/database/dist/index.js");
  const store = new JsonStore(process.env.IMAGORA_STORE_PATH);
  const rawToken = crypto.randomUUID();
  const tokenHash = createHash("sha256").update(rawToken).digest("hex");
  const now = new Date().toISOString();

  await store.update((data) => {
    const user = data.users.find((item) => item.email === email);
    assert.ok(user, "registered user should exist");
    data.emailVerificationTokens.push({
      id: crypto.randomUUID(),
      userId: user.id,
      tokenHash,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      usedAt: null,
      createdAt: now
    });
  });

  const [resA, resB] = await Promise.all([
    inject(makeJar(), {
      method: "POST",
      url: "/api/auth/verify-email",
      payload: { token: rawToken }
    }),
    inject(makeJar(), {
      method: "POST",
      url: "/api/auth/verify-email",
      payload: { token: rawToken }
    })
  ]);

  const statuses = [resA.statusCode, resB.statusCode].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 400], "exactly one concurrent verify-email request should succeed");
  const failedRes = resA.statusCode === 400 ? resA : resB;
  assert.equal(body(failedRes).error.code, "INVALID_VERIFY_TOKEN");

  const storeData = await readStoreData();
  const user = storeData.users.find((item) => item.email === email);
  const tokenRecord = storeData.emailVerificationTokens.find((item) => item.tokenHash === tokenHash);
  assert.ok(user?.emailVerifiedAt, "user email should be verified");
  assert.ok(tokenRecord?.usedAt, "verification token should be marked as used");
});

test("unauthenticated and non-admin requests to admin endpoints never trigger full Store.read()", async () => {
  const { JsonStore } = await import("../packages/database/dist/index.js");
  const email = "non-admin-guard@example.com";
  const jar = await registerUser(email, "NonAdminGuard123");

  const originalRead = JsonStore.prototype.read;
  let fullReads = 0;
  JsonStore.prototype.read = async function (...args) {
    fullReads += 1;
    return originalRead.apply(this, args);
  };
  try {
    // 1. 伪造非空会话 Cookie 访问需要 requireAdmin / requireAdminSession 的管理端接口 -> 401，绝不触碰 store.read()
    for (const url of ["/api/admin/users", "/api/admin/generation/channels"]) {
      const forgedJar = makeJar();
      forgedJar.set("imagora_session", "forged-invalid-session-token");
      const res = await inject(forgedJar, { method: "GET", url });
      assert.equal(res.statusCode, 401, `forged cookie on ${url} should return 401`);
    }

    // 2. 已登录但非管理员用户访问 -> 403，同样绝不触碰 store.read()
    for (const url of ["/api/admin/users", "/api/admin/generation/channels"]) {
      const res = await inject(jar, { method: "GET", url });
      assert.equal(res.statusCode, 403, `non-admin user on ${url} should return 403`);
    }

    assert.equal(fullReads, 0, "unauthorized or non-admin requests must never trigger full Store.read()");
  } finally {
    JsonStore.prototype.read = originalRead;
  }
});

test("daily check-in grants 30-80 random credits once per Beijing day and prevents concurrent duplicates", async () => {
  const email = "daily-checkin-user@example.com";
  const jar = await registerUser(email, "DailyCheckin123");

  const beforeCredits = body(await inject(jar, { method: "GET", url: "/api/users/me/credits" })).data.account.balance;
  const statusBefore = await inject(jar, { method: "GET", url: "/api/users/me/checkin" });
  assert.equal(statusBefore.statusCode, 200);
  const beforeData = body(statusBefore).data;
  assert.equal(beforeData.checkedInToday, false);
  assert.equal(beforeData.todayCredits, null);
  assert.equal(beforeData.minCredits, 30);
  assert.equal(beforeData.maxCredits, 80);
  assert.match(beforeData.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(Date.parse(beforeData.nextResetAt) > Date.now(), "nextResetAt should be in the future");

  // 并发两次签到：恰好 1 次成功、1 次 409 CONFLICT
  const [resA, resB] = await Promise.all([
    inject(jar, { method: "POST", url: "/api/users/me/checkin", payload: {} }),
    inject(jar, { method: "POST", url: "/api/users/me/checkin", payload: {} })
  ]);
  const succeeded = [resA, resB].filter((res) => res.statusCode === 200);
  const rejected = [resA, resB].filter((res) => res.statusCode === 409);
  assert.equal(succeeded.length, 1, "exactly one concurrent check-in should succeed");
  assert.equal(rejected.length, 1, "the duplicate concurrent check-in should return 409");
  assert.equal(body(rejected[0]).error.code, "CONFLICT");

  const reward = body(succeeded[0]).data;
  assert.ok(reward.credits >= 30 && reward.credits <= 80, `credits ${reward.credits} must be within 30-80`);
  assert.equal(reward.balance, beforeCredits + reward.credits);

  const statusAfter = await inject(jar, { method: "GET", url: "/api/users/me/checkin" });
  assert.equal(statusAfter.statusCode, 200);
  assert.equal(body(statusAfter).data.checkedInToday, true);
  assert.equal(body(statusAfter).data.todayCredits, reward.credits);
});

test("delete-account soft-deletes, frees email, and blocks re-login", async () => {
  // 用共享账号收尾：注销 TEST_EMAIL，验证软删+邮箱释放。
  const jar = await loginUser(TEST_EMAIL, PASSWORD_1);

  const res = await inject(jar, {
    method: "POST",
    url: "/api/auth/delete-account",
    payload: { currentPassword: PASSWORD_1, reason: "test cleanup" }
  });
  assert.equal(res.statusCode, 200, "delete-account should succeed");
  assert.ok(
    setCookieLines(res).some((cookie) => /^imagora_session=/.test(cookie) && /;\s*SameSite=Strict/i.test(cookie)),
    "cleared session cookie should preserve SameSite=Strict"
  );

  // 注销后当前会话失效
  const meRes = await inject(jar, { method: "GET", url: "/api/auth/me" });
  assert.equal(meRes.statusCode, 401, "session should be cleared after deletion");

  // 原邮箱应已释放：可以用同邮箱重新注册
  const reJar = makeJar();
  const reRes = await inject(reJar, {
    method: "POST",
    url: "/api/auth/register",
    payload: {
      inviteCode: await testInvite(process.env.IMAGORA_STORE_PATH),
      email: TEST_EMAIL,
      password: "RebornPass123abc"
    }
  });
  assert.equal(reRes.statusCode, 201, "email should be freed for re-registration after soft delete");
});

async function readStoreData() {
  return JSON.parse(await readFile(process.env.IMAGORA_STORE_PATH, "utf8"));
}
