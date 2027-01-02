import { createImageGenerationSnapshot, quoteImageGeneration } from "@imagora/ai-providers";
import {
  imageModelDiscovery,
  refreshManagedImageChannels,
  withRequestImageChannels
} from "../image-model-discovery.js";
import { z } from "zod";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { StoreScope } from "@imagora/database";
import { readStoredImage } from "@imagora/storage";
import { generationInputSchema, generationRetrySchema, taskBatchQuerySchema } from "../schemas.js";
import { sessionToken } from "../auth-runtime.js";
import { createGenerationEventsRuntime } from "../generation-events-runtime.js";
import {
  GENERATION_WAIT_HISTORY_MS,
  GENERATION_WAIT_SAMPLE_LIMIT,
  resolveGenerationWaitEstimate
} from "../generation-wait-estimate.js";
import {
  createGenerationProgress,
  maxPromptLength,
  generationMetadataFromTask,
  refundTaskCredits,
  resolveImageEditPath,
  withInternalGenerationIntegration,
  type ImageGenerationSnapshot,
  type GenerationTask,
  type Conversation,
  type ReferenceImage,
  type StoreData,
  type User
} from "@imagora/shared";
import type { ApiRouteApp, ApiRouteContext } from "./types.js";
import type { InternalGenerationSubmission } from "./internal.js";

