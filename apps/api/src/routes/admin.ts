import { assertSafeImageChannelBaseUrl, parseImageChannels, resolveAllImageChannels } from "@imagora/ai-providers";
import {
  imageChannelConfigStore,
  imageModelDiscovery,
  refreshManagedImageChannels,
  imageChannelLeaseSchema,
  imageChannelLeaseOwner,
  temporaryImageChannelName,
  withRequestImageChannels,
  IMAGE_CHANNEL_LEASE_TTL_MS
} from "../image-model-discovery.js";
import {
  parseImageChannelProtocol,
  generationFailure,
  publicGenerationTask,
  type ImageChannelProtocol,
  type GenerationTask,
  type OperationalIncident,
  type Plan,
  type SafetyAppeal,
  type SafetyRule
} from "@imagora/shared";
import type { ApiRouteApp, ApiRouteContext } from "./types.js";
import { z } from "zod";
import type { FastifyRequest } from "fastify";

const imageProtocolSchema = z.unknown().transform((value, context) => {
  try {
    return parseImageChannelProtocol(value) ?? null;
  } catch (error) {
    context.addIssue({ code: "custom", message: error instanceof Error ? error.message : "接口协议配置无效。" });
    return z.NEVER;
  }
});

const customImageChannelInputSchema = z
  .object({
    baseUrl: z.string().trim().min(1).max(400),
    apiKey: z
      .string()
      .trim()
      .max(512)
      .transform((value) => value.replace(/^Bearer(?:\s+|$)/i, "").trim())
      .pipe(z.string().min(1, "请重新填写 API Key。").max(512)),
    model: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .regex(/^[^\r\n\0]+$/)
      .optional(),
    leaseId: z.string().uuid(),
    protocol: imageProtocolSchema.optional()
  })
  .strict();

const persistentImageChannelNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i, "线路名称只能包含字母、数字、点、下划线和短横线。")
  .transform((value) => value.toLowerCase());

const reservedPersistentImageChannelPrefix = "admin-custom-";

const persistentImageChannelCreateSchema = z
  .object({
    name: persistentImageChannelNameSchema,
    baseUrl: z.string().trim().min(1).max(400),
    apiKey: z
      .string()
      .trim()
      .max(512)
      .transform((value) => value.replace(/^Bearer(?:\s+|$)/i, "").trim())
      .pipe(z.string().min(1, "请填写 API Key。").max(512)),
    model: z
      .string()
      .trim()
      .max(160)
      .regex(/^[^\r\n\0]*$/)
      .optional(),
    priority: z.number().int().min(0).max(10_000).default(50),
    enabled: z.boolean().default(true),
    protocol: imageProtocolSchema.optional()
  })
  .strict();

