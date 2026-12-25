import assert from "node:assert/strict";
import crypto from "node:crypto";
import Fastify from "fastify";
import test from "node:test";
import { AppError } from "../packages/shared/dist/index.js";
import { registerSsoRoutes } from "../apps/api/dist/routes/sso.js";
import { RuntimeState } from "../apps/api/dist/runtime-state.js";
import { requireProductionSessionCookieSameSite } from "../apps/api/dist/production-config.js";
import { sessionCookieSameSite } from "../apps/api/dist/auth-runtime.js";

const clientId = "deepprompt";
const clientSecret = "synthetic-test-client-secret-0123456789abcdef";
const callbackUrl = "http://localhost:3000/api/auth/imagora/callback";
const webUrl = "http://127.0.0.1:3100";

test("Imagora SSO exchanges a PKCE authorization code once", async (t) => {
  const fixture = await createSsoFixture(t);
  const verifier = crypto.randomBytes(32).toString("base64url");
  const state = crypto.randomBytes(32).toString("base64url");
  const authorizeResponse = await fixture.app.inject({
    method: "GET",
    url: authorizeUrl({ verifier, state }),
    headers: { cookie: "imagora_session=valid-session" }
  });

  assert.ok(authorizeResponse.statusCode >= 300 && authorizeResponse.statusCode < 400);
  const callback = new URL(authorizeResponse.headers.location);
  assert.equal(callback.origin + callback.pathname, callbackUrl);
  assert.equal(callback.searchParams.get("state"), state);
  const code = callback.searchParams.get("code");
  assert.ok(code);

  const tokenPayload = {
    client_id: clientId,
    client_secret: clientSecret,
    code,
    code_verifier: verifier,
    redirect_uri: callbackUrl
  };
  const tokenResponse = await fixture.app.inject({
    method: "POST",
    url: "/api/internal/sso/token",
    payload: tokenPayload
  });

  assert.equal(tokenResponse.statusCode, 200);
  assert.deepEqual(tokenResponse.json().data, {
    id: "imagora-user-1",
    email: "user@example.test",
    email_verified: true
  });

  const replayResponse = await fixture.app.inject({
    method: "POST",
    url: "/api/internal/sso/token",
    payload: tokenPayload
  });
  assert.notEqual(replayResponse.statusCode, 200);
});

test("Imagora SSO rejects an unregistered callback URL", async (t) => {
  const fixture = await createSsoFixture(t);
  const verifier = crypto.randomBytes(32).toString("base64url");
  const response = await fixture.app.inject({
    method: "GET",
    url: authorizeUrl({ verifier, redirectUri: "https://attacker.example/callback" }),
    headers: { cookie: "imagora_session=valid-session" }
  });

  assert.equal(response.statusCode, 403);
  assert.equal(fixture.runtimeState.provider, "memory");
});

test("production permits SameSite=Lax only when Imagora SSO is configured", (t) => {
  const names = [
    "SESSION_COOKIE_SAMESITE",
    "IMAGORA_SSO_CLIENT_ID",
    "IMAGORA_SSO_CLIENT_SECRET",
    "IMAGORA_SSO_CALLBACK_URL",
    "WEB_ORIGIN"
  ];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  process.env.SESSION_COOKIE_SAMESITE = "Lax";
  delete process.env.IMAGORA_SSO_CLIENT_ID;
  delete process.env.IMAGORA_SSO_CLIENT_SECRET;
  delete process.env.IMAGORA_SSO_CALLBACK_URL;
  delete process.env.WEB_ORIGIN;
  assert.throws(requireProductionSessionCookieSameSite, /complete Imagora SSO config/);

  process.env.IMAGORA_SSO_CLIENT_ID = clientId;
  process.env.IMAGORA_SSO_CLIENT_SECRET = clientSecret;
  process.env.IMAGORA_SSO_CALLBACK_URL = callbackUrl;
  process.env.WEB_ORIGIN = webUrl;
  assert.doesNotThrow(requireProductionSessionCookieSameSite);
});

test("session cookies preserve explicit Strict and support SSO Lax", (t) => {
  const previous = process.env.SESSION_COOKIE_SAMESITE;
  t.after(() => {
    if (previous === undefined) delete process.env.SESSION_COOKIE_SAMESITE;
    else process.env.SESSION_COOKIE_SAMESITE = previous;
  });
  for (const [value, expected] of [
    ["Strict", "Strict"],
    ["strict", "Strict"],
    ["Lax", "Lax"],
    ["", "Strict"]
  ]) {
    process.env.SESSION_COOKIE_SAMESITE = value;
    assert.equal(sessionCookieSameSite(), expected);
  }
});

