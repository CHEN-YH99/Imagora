import {
  getInternalGenerationIntegration,
  signInternalPayload,
  type ImageProject,
  type StoreData
} from "@imagora/shared";
import { readStoredImage } from "@imagora/storage";
import { z } from "zod";
import type { ApiRouteApp, ApiRouteContext } from "./types.js";

const exportDeepPromptSchema = z
  .object({
    mode: z.enum(["draft", "own", "submission"]),
    title: z.string().trim().min(1).max(200),
    promptId: z.string().trim().uuid().optional(),
    sourcePromptId: z.string().trim().uuid().optional()
  })
  .refine((value) => (value.mode === "draft" ? !value.promptId : Boolean(value.promptId)));
const EXPORTABLE_DEEPPROMPT_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const MAX_DEEPPROMPT_EXPORT_BYTES = 10 * 1024 * 1024;

export function registerImageRoutes(app: ApiRouteApp, context: ApiRouteContext): void {
  const {
    assertFeatureEnabled,
    envelope,
    envNumber,
    extensionForMimeType,
    imageProjectAssignmentSchema,
    imageQuerySchema,
    imageParamSchema,
    AppError,
    mustFindOwnImage,
    requireSession,
    resolveInlineDataUrl,
    storage,
    store,
    taskWithRefund,
    withFavorite
  } = context;

  async function callDeepPrompt<T>(path: string, payload: unknown): Promise<T> {
    const secret = process.env.IMAGORA_INTERNAL_HMAC_SECRET?.trim();
    if (!secret) throw new AppError("DEEPPROMPT_UNAVAILABLE", "DeepPrompt bridge is not configured", 503);
    const base = (process.env.DEEPPROMPT_INTERNAL_API_URL?.trim() || "http://127.0.0.1:3010").replace(/\/+$/, "");
    const timestamp = String(Date.now());
    let response: Response;
    try {
      response = await fetch(base + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-imagora-timestamp": timestamp,
          "x-imagora-signature": signInternalPayload(payload, timestamp, secret)
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20_000)
      });
    } catch {
      throw new AppError("DEEPPROMPT_UNAVAILABLE", "DeepPrompt is unavailable", 502);
    }
    const body = (await response.json().catch(() => null)) as { data?: T; error?: { code?: string } } | null;
    if (!response.ok) {
      if (body?.error?.code === "ACCOUNT_NOT_LINKED")
        throw new AppError("DEEPPROMPT_ACCOUNT_NOT_LINKED", "Link DeepPrompt account first", 409);
      if (response.status === 403) throw new AppError("DEEPPROMPT_FORBIDDEN", "DeepPrompt archive is forbidden", 403);
      if (response.status === 404) throw new AppError("NOT_FOUND", "DeepPrompt prompt was not found", 404);
      throw new AppError("DEEPPROMPT_UNAVAILABLE", "DeepPrompt archive failed", 502);
    }
    if (!body?.data) throw new AppError("DEEPPROMPT_UNAVAILABLE", "Invalid DeepPrompt response", 502);
    return body.data;
  }

  app.get("/api/deepprompt/archive-targets", async (request) => {
    const { user } = await requireSession(request);
    const { sourcePromptId } = z.object({ sourcePromptId: z.string().uuid().optional() }).parse(request.query);
    const web = (process.env.DEEPPROMPT_WEB_URL?.trim() || "http://localhost:3000").replace(/\/+$/, "");
    try {
      const result = await callDeepPrompt("/v1/internal/imagora/archive-targets", {
        imagoraUserId: user.id,
        ...(sourcePromptId ? { sourcePromptId } : {})
      });
      return envelope(request, { ...(result as object), linked: true, loginUrl: web + "/login" });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "DEEPPROMPT_ACCOUNT_NOT_LINKED") {
        return envelope(request, { linked: false, prompts: [], source: null, loginUrl: web + "/login" });
      }
      throw error;
    }
  });

  app.get("/api/images", async (request) => {
    const { user } = await requireSession(request);
    const query = imageQuerySchema.parse(request.query);
    const data = await store.readImages({ ...query, userId: user.id });
    if (query.projectId) {
      mustFindOwnActiveProject(data, user.id, query.projectId, AppError);
    }
    const total = data.total;
    const images = data.generatedImages.map((image) => withFavorite(data, user.id, image));
    return envelope(request, {
      images,
      pageInfo: {
        offset: query.offset,
        limit: query.limit,
        total,
        hasMore: query.offset + images.length < total
      }
    });
  });

  app.get("/api/images/:imageId", async (request) => {
    const { user } = await requireSession(request);
    const { imageId } = imageParamSchema.parse(request.params);
    const data = await store.readImages({ userId: user.id, imageId, offset: 0, limit: 1 });
    const image = mustFindOwnImage(data, user.id, imageId);
    const task = data.generationTasks.find((item) => item.id === image.taskId && item.userId === user.id);
    return envelope(request, {
      image: withFavorite(data, user.id, image),
      ...(task ? { task: taskWithRefund(data, task) } : {})
    });
  });

  app.post("/api/images/:imageId/preview-url", async (request) => {
    const { user } = await requireSession(request);
    const { imageId } = imageParamSchema.parse(request.params);
    const data = await store.readImages({ userId: user.id, imageId, offset: 0, limit: 1 });
    const image = mustFindOwnImage(data, user.id, imageId);
    const expiresInSeconds = Math.max(
      60,
      Math.min(envNumber("PREVIEW_URL_TTL_MINUTES", envNumber("DOWNLOAD_URL_TTL_MINUTES", 15)) * 60, 60 * 60 * 24 * 7)
    );
    const expiresAt = new Date(Date.now() + expiresInSeconds * 1000).toISOString();
    const inlineOriginalUrl = resolveInlineDataUrl(image.publicUrl);

    return envelope(request, {
      url: inlineOriginalUrl ?? (await storage.getSignedUrl(image.storageKey, expiresInSeconds)),
      expiresAt
    });
  });

  app.post("/api/images/:imageId/favorite", async (request) => {
    const { user } = await requireSession(request);
    const { imageId } = imageParamSchema.parse(request.params);
    return store.update(async (data) => {
      mustFindOwnImage(data, user.id, imageId);
      if (!data.imageFavorites.some((favorite) => favorite.userId === user.id && favorite.imageId === imageId)) {
        data.imageFavorites.push({ userId: user.id, imageId, createdAt: new Date().toISOString() });
      }
      return envelope(request, { imageId, favorite: true });
    });
  });

  app.post("/api/images/:imageId/project", async (request) => {
    const { user } = await requireSession(request);
    const { imageId } = imageParamSchema.parse(request.params);
    const input = imageProjectAssignmentSchema.parse(request.body);
    const image = await store.update((data) => {
      const target = mustFindOwnImage(data, user.id, imageId);
      const previousProjectId = target.projectId;
      if (input.projectId) {
        const project = mustFindOwnActiveProject(data, user.id, input.projectId, AppError);
        target.projectId = project.id;
        project.coverImageId ??= target.id;
        project.updatedAt = new Date().toISOString();
      } else {
        target.projectId = null;
      }
      if (previousProjectId && previousProjectId !== target.projectId) {
        const previousProject = data.imageProjects.find((project) => project.id === previousProjectId);
        if (previousProject?.coverImageId === target.id) {
          previousProject.coverImageId =
            data.generatedImages.find(
              (candidate) =>
                candidate.userId === user.id &&
                candidate.projectId === previousProject.id &&
                candidate.id !== target.id &&
                !candidate.deletedAt
            )?.id ?? null;
          previousProject.updatedAt = new Date().toISOString();
        }
      }
      return withFavorite(data, user.id, target);
    });
    return envelope(request, { image });
  });

  app.delete("/api/images/:imageId/favorite", async (request) => {
    const { user } = await requireSession(request);
    const { imageId } = imageParamSchema.parse(request.params);
    return store.update((data) => {
      mustFindOwnImage(data, user.id, imageId);
      data.imageFavorites = data.imageFavorites.filter(
        (favorite) => !(favorite.userId === user.id && favorite.imageId === imageId)
      );
      return envelope(request, { imageId, favorite: false });
    });
  });

  app.post("/api/images/:imageId/download-url", async (request) => {
    assertFeatureEnabled("downloads");
    const { user } = await requireSession(request);
    const { imageId } = imageParamSchema.parse(request.params);
    const data = await store.readImages({ userId: user.id, imageId, offset: 0, limit: 1 });
    const image = mustFindOwnImage(data, user.id, imageId);
    const expiresInSeconds = Math.max(60, Math.min(envNumber("DOWNLOAD_URL_TTL_MINUTES", 15) * 60, 60 * 60 * 24 * 7));
    const expiresAt = new Date(Date.now() + expiresInSeconds * 1000).toISOString();
    return envelope(request, {
      url: await storage.getSignedUrl(image.storageKey, expiresInSeconds),
      fileName: `imagora-${image.id}.${extensionForMimeType(image.mimeType)}`,
      expiresAt
    });
  });

  app.post("/api/images/:imageId/export-deepprompt", async (request) => {
    const { user } = await requireSession(request);
    const { imageId } = imageParamSchema.parse(request.params);
    const input = exportDeepPromptSchema.parse(request.body);
    const data = await store.readImages({ userId: user.id, imageId, offset: 0, limit: 1 });
    const image = mustFindOwnImage(data, user.id, imageId);
    const task = data.generationTasks.find((item) => item.id === image.taskId && item.userId === user.id);
    if (!task) throw new AppError("NOT_FOUND", "Generation task was not found", 404);
    if (!EXPORTABLE_DEEPPROMPT_MIMES.has(image.mimeType)) {
      throw new AppError("VALIDATION_ERROR", "仅支持导出 PNG/JPEG/WebP 真实图片，占位图不支持同步到 DeepPrompt。", 400);
    }
    let bytes: Buffer;
    try {
      bytes = await readStoredImage(storage, image, MAX_DEEPPROMPT_EXPORT_BYTES);
    } catch {
      throw new AppError("DEEPPROMPT_IMAGE_UNAVAILABLE", "Cannot read generated image", 500);
    }
    const integration = getInternalGenerationIntegration(task);
    const result = await callDeepPrompt<{ archiveId: string; promptId: string; status: string; deduplicated: boolean }>(
      "/v1/internal/imagora/ingest-image",
      {
        imagoraUserId: user.id,
        mode: input.mode,
        title: input.title,
        ...(input.promptId ? { promptId: input.promptId } : {}),
        imageId: image.id,
        mimeType: image.mimeType,
        contentBase64: bytes.toString("base64"),
        metadata: {
          taskId: task.id,
          userPrompt: task.userPrompt || task.prompt,
          prompt: task.prompt,
          negativePrompt: task.negativePrompt,
          model: task.modelName,
          provider: task.modelProvider,
          aspectRatio: task.aspectRatio,
          quality: task.quality,
          style: task.style,
          referenceImageId: task.referenceImageId,
          sourcePromptId: integration?.promptId ?? input.sourcePromptId ?? null,
          createdAt: task.createdAt
        }
      }
    );
    const web = (process.env.DEEPPROMPT_WEB_URL?.trim() || "http://localhost:3000").replace(/\/+$/, "");
    return envelope(request, {
      ...result,
      promptPageUrl: web + "/prompts/" + encodeURIComponent(result.promptId),
      archivePageUrl: web + "/me/archives?archive=" + encodeURIComponent(result.archiveId)
    });
  });

  app.delete("/api/images/:imageId", async (request) => {
    const { user } = await requireSession(request);
    const { imageId } = imageParamSchema.parse(request.params);
    const data = await store.readImages({ userId: user.id, imageId, offset: 0, limit: 1 });
    const image = mustFindOwnImage(data, user.id, imageId);
    await storage.deleteObject(image.storageKey);
    if (image.thumbnailKey && image.thumbnailKey !== image.storageKey) {
      await storage.deleteObject(image.thumbnailKey);
    }
    return store.update((data) => {
      const image = mustFindOwnImage(data, user.id, imageId);
      image.deletedAt = new Date().toISOString();
      for (const project of data.imageProjects) {
        if (project.userId === user.id && project.coverImageId === image.id) {
          project.coverImageId =
            data.generatedImages.find(
              (candidate) =>
                candidate.userId === user.id &&
                candidate.projectId === project.id &&
                candidate.id !== image.id &&
                !candidate.deletedAt
            )?.id ?? null;
          project.updatedAt = image.deletedAt;
        }
      }
      return envelope(request, { imageId, deleted: true });
    });
  });
}

function mustFindOwnActiveProject(
  data: Pick<StoreData, "imageProjects">,
  userId: string,
  projectId: string,
  AppError: ApiRouteContext["AppError"]
): ImageProject {
  const project = data.imageProjects.find(
    (item) => item.id === projectId && item.userId === userId && !item.archivedAt
  );
  if (!project) {
    throw new AppError("NOT_FOUND", "Image project was not found", 404);
  }
  return project;
}
