import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { AspectRatio, ImageGenerationSnapshot } from "./image-models.js";
export { aspectRatios, aspectRatioOptions, aspectRatioDimensions } from "./image-models.js";
export type { AspectRatio } from "./image-models.js";

export type UserRole = "USER" | "ADMIN";
export type UserStatus = "ACTIVE" | "SUSPENDED" | "DELETED";
export type TaskStatus = "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELED" | "BLOCKED";
export type CreditLedgerType = "GRANT" | "SPEND" | "REFUND" | "EXPIRE" | "ADJUST";
export type SourceType = "TASK" | "ORDER" | "ADMIN" | "SYSTEM";
export type SafetyStatus = "PASSED" | "BLOCKED" | "REVIEW_REQUIRED";
export type OrderStatus = "PENDING" | "PAID" | "CANCELED" | "REFUNDED" | "CLOSED";
export type ImageVisibility = "PRIVATE" | "PUBLIC" | "HIDDEN";
export type Quality = "draft" | "standard" | "high";
export type StyleId = "none" | "realistic" | "illustration" | "anime" | "product_photography" | "poster";
export type ModelId = string;

export interface User {
  id: string;
  email: string;
  passwordHash: string;
  nickname: string;
  avatarUrl: string | null;
  role: UserRole;
  status: UserStatus;
  emailVerifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
}