test("registration authorization returns to Imagora registration with the continuation intact", async (t) => {
  const fixture = await createSsoFixture(t);
  const verifier = crypto.randomBytes(32).toString("base64url");
  const response = await fixture.app.inject({
    method: "GET",
    url: authorizeUrl({ verifier }).replace("mode=login", "mode=register")
  });
  assert.equal(response.statusCode, 303);
  const register = new URL(response.headers.location);
  assert.equal(register.origin + register.pathname, `${webUrl}/register`);
  assert.equal(new URL(register.searchParams.get("next"), webUrl).pathname, "/sso/continue");
});

test("unauthenticated SSO authorization preserves a safe continuation to Imagora login", async (t) => {
  const fixture = await createSsoFixture(t);
  const verifier = crypto.randomBytes(32).toString("base64url");
  const state = crypto.randomBytes(32).toString("base64url");
  const response = await fixture.app.inject({
    method: "GET",
    url: authorizeUrl({ verifier, state })
  });

  assert.ok(response.statusCode >= 300 && response.statusCode < 400);
  const login = new URL(response.headers.location);
  assert.equal(login.origin + login.pathname, `${webUrl}/login`);
  const next = login.searchParams.get("next");
  assert.ok(next);
  const continuation = new URL(next, webUrl);
  assert.equal(continuation.pathname, "/sso/continue");
  assert.equal(continuation.searchParams.get("state"), state);
  assert.equal(continuation.searchParams.get("redirect_uri"), callbackUrl);
});

test("Imagora authorization codes expire and cannot be consumed twice", async (t) => {
  const runtimeState = new RuntimeState({ provider: "memory" });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.after(async () => runtimeState.close());

  const value = {
    userId: "imagora-user-1",
    clientId,
    redirectUri: callbackUrl,
    codeChallenge: "A".repeat(43)
  };
  assert.equal(await runtimeState.setImagoraSsoAuthorizationCode("code-once", value, 100), true);
  assert.deepEqual(await runtimeState.consumeImagoraSsoAuthorizationCode("code-once"), value);
  assert.equal(await runtimeState.consumeImagoraSsoAuthorizationCode("code-once"), null);

  assert.equal(await runtimeState.setImagoraSsoAuthorizationCode("code-expired", value, 100), true);
  now += 101;
  assert.equal(await runtimeState.consumeImagoraSsoAuthorizationCode("code-expired"), null);
});

async function createSsoFixture(t) {
  const previousEnv = {
    IMAGORA_SSO_CLIENT_ID: process.env.IMAGORA_SSO_CLIENT_ID,
    IMAGORA_SSO_CLIENT_SECRET: process.env.IMAGORA_SSO_CLIENT_SECRET,
    IMAGORA_SSO_CALLBACK_URL: process.env.IMAGORA_SSO_CALLBACK_URL,
    DEEPPROMPT_WEB_URL: process.env.DEEPPROMPT_WEB_URL,
    WEB_ORIGIN: process.env.WEB_ORIGIN
  };
  process.env.IMAGORA_SSO_CLIENT_ID = clientId;
  process.env.IMAGORA_SSO_CLIENT_SECRET = clientSecret;
  process.env.IMAGORA_SSO_CALLBACK_URL = callbackUrl;
  process.env.DEEPPROMPT_WEB_URL = new URL(callbackUrl).origin;
  process.env.WEB_ORIGIN = webUrl;
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const runtimeState = new RuntimeState({ provider: "memory" });
  const user = {
    id: "imagora-user-1",
    email: "user@example.test",
    emailVerifiedAt: "2026-12-22T00:00:00.000Z",
    status: "ACTIVE",
    role: "ADMIN"
  };
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    reply.status(error.statusCode ?? 500).send({ error: { code: error.code, message: error.message } });
  });
  registerSsoRoutes(app, {
    runtimeState,
    store: { read: async () => ({ users: [user] }) },
    requireSession: async (request) => {
      if (request.headers.cookie === "imagora_session=valid-session") return { user };
      throw new AppError("UNAUTHORIZED", "Missing session", 401);
    },
    envelope: (_request, data) => ({ data })
  });
  t.after(async () => {
    await app.close();
    await runtimeState.close();
  });
  await app.ready();
  return { app, runtimeState };
}

function authorizeUrl({ verifier, state = crypto.randomBytes(32).toString("base64url"), redirectUri = callbackUrl }) {
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const query = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    mode: "login"
  });
  return `/api/sso/authorize?${query}`;
}