const persistentImageChannelPatchSchema = z
  .object({
    baseUrl: z.string().trim().min(1).max(400).optional(),
    apiKey: z
      .string()
      .trim()
      .max(512)
      .transform((value) => value.replace(/^Bearer(?:\s+|$)/i, "").trim())
      .pipe(z.string().min(1, "API Key 不能为空。").max(512))
      .optional(),
    model: z
      .string()
      .trim()
      .max(160)
      .regex(/^[^\r\n\0]*$/)
      .optional(),
    priority: z.number().int().min(0).max(10_000).optional(),
    enabled: z.boolean().optional(),
    protocol: imageProtocolSchema.optional()
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "至少修改一项线路配置。");

const persistentImageChannelParamSchema = z.object({ channelName: persistentImageChannelNameSchema }).strict();

function safeAdminGenerationTask(task: GenerationTask): GenerationTask {
  const { failureCode, failureMessage } = publicGenerationTask(task);
  return { ...task, failureCode, failureMessage };
}

function safeAdminGenerationIncident(incident: OperationalIncident): OperationalIncident {
  if (incident.area !== "generation") return incident;
  const { code, message } = generationFailure(incident.errorCode);
  return { ...incident, errorCode: code, message };
}

export function registerAdminRoutes(app: ApiRouteApp, context: ApiRouteContext): void {
  const {
    AppError,
    adjustCreditSchema,
    adjustCredits,
    adminAuditQuerySchema,
    adminImageQuerySchema,
    adminOrderQuerySchema,
    adminPlanPatchSchema,
    adminPlanSchema,
    adminReasonSchema,
    adminRoleSchema,
    adminStatusSchema,
    adminTaskQuerySchema,
    adminUserQuerySchema,
    adminVisibilitySchema,
    audit,
    descCreated,
    descUpdated,
    domainMetricsSnapshot,
    envelope,
    envNumber,
    featureFlags,
    generationMaintenanceOptions,
    httpMetricsSnapshot,
    idParamSchema,
    imageParamSchema,
    matchesCreatedRange,
    mustFindCreditAccount,
    mustFindImage,
    mustFindOrder,
    mustFindTask,
    mustFindUser,
    operationalAlertsSnapshot,
    orderParamSchema,
    planParamSchema,
    randomUUID,
    recordLocalAlertNotifications,
    refundOrderSchema,
    refundOrderWithProvider,
    routeLabel,
    requireAdmin,
    requireAdminSession,
    requireSession,
    runGenerationMaintenance,
    runOrderMaintenance,
    safetyAppealAdminQuerySchema,
    safetyAppealCreateSchema,
    safetyAppealParamSchema,
    safetyAppealReviewSchema,
    safetyEventParamSchema,
    safetyEventQuerySchema,
    safetyEventReviewSchema,
    safetyRuleParamSchema,
    safetyRulePatchSchema,
    safetyRuleSchema,
    serviceStartedAt,
    stripAdminReason,
    store,
    userParamSchema,
    withSignedImageThumbnail,
    withoutPassword
  } = context;

  async function imageModelAdminSnapshot(request: FastifyRequest, userId: string) {
    const channels = await refreshManagedImageChannels();
    return withRequestImageChannels(request, userId, () => {
      const catalog = imageModelDiscovery.catalog();
      const visible = new Set(catalog.channels.map((channel) => channel.id));
      const customChannel = channels.find((channel) => channel.leaseId && visible.has(channel.name));
      const customCatalog = customChannel ? imageModelDiscovery.catalog(customChannel.name) : null;
      return {
        ...catalog,
        // 自定义模型在面板里单列，避免无环境主线路时显示两遍。
        models: catalog.channel === customChannel?.name ? [] : catalog.models,
        discovery: imageModelDiscovery.status(),
        customChannel: customChannel
          ? {
              baseUrl: customChannel.baseUrl,
              apiKeyConfigured: true,
              ...(customChannel.protocol ? { protocol: customChannel.protocol } : {})
            }
          : { baseUrl: "", apiKeyConfigured: false },
        customModels: customCatalog?.models ?? [],
        manualModel: customCatalog?.manualModel ?? null
      };
    });
  }

  async function persistentImageChannelSnapshot() {
    const metadata = (await imageChannelConfigStore.readMetadata()).filter((channel) => !channel.leaseId);
    const discovery = imageModelDiscovery.status();
    return metadata.map((channel) => {
      let models: ReturnType<typeof imageModelDiscovery.catalog>["models"] = [];
      let manualModel: string | null = channel.manualModel ?? null;
      try {
        const catalog = imageModelDiscovery.catalog(channel.name);
        models = catalog.models;
        manualModel = catalog.manualModel ?? manualModel;
      } catch {
        // 当前 provider 未启用时只返回线路状态，不能阻止管理页查看和停用线路。
      }
      return {
        name: channel.name,
        baseUrl: channel.baseUrl,
        priority: channel.priority,
        enabled: channel.enabled,
        apiKeyConfigured: channel.apiKeyConfigured,
        manualModel,
        protocol: channel.protocol ?? null,
        lastVerifiedAt: channel.lastVerifiedAt ? new Date(channel.lastVerifiedAt).toISOString() : null,
        models,
        discovery: discovery.channels.find((entry) => entry.name === channel.name) ?? {
          name: channel.name,
          updatedAt: null,
          error: null
        }
      };
    });
  }

  async function parsePersistentImageChannel(input: {
    name: string;
    baseUrl: string;
    apiKey: string;
    model?: string;
    protocol?: ImageChannelProtocol | null;
    priority: number;
    enabled: boolean;
  }) {
    try {
      const [channel] = parseImageChannels(
        JSON.stringify([
          {
            name: input.name,
            baseUrl: input.baseUrl,
            apiKey: input.apiKey,
            ...(input.model ? { manualModel: input.model } : {}),
            priority: input.priority,
            enabled: input.enabled,
            protocol: input.protocol
          }
        ])
      );
      await assertSafeImageChannelBaseUrl(channel.baseUrl);
      return channel;
    } catch {
      throw new AppError(
        "VALIDATION_ERROR",
        "Base URL 或线路配置无效，请填写不含账号、密码、查询参数或片段的 HTTPS API 地址。",
        400
      );
    }
  }

  async function assertPersistentImageChannelNameAvailable(name: string, exceptName?: string) {
    const normalizedName = name.toLowerCase();
    if (normalizedName.startsWith(reservedPersistentImageChannelPrefix)) {
      throw new AppError("VALIDATION_ERROR", "该线路名称前缀为临时线路保留，请更换名称。", 400);
    }
    const environmentChannels = resolveAllImageChannels({ ...process.env });
    if (
      environmentChannels.some(
        (channel) =>
          channel.name.toLowerCase() === normalizedName && channel.name.toLowerCase() !== exceptName?.toLowerCase()
      )
    ) {
      throw new AppError("VALIDATION_ERROR", "线路名称与环境配置冲突，请更换名称。", 409);
    }
  }

  async function verifyPersistentImageChannel(channel: ReturnType<typeof parseImageChannels>[number]) {
    try {
      const result = await imageModelDiscovery.probeChannel({ ...channel, enabled: true });
      if (!result.modelIds.length && !result.manualModel) {
        throw new Error(
          "无法发现生图模型。请检查 Base URL、API Key 和模型目录接口；如果服务商不提供 /models，请填写手动模型 ID。"
        );
      }
      return result;
    } catch (error) {
      throw new AppError(
        "VALIDATION_ERROR",
        error instanceof Error ? error.message : "线路验证失败，请检查配置后重试。",
        400
      );
    }
  }

  async function persistentChannelStoreError(error: unknown): Promise<never> {
    const message = error instanceof Error ? error.message : "线路保存失败。";
    if (/IMAGE_CHANNEL_CONFIG_KEY/.test(message)) {
      throw new AppError("VALIDATION_ERROR", "生产服务尚未配置共享凭据加密密钥，暂时无法保存线路。", 503);
    }
    throw error;
  }

  app.get("/api/admin/generation/models", async (request, reply) => {
    const { user } = await requireAdminSession(request);
    reply.header("Cache-Control", "no-store");
    return envelope(request, await imageModelAdminSnapshot(request, user.id));
  });

  app.get("/api/admin/generation/channels", async (request, reply) => {
    await requireAdminSession(request);
    reply.header("Cache-Control", "no-store");
    await refreshManagedImageChannels({ syncDiscovery: false });
    return envelope(request, { channels: await persistentImageChannelSnapshot() });
  });

  app.post("/api/admin/generation/channels", async (request, reply) => {
    const { user: admin } = await requireAdminSession(request);
    const input = persistentImageChannelCreateSchema.parse(request.body);
    reply.header("Cache-Control", "no-store");
    await assertPersistentImageChannelNameAvailable(input.name);
    const channel = await parsePersistentImageChannel(input);
    await verifyPersistentImageChannel(channel);
    try {
      const created = await imageChannelConfigStore.createPersistent({
        ...channel,
        lastVerifiedAt: Date.now()
      });
      if (!created) throw new AppError("CONFLICT", "线路名称已存在，请修改后重试。", 409);
    } catch (error) {
      return persistentChannelStoreError(error);
    }
    await refreshManagedImageChannels();
    await store.update((data) => {
      audit(
        data,
        admin.id,
        "image-channel.create",
        "IMAGE_CHANNEL",
        channel.name,
        null,
        null,
        {
          baseUrl: channel.baseUrl,
          enabled: channel.enabled,
          priority: channel.priority,
          temporary: false
        },
        request
      );
    });
    return envelope(request, { channels: await persistentImageChannelSnapshot() });
  });

  app.patch("/api/admin/generation/channels/:channelName", async (request, reply) => {
    const { user: admin } = await requireAdminSession(request);
    const { channelName } = persistentImageChannelParamSchema.parse(request.params);
    const input = persistentImageChannelPatchSchema.parse(request.body);
    reply.header("Cache-Control", "no-store");
    const current = (await imageChannelConfigStore.read()).find(
      (channel) => channel.name === channelName && !channel.leaseId
    );
    if (!current) throw new AppError("NOT_FOUND", "线路不存在。", 404);
    await assertPersistentImageChannelNameAvailable(channelName, channelName);
    const merged = await parsePersistentImageChannel({
      name: channelName,
      baseUrl: input.baseUrl ?? current.baseUrl,
      apiKey: input.apiKey ?? current.apiKey,
      model: input.model === undefined ? current.manualModel : input.model || undefined,
      protocol: input.protocol === undefined ? current.protocol : input.protocol,
      priority: input.priority ?? current.priority,
      enabled: input.enabled ?? current.enabled
    });
    const shouldVerify =
      merged.enabled &&
      (input.enabled === true ||
        input.baseUrl !== undefined ||
        input.apiKey !== undefined ||
        input.model !== undefined ||
        input.protocol !== undefined);
    const hasEndpointChange =
      input.baseUrl !== undefined ||
      input.apiKey !== undefined ||
      input.model !== undefined ||
      input.protocol !== undefined;
    const patch: Parameters<typeof imageChannelConfigStore.updatePersistentIfUnchanged>[2] = {
      ...(input.baseUrl !== undefined ? { baseUrl: merged.baseUrl } : {}),
      ...(input.apiKey !== undefined ? { apiKey: merged.apiKey } : {}),
      ...(input.model !== undefined ? { manualModel: merged.manualModel ?? "" } : {}),
      ...(input.protocol !== undefined ? { protocol: merged.protocol ?? null } : {}),
      ...(input.priority !== undefined ? { priority: merged.priority } : {}),
      ...(input.enabled !== undefined ? { enabled: merged.enabled } : {}),
      ...(hasEndpointChange ? { lastVerifiedAt: null } : {})
    };
    try {
      if (shouldVerify) {
        await verifyPersistentImageChannel(merged);
        patch.lastVerifiedAt = Date.now();
      }
      const updated = await imageChannelConfigStore.updatePersistentIfUnchanged(
        channelName,
        {
          baseUrl: current.baseUrl,
          apiKey: current.apiKey,
          manualModel: current.manualModel,
          protocol: current.protocol,
          priority: current.priority,
          enabled: current.enabled
        },
        patch
      );
      if (!updated) throw new AppError("CONFLICT", "线路配置已变化，请刷新后重试。", 409);
    } catch (error) {
      return persistentChannelStoreError(error);
    }
    await refreshManagedImageChannels();
    await store.update((data) => {
      audit(
        data,
        admin.id,
        "image-channel.update",
        "IMAGE_CHANNEL",
        channelName,
        null,
        null,
        {
          baseUrl: merged.baseUrl,
          enabled: merged.enabled,
          priority: merged.priority,
          credentialReplaced: input.apiKey !== undefined
        },
        request
      );
    });
    return envelope(request, { channels: await persistentImageChannelSnapshot() });
  });

  app.post("/api/admin/generation/channels/:channelName/test", async (request, reply) => {
    const { user: admin } = await requireAdminSession(request);
    const { channelName } = persistentImageChannelParamSchema.parse(request.params);
    reply.header("Cache-Control", "no-store");
    const current = (await imageChannelConfigStore.read()).find(
      (channel) => channel.name === channelName && !channel.leaseId
    );
    if (!current) throw new AppError("NOT_FOUND", "线路不存在。", 404);
    try {
      const channel = await parsePersistentImageChannel({
        ...current,
        model: current.manualModel,
        enabled: true
      });
      const result = await verifyPersistentImageChannel(channel);
      const marked = await imageChannelConfigStore.updatePersistentIfUnchanged(
        channelName,
        {
          baseUrl: current.baseUrl,
          apiKey: current.apiKey,
          manualModel: current.manualModel,
          protocol: current.protocol,
          priority: current.priority,
          enabled: current.enabled
        },
        { lastVerifiedAt: Date.now() }
      );
      if (!marked) throw new AppError("CONFLICT", "线路配置已变化，验证结果未应用，请重新试连。", 409);
      await store.update((data) => {
        audit(
          data,
          admin.id,
          "image-channel.test",
          "IMAGE_CHANNEL",
          channelName,
          null,
          null,
          {
            baseUrl: current.baseUrl,
            verified: true,
            modelCount: result.modelIds.length
          },
          request
        );
      });
    } catch (error) {
      return persistentChannelStoreError(error);
    }
    return envelope(request, { channels: await persistentImageChannelSnapshot() });
  });

  app.delete("/api/admin/generation/channels/:channelName", async (request, reply) => {
    const { user: admin } = await requireAdminSession(request);
    const { channelName } = persistentImageChannelParamSchema.parse(request.params);
    reply.header("Cache-Control", "no-store");
    const deleted = await imageChannelConfigStore.deletePersistent(channelName);
    if (!deleted) throw new AppError("NOT_FOUND", "线路不存在。", 404);
    await refreshManagedImageChannels({ syncDiscovery: false });
    await store.update((data) => {
      audit(data, admin.id, "image-channel.delete", "IMAGE_CHANNEL", channelName, null, null, {}, request);
    });
    return envelope(request, { channels: await persistentImageChannelSnapshot() });
  });

  app.post("/api/admin/generation/channel", async (request, reply) => {
    const { user: admin } = await requireAdminSession(request);
    const input = customImageChannelInputSchema.parse(request.body);
    reply.header("Cache-Control", "no-store");
    if (request.headers["x-image-channel-lease"] !== input.leaseId) {
      throw new AppError("VALIDATION_ERROR", "页面会话已变化，请重新填写 API Key。", 400);
    }
    const owner = imageChannelLeaseOwner(admin.id, input.leaseId);
    const channelName = temporaryImageChannelName(owner);
    // 从请求开始计时，不能让很晚到达的 DNS/模型探测把已关闭的会话重新激活。
    const expiresAt = (request.startedAt ?? Date.now()) + IMAGE_CHANNEL_LEASE_TTL_MS;

    const environmentChannels = resolveAllImageChannels({ ...process.env });
    if (environmentChannels.some((channel) => channel.name === channelName)) {
      throw new AppError("VALIDATION_ERROR", "线路名与环境配置冲突，请调整环境中的线路名称。", 400);
    }
    let channel: ReturnType<typeof parseImageChannels>[number];
    try {
      [channel] = parseImageChannels(
        JSON.stringify([
          {
            name: channelName,
            baseUrl: input.baseUrl,
            apiKey: input.apiKey,
            ...(input.model ? { manualModel: input.model } : {}),
            priority: 50,
            enabled: true,
            protocol: input.protocol
          }
        ])
      );
    } catch {
      throw new AppError(
        "VALIDATION_ERROR",
        "Base URL 格式无效，请填写不含账号、密码、查询参数或片段的 HTTPS API 地址。",
        400
      );
    }
    try {
      await assertSafeImageChannelBaseUrl(channel.baseUrl);
    } catch {
      throw new AppError(
        "VALIDATION_ERROR",
        "Base URL 必须指向可公开访问的 HTTPS API；仅本地开发可使用 localhost。",
        400
      );
    }

    try {
      const saved = await imageChannelConfigStore.saveTemporary(channel, owner, expiresAt);
      if (!saved) throw new AppError("VALIDATION_ERROR", "临时会话已关闭，请重新填写 API Key。", 409);
    } catch (error) {
      const message = error instanceof Error ? error.message : "配置保存失败。";
      if (/IMAGE_CHANNEL_CONFIG_KEY/.test(message)) {
        throw new AppError("VALIDATION_ERROR", "生产服务尚未配置共享凭据加密密钥，暂时无法启用。", 503);
      }
      throw error;
    }

    let discoveredModels = 0;
    try {
      await refreshManagedImageChannels();
      const active = (await imageChannelConfigStore.read()).some((saved) => saved.leaseId === owner);
      if (!active) throw new AppError("VALIDATION_ERROR", "临时会话已关闭，请重新填写 API Key。", 409);
      const channelStatus = imageModelDiscovery.status().channels.find((entry) => entry.name === channelName);
      const catalog = imageModelDiscovery.catalog(channelName);
      discoveredModels = catalog.models.length;
      if (channelStatus?.error && !catalog.manualModel) {
        // 模型发现只提供脱敏后的固定错误，保留鉴权/路径等原因供页面提示。
        throw new AppError("VALIDATION_ERROR", channelStatus.error, 400);
      }
      if (!discoveredModels) {
        throw new AppError(
          "VALIDATION_ERROR",
          "无法发现生图模型，临时 Key 已清除。请检查 Base URL、API Key，以及 /models 返回的模型能力信息。",
          400
        );
      }
    } catch (error) {
      await imageChannelConfigStore.closeTemporary(owner);
      await refreshManagedImageChannels();
      throw error;
    }

    await store.update((data) => {
      audit(
        data,
        admin.id,
        "image-channel.configure",
        "IMAGE_CHANNEL",
        channelName,
        null,
        null,
        {
          baseUrl: channel.baseUrl,
          enabled: true,
          temporary: true,
          discoveredModels,
          modelDirectoryVerified: !imageModelDiscovery.catalog(channelName).manualModel
        },
        request
      );
    });
    return envelope(request, await imageModelAdminSnapshot(request, admin.id));
  });

  app.post("/api/admin/generation/channel/heartbeat", async (request, reply) => {
    const { user } = await requireAdminSession(request);
    const { leaseId } = imageChannelLeaseSchema.parse(request.body);
    const active = await imageChannelConfigStore.renewTemporary(
      imageChannelLeaseOwner(user.id, leaseId),
      Date.now() + IMAGE_CHANNEL_LEASE_TTL_MS
    );
    reply.header("Cache-Control", "no-store");
    return envelope(request, { active });
  });

  app.post("/api/admin/generation/channel/close", async (request, reply) => {
    const { user } = await requireSession(request);
    const { leaseId } = imageChannelLeaseSchema.parse(request.body);
    await imageChannelConfigStore.closeTemporary(imageChannelLeaseOwner(user.id, leaseId));
    await refreshManagedImageChannels({ syncDiscovery: false });
    reply.header("Cache-Control", "no-store");
    return envelope(request, { closed: true });
  });

  app.post("/api/admin/generation/models/refresh", async (request) => {
    const { user: admin } = await requireAdminSession(request);
    await refreshManagedImageChannels();
    const discovery = await imageModelDiscovery.refresh();
    const catalog = await imageModelAdminSnapshot(request, admin.id);
    await store.update((data) => {
      audit(
        data,
        admin.id,
        "image-models.refresh",
        "IMAGE_MODEL_CATALOG",
        "primary",
        null,
        null,
        { count: catalog.models.length + catalog.customModels.length, updatedAt: discovery.updatedAt },
        request
      );
    });
    return envelope(request, {
      ...catalog,
      discovery: withRequestImageChannels(request, admin.id, () => imageModelDiscovery.status())
    });
  });

  app.get("/api/admin/dashboard", async (request) => {
    await requireAdminSession(request);
    return store.update((data) => {
      runOrderMaintenance(data);
      const paidRevenueCents = data.orders
        .filter((order) => order.status === "PAID")
        .reduce((sum, order) => sum + order.amountCents, 0);
      // AI 成本仅统计已成功产出的任务，避免把失败退款任务的名义成本算进毛利
      const aiCostCents = data.generationTasks
        .filter((task) => task.status === "SUCCEEDED")
        .reduce((sum, task) => sum + (task.providerCostCents ?? 0), 0);
      return envelope(request, {
        metrics: {
          users: data.users.length,
          tasks: data.generationTasks.length,
          images: data.generatedImages.length,
          paidOrders: data.orders.filter((order) => order.status === "PAID").length,
          paidRevenueCents,
          aiCostCents,
          grossProfitCents: paidRevenueCents - aiCostCents,
          blockedSafetyEvents: data.safetyEvents.filter((event) => event.status === "BLOCKED").length,
          reviewRequiredSafetyEvents: data.safetyEvents.filter((event) => event.status === "REVIEW_REQUIRED").length
        }
      });
    });
  });

  app.get("/api/admin/metrics", async (request) => {
    await requireAdminSession(request);
    const http = await httpMetricsSnapshot();
    return store.update((data) => {
      const maintenance = runOrderMaintenance(data);
      const domain = domainMetricsSnapshot(data);
      const alerts = operationalAlertsSnapshot(data, http);
      recordLocalAlertNotifications(data, alerts);
      return envelope(request, {
        service: {
          uptimeSeconds: Math.floor((Date.now() - serviceStartedAt) / 1000),
          startedAt: new Date(serviceStartedAt).toISOString(),
          features: featureFlags()
        },
        http,
        domain,
        maintenance,
        alerts,
        recentIncidents: data.operationalIncidents.sort(descUpdated).slice(0, 12).map(safeAdminGenerationIncident),
        alertNotifications: data.alertNotifications.sort(descCreated).slice(0, 12)
      });
    });
  });

  app.post("/api/admin/maintenance/reconcile", async (request) => {
    const { user: admin } = await requireAdminSession(request);
    const input = adminReasonSchema.parse(request.body ?? {});
    return store.update((data) => {
      const maintenance = runOrderMaintenance(data);
      audit(
        data,
        admin.id,
        "maintenance.reconcile",
        "SYSTEM",
        "platform",
        input.reason,
        null,
        { ...maintenance },
        request
      );
      return envelope(request, { maintenance });
    });
  });

  app.post("/api/admin/maintenance/reconcile-generation", async (request) => {
    const { user: admin } = await requireAdminSession(request);
    const input = adminReasonSchema.parse(request.body ?? {});
    return store.update((data) => {
      const maintenance = runGenerationMaintenance(data, generationMaintenanceOptions());
      audit(
        data,
        admin.id,
        "maintenance.generation.reconcile",
        "SYSTEM",
        "generation",
        input.reason,
        null,
        { ...maintenance },
        request
      );
      return envelope(request, { maintenance });
    });
  });

  app.get("/api/admin/users", async (request) => {
    const { data } = await requireAdmin(request);
    const query = adminUserQuerySchema.parse(request.query);
    const { sortBy, direction, offset, limit } = query;
    const search = query.search?.toLowerCase();
    const balances = new Map(data.creditAccounts.map((account) => [account.userId, account.balance]));
    const matches = data.users.filter((user) => {
      if (query.status && user.status !== query.status) return false;
      if (query.role && user.role !== query.role) return false;
      if (query.emailVerified && Boolean(user.emailVerifiedAt) !== (query.emailVerified === "true")) return false;
      return !search || [user.email, user.nickname, user.id].some((value) => value.toLowerCase().includes(search));
    });
    matches.sort((a, b) => {
      const left = sortBy === "balance" ? (balances.get(a.id) ?? 0) : a[sortBy];
      const right = sortBy === "balance" ? (balances.get(b.id) ?? 0) : b[sortBy];
      // 从未登录的账号排在最后，同值时用 ID 保证跨页顺序稳定。
      if (left === right) return a.id.localeCompare(b.id);
      if (left === null) return 1;
      if (right === null) return -1;
      return (left < right ? -1 : 1) * (direction === "asc" ? 1 : -1);
    });
    const users = matches.slice(offset, offset + limit).map((user) => ({
      ...withoutPassword(user),
      balance: balances.get(user.id) ?? 0
    }));
    return envelope(request, { users, total: matches.length });
  });

  app.get("/api/admin/users/:userId", async (request) => {
    await requireAdminSession(request);
    const { userId } = userParamSchema.parse(request.params);
    const data = await store.read();
    const user = mustFindUser(data, userId);
    const account = data.creditAccounts.find((a) => a.userId === userId);
    const orders = data.orders
      .filter((o) => o.userId === userId)
      .sort(descCreated)
      .slice(0, 10);
    const tasks = data.generationTasks
      .filter((t) => t.userId === userId)
      .sort(descCreated)
      .slice(0, 10);
    const images = data.generatedImages.filter((img) => img.userId === userId).length;

    return envelope(request, {
      user: withoutPassword(user),
      account,
      stats: {
        totalOrders: data.orders.filter((o) => o.userId === userId).length,
        paidOrders: data.orders.filter((o) => o.userId === userId && o.status === "PAID").length,
        totalTasks: data.generationTasks.filter((t) => t.userId === userId).length,
        succeededTasks: data.generationTasks.filter((t) => t.userId === userId && t.status === "SUCCEEDED").length,
        totalImages: images
      },
      recentOrders: orders,
      recentTasks: tasks.map(safeAdminGenerationTask)
    });
  });

  app.patch("/api/admin/users/:userId/status", async (request) => {
    const { user: admin } = await requireAdminSession(request);
    const { userId } = userParamSchema.parse(request.params);
    const input = adminStatusSchema.parse(request.body);
    return store.update((data) => {
      const target = mustFindUser(data, userId);
      if (target.id === admin.id) {
        throw new AppError("VALIDATION_ERROR", "Admin cannot change own status here", 400);
      }
      if (target.role === "ADMIN" && input.status !== "ACTIVE") {
        const otherActiveAdmins = data.users.filter(
          (user) => user.id !== target.id && user.role === "ADMIN" && user.status === "ACTIVE"
        );
        if (otherActiveAdmins.length === 0) {
          throw new AppError("VALIDATION_ERROR", "Cannot remove the last active administrator", 400);
        }
      }
      const before = { status: target.status };
      target.status = input.status;
      target.updatedAt = new Date().toISOString();
      audit(
        data,
        admin.id,
        "user.status.update",
        "USER",
        target.id,
        input.reason,
        before,
        { status: target.status },
        request
      );
      return envelope(request, { user: withoutPassword(target) });
    });
  });

  app.patch("/api/admin/users/:userId/role", async (request) => {
    const { user: admin } = await requireAdminSession(request);
    const { userId } = userParamSchema.parse(request.params);
    const input = adminRoleSchema.parse(request.body);
    return store.update((data) => {
      const target = mustFindUser(data, userId);
      if (target.id === admin.id && input.role !== "ADMIN") {
        throw new AppError("VALIDATION_ERROR", "Admin cannot remove their own role", 400);
      }
      if (target.role === input.role) {
        return envelope(request, { user: withoutPassword(target) });
      }
      if (input.role === "ADMIN" && target.status !== "ACTIVE") {
        throw new AppError("VALIDATION_ERROR", "Only active users can be promoted to administrator", 400);
      }
      if (target.role === "ADMIN" && input.role === "USER" && target.status === "ACTIVE") {
        const otherActiveAdmins = data.users.filter(
          (user) => user.id !== target.id && user.role === "ADMIN" && user.status === "ACTIVE"
        );
        if (otherActiveAdmins.length === 0) {
          throw new AppError("VALIDATION_ERROR", "Cannot demote the last active administrator", 400);
        }
      }
      const before = { role: target.role };
      target.role = input.role;
      target.updatedAt = new Date().toISOString();
      audit(
        data,
        admin.id,
        "user.role.update",
        "USER",
        target.id,
        input.reason,
        before,
        { role: target.role },
        request
      );
      return envelope(request, { user: withoutPassword(target) });
    });
  });

  app.post("/api/admin/users/:userId/credits/adjust", async (request) => {
    const { user: admin } = await requireAdminSession(request);
    const { userId } = userParamSchema.parse(request.params);
    const input = adjustCreditSchema.parse(request.body);
    // 大额人工调整必须显式二次确认，防止误触多敲一个零就发出去
    const largeAdjustThreshold = envNumber("ADMIN_CREDIT_ADJUST_THRESHOLD", 1000);
    if (Math.abs(input.amount) >= largeAdjustThreshold && !input.confirm) {
      throw new AppError("VALIDATION_ERROR", "大额积分调整需要二次确认", 400, {
        requiresConfirmation: true,
        threshold: largeAdjustThreshold,
        amount: input.amount
      });
    }
    return store.update((data) => {
      mustFindUser(data, userId);
      const account = mustFindCreditAccount(data, userId);
      const before = { balance: account.balance };
      // 幂等键随请求传入，重复提交只执行一次，也不重复写审计
      const applied = adjustCredits(
        data,
        userId,
        input.amount,
        admin.id,
        `admin-adjust:${input.clientRequestId}`,
        input.reason
      );
      if (applied) {
        audit(
          data,
          admin.id,
          "user.credits.adjust",
          "USER",
          userId,
          input.reason,
          before,
          { balance: account.balance },
          request
        );
      }
      return envelope(request, { account });
    });
  });

  app.get("/api/admin/generation/tasks", async (request) => {
    const { data } = await requireAdmin(request);
    const query = adminTaskQuerySchema.parse(request.query);
    const tasks = data.generationTasks
      .filter((task) => !query.status || task.status === query.status)
      .filter((task) => !query.userId || task.userId === query.userId)
      .filter((task) => matchesCreatedRange(task.createdAt, query))
      .sort(descCreated)
      .slice(0, query.limit);
    return envelope(request, { tasks: tasks.map(safeAdminGenerationTask) });
  });

  app.get("/api/admin/generation/tasks/:taskId", async (request) => {
    await requireAdminSession(request);
    const { taskId } = idParamSchema.parse(request.params);
    const data = await store.read();
    const task = mustFindTask(data, taskId);
    const user = mustFindUser(data, task.userId);
    const images = data.generatedImages
      .filter((image) => image.taskId === task.id)
      .sort(descCreated)
      .map(withSignedImageThumbnail);
    return envelope(request, { task: safeAdminGenerationTask(task), user: withoutPassword(user), images });
  });

  app.get("/api/admin/images", async (request) => {
    const { data } = await requireAdmin(request);
    const query = adminImageQuerySchema.parse(request.query);
    const images = data.generatedImages
      .filter((image) => !query.visibility || image.visibility === query.visibility)
      .filter((image) => !query.userId || image.userId === query.userId)
      .filter((image) => matchesCreatedRange(image.createdAt, query))
      .sort(descCreated)
      .slice(0, query.limit)
      .map(withSignedImageThumbnail);
    return envelope(request, { images });
  });

  app.get("/api/admin/images/:imageId", async (request) => {
    await requireAdminSession(request);
    const { imageId } = imageParamSchema.parse(request.params);
    const data = await store.read();
    const image = mustFindImage(data, imageId);
    const user = mustFindUser(data, image.userId);
    const task = mustFindTask(data, image.taskId);
    return envelope(request, {
      image: withSignedImageThumbnail(image),
      user: withoutPassword(user),
      task: safeAdminGenerationTask(task)
    });
  });

  app.patch("/api/admin/images/:imageId/visibility", async (request) => {
    const { user: admin } = await requireAdminSession(request);
    const { imageId } = imageParamSchema.parse(request.params);
    const input = adminVisibilitySchema.parse(request.body);
    return store.update((data) => {
      const image = data.generatedImages.find((item) => item.id === imageId);
      if (!image) {
        throw new AppError("NOT_FOUND", "Image was not found", 404);
      }
      const before = { visibility: image.visibility };
      image.visibility = input.visibility;
      audit(
        data,
        admin.id,
        "image.visibility.update",
        "IMAGE",
        image.id,
        input.reason,
        before,
        { visibility: image.visibility },
        request
      );
      return envelope(request, { image: withSignedImageThumbnail(image) });
    });
  });

  app.get("/api/admin/orders", async (request) => {
    const { data } = await requireAdmin(request);
    const query = adminOrderQuerySchema.parse(request.query);
    const orders = data.orders
      .filter((order) => !query.status || order.status === query.status)
      .filter((order) => !query.userId || order.userId === query.userId)
      .filter((order) => !query.orderNo || order.orderNo.toLowerCase().includes(query.orderNo.toLowerCase()))
      .filter((order) => matchesCreatedRange(order.createdAt, query))
      .sort(descCreated)
      .slice(0, query.limit);
    return envelope(request, { orders });
  });

  app.get("/api/admin/orders/:orderId", async (request) => {
    await requireAdminSession(request);
    const { orderId } = orderParamSchema.parse(request.params);
    const data = await store.read();
    const order = mustFindOrder(data, orderId);
    const user = mustFindUser(data, order.userId);
    const plan = data.plans.find((item) => item.id === order.planId);
    if (!plan) {
      throw new AppError("NOT_FOUND", "Plan was not found", 404);
    }
    const paymentEvents = data.paymentEvents.filter((event) => event.orderId === order.id).sort(descCreated);
    return envelope(request, { order, user: withoutPassword(user), plan, paymentEvents });
  });

  // 管理员发起退款：先在事务外调支付方真退款，成功后才落 REFUNDED + 回收积分。
  // 大额（>= 阈值）退款需 confirm 二次确认，避免误点把整笔退出去。
  app.post("/api/admin/orders/:orderId/refund", async (request) => {
    const { user: admin } = await requireAdminSession(request);
    const { orderId } = orderParamSchema.parse(request.params);
    const input = refundOrderSchema.parse(request.body);

    // 退款金额相对固定（全额退当初订单金额），但仍给大额退款加二次确认闸门。
    const snapshot = await store.read();
    const targetOrder = mustFindOrder(snapshot, orderId);
    const largeRefundThreshold = envNumber("ADMIN_REFUND_CONFIRM_THRESHOLD_CENTS", 50000);
    if (targetOrder.amountCents >= largeRefundThreshold && !input.confirm) {
      throw new AppError("VALIDATION_ERROR", "大额退款需要二次确认", 400, {
        requiresConfirmation: true,
        thresholdCents: largeRefundThreshold,
        amountCents: targetOrder.amountCents
      });
    }

    const result = await refundOrderWithProvider({
      orderId,
      adminUserId: admin.id,
      reason: input.reason,
      requestId: request.requestId ?? null,
      route: routeLabel(request)
    });
    if (!result.ok) {
      // 退款失败：REFUND_FAILED / PAYMENT_PROVIDER_MISMATCH 归 502（支付方问题），
      // 其余（NOT_FOUND / ORDER_NOT_REFUNDABLE / ORDER_ALREADY_REFUNDED）归 4xx。
      const status =
        result.code === "NOT_FOUND"
          ? 404
          : result.code === "REFUND_FAILED" || result.code === "PAYMENT_PROVIDER_MISMATCH"
            ? 502
            : 400;
      throw new AppError(result.code, result.message, status);
    }

    // 退款成功后写审计（在事务外，退款已落库；审计单独入库不影响退款结果）。
    await store.update((data) => {
      audit(
        data,
        admin.id,
        "order.refund",
        "ORDER",
        result.order.id,
        input.reason,
        { status: "PAID" },
        { status: result.order.status, refundId: result.refundId, refundedAmountCents: result.refundedAmountCents },
        request
      );
      return null;
    });

    return envelope(request, {
      order: result.order,
      balanceAfter: result.balanceAfter,
      refundId: result.refundId,
      refundedAmountCents: result.refundedAmountCents
    });
  });

  app.get("/api/admin/plans", async (request) => {
    const { data } = await requireAdmin(request);
    return envelope(request, { plans: data.plans.sort((a, b) => a.sortOrder - b.sortOrder) });
  });

  app.post("/api/admin/plans", async (request, reply) => {
    const { user: admin } = await requireAdminSession(request);
    const input = adminPlanSchema.parse(request.body);
    return store.update((data) => {
      const now = new Date().toISOString();
      const plan: Plan = { id: randomUUID(), ...stripAdminReason(input), createdAt: now, updatedAt: now };
      data.plans.push(plan);
      audit(
        data,
        admin.id,
        "plan.create",
        "PLAN",
        plan.id,
        input.reason,
        null,
        plan as unknown as Record<string, unknown>,
        request
      );
      reply.status(201);
      return envelope(request, { plan });
    });
  });

  app.patch("/api/admin/plans/:planId", async (request) => {
    const { user: admin } = await requireAdminSession(request);
    const { planId } = planParamSchema.parse(request.params);
    const input = adminPlanPatchSchema.parse(request.body);
    return store.update((data) => {
      const plan = data.plans.find((item) => item.id === planId);
      if (!plan) {
        throw new AppError("NOT_FOUND", "Plan was not found", 404);
      }
      const before = { ...plan };
      Object.assign(plan, stripAdminReason(input), { updatedAt: new Date().toISOString() });
      audit(
        data,
        admin.id,
        "plan.update",
        "PLAN",
        plan.id,
        input.reason,
        before,
        plan as unknown as Record<string, unknown>,
        request
      );
      return envelope(request, { plan });
    });
  });

  app.get("/api/admin/audit-logs", async (request) => {
    const { data } = await requireAdmin(request);
    const query = adminAuditQuerySchema.parse(request.query);
    const logs = data.adminAuditLogs
      .filter((log) => !query.adminUserId || log.adminUserId === query.adminUserId)
      .filter((log) => !query.action || log.action === query.action)
      .filter((log) => !query.targetType || log.targetType === query.targetType)
      .filter((log) => !query.targetId || log.targetId === query.targetId)
      .sort(descCreated)
      .slice(0, query.limit);
    return envelope(request, { logs });
  });

  app.get("/api/admin/safety-rules", async (request) => {
    const { data } = await requireAdmin(request);
    return envelope(request, { rules: data.safetyRules.sort(descCreated) });
  });

  app.post("/api/admin/safety-rules", async (request, reply) => {
    const { user: admin } = await requireAdminSession(request);
    const input = safetyRuleSchema.parse(request.body);
    return store.update((data) => {
      const now = new Date().toISOString();
      const rule: SafetyRule = {
        id: randomUUID(),
        ...input,
        createdAt: now,
        updatedAt: now
      };
      data.safetyRules.push(rule);
      audit(data, admin.id, "safety-rule.create", "SAFETY_RULE", rule.id, null, null, { ...rule }, request);
      reply.status(201);
      return envelope(request, { rule });
    });
  });

  app.patch("/api/admin/safety-rules/:ruleId", async (request) => {
    const { user: admin } = await requireAdminSession(request);
    const { ruleId } = safetyRuleParamSchema.parse(request.params);
    const input = safetyRulePatchSchema.parse(request.body);
    return store.update((data) => {
      const rule = data.safetyRules.find((item) => item.id === ruleId);
      if (!rule) {
        throw new AppError("NOT_FOUND", "Safety rule was not found", 404);
      }
      const before = { ...rule };
      Object.assign(rule, input, { updatedAt: new Date().toISOString() });
      audit(data, admin.id, "safety-rule.update", "SAFETY_RULE", rule.id, null, before, { ...rule }, request);
      return envelope(request, { rule });
    });
  });

  app.get("/api/admin/safety-events", async (request) => {
    const { data } = await requireAdmin(request);
    const query = safetyEventQuerySchema.parse(request.query);
    const events = data.safetyEvents
      .filter((event) => !query.status || event.status === query.status)
      .sort(descCreated)
      .slice(0, query.limit);
    return envelope(request, { events });
  });

  app.patch("/api/admin/safety-events/:eventId", async (request) => {
    const { user: admin } = await requireAdminSession(request);
    const { eventId } = safetyEventParamSchema.parse(request.params);
    const input = safetyEventReviewSchema.parse(request.body);
    return store.update((data) => {
      const event = data.safetyEvents.find((item) => item.id === eventId);
      if (!event) {
        throw new AppError("NOT_FOUND", "Safety event was not found", 404);
      }
      if (event.status !== "REVIEW_REQUIRED") {
        throw new AppError("VALIDATION_ERROR", "Only pending safety reviews can be handled", 400);
      }
      const before = { ...event };
      event.status = input.status;
      event.reasonMessage = `${event.reasonMessage}；人工复核：${input.reason}`;
      audit(
        data,
        admin.id,
        "safety-event.review",
        "SAFETY_EVENT",
        event.id,
        input.reason,
        before,
        { ...event },
        request
      );
      return envelope(request, { event });
    });
  });

  // ---- 用户申诉接口 ----

  app.post("/api/safety-appeals", async (request) => {
    const { user } = await requireSession(request);
    const input = safetyAppealCreateSchema.parse(request.body);
    return store.update((data) => {
      const event = data.safetyEvents.find((item) => item.id === input.safetyEventId && item.userId === user.id);
      if (!event) {
        throw new AppError("NOT_FOUND", "Safety event was not found", 404);
      }
      const existing = data.safetyAppeals.find(
        (appeal) => appeal.safetyEventId === input.safetyEventId && appeal.status === "PENDING"
      );
      if (existing) {
        throw new AppError("CONFLICT", "已有待处理的申诉，请等待结果后再提交", 409);
      }
      const now = new Date().toISOString();
      const appeal: SafetyAppeal = {
        id: randomUUID(),
        userId: user.id,
        safetyEventId: input.safetyEventId,
        reason: input.reason,
        status: "PENDING",
        adminNote: null,
        createdAt: now,
        resolvedAt: null
      };
      data.safetyAppeals.push(appeal);
      return envelope(request, { appeal });
    });
  });

  app.get("/api/safety-appeals", async (request) => {
    const { user } = await requireSession(request);
    const data = await store.read();
    const appeals = data.safetyAppeals.filter((appeal) => appeal.userId === user.id).sort(descCreated);
    return envelope(request, { appeals });
  });

  app.get("/api/admin/safety-appeals", async (request) => {
    const { data } = await requireAdmin(request);
    const query = safetyAppealAdminQuerySchema.parse(request.query);
    const appeals = data.safetyAppeals
      .filter((appeal) => !query.status || appeal.status === query.status)
      .sort(descCreated)
      .slice(0, query.limit);
    return envelope(request, { appeals });
  });

  app.patch("/api/admin/safety-appeals/:appealId", async (request) => {
    const { user: admin } = await requireAdminSession(request);
    const { appealId } = safetyAppealParamSchema.parse(request.params);
    const input = safetyAppealReviewSchema.parse(request.body);
    return store.update((data) => {
      const appeal = data.safetyAppeals.find((item) => item.id === appealId);
      if (!appeal) {
        throw new AppError("NOT_FOUND", "Appeal was not found", 404);
      }
      if (appeal.status !== "PENDING") {
        throw new AppError("VALIDATION_ERROR", "Only pending appeals can be reviewed", 400);
      }
      const before = { ...appeal };
      const now = new Date().toISOString();
      appeal.status = input.status;
      appeal.adminNote = input.adminNote ?? null;
      appeal.resolvedAt = now;
      audit(
        data,
        admin.id,
        "safety-appeal.review",
        "SAFETY_APPEAL",
        appeal.id,
        input.adminNote ?? null,
        before,
        { ...appeal },
        request
      );
      return envelope(request, { appeal });
    });
  });
}