function positiveSafeInteger(value: number, fallback: number): number {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export function registerGenerationRoutes(app: ApiRouteApp, context: ApiRouteContext): void {
  const generationEvents = createGenerationEventsRuntime(context.store);
  app.addHook("preClose", async () => generationEvents.close());
  const {
    AppError,
    addDays,
    assertEmailVerified,
    assertFeatureEnabled,
    enqueueGenerationTask,
    envelope,
    envNumber,
    extensionForMime,
    idParamSchema,
    imageParamSchema,
    inspectReferenceUpload,
    mustFindCreditAccount,
    mustFindOwnReferenceImage,
    mustFindOwnImage,
    mustFindOwnTask,
    removeGenerationTask,
    quote,
    randomUUID,
    referenceUploadSchema,
    requireSession,
    resolveGenerationProviderSelection,
    safetyProvider,
    spendCredits,
    storage,
    store,
    taskQuerySchema,
    taskWithRefund,
    uploadBodyLimitBytes,
    withoutImagePublicUrl
  } = context;

  const conversationQuery = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(30),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
    search: z.string().trim().max(120).optional()
  });
  const conversationParams = z.object({ conversationId: z.string().min(1).max(120) });
  const pageInfo = (offset: number, limit: number, total: number, length: number) => ({
    offset,
    limit,
    total,
    hasMore: offset + length < total
  });
  const ownConversation = (data: StoreData, userId: string, id: string) => {
    const conversation = data.conversations.find((item) => item.id === id && item.userId === userId);
    if (!conversation) throw new AppError("NOT_FOUND", "Conversation was not found", 404);
    return conversation;
  };

  app.get("/api/conversations", async (request, reply) => {
    const { user } = await requireSession(request);
    const query = conversationQuery.parse(request.query);
    const result = await store.readConversations({ userId: user.id, ...query });
    reply.header("Cache-Control", "no-store");
    return envelope(request, {
      conversations: result.conversations,
      pageInfo: pageInfo(query.offset, query.limit, result.total, result.conversations.length)
    });
  });

  app.get("/api/conversations/:conversationId", async (request, reply) => {
    const { user } = await requireSession(request);
    const { conversationId } = conversationParams.parse(request.params);
    const query = conversationQuery.parse(request.query);
    const { conversations } = await store.readConversations({
      userId: user.id,
      conversationId,
      includeArchived: true,
      offset: 0,
      limit: 1
    });
    const conversation = conversations[0];
    if (!conversation) throw new AppError("NOT_FOUND", "Conversation was not found", 404);
    const result = await store.readGenerationTasks({
      userId: user.id,
      conversationId,
      offset: query.offset,
      limit: query.limit,
      includeImages: true
    });
    reply.header("Cache-Control", "no-store");
    return envelope(request, {
      conversation,
      tasks: result.generationTasks.map((task) => taskWithRefund(result, task)),
      images: result.generatedImages.map(withoutImagePublicUrl),
      pageInfo: pageInfo(query.offset, query.limit, result.total, result.generationTasks.length)
    });
  });

  app.patch("/api/conversations/:conversationId", async (request) => {
    const { user } = await requireSession(request);
    const { conversationId } = conversationParams.parse(request.params);
    const input = z
      .object({
        title: z.string().trim().min(1).max(80).optional(),
        archived: z.boolean().optional()
      })
      .strict()
      .refine((value) => value.title !== undefined || value.archived !== undefined)
      .parse(request.body);
    const conversation = await store.updateScoped(
      { conversations: { userId: user.id, ids: [conversationId] } },
      (data) => {
        const item = ownConversation(data, user.id, conversationId);
        const now = new Date().toISOString();
        if (input.title !== undefined) item.title = input.title;
        if (input.archived !== undefined) item.archivedAt = input.archived ? now : null;
        item.updatedAt = now;
        return { ...item };
      }
    );
    return envelope(request, { conversation });
  });

  function resolveChatInput(
    data: StoreData,
    userId: string,
    input: z.infer<typeof generationInputSchema>,
    retry: boolean
  ) {
    if (input.userPrompt === undefined && !input.conversationId && !input.legacyTaskId && !input.parentTaskId)
      return input;
    const legacy = input.legacyTaskId ? mustFindOwnTask(data, userId, input.legacyTaskId) : null;
    if (input.conversationId && legacy?.conversationId && input.conversationId !== legacy.conversationId) {
      throw new AppError("VALIDATION_ERROR", "旧记录不属于当前会话。", 400);
    }
    const conversationId = input.conversationId ?? legacy?.conversationId ?? undefined;
    if (conversationId) {
      const conversation = ownConversation(data, userId, conversationId);
      if (conversation.archivedAt) throw new AppError("CONVERSATION_ARCHIVED", "请先恢复已归档的会话。", 409);
    }
    // null 显式清除引用；保留到事务内二次解析，避免再次回退到旧任务。
    const parentTaskId = input.parentTaskId === null ? null : (input.parentTaskId ?? (retry ? undefined : legacy?.id));
    const parent = parentTaskId && !retry ? mustFindOwnTask(data, userId, parentTaskId) : null;
    if (parent && (parent.conversationId ? parent.conversationId !== conversationId : parent.id !== legacy?.id)) {
      throw new AppError("VALIDATION_ERROR", "引用的生成记录不属于当前会话。", 400);
    }
    if (
      data.generationTasks.some(
        (task) =>
          task.userId === userId &&
          (task.status === "PENDING" || task.status === "RUNNING") &&
          ((conversationId && task.conversationId === conversationId) || task.id === legacy?.id)
      )
    )
      throw new AppError("CONVERSATION_BUSY", "当前会话仍在生成，请等待完成后再发送。", 409);
    const userPrompt = input.userPrompt ?? input.prompt;
    const prompt = retry
      ? input.prompt
      : parent && !input.referenceImageId
        ? `基础图片描述：\n${parent.prompt}\n\n本轮修改要求（与基础描述冲突时，以本轮要求为准）：\n${userPrompt}`
        : userPrompt;
    if (prompt.length > maxPromptLength) {
      throw new AppError("VALIDATION_ERROR", "当前上下文过长，请清除引用并输入完整描述，或新建对话。", 400);
    }
    return { ...input, userPrompt, prompt, conversationId, parentTaskId };
  }

  function resolveRequestedGeneration(input: z.infer<typeof generationInputSchema>) {
    try {
      const channel = input.channel ?? imageModelDiscovery.catalog().channel;
      if (channel) {
        const modelSnapshot = editableSnapshot(imageModelDiscovery.snapshot(channel, input.model), input);
        return {
          modelSnapshot,
          estimated: quoteImageGeneration({ ...input, model: modelSnapshot.model.modelId, modelSnapshot })
        };
      }
      const { model } = resolveGenerationProviderSelection(input.model);
      quote({ ...input, model });
      const modelSnapshot = editableSnapshot(createImageGenerationSnapshot(model), input);
      return { modelSnapshot, estimated: quoteImageGeneration({ ...input, model, modelSnapshot }) };
    } catch (error) {
      throw new AppError("VALIDATION_ERROR", error instanceof Error ? error.message : "模型或线路不可用。", 400);
    }
  }

  function editableSnapshot(snapshot: ImageGenerationSnapshot, input: z.infer<typeof generationInputSchema>) {
    if (!input.referenceImageId) return snapshot;
    const channels = snapshot.channels.filter((channel) =>
      resolveImageEditPath(channel.upstreamModel ?? snapshot.model.upstreamModel, channel.protocol)
    );
    if (
      snapshot.model.provider !== "openai" ||
      !channels.length ||
      (snapshot.model.primaryChannel && !channels.some((channel) => channel.name === snapshot.model.primaryChannel))
    ) {
      throw new Error("当前模型或线路尚未配置图生图接口，请选择支持图生图的线路和模型。");
    }
    return { ...snapshot, channels };
  }

  app.get("/api/generation/models", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const { channel } = z.object({ channel: z.string().trim().min(1).max(64).optional() }).parse(request.query);
    try {
      await refreshManagedImageChannels();
      const userId = request.headers["x-image-channel-lease"] ? (await requireSession(request)).user.id : undefined;
      return envelope(
        request,
        withRequestImageChannels(request, userId, () => imageModelDiscovery.catalog(channel))
      );
    } catch (error) {
      throw new AppError("VALIDATION_ERROR", error instanceof Error ? error.message : "线路不可用。", 400);
    }
  });

  app.post("/api/generation/quote", async (request) => {
    assertFeatureEnabled("generation");
    const { user } = await requireSession(request);
    const input = generationInputSchema.parse(request.body);
    if (input.referenceImageId) {
      await store.updateScoped({ referenceImages: { ids: [input.referenceImageId] } }, (data) =>
        mustFindOwnReferenceImage(data, user.id, input.referenceImageId)
      );
    }
    await refreshManagedImageChannels();
    const estimatedCost = withRequestImageChannels(
      request,
      user.id,
      () => resolveRequestedGeneration(input).estimated.creditCost
    );
    return envelope(request, { creditCost: estimatedCost, balanceRequired: estimatedCost });
  });

  function retryClientRequestId(taskId: string, requestId?: string) {
    // 原任务参与命名空间；旧客户端不传标识时，同一失败任务也只能创建一次重试。
    const key = createHash("sha256")
      .update(JSON.stringify([taskId, requestId ?? null]))
      .digest("hex");
    return `retry:${key}`;
  }

  function retryGenerationInput(data: StoreData, userId: string, taskId: string, clientRequestId: string) {
    const previous = mustFindOwnTask(data, userId, taskId);
    if (!["FAILED", "BLOCKED"].includes(previous.status)) {
      throw new AppError("TASK_NOT_RETRYABLE", "Only failed or blocked tasks can be retried", 400);
    }
    return generationInputSchema.parse({
      ...generationMetadataFromTask(previous),
      clientRequestId,
      conversationId: previous.conversationId ?? undefined,
      userPrompt: previous.userPrompt ?? undefined,
      parentTaskId: previous.parentTaskId ?? undefined,
      referenceImageId: previous.referenceImageId ?? undefined,
      negativePrompt: previous.negativePrompt ?? undefined,
      model: previous.modelName
    });
  }

  function generationSafetyInput(data: StoreData, input: z.infer<typeof generationInputSchema>) {
    return {
      text: [input.prompt, input.negativePrompt ?? ""].join("\n"),
      blockedTerms: data.safetyRules
        .filter((rule) => rule.status === "ACTIVE" && rule.action === "BLOCK")
        .map((rule) => rule.term)
        .sort(),
      reviewTerms: data.safetyRules
        .filter((rule) => rule.status === "ACTIVE" && rule.action === "REVIEW")
        .map((rule) => rule.term)
        .sort()
    };
  }

  async function submitGeneration(
    request: FastifyRequest,
    reply: FastifyReply,
    retry = false,
    internalSubmission?: InternalGenerationSubmission
  ) {
    assertFeatureEnabled("generation");
    const user: User = internalSubmission?.user ?? (await requireSession(request)).user;
    await refreshManagedImageChannels();
    const resolveForPage = (input: z.infer<typeof generationInputSchema>) =>
      withRequestImageChannels(request, user.id, () => resolveRequestedGeneration(input));
    assertEmailVerified(user);
    // 重试与新建共用开关、登录、邮箱验证与限流；原任务 ID 在鉴权之后才解析。
    const submission = internalSubmission
      ? {
          kind: "create" as const,
          input: internalSubmission.input,
          clientRequestId: internalSubmission.input.clientRequestId
        }
      : retry
        ? (() => {
            const { taskId } = idParamSchema.parse(request.params);
            const { clientRequestId } = generationRetrySchema.parse(request.body ?? {});
            return { kind: "retry" as const, taskId, clientRequestId: retryClientRequestId(taskId, clientRequestId) };
          })()
        : (() => {
            const input = generationInputSchema.parse(request.body);
            return { kind: "create" as const, input, clientRequestId: input.clientRequestId };
          })();
    // 只加载本次提交涉及的任务、账户、流水、参考图与生效中的安全规则，不读全库。
    const scope = {
      creditAccounts: { userIds: [user.id] },
      generationTasks: {
        userId: user.id,
        clientRequestIds: [submission.clientRequestId],
        ids:
          submission.kind === "retry"
            ? [submission.taskId]
            : [submission.input.parentTaskId, submission.input.legacyTaskId].filter((id): id is string => Boolean(id)),
        activeConversationIds:
          submission.kind === "create" && submission.input.conversationId ? [submission.input.conversationId] : [],
        includeConversationActive: true
      },
      conversations: {
        userId: user.id,
        ids: submission.kind === "create" && submission.input.conversationId ? [submission.input.conversationId] : [],
        loadedTasks: true
      },
      creditLedgerEntries: "loadedTasks",
      referenceImages: {
        ...(submission.kind === "create" && submission.input.referenceImageId
          ? { ids: [submission.input.referenceImageId] }
          : {}),
        loadedTasks: submission.kind === "retry"
      },
      safetyRules: "active",
      safetyEvents: "append"
    } satisfies StoreScope;
    // 短事务只取审核快照；第三方审核在释放写锁后执行。
    const prepared = await store.updateScoped(scope, (data) => {
      let input =
        submission.kind === "retry"
          ? retryGenerationInput(data, user.id, submission.taskId, submission.clientRequestId)
          : submission.input;
      const duplicate = data.generationTasks.some(
        (task) => task.userId === user.id && task.clientRequestId === input.clientRequestId
      );
      if (duplicate) return { input, safetyInput: null };
      input = resolveChatInput(data, user.id, input, retry);
      if (input.referenceImageId) mustFindOwnReferenceImage(data, user.id, input.referenceImageId);
      resolveForPage(input);
      return { input, safetyInput: generationSafetyInput(data, input) };
    });
    const safety = prepared.safetyInput ? await safetyProvider.checkText(prepared.safetyInput) : null;
    // 审核期间页面可能已经关闭；提交扣费前重新确认临时线路仍有效。
    await refreshManagedImageChannels();

    const result = await store.updateScoped(scope, (data) => {
      assertFeatureEnabled("generation");
      let input =
        submission.kind === "retry"
          ? retryGenerationInput(data, user.id, submission.taskId, submission.clientRequestId)
          : submission.input;
      const duplicate = data.generationTasks.find(
        (task) => task.userId === user.id && task.clientRequestId === input.clientRequestId
      );
      if (duplicate) {
        return {
          blocked: false as const,
          task: taskWithRefund(data, duplicate),
          balanceAfter: mustFindCreditAccount(data, user.id).balance,
          enqueue: duplicate.status === "PENDING",
          created: false,
          requestedAt: duplicate.createdAt
        };
      }
      // 去重、当前模型报价、校验与扣费都在同一事务内，跨 API 实例也不会重复扣费。
      input = resolveChatInput(data, user.id, input, retry);
      const { modelSnapshot, estimated } = resolveForPage(input);
      const resolvedModel = modelSnapshot.model.modelId;
      const resolvedProviderMetadata = { name: modelSnapshot.model.provider };
      const cost = estimated.creditCost;
      const referenceImage = input.referenceImageId
        ? mustFindOwnReferenceImage(data, user.id, input.referenceImageId)
        : null;
      // 审核期间规则或重试参数发生变化时，旧审核不能用于扣费；客户端可用原去重键重新提交。
      if (
        !safety ||
        JSON.stringify(input) !== JSON.stringify(prepared.input) ||
        JSON.stringify(generationSafetyInput(data, input)) !== JSON.stringify(prepared.safetyInput)
      ) {
        throw new AppError("GENERATION_CHANGED", "Generation input or safety rules changed; please retry", 409);
      }
      if (safety.status === "BLOCKED" || safety.status === "REVIEW_REQUIRED") {
        // 注意：store.update 在回调抛异常时会回滚，不落库。安全事件必须靠“正常返回”提交，
        // 再在事务外抛 AppError，否则待复核/拦截记录会随回滚丢失，人工复核队列永远为空。
        data.safetyEvents.push({
          id: randomUUID(),
          userId: user.id,
          targetType: "PROMPT",
          targetId: input.clientRequestId,
          status: safety.status,
          reasonCode: safety.reasonCode,
          reasonMessage: safety.reasonMessage,
          provider: safety.provider,
          createdAt: new Date().toISOString()
        });
        return { blocked: true as const, safety };
      }
      const account = mustFindCreditAccount(data, user.id);
      if (account.balance < cost) {
        throw new AppError("INSUFFICIENT_CREDITS", "Credit balance is not enough", 402, {
          balance: account.balance,
          required: cost
        });
      }
      const now = new Date().toISOString();
      let conversationId = input.conversationId;
      if (input.userPrompt !== undefined) {
        if (!conversationId) {
          const legacy = input.legacyTaskId ? mustFindOwnTask(data, user.id, input.legacyTaskId) : null;
          const conversation: Conversation = {
            id: randomUUID(),
            userId: user.id,
            title: (legacy?.userPrompt ?? legacy?.prompt ?? input.userPrompt).replace(/\s+/g, " ").slice(0, 80),
            createdAt: legacy?.createdAt ?? now,
            updatedAt: now,
            archivedAt: null
          };
          data.conversations.push(conversation);
          conversationId = conversation.id;
          if (legacy) legacy.conversationId = conversationId;
        } else {
          ownConversation(data, user.id, conversationId).updatedAt = now;
          if (input.legacyTaskId) {
            mustFindOwnTask(data, user.id, input.legacyTaskId).conversationId = conversationId;
          }
        }
      }
      const dimension = estimated;
      const task: GenerationTask = {
        id: randomUUID(),
        userId: user.id,
        clientRequestId: input.clientRequestId,
        conversationId: conversationId ?? null,
        userPrompt: input.userPrompt ?? null,
        parentTaskId: input.parentTaskId ?? null,
        retryOfTaskId: submission.kind === "retry" ? submission.taskId : null,
        referenceImageId: referenceImage?.id ?? null,
        prompt: input.prompt,
        negativePrompt: input.negativePrompt ?? null,
        style: input.style,
        aspectRatio: input.aspectRatio,
        width: dimension.width,
        height: dimension.height,
        quantity: input.quantity,
        quality: input.quality,
        modelProvider: resolvedProviderMetadata.name,
        modelName: resolvedModel,
        modelSnapshot: internalSubmission?.integration
          ? withInternalGenerationIntegration(modelSnapshot, internalSubmission.integration)
          : modelSnapshot,
        status: "PENDING",
        progress: createGenerationProgress("QUEUED", now),
        creditCost: cost,
        providerCostCents: 0,
        failureCode: null,
        failureMessage: null,
        startedAt: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now
      };
      data.generationTasks.push(task);
      spendCredits(data, user.id, cost, "TASK", task.id, `task-spend:${task.id}`, "Image generation task");
      return {
        blocked: false as const,
        task: taskWithRefund(data, task),
        balanceAfter: mustFindCreditAccount(data, user.id).balance,
        enqueue: true,
        created: true,
        requestedAt: now
      };
    });
    if (result.blocked) {
      // 安全事件已在上面的事务里落库，这里才安全地抛错拦截请求。
      // REVIEW_REQUIRED 用独立错误码，前端才能给出“人工复核 + 申诉”文案，而不是笼统的拦截提示。
      const review = result.safety.status === "REVIEW_REQUIRED";
      throw new AppError(
        review ? "CONTENT_REVIEW_REQUIRED" : "CONTENT_BLOCKED",
        review ? "Prompt requires manual safety review" : "Prompt was blocked by safety rules",
        400,
        { ...result.safety }
      );
    }
    if (result.enqueue) {
      await enqueueGenerationTask(result.task.id, user.id, result.requestedAt);
    }
    if (result.created) {
      reply.status(201);
    }
    return envelope(request, { task: result.task, balanceAfter: result.balanceAfter });
  }

  app.post("/api/generation/tasks", (request, reply) => submitGeneration(request, reply));

  context.submitInternalGeneration = (
    request: FastifyRequest,
    reply: FastifyReply,
    submission: InternalGenerationSubmission
  ) => submitGeneration(request, reply, false, submission);

  app.post("/api/uploads/reference-images", { bodyLimit: uploadBodyLimitBytes() }, async (request, reply) => {
    assertFeatureEnabled("uploads");
    const { user } = await requireSession(request);
    assertEmailVerified(user);
    const input = referenceUploadSchema.parse(request.body);
    return persistReferenceUpload(request, reply, user.id, input);
  });

  async function referenceWithPreview(image: ReferenceImage) {
    return {
      ...image,
      publicUrl: image.publicUrl.startsWith("data:")
        ? image.publicUrl
        : await storage.getSignedUrl(image.storageKey, 3600)
    };
  }

  app.get("/api/uploads/reference-images/:referenceImageId", async (request, reply) => {
    const { user } = await requireSession(request);
    const { referenceImageId } = z.object({ referenceImageId: z.string().min(1).max(120) }).parse(request.params);
    const image = await store.updateScoped(
      { referenceImages: { ids: [referenceImageId] } },
      (data) => mustFindOwnReferenceImage(data, user.id, referenceImageId) as ReferenceImage
    );
    reply.header("Cache-Control", "no-store");
    return envelope(request, { referenceImage: await referenceWithPreview(image) });
  });

  app.post("/api/images/:imageId/reference", async (request, reply) => {
    assertFeatureEnabled("uploads");
    const { user } = await requireSession(request);
    assertEmailVerified(user);
    const { imageId } = imageParamSchema.parse(request.params);
    const result = await store.readImages({ userId: user.id, imageId, offset: 0, limit: 1 });
    const image = mustFindOwnImage(result, user.id, imageId);
    if (image.safetyStatus !== "PASSED" || !["image/png", "image/jpeg", "image/webp"].includes(image.mimeType)) {
      throw new AppError("VALIDATION_ERROR", "此图片暂不能作为参考图，请上传 JPG、PNG 或 WebP 图片。", 400);
    }
    let bytes: Buffer;
    try {
      bytes = await readStoredImage(storage, image, envNumber("UPLOAD_MAX_BYTES", 5 * 1024 * 1024));
    } catch {
      throw new AppError("VALIDATION_ERROR", "无法读取原图，图片可能已失效或超过上传大小限制。", 400);
    }
    return persistReferenceUpload(request, reply, user.id, {
      fileName: `image-${image.id}.${extensionForMime(image.mimeType)}`,
      mimeType: image.mimeType as ReferenceImage["mimeType"],
      contentBase64: bytes.toString("base64")
    });
  });

  async function persistReferenceUpload(
    request: FastifyRequest,
    reply: FastifyReply,
    userId: string,
    input: { fileName: string; mimeType: ReferenceImage["mimeType"]; contentBase64: string }
  ) {
    const upload = inspectReferenceUpload(input);
    const safety = await safetyProvider.checkImage({ mimeType: upload.mimeType, bytes: upload.contentBase64 });

    if (safety.status === "BLOCKED" || safety.status === "REVIEW_REQUIRED") {
      // 先正常提交安全事件，再在事务外返回拒绝。
      await store.updateScoped({ safetyEvents: "append" }, (data) => {
        data.safetyEvents.push({
          id: randomUUID(),
          userId,
          targetType: "UPLOAD_IMAGE",
          targetId: upload.contentHash,
          status: safety.status,
          reasonCode: safety.reasonCode,
          reasonMessage: safety.reasonMessage,
          provider: safety.provider,
          createdAt: new Date().toISOString()
        });
      });
      const review = safety.status === "REVIEW_REQUIRED";
      throw new AppError(
        review ? "CONTENT_REVIEW_REQUIRED" : "CONTENT_BLOCKED",
        review ? "Reference image requires manual safety review" : "Reference image was blocked by safety rules",
        400,
        { ...safety }
      );
    }

    const quotaNow = new Date().toISOString();
    const quotaNowMs = Date.parse(quotaNow);
    const maxCount = positiveSafeInteger(envNumber("UPLOAD_REFERENCE_MAX_COUNT", 10), 10);
    const maxBytes = positiveSafeInteger(envNumber("UPLOAD_REFERENCE_MAX_BYTES", 50 * 1024 * 1024), 50 * 1024 * 1024);
    const scope = {
      referenceImages: {
        activeForUser: { userId, now: quotaNow },
        content: { userId, hash: upload.contentHash }
      }
    } satisfies StoreScope;
    const findReusable = (data: StoreData) =>
      data.referenceImages.find(
        (image) =>
          image.userId === userId &&
          image.contentHash === upload.contentHash &&
          !image.deletedAt &&
          image.safetyStatus === "PASSED" &&
          Date.parse(image.expiresAt) > quotaNowMs
      );
    const assertQuota = (data: StoreData) => {
      const activeImages = data.referenceImages.filter(
        (image) => image.userId === userId && !image.deletedAt && Date.parse(image.expiresAt) > quotaNowMs
      );
      const activeBytes = activeImages.reduce((total, image) => total + image.fileSize, 0);
      if (activeImages.length + 1 > maxCount || activeBytes + upload.fileSize > maxBytes) {
        throw new AppError("UPLOAD_QUOTA_EXCEEDED", "参考图数量或总容量已达到账号上限。", 409, {
          activeCount: activeImages.length,
          activeBytes,
          uploadBytes: upload.fileSize,
          maxCount,
          maxBytes
        });
      }
    };
    const existing = await store.updateScoped(scope, (data) => {
      assertFeatureEnabled("uploads");
      const reusable = findReusable(data);
      if (reusable) return reusable;
      assertQuota(data);
      return undefined;
    });
    if (existing) return envelope(request, { referenceImage: await referenceWithPreview(existing), duplicate: true });

    const id = randomUUID();
    const key = `reference/${userId}/${id}.${extensionForMime(upload.mimeType)}`;
    const discardUpload = async (storageKey: string) => {
      try {
        await storage.deleteObject(storageKey);
      } catch (error) {
        request.log.error({ err: error, storageKey }, "reference upload compensation failed");
      }
    };
    // 每个请求使用独立对象键；并发去重的落败请求只清理自己的对象。
    const stored = await storage
      .putObject({ key, body: upload.contentBase64, bodyEncoding: "base64", mimeType: upload.mimeType })
      .catch(async (error: unknown) => {
        await discardUpload(key);
        throw error;
      });
    let result: { referenceImage: ReferenceImage; created: boolean };
    try {
      result = await store.updateScoped(scope, (data) => {
        assertFeatureEnabled("uploads");
        const duplicate = findReusable(data);
        if (duplicate) return { referenceImage: duplicate, created: false };
        assertQuota(data);
        const now = new Date().toISOString();
        const referenceImage: ReferenceImage = {
          id,
          userId,
          storageKey: stored.key,
          publicUrl: stored.publicUrl,
          originalFileName: input.fileName,
          mimeType: upload.mimeType,
          fileSize: upload.fileSize,
          width: upload.width,
          height: upload.height,
          contentHash: upload.contentHash,
          safetyStatus: "PASSED",
          createdAt: now,
          expiresAt: addDays(now, envNumber("UPLOAD_REFERENCE_TTL_DAYS", 1)),
          deletedAt: null
        };
        data.referenceImages.push(referenceImage);
        return { referenceImage, created: true };
      });
    } catch (error) {
      // 提交结果可能因连接中断而不确定。确认无记录后才清理，避免删除已提交的图片。
      try {
        const persisted = await store.updateScoped({ referenceImages: { ids: [id] } }, (data) =>
          data.referenceImages.some((image) => image.id === id && image.storageKey === stored.key)
        );
        if (!persisted) await discardUpload(stored.key);
      } catch (verificationError) {
        request.log.error(
          { err: verificationError, storageKey: stored.key },
          "reference upload commit could not be verified; object retained"
        );
      }
      throw error;
    }
    if (!result.created) await discardUpload(stored.key);
    if (result.created) reply.status(201);
    return envelope(request, {
      referenceImage: await referenceWithPreview(result.referenceImage),
      duplicate: !result.created
    });
  }

  app.get("/api/generation/tasks", async (request) => {
    const { user } = await requireSession(request);
    const query = taskQuerySchema.parse(request.query);
    const data = await store.readGenerationTasks({ userId: user.id, ...query });
    const total = data.total;
    const tasks = data.generationTasks.map((task) => taskWithRefund(data, task));
    return envelope(request, {
      tasks,
      pageInfo: {
        offset: query.offset,
        limit: query.limit,
        total,
        hasMore: query.offset + tasks.length < total
      }
    });
  });

  app.get("/api/generation/tasks/batch", async (request, reply) => {
    const { user } = await requireSession(request);
    const { ids } = taskBatchQuerySchema.parse(request.query);
    const data = await store.readGenerationTasks({
      userId: user.id,
      taskIds: ids,
      offset: 0,
      limit: ids.length,
      includeImages: true
    });
    reply.header("Cache-Control", "no-store");
    return envelope(request, {
      tasks: data.generationTasks.map((task) => taskWithRefund(data, task)),
      images: data.generatedImages.map(withoutImagePublicUrl)
    });
  });

  app.get("/api/generation/tasks/:taskId", async (request) => {
    const { user } = await requireSession(request);
    const { taskId } = idParamSchema.parse(request.params);
    const data = await store.readGenerationTasks({ userId: user.id, taskId, offset: 0, limit: 1, includeImages: true });
    const task = data.generationTasks[0];
    if (!task) throw new AppError("NOT_FOUND", "Task was not found", 404);
    const images = data.generatedImages.map(withoutImagePublicUrl);
    return envelope(request, { task: taskWithRefund(data, task), images });
  });

  app.post("/api/generation/tasks/:taskId/cancel", async (request) => {
    const { user } = await requireSession(request);
    const { taskId } = idParamSchema.parse(request.params);
    const result = await store.updateScoped(
      {
        generationTasks: { userId: user.id, ids: [taskId] },
        creditAccounts: { userIds: [user.id] },
        creditLedgerEntries: "loadedTasks"
      } satisfies StoreScope,
      (data) => {
        const task = mustFindOwnTask(data, user.id, taskId);
        if (task.status === "CANCELED") {
          return { task: taskWithRefund(data, task), balanceAfter: mustFindCreditAccount(data, user.id).balance };
        }
        if (task.status !== "PENDING") {
          throw new AppError("TASK_NOT_CANCELABLE", "Only queued generation tasks can be canceled", 409, {
            status: task.status
          });
        }

        const now = new Date().toISOString();
        task.status = "CANCELED";
        task.failureCode = "USER_CANCELED";
        task.failureMessage = "已取消排队，本次扣除的积分已退回。";
        task.completedAt = now;
        task.updatedAt = now;
        if (task.progress) task.progress = { ...task.progress, updatedAt: now };
        refundTaskCredits(data, task, task.creditCost, "用户取消排队任务，积分已退回。", now);
        return { task: taskWithRefund(data, task), balanceAfter: mustFindCreditAccount(data, user.id).balance };
      }
    );

    try {
      await removeGenerationTask(taskId);
    } catch (error) {
      request.log.warn({ err: error, taskId }, "canceled generation task could not be removed from queue");
    }
    return envelope(request, result);
  });

  app.get("/api/generation/tasks/:taskId/wait-estimate", async (request, reply) => {
    const { user } = await requireSession(request);
    const { taskId } = idParamSchema.parse(request.params);
    const snapshot = await store.readGenerationWaitSnapshot({
      taskId,
      userId: user.id,
      since: new Date(Date.now() - GENERATION_WAIT_HISTORY_MS).toISOString(),
      sampleLimit: GENERATION_WAIT_SAMPLE_LIMIT
    });
    if (!snapshot.task) throw new AppError("NOT_FOUND", "Task was not found", 404);
    reply.header("Cache-Control", "no-store");
    return envelope(request, { waitEstimate: resolveGenerationWaitEstimate(snapshot) });
  });

  app.get("/api/generation/tasks/:taskId/events", async (request, reply) => {
    const { taskId } = idParamSchema.parse(request.params);
    const subscription = generationEvents.subscribe(sessionToken(request), taskId);
    const close = () => subscription.close();
    request.raw.socket.setTimeout(0);
    reply.raw.once("close", close);
    try {
      // 首个定向快照同时校验会话及任务归属；鉴权失败仍返回正常 HTTP 错误。
      await subscription.ready;
    } catch (error) {
      close();
      reply.raw.off("close", close);
      throw error;
    }
    reply.header("Content-Type", "text/event-stream; charset=utf-8");
    reply.header("Cache-Control", "no-cache, no-transform");
    reply.header("X-Accel-Buffering", "no");
    const stream = Readable.from(
      (async function* () {
        try {
          for await (const update of subscription.events) {
            if (update === null) {
              yield "event: heartbeat\ndata: {}\n\n";
              continue;
            }
            const { task } = update;
            const version = [task.updatedAt, task.progress?.sequence ?? 0, task.status].join(":");
            const images = update.images.map(withoutImagePublicUrl);
            yield `id: ${version}\ndata: ${JSON.stringify({ task: taskWithRefund(update, task), images })}\n\n`;
          }
        } catch (error) {
          if (!reply.raw.destroyed) {
            request.log.warn({ err: error, taskId }, "generation event stream closed");
            yield "event: unavailable\ndata: {}\n\n";
          }
        } finally {
          close();
          reply.raw.off("close", close);
        }
      })()
    );
    return reply.send(stream);
  });

  app.post("/api/generation/tasks/:taskId/retry", (request, reply) => submitGeneration(request, reply, true));
}