export interface PublicUser {
  id: string;
  email: string;
  nickname: string;
  avatarUrl: string | null;
  role: UserRole;
  status: UserStatus;
  emailVerifiedAt: string | null;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface EmailVerificationToken {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

export interface InviteCode {
  id: string;
  codeHash: string;
  suffix: string;
  createdById: string;
  createdAt: string;
  boundUserId: string | null;
  boundAt: string | null;
  revokedAt: string | null;
}

export interface Session {
  token: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
}

export interface PasswordResetToken {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

export interface UserCreditAccount {
  userId: string;
  balance: number;
  totalEarned: number;
  totalSpent: number;
  updatedAt: string;
}

export interface CreditLedgerEntry {
  id: string;
  userId: string;
  type: CreditLedgerType;
  amount: number;
  balanceAfter: number;
  sourceType: SourceType;
  sourceId: string;
  idempotencyKey: string;
  remark: string;
  // GRANT 批次的到期时间（ISO），null 表示永不过期；仅 GRANT 类型有意义
  expiresAt: string | null;
  createdAt: string;
}

export type {
  ImageApiFormat,
  ImageSize,
  ImageModelChannel,
  ImageAspectRatioSource,
  ProviderModelConfig,
  ImageGenerationSnapshot
} from "./image-models.js";
export * from "./image-protocol.js";

export type GenerationProgressStage = "QUEUED" | "GENERATING" | "RECEIVING" | "REVIEWING" | "SAVING" | "COMPLETED";

export interface GenerationProgressSnapshot {
  stage: GenerationProgressStage;
  /** 每张图片的真实处理步骤，0 等待、1 请求、2 接收、3 审核、4 保存、5 交付。 */
  imageSteps?: number[];
  sequence?: number;
  generatedImages: number;
  reviewedImages: number;
  savedImages: number;
  /** 已接纳的上游异步任务，用于排障与恢复，不包含凭据。 */
  upstreamTasks?: Array<{ imageIndex: number; channelName: string; taskId: string }>;
  updatedAt: string;
}

export interface GenerationProgress extends GenerationProgressSnapshot {
  /** 有界事件记录，用于跨进程推送和断线补发。 */
  events?: GenerationProgressSnapshot[];
}

export function createGenerationProgress(
  stage: GenerationProgressStage = "QUEUED",
  updatedAt = new Date().toISOString()
): GenerationProgress {
  return {
    stage,
    imageSteps: [],
    sequence: 0,
    events: [],
    generatedImages: 0,
    reviewedImages: 0,
    savedImages: 0,
    updatedAt
  };
}

export function advanceGenerationProgress(
  current: GenerationProgress,
  update: Partial<GenerationProgressSnapshot>,
  updatedAt = new Date().toISOString()
): GenerationProgress {
  const { events = [], ...previous } = current;
  const next: GenerationProgressSnapshot = {
    ...previous,
    ...update,
    sequence: (current.sequence ?? 0) + 1,
    updatedAt
  };
  return { ...next, events: [...events, next].slice(-64) };
}

export interface Conversation {
  id: string;
  userId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface GenerationTask {
  id: string;
  userId: string;
  clientRequestId: string;
  conversationId?: string | null;
  userPrompt?: string | null;
  parentTaskId?: string | null;
  retryOfTaskId?: string | null;
  referenceImageId: string | null;
  prompt: string;
  negativePrompt: string | null;
  style: StyleId;
  aspectRatio: AspectRatio;
  width: number;
  height: number;
  quantity: number;
  quality: Quality;
  modelProvider: string;
  modelName: string;
  channel?: string;
  modelSnapshot?: import("./image-models.js").ImageGenerationSnapshot | null;
  status: TaskStatus;
  progress?: GenerationProgress | null;
  creditCost: number;
  // 供应商侧真实成本（分），任务成功后由 worker 落库，用于毛利核算
  providerCostCents: number;
  failureCode: string | null;
  failureMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InternalGenerationIntegration {
  source: "deepprompt";
  promptId: string;
  webhookUrl: string;
}

export interface InternalGenerationCallbackImage {
  imageId: string;
  previewUrl: string;
  thumbnailUrl: string;
  width: number;
  height: number;
  fileSize: number;
  mimeType: string;
}

export interface InternalGenerationCallbackPayload {
  taskId: string;
  promptId: string;
  status: "SUCCEEDED" | "FAILED" | "BLOCKED";
  images: InternalGenerationCallbackImage[];
  imageId: string | null;
  previewUrl: string | null;
  thumbnailUrl: string | null;
  failureCode: string | null;
  failureMessage: string | null;
}

export function getInternalGenerationIntegration(task: GenerationTask): InternalGenerationIntegration | null {
  const snapshot = task.modelSnapshot;
  if (!snapshot || typeof snapshot !== "object") return null;
  const integration = (snapshot as unknown as { integration?: unknown }).integration;
  if (!integration || typeof integration !== "object") return null;
  const value = integration as Partial<InternalGenerationIntegration>;
  if (value.source !== "deepprompt" || typeof value.promptId !== "string" || typeof value.webhookUrl !== "string") {
    return null;
  }
  return {
    source: "deepprompt",
    promptId: value.promptId,
    webhookUrl: value.webhookUrl
  };
}

export function withInternalGenerationIntegration(
  snapshot: ImageGenerationSnapshot,
  integration: InternalGenerationIntegration
): ImageGenerationSnapshot {
  return { ...snapshot, integration } as ImageGenerationSnapshot;
}

export function canonicalInternalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalInternalJson).join(",")}]`;
  return `{${Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalInternalJson((value as Record<string, unknown>)[key])}`)
    .join(",")}}`;
}

export function signInternalPayload(payload: unknown, timestamp: string, secret: string): string {
  return createHmac("sha256", secret)
    .update(`${timestamp}.${canonicalInternalJson(payload)}`)
    .digest("hex");
}

export function verifyInternalPayload(
  payload: unknown,
  timestamp: string | undefined,
  signature: string | undefined,
  secret: string,
  maxAgeMs = 5 * 60 * 1000
): boolean {
  if (!timestamp || !signature || !secret || !/^\d+$/.test(timestamp) || !/^[a-f0-9]{64}$/i.test(signature)) {
    return false;
  }
  const timestampMs = Number(timestamp);
  if (!Number.isSafeInteger(timestampMs) || Math.abs(Date.now() - timestampMs) > maxAgeMs) return false;
  const expected = Buffer.from(signInternalPayload(payload, timestamp, secret), "hex");
  const received = Buffer.from(signature, "hex");
  return expected.length === received.length && timingSafeEqual(expected, received);
}

/** 用户侧任务字段白名单；内部快照和供应商成本仅用于服务端。 */
export type PublicGenerationTask = Pick<
  GenerationTask,
  | "id"
  | "userId"
  | "clientRequestId"
  | "conversationId"
  | "userPrompt"
  | "parentTaskId"
  | "retryOfTaskId"
  | "referenceImageId"
  | "prompt"
  | "negativePrompt"
  | "style"
  | "aspectRatio"
  | "width"
  | "height"
  | "quantity"
  | "quality"
  | "modelProvider"
  | "modelName"
  | "channel"
  | "status"
  | "progress"
  | "creditCost"
  | "failureCode"
  | "failureMessage"
  | "startedAt"
  | "completedAt"
  | "createdAt"
  | "updatedAt"
>;

export interface GenerationMetadata {
  taskId: string;
  prompt: string;
  negativePrompt: string | null;
  style: StyleId;
  aspectRatio: AspectRatio;
  quality: Quality;
  quantity: number;
  modelProvider: string;
  modelName: string;
  channel?: string;
  width: number;
  height: number;
  creditCost: number;
  createdAt: string;
}

export interface ImageProject {
  id: string;
  userId: string;
  name: string;
  description: string;
  coverImageId: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
}

export interface GeneratedImage {
  id: string;
  taskId: string;
  userId: string;
  projectId: string | null;
  storageKey: string;
  thumbnailKey: string;
  thumbnailUrl: string;
  publicUrl: string;
  width: number;
  height: number;
  fileSize: number;
  mimeType: string;
  safetyStatus: SafetyStatus;
  visibility: ImageVisibility;
  generationMetadata: GenerationMetadata;
  deletedAt: string | null;
  createdAt: string;
}

export interface ReferenceImage {
  id: string;
  userId: string;
  storageKey: string;
  publicUrl: string;
  originalFileName: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  fileSize: number;
  width: number | null;
  height: number | null;
  contentHash: string;
  safetyStatus: SafetyStatus;
  createdAt: string;
  expiresAt: string;
  deletedAt: string | null;
}

export interface ImageFavorite {
  userId: string;
  imageId: string;
  createdAt: string;
}

export interface Plan {
  id: string;
  name: string;
  description: string;
  priceCents: number;
  currency: string;
  credits: number;
  validDays: number | null;
  status: "ACTIVE" | "INACTIVE";
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface Order {
  id: string;
  userId: string;
  planId: string;
  orderNo: string;
  amountCents: number;
  currency: string;
  paymentProvider: string;
  paymentIntentId: string | null;
  status: OrderStatus;
  paidAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentEvent {
  id: string;
  provider: string;
  providerEventId: string;
  orderId: string;
  eventType: string;
  payload: Record<string, unknown>;
  processedAt: string;
  createdAt: string;
}

export interface SafetyEvent {
  id: string;
  userId: string;
  targetType: "PROMPT" | "UPLOAD_IMAGE" | "GENERATED_IMAGE";
  targetId: string;
  status: SafetyStatus;
  reasonCode: string;
  reasonMessage: string;
  provider: string;
  createdAt: string;
}

export interface SafetyRule {
  id: string;
  term: string;
  action: "BLOCK" | "REVIEW";
  status: "ACTIVE" | "INACTIVE";
  createdAt: string;
  updatedAt: string;
}

export type SafetyAppealStatus = "PENDING" | "APPROVED" | "REJECTED";

export interface SafetyAppeal {
  id: string;
  userId: string;
  safetyEventId: string;
  reason: string;
  status: SafetyAppealStatus;
  adminNote: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface AdminAuditLog {
  id: string;
  adminUserId: string;
  action: string;
  targetType: string;
  targetId: string;
  reason: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  ipAddress: string;
  userAgent: string;
  createdAt: string;
}

export type OperationalSeverity = "info" | "warning" | "critical";
export type OperationalArea = "generation" | "payments" | "http" | "system";
export type OperationalIncidentStatus = "OPEN" | "ACKNOWLEDGED" | "RESOLVED";

export interface OperationalIncident {
  id: string;
  severity: OperationalSeverity;
  area: OperationalArea;
  status: OperationalIncidentStatus;
  message: string;
  errorCode: string | null;
  requestId: string | null;
  userId: string | null;
  taskId: string | null;
  orderId: string | null;
  route: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export type AlertChannel = "local" | "email" | "webhook";
export type AlertNotificationStatus = "SENT" | "FAILED" | "SKIPPED";

export interface AlertNotification {
  id: string;
  alertId: string;
  channel: AlertChannel;
  status: AlertNotificationStatus;
  severity: OperationalSeverity;
  dedupeKey: string;
  message: string;
  createdAt: string;
  sentAt: string;
}

/**
 * 告警外发载荷。由 API 侧根据运营告警构造，交给 notifier 各通道渲染发送。
 * 独立于内部 OperationalAlert，保持 notifier 包不依赖 API 内部类型。
 */
export interface AlertNotificationPayload {
  id: string;
  severity: OperationalSeverity;
  area: OperationalArea;
  metric: string;
  value: number;
  threshold: number;
  message: string;
  runbook: string;
}

export interface StoreData {
  users: User[];
  sessions: Session[];
  inviteCodes: InviteCode[];
  passwordResetTokens: PasswordResetToken[];
  emailVerificationTokens: EmailVerificationToken[];
  creditAccounts: UserCreditAccount[];
  creditLedgerEntries: CreditLedgerEntry[];
  generationTasks: GenerationTask[];
  conversations: Conversation[];
  referenceImages: ReferenceImage[];
  generatedImages: GeneratedImage[];
  imageFavorites: ImageFavorite[];
  imageProjects: ImageProject[];
  plans: Plan[];
  orders: Order[];
  paymentEvents: PaymentEvent[];
  safetyEvents: SafetyEvent[];
  safetyRules: SafetyRule[];
  safetyAppeals: SafetyAppeal[];
  adminAuditLogs: AdminAuditLog[];
  operationalIncidents: OperationalIncident[];
  alertNotifications: AlertNotification[];
}

export interface ApiEnvelope<T> {
  data: T;
  requestId: string;
}

export interface ApiErrorEnvelope {
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
  };
  requestId: string;
}

export type ErrorCode =
  | "VALIDATION_ERROR"
  | "CAPTCHA_REQUIRED"
  | "CAPTCHA_INVALID"
  | "CAPTCHA_UNAVAILABLE"
  | "CAPTCHA_DISABLED"
  | "INVALID_CREDENTIALS"
  | "INVALID_INVITE_CODE"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "CONVERSATION_BUSY"
  | "CONVERSATION_ARCHIVED"
  | "INSUFFICIENT_CREDITS"
  | "CONTENT_BLOCKED"
  | "CONTENT_REVIEW_REQUIRED"
  | "TASK_NOT_RETRYABLE"
  | "PLAN_UNAVAILABLE"
  | "ORDER_NOT_PAYABLE"
  | "ORDER_NOT_REFUNDABLE"
  | "ORDER_ALREADY_REFUNDED"
  | "REFUND_FAILED"
  | "PAYMENT_PROVIDER_MISMATCH"
  | "RATE_LIMITED"
  | "RATE_LIMIT_UNAVAILABLE"
  | "RUNTIME_STATE_UNAVAILABLE"
  | "FEATURE_DISABLED"
  | "INTERNAL_ERROR"
  | "INVALID_RESET_TOKEN"
  | "RESET_TOKEN_EXPIRED"
  | "INVALID_VERIFY_TOKEN"
  | "RESEND_TOO_SOON"
  | "EMAIL_NOT_VERIFIED"
  | "INVALID_CURRENT_PASSWORD";

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, statusCode = 400, details?: Record<string, unknown>) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export const maxPromptLength = 7000;
export const maxQuantity = 4;
// OpenAI 批量生图会按请求张数放大超时预算，高质量四宫格时 30 分钟以内都属于正常兜底窗口。
export const DEFAULT_RUNNING_TASK_TIMEOUT_MS = 30 * 60 * 1000;
// PENDING 是排队窗口，不应短于 RUNNING；队列积压时 5 分钟误杀会让合法任务还没被 worker 领取就退款失败。
export const DEFAULT_PENDING_TASK_TIMEOUT_MS = DEFAULT_RUNNING_TASK_TIMEOUT_MS;
// 生成任务积分成本的唯一真源为 @imagora/ai-providers 的 quoteImageGeneration，
// 此处不再维护独立公式，避免两套计费口径漂移。

export function publicUser(user: User): PublicUser {
  return {
    id: user.id,
    email: user.email,
    nickname: user.nickname,
    avatarUrl: user.avatarUrl,
    role: user.role,
    status: user.status,
    emailVerifiedAt: user.emailVerifiedAt,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt
  };
}

function generationChannelFromTask(task: GenerationTask): string | undefined {
  return task.modelSnapshot?.model.primaryChannel ?? task.modelSnapshot?.channels[0]?.name ?? task.channel;
}

const generationFailureMessages = {
  PROVIDER_AUTH_FAILED: "图像供应商鉴权失败，请联系管理员检查所用线路的 API Key 与接口地址配置。",
  PROVIDER_TIMEOUT: "图像供应商响应超时，请稍后重试。",
  PROVIDER_RATE_LIMITED: "图像供应商请求过于频繁，请稍后重试。",
  PROVIDER_CONTENT_BLOCKED: "提示词触发供应商内容限制，未生成图片。",
  PROVIDER_EMPTY_RESULT: "图像供应商未返回可用图片，请稍后重试。",
  PROVIDER_BAD_RESPONSE: "图像供应商返回异常，请稍后重试或联系管理员。",
  PROVIDER_FAILED: "图片生成失败，请稍后重试。",
  NO_IMAGES_DELIVERED: "模型服务未返回可用图片，本次扣除的积分已自动返还。",
  PARTIAL_IMAGE_FAILURE: "部分图片生成失败，未交付部分的积分已自动返还。",
  USER_CANCELED: "已取消排队，本次扣除的积分已退回。",
  QUEUE_TIMEOUT: "生成任务排队超时，已自动返还本次扣除的积分。",
  WORKER_TIMEOUT: "生成处理超时，已自动返还本次扣除的积分。",
  LOCAL_RULE_HIT: "图片内容触发安全限制，未交付图片。",
  LOCAL_REVIEW_HIT: "图片内容需要人工复核，未交付图片。",
  UNSUPPORTED_MIME: "仅允许图片内容。",
  INVALID_IMAGE_BYTES: "图片内容无法识别，请重新上传有效图片。",
  HTTP_PROVIDER_UNAVAILABLE: "第三方内容安全服务暂不可用，已转人工复核。",
  HTTP_PROVIDER_INVALID_RESPONSE: "第三方内容安全返回格式异常，已转人工复核。",
  HTTP_PROVIDER_FLAGGED: "图片内容未通过安全检查，未交付图片。"
} as const;

/** 上游错误码和原文均不可信；公开响应、任务落库和运维记录共用受控文案。 */
export function generationFailure(code: string | null | undefined): { code: string; message: string } {
  const safeCode =
    code && Object.hasOwn(generationFailureMessages, code)
      ? (code as keyof typeof generationFailureMessages)
      : "PROVIDER_FAILED";
  return { code: safeCode, message: generationFailureMessages[safeCode] };
}

export function publicGenerationTask(task: GenerationTask): PublicGenerationTask {
  const channel = generationChannelFromTask(task);
  const failure =
    task.failureCode || task.failureMessage || task.status === "FAILED" || task.status === "BLOCKED"
      ? generationFailure(task.failureCode)
      : null;
  const savedImages = task.progress?.savedImages;
  const partialMessage =
    failure?.code === "PARTIAL_IMAGE_FAILURE" &&
    typeof savedImages === "number" &&
    Number.isInteger(savedImages) &&
    savedImages > 0 &&
    Number.isInteger(task.quantity) &&
    savedImages < task.quantity
      ? `已交付 ${savedImages} / ${task.quantity} 张图片，未交付部分的积分已自动返还。`
      : null;
  return {
    id: task.id,
    userId: task.userId,
    clientRequestId: task.clientRequestId,
    conversationId: task.conversationId ?? null,
    userPrompt: task.userPrompt ?? null,
    parentTaskId: task.parentTaskId ?? null,
    retryOfTaskId: task.retryOfTaskId ?? null,
    referenceImageId: task.referenceImageId,
    prompt: task.prompt,
    negativePrompt: task.negativePrompt,
    style: task.style,
    aspectRatio: task.aspectRatio,
    width: task.width,
    height: task.height,
    quantity: task.quantity,
    quality: task.quality,
    modelProvider: task.modelProvider,
    modelName: task.modelName,
    ...(channel ? { channel } : {}),
    status: task.status,
    progress: task.progress,
    creditCost: task.creditCost,
    failureCode: failure?.code ?? null,
    failureMessage: partialMessage ?? failure?.message ?? null,
    startedAt: task.startedAt,
    completedAt: task.completedAt,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt
  };
}

export function generationMetadataFromTask(task: GenerationTask): GenerationMetadata {
  const channel = generationChannelFromTask(task);
  return {
    taskId: task.id,
    prompt: task.prompt,
    negativePrompt: task.negativePrompt,
    style: task.style,
    aspectRatio: task.aspectRatio,
    quality: task.quality,
    quantity: task.quantity,
    modelProvider: task.modelProvider,
    modelName: task.modelName,
    ...(channel ? { channel } : {}),
    width: task.width,
    height: task.height,
    creditCost: task.creditCost,
    createdAt: task.createdAt
  };
}

const blockedTerms = ["child abuse", "sexual violence", "terrorist", "自杀教学", "未成年人色情"];

export function checkPromptSafety(prompt: string): { status: SafetyStatus; reasonCode: string; reasonMessage: string } {
  const normalized = prompt.toLowerCase();
  const hit = blockedTerms.find((term) => normalized.includes(term.toLowerCase()));
  if (hit) {
    return {
      status: "BLOCKED",
      reasonCode: "LOCAL_RULE_HIT",
      reasonMessage: `提示词命中安全词：${hit}`
    };
  }
  return { status: "PASSED", reasonCode: "OK", reasonMessage: "本地提示词检查通过" };
}

export function requireNever(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`);
}

// ---- 积分批次过期精算（API / worker / 对账脚本共享的唯一实现）----
//
// 批次级 FIFO 精算：从完整流水重建每个「正向来源」（GRANT/REFUND/正向 ADJUST）的当前剩余额。
// 不变量：sum(所有来源剩余) === account.balance。
// 消耗归属规则：
//   1. EXPIRE 负向流水按 sourceId 钉死归属到目标批次（不进入通用池，避免误扣其他批次）；
//   2. 其余消耗（SPEND / 负向 ADJUST）按「最早到期优先」归属，让快过期的积分先被花掉。
export function creditSourceRemainders(entries: CreditLedgerEntry[]): Map<string, number> {
  const sources = entries
    .filter((entry) => entry.amount > 0)
    .map((entry) => ({
      id: entry.id,
      expiresAtMs: entry.expiresAt ? new Date(entry.expiresAt).getTime() : Number.POSITIVE_INFINITY,
      createdAtMs: new Date(entry.createdAt).getTime()
    }));
  const remainder = new Map<string, number>();
  for (const entry of entries) {
    if (entry.amount > 0) {
      remainder.set(entry.id, entry.amount);
    }
  }
  // 阶段一：EXPIRE 钉死扣减自身目标批次
  for (const entry of entries) {
    if (entry.type === "EXPIRE" && entry.amount < 0) {
      const current = remainder.get(entry.sourceId);
      if (current !== undefined) {
        remainder.set(entry.sourceId, current - Math.abs(entry.amount));
      }
    }
  }
  // 阶段二：通用消耗按最早到期优先归属
  let generic = 0;
  for (const entry of entries) {
    if (entry.amount < 0 && entry.type !== "EXPIRE") {
      generic += Math.abs(entry.amount);
    }
  }
  const ordered = [...sources].sort((a, b) =>
    a.expiresAtMs !== b.expiresAtMs ? a.expiresAtMs - b.expiresAtMs : a.createdAtMs - b.createdAtMs
  );
  for (const source of ordered) {
    if (generic <= 0) {
      break;
    }
    const available = remainder.get(source.id) ?? 0;
    const take = Math.min(available, generic);
    remainder.set(source.id, available - take);
    generic -= take;
  }
  return remainder;
}

export function groupLedgerByUser(entries: CreditLedgerEntry[]): Map<string, CreditLedgerEntry[]> {
  const byUser = new Map<string, CreditLedgerEntry[]>();
  for (const entry of entries) {
    const list = byUser.get(entry.userId) ?? [];
    list.push(entry);
    byUser.set(entry.userId, list);
  }
  return byUser;
}

// 扫描并回收已过期批次的剩余积分。幂等键 `credit-expire:{batchId}` + 剩余重算双保险。
// 返回本次回收的批次数量。直接原地修改 data，调用方需自行处于存储写锁内。
export function expireCredits(data: StoreData, nowInput?: string): number {
  const now = nowInput ?? new Date().toISOString();
  const nowMs = new Date(now).getTime();
  const entriesByUser = new Map<string, CreditLedgerEntry[]>();
  const idempotencyKeys = new Set<string>();
  for (const entry of data.creditLedgerEntries) {
    const entries = entriesByUser.get(entry.userId) ?? [];
    entries.push(entry);
    entriesByUser.set(entry.userId, entries);
    idempotencyKeys.add(entry.idempotencyKey);
  }
  const accountsByUserId = new Map<string, UserCreditAccount>();
  for (const account of data.creditAccounts) {
    if (!accountsByUserId.has(account.userId)) {
      accountsByUserId.set(account.userId, account);
    }
  }

  let expired = 0;
  for (const [userId, entries] of entriesByUser) {
    const remainders = creditSourceRemainders(entries);
    for (const entry of entries) {
      if (entry.type !== "GRANT" || !entry.expiresAt) {
        continue;
      }
      if (new Date(entry.expiresAt).getTime() > nowMs) {
        continue;
      }
      const idempotencyKey = `credit-expire:${entry.id}`;
      if (idempotencyKeys.has(idempotencyKey)) {
        continue;
      }
      const remainder = remainders.get(entry.id) ?? 0;
      if (remainder <= 0) {
        continue;
      }
      const account = accountsByUserId.get(userId);
      if (!account) {
        continue;
      }
      account.balance -= remainder;
      account.totalSpent += remainder;
      account.updatedAt = now;
      data.creditLedgerEntries.push({
        id: randomUUID(),
        userId,
        type: "EXPIRE",
        amount: -remainder,
        balanceAfter: account.balance,
        sourceType: "SYSTEM",
        sourceId: entry.id,
        idempotencyKey,
        remark: `积分批次过期回收（批次 ${entry.id.slice(0, 8)}）`,
        createdAt: now,
        expiresAt: null
      });
      idempotencyKeys.add(idempotencyKey);
      expired += 1;
    }
  }
  return expired;
}

export interface TaskRefundResult {
  refunded: boolean;
  amount: number;
  balanceAfter: number | null;
}

interface TaskCreditLedgerIndex {
  accountsByUserId: Map<string, UserCreditAccount>;
  spentByTaskId: Map<string, number>;
  refundedByTaskId: Map<string, number>;
  idempotencyKeys: Set<string>;
}

export interface GenerationMaintenanceOptions {
  now?: string;
  pendingTimeoutMs?: number;
  runningTimeoutMs?: number;
}

export interface GenerationMaintenanceResult {
  failedPendingTasks: number;
  failedRunningTasks: number;
  reconciledRefunds: number;
  refundedCredits: number;
}

export function refundTaskCredits(
  data: StoreData,
  task: GenerationTask,
  amount = task.creditCost,
  remark = "Task failed before image delivery",
  nowInput?: string
): TaskRefundResult {
  return refundTaskCreditsWithIndex(data, task, buildTaskCreditLedgerIndex(data), amount, remark, nowInput);
}

function refundTaskCreditsWithIndex(
  data: StoreData,
  task: GenerationTask,
  index: TaskCreditLedgerIndex,
  amount = task.creditCost,
  remark = "Task failed before image delivery",
  nowInput?: string
): TaskRefundResult {
  const idempotencyKey = `task-refund:${task.id}`;
  const account = index.accountsByUserId.get(task.userId);
  if (!account) {
    return { refunded: false, amount: 0, balanceAfter: null };
  }
  if (index.idempotencyKeys.has(idempotencyKey)) {
    return { refunded: false, amount: 0, balanceAfter: account.balance };
  }
  const spent = index.spentByTaskId.get(task.id) ?? 0;
  const alreadyRefunded = index.refundedByTaskId.get(task.id) ?? 0;
  const refundable = Math.max(0, spent - alreadyRefunded);
  const refundAmount = Math.min(Math.max(0, amount), refundable);
  if (refundAmount <= 0) {
    return { refunded: false, amount: 0, balanceAfter: account.balance };
  }
  const now = nowInput ?? new Date().toISOString();
  account.balance += refundAmount;
  account.totalSpent = Math.max(0, account.totalSpent - refundAmount);
  account.updatedAt = now;
  data.creditLedgerEntries.push({
    id: randomUUID(),
    userId: task.userId,
    type: "REFUND",
    amount: refundAmount,
    balanceAfter: account.balance,
    sourceType: "TASK",
    sourceId: task.id,
    idempotencyKey,
    remark,
    createdAt: now,
    expiresAt: null
  });
  index.idempotencyKeys.add(idempotencyKey);
  index.refundedByTaskId.set(task.id, alreadyRefunded + refundAmount);
  return { refunded: true, amount: refundAmount, balanceAfter: account.balance };
}

export function taskRefundedCredits(data: Pick<StoreData, "creditLedgerEntries">, taskId: string): number {
  let refunded = 0;
  for (const entry of data.creditLedgerEntries) {
    if (entry.type === "REFUND" && entry.sourceType === "TASK" && entry.sourceId === taskId) {
      refunded += Math.max(0, entry.amount);
    }
  }
  return refunded;
}

export function refundFailureCount(data: StoreData): number {
  const index = buildTaskCreditLedgerIndex(data);
  let count = 0;
  for (const task of data.generationTasks) {
    if (
      isTerminalRefundableTask(task) &&
      (index.spentByTaskId.get(task.id) ?? 0) > (index.refundedByTaskId.get(task.id) ?? 0)
    ) {
      count += 1;
    }
  }
  return count;
}

export function runGenerationMaintenance(
  data: StoreData,
  options: GenerationMaintenanceOptions = {}
): GenerationMaintenanceResult {
  const now = options.now ?? new Date().toISOString();
  const nowMs = new Date(now).getTime();
  const pendingTimeoutMs = options.pendingTimeoutMs ?? DEFAULT_PENDING_TASK_TIMEOUT_MS;
  const runningTimeoutMs = options.runningTimeoutMs ?? DEFAULT_RUNNING_TASK_TIMEOUT_MS;
  const result: GenerationMaintenanceResult = {
    failedPendingTasks: 0,
    failedRunningTasks: 0,
    reconciledRefunds: 0,
    refundedCredits: 0
  };
  const creditIndex = buildTaskCreditLedgerIndex(data);

  for (const task of data.generationTasks) {
    if (task.status === "PENDING" && isOlderThan(task.createdAt, nowMs, pendingTimeoutMs)) {
      markTaskFailed(task, "QUEUE_TIMEOUT", "生成任务排队超时，已自动返还本次扣除的积分。", now);
      result.failedPendingTasks += 1;
    } else if (task.status === "RUNNING" && task.startedAt && isOlderThan(task.startedAt, nowMs, runningTimeoutMs)) {
      markTaskFailed(task, "WORKER_TIMEOUT", "生成处理超时，已自动返还本次扣除的积分。", now);
      result.failedRunningTasks += 1;
    }

    if (isTerminalRefundableTask(task)) {
      const refund = refundTaskCreditsWithIndex(
        data,
        task,
        creditIndex,
        task.creditCost,
        "Task ended before image delivery",
        now
      );
      if (refund.refunded) {
        result.reconciledRefunds += 1;
        result.refundedCredits += refund.amount;
      }
    }
  }

  return result;
}

function buildTaskCreditLedgerIndex(data: StoreData): TaskCreditLedgerIndex {
  const accountsByUserId = new Map<string, UserCreditAccount>();
  for (const account of data.creditAccounts) {
    if (!accountsByUserId.has(account.userId)) {
      accountsByUserId.set(account.userId, account);
    }
  }

  const spentByTaskId = new Map<string, number>();
  const refundedByTaskId = new Map<string, number>();
  const idempotencyKeys = new Set<string>();
  for (const entry of data.creditLedgerEntries) {
    idempotencyKeys.add(entry.idempotencyKey);
    if (entry.sourceType !== "TASK") {
      continue;
    }
    if (entry.type === "SPEND") {
      spentByTaskId.set(entry.sourceId, (spentByTaskId.get(entry.sourceId) ?? 0) + Math.abs(Math.min(0, entry.amount)));
    } else if (entry.type === "REFUND") {
      refundedByTaskId.set(entry.sourceId, (refundedByTaskId.get(entry.sourceId) ?? 0) + Math.max(0, entry.amount));
    }
  }
  return { accountsByUserId, spentByTaskId, refundedByTaskId, idempotencyKeys };
}

function isTerminalRefundableTask(task: GenerationTask): boolean {
  return (task.status === "FAILED" || task.status === "BLOCKED" || task.status === "CANCELED") && task.creditCost > 0;
}

function markTaskFailed(task: GenerationTask, code: string, message: string, now: string): void {
  task.status = "FAILED";
  task.failureCode = code;
  task.failureMessage = message;
  task.completedAt = now;
  task.updatedAt = now;
}

function isOlderThan(value: string, nowMs: number, timeoutMs: number): boolean {
  if (timeoutMs <= 0) {
    return false;
  }
  const time = new Date(value).getTime();
  return Number.isFinite(time) && time <= nowMs - timeoutMs;
}
