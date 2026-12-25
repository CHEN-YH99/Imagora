import { z } from "zod";
import { AppError, type InternalGenerationIntegration, type User, verifyInternalPayload } from "@imagora/shared";
import { generationInputSchema } from "../schemas.js";
import type { ApiRouteApp, ApiRouteContext } from "./types.js";

const internalGenerationSchema = z
  .object({
    userEmail: z.string().trim().toLowerCase().email().max(254),
    promptId: z.string().trim().min(1).max(120),
    idempotencyKey: z.string().trim().min(8).max(120),
    prompt: z.string().trim().min(1).max(7000),
    negativePrompt: z.string().max(800).optional(),
    style: z.enum(["none", "realistic", "illustration", "anime", "product_photography", "poster"]).default("none"),
    aspectRatio: z.enum(["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9"]).default("1:1"),
    quantity: z.number().int().min(1).max(4).default(1),
    quality: z.enum(["draft", "standard", "high"]).default("standard"),
    model: z.string().trim().min(1).max(80).optional(),
    channel: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i)
      .optional(),
    webhookUrl: z.string().url().max(2048)
  })
  .strict();

export interface InternalGenerationSubmission {
  user: User;
  input: z.infer<typeof generationInputSchema>;
  integration: InternalGenerationIntegration;
}

export function registerInternalRoutes(app: ApiRouteApp, context: ApiRouteContext): void {
  app.post("/api/internal/generations", async (request, reply) => {
    const secret = process.env.IMAGORA_INTERNAL_HMAC_SECRET?.trim();
    if (!secret) {
      throw new AppError("INTERNAL_ERROR", "Internal generation bridge is not configured", 503);
    }

    const body = internalGenerationSchema.parse(request.body);
    const timestamp = headerValue(request.headers["x-imagora-timestamp"]);
    const signature = headerValue(request.headers["x-imagora-signature"]);
    if (!verifyInternalPayload(body, timestamp, signature, secret)) {
      throw new AppError("UNAUTHORIZED", "Invalid internal request signature", 401);
    }
    assertAllowedWebhookUrl(body.webhookUrl);

    const snapshot = await context.store.read();
    const user = resolveBridgeUser(snapshot.users);
    if (user.status !== "ACTIVE") {
      throw new AppError("FORBIDDEN", "Bridge user is not active", 403);
    }
    if (!user.emailVerifiedAt) {
      throw new AppError("EMAIL_NOT_VERIFIED", "Bridge user email is not verified", 403);
    }

    const input = generationInputSchema.parse({
      prompt: body.prompt,
      negativePrompt: body.negativePrompt,
      style: body.style,
      aspectRatio: body.aspectRatio,
      quantity: body.quantity,
      quality: body.quality,
      model: body.model,
      channel: body.channel,
      clientRequestId: body.idempotencyKey
    });
    const integration: InternalGenerationIntegration = {
      source: "deepprompt",
      promptId: body.promptId,
      webhookUrl: body.webhookUrl
    };
    const submit = context.submitInternalGeneration as
      | ((
          request: Parameters<ApiRouteContext["requireSession"]>[0],
          reply: unknown,
          submission: InternalGenerationSubmission
        ) => Promise<unknown>)
      | undefined;
    if (!submit) {
      throw new AppError("INTERNAL_ERROR", "Internal generation bridge is unavailable", 503);
    }
    return submit(request, reply, { user, input, integration });
  });
}

function resolveBridgeUser(users: User[]): User {
  const serviceUserId = process.env.DEEPPROMPT_BRIDGE_USER_ID?.trim();
  if (!serviceUserId) {
    throw new AppError("INTERNAL_ERROR", "DeepPrompt bridge service user is not configured", 503);
  }
  const serviceUser = users.find((user) => user.id === serviceUserId);
  if (serviceUser) return serviceUser;
  throw new AppError("INTERNAL_ERROR", "DeepPrompt bridge service user was not found", 503);
}

function assertAllowedWebhookUrl(value: string): void {
  const parsed = new URL(value);
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new AppError("VALIDATION_ERROR", "Webhook URL must use HTTP or HTTPS", 400);
  }
  const allowed = (process.env.IMAGORA_INTERNAL_WEBHOOK_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (process.env.NODE_ENV === "production" && !allowed.length) {
    throw new AppError("INTERNAL_ERROR", "Internal webhook host allowlist is not configured", 503);
  }
  if (allowed.length && !allowed.includes(parsed.hostname.toLowerCase())) {
    throw new AppError("FORBIDDEN", "Webhook host is not allowlisted", 403);
  }
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
