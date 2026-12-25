import { randomUUID, timingSafeEqual, createHash } from "node:crypto";
import { AppError, type User } from "@imagora/shared";
import { z } from "zod";
import type { ApiRouteApp, ApiRouteContext } from "./types.js";

const authorizeQuerySchema = z
  .object({
    client_id: z.string().trim().min(1).max(128),
    redirect_uri: z.string().url().max(2048),
    response_type: z.literal("code"),
    state: z.string().regex(/^[A-Za-z0-9._~-]{16,256}$/),
    code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    code_challenge_method: z.literal("S256"),
    mode: z.enum(["login", "register"]).optional()
  })
  .strict();

const tokenRequestSchema = z
  .object({
    client_id: z.string().trim().min(1).max(128),
    client_secret: z.string().min(32).max(512),
    code: z.string().uuid(),
    code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
    redirect_uri: z.string().url().max(2048)
  })
  .strict();

const authorizationCodeTtlMs = 2 * 60 * 1000;

export function registerSsoRoutes(app: ApiRouteApp, context: ApiRouteContext): void {
  app.get("/api/sso/authorize", async (request, reply) => {
    const input = authorizeQuerySchema.parse(request.query);
    const config = readSsoConfig();
    if (input.client_id !== config.clientId || input.redirect_uri !== config.callbackUrl) {
      throw new AppError("FORBIDDEN", "SSO client or redirect URI is not allowed", 403);
    }

    let user: User;
    try {
      ({ user } = await context.requireSession(request));
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "UNAUTHORIZED") {
        throw error;
      }
      const continuation = new URL("/sso/continue", config.webOrigin);
      continuation.searchParams.set("client_id", input.client_id);
      continuation.searchParams.set("redirect_uri", input.redirect_uri);
      continuation.searchParams.set("response_type", "code");
      continuation.searchParams.set("state", input.state);
      continuation.searchParams.set("code_challenge", input.code_challenge);
      continuation.searchParams.set("code_challenge_method", input.code_challenge_method);
      if (input.mode) continuation.searchParams.set("mode", input.mode);
      const authPage = new URL(input.mode === "register" ? "/register" : "/login", config.webOrigin);
      authPage.searchParams.set("next", `${continuation.pathname}${continuation.search}`);
      reply.header("cache-control", "no-store");
      return reply.redirect(authPage.toString(), 303);
    }

    if (!user.emailVerifiedAt) {
      const accountPage = new URL("/account", config.webOrigin);
      accountPage.searchParams.set("error", "email_unverified");
      reply.header("cache-control", "no-store");
      return reply.redirect(accountPage.toString(), 303);
    }

    const code = randomUUID();
    const stored = await context.runtimeState.setImagoraSsoAuthorizationCode(
      code,
      {
        userId: user.id,
        clientId: input.client_id,
        redirectUri: input.redirect_uri,
        codeChallenge: input.code_challenge
      },
      authorizationCodeTtlMs
    );
    if (!stored) {
      throw new AppError("INTERNAL_ERROR", "Could not create an SSO authorization code", 503);
    }

    const callback = new URL(input.redirect_uri);
    callback.searchParams.set("code", code);
    callback.searchParams.set("state", input.state);
    reply.header("cache-control", "no-store");
    return reply.redirect(callback.toString(), 303);
  });

  app.post("/api/internal/sso/token", async (request, reply) => {
    const input = tokenRequestSchema.parse(request.body);
    const config = readSsoConfig();
    if (input.client_id !== config.clientId || !sameSecret(input.client_secret, config.clientSecret)) {
      throw new AppError("UNAUTHORIZED", "Invalid SSO client credentials", 401);
    }
    if (input.redirect_uri !== config.callbackUrl) {
      throw new AppError("UNAUTHORIZED", "Invalid SSO redirect URI", 401);
    }

    const authorization = await context.runtimeState.consumeImagoraSsoAuthorizationCode(input.code);
    if (
      !authorization ||
      authorization.clientId !== input.client_id ||
      authorization.redirectUri !== input.redirect_uri ||
      !sameSecret(authorization.codeChallenge, createHash("sha256").update(input.code_verifier).digest("base64url"))
    ) {
      throw new AppError("UNAUTHORIZED", "The SSO authorization code is invalid or expired", 401);
    }

    const snapshot = await context.store.read();
    const user = snapshot.users.find((entry: User) => entry.id === authorization.userId);
    if (!user || user.status !== "ACTIVE" || !user.emailVerifiedAt) {
      throw new AppError("FORBIDDEN", "The Imagora account is unavailable for SSO", 403);
    }

    reply.header("cache-control", "no-store");
    reply.header("pragma", "no-cache");
    return context.envelope(request, {
      id: user.id,
      email: user.email ?? null,
      email_verified: true
    });
  });
}

function readSsoConfig(): { clientId: string; clientSecret: string; callbackUrl: string; webOrigin: string } {
  const clientId = process.env.IMAGORA_SSO_CLIENT_ID?.trim();
  const clientSecret = process.env.IMAGORA_SSO_CLIENT_SECRET?.trim();
  const callbackUrl = process.env.IMAGORA_SSO_CALLBACK_URL?.trim();
  const webOrigin = process.env.WEB_ORIGIN?.trim();
  if (
    !clientId ||
    !clientSecret ||
    clientSecret.length < 32 ||
    clientSecret.startsWith("replace-with-") ||
    !callbackUrl ||
    !webOrigin
  ) {
    throw new AppError("INTERNAL_ERROR", "Imagora SSO is not configured", 503);
  }
  const callback = parseHttpUrl(callbackUrl);
  const web = parseHttpUrl(webOrigin);
  if (process.env.NODE_ENV === "production" && (callback.protocol !== "https:" || web.protocol !== "https:")) {
    throw new AppError("INTERNAL_ERROR", "Production Imagora SSO URLs must use HTTPS", 503);
  }
  if (
    callback.username ||
    callback.password ||
    callback.hash ||
    web.username ||
    web.password ||
    web.pathname !== "/" ||
    web.search ||
    web.hash
  ) {
    throw new AppError("INTERNAL_ERROR", "Imagora SSO URLs are invalid", 503);
  }
  return {
    clientId,
    clientSecret,
    callbackUrl: callback.toString().replace(/\/$/, callback.pathname === "/" ? "/" : ""),
    webOrigin: web.origin
  };
}

function parseHttpUrl(value: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new AppError("INTERNAL_ERROR", "Imagora SSO URL is invalid", 503);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AppError("INTERNAL_ERROR", "Imagora SSO URL must use HTTP or HTTPS", 503);
  }
  return parsed;
}

function sameSecret(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}
