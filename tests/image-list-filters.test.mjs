import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { AppError, generationMetadataFromTask } from "../packages/shared/dist/index.js";
import { JsonStore, PrismaStore } from "../packages/database/dist/index.js";
import { createEmptyStoreData } from "../packages/database/dist/prisma-store-persistence.js";
import { imageQuerySchema } from "../apps/api/dist/schemas.js";
import { registerImageRoutes } from "../apps/api/dist/routes/images.js";

const now = "2026-12-09T00:00:00.000Z";

test("收藏搜索在分页前组合项目、未分组与用户边界，支持旧图任务描述", async (t) => {
  const { app } = await fixture(t);
  const get = async (query) => {
    const response = await app.inject({ url: `/api/images?${query}` });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().data;
  };
  const first = await get("favorite=true&search=%20CaMeRa%20&sort=oldest&limit=1");
  const second = await get("favorite=true&search=camera&sort=oldest&limit=1&offset=1");
  assert.deepEqual(first.pageInfo, { offset: 0, limit: 1, total: 3, hasMore: true });
  assert.deepEqual([first.images[0].id, second.images[0].id], ["a", "b"]);
  assert.equal(first.images[0].favorite, true);
  const last = await get("favorite=true&search=camera&sort=oldest&limit=1&offset=2");
  assert.equal(last.images[0].id, "legacy");
  assert.equal(last.images[0].generationMetadata.prompt, "CAMERA legacy task");
  assert.equal(last.pageInfo.hasMore, false);
  assert.deepEqual(
    (await get("favorite=true&search=camera&limit=10")).images.map((item) => item.id),
    ["legacy", "b", "a"]
  );
  assert.deepEqual(
    (await get("favorite=true&search=camera&ungrouped=true")).images.map((item) => item.id),
    ["legacy", "b"]
  );
  assert.deepEqual(
    (await get("favorite=true&search=camera&projectId=project")).images.map((item) => item.id),
    ["a"]
  );
  assert.deepEqual(
    (await get("favorite=false&search=camera")).images.map((item) => item.id),
    ["unfavored"]
  );
  assert.equal((await get("favorite=true&search=%20%20")).pageInfo.total, 68);
  for (const word of ["100%", "shot_", "path\\"]) {
    const result = await get(`favorite=true&search=${encodeURIComponent(word)}`);
    assert.deepEqual(
      result.images.map((item) => item.id),
      ["a"],
      "搜索标点按字面含义匹配"
    );
  }
  assert.equal((await get("favorite=true&search=完全不存在的内容")).pageInfo.total, 0);
});

test("图片列表校验搜索长度、排序值与项目和未分组互斥", async (t) => {
  const { app } = await fixture(t);
  for (const query of [
    "projectId=project&ungrouped=true",
    "sort=favoriteTime",
    "ungrouped=yes",
    `search=${"图".repeat(201)}`
  ]) {
    const response = await app.inject({ url: `/api/images?${query}` });
    assert.equal(response.statusCode, 400, response.body);
  }
  assert.equal(imageQuerySchema.parse({ search: `  ${"图".repeat(200)}  ` }).search.length, 200);
  assert.equal(imageQuerySchema.parse({}).sort, "newest");
  assert.equal(imageQuerySchema.parse({ projectId: "project", ungrouped: "false" }).ungrouped, false);
});

test("Prisma 搜索和未分组条件下推同一分页与计数查询，排序包含稳定 ID", async () => {
  const calls = [];
  const tx = {
    generatedImage: {
      findMany: async (input) => {
        calls.push(["rows", input]);
        return [];
      },
      count: async (input) => {
        calls.push(["count", input]);
        return 8;
      }
    }
  };
  const store = new PrismaStore({ $transaction: async (run) => run(tx) });
  const result = await store.readImages({
    userId: "owner",
    favorite: true,
    ungrouped: true,
    search: "  CAMERA 100%_\\  ",
    sort: "oldest",
    offset: 2,
    limit: 3
  });
  assert.equal(result.total, 8);
  const [, query] = calls[0];
  assert.equal(query.where.userId, "owner");
  assert.equal(query.where.projectId, null);
  assert.equal(query.where.deletedAt, null);
  assert.deepEqual(query.where.visibility, { not: "HIDDEN" });
  assert.deepEqual(query.where.favorites, { some: { userId: "owner" } });
  assert.deepEqual(query.where.OR, [
    { generationMetadata: { path: ["prompt"], string_contains: "CAMERA 100\\%\\_\\\\", mode: "insensitive" } },
    { task: { userId: "owner", prompt: { contains: "CAMERA 100\\%\\_\\\\", mode: "insensitive" } } }
  ]);
  assert.deepEqual(calls[1][1].where, query.where);
  assert.deepEqual(query.orderBy, [{ createdAt: "asc" }, { id: "asc" }]);
  assert.equal(query.skip, 2);
  assert.equal(query.take, 3);
  calls.length = 0;
  await store.readImages({ userId: "owner", search: "  ", offset: 0, limit: 5 });
  assert.equal(calls[0][1].where.OR, undefined);
  assert.deepEqual(calls[0][1].orderBy, [{ createdAt: "desc" }, { id: "desc" }]);
});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "imagora-image-filters-"));
  const store = new JsonStore(join(directory, "store.json"));
  const data = createEmptyStoreData();
  const task = {
    id: "task",
    userId: "owner",
    prompt: "neutral task",
    negativePrompt: null,
    style: "none",
    aspectRatio: "1:1",
    quality: "standard",
    quantity: 1,
    modelProvider: "mock",
    modelName: "mock:default",
    width: 1024,
    height: 1024,
    creditCost: 1,
    createdAt: now,
    updatedAt: now,
    status: "SUCCEEDED"
  };
  data.generationTasks = [task, { ...task, id: "legacy-task", prompt: "CAMERA legacy task" }];
  const image = (id, overrides = {}) => ({
    id,
    taskId: task.id,
    userId: "owner",
    projectId: null,
    createdAt: now,
    deletedAt: null,
    visibility: "PRIVATE",
    width: 1024,
    height: 1024,
    generationMetadata: generationMetadataFromTask(task),
    ...overrides
  });
  const metadata = (prompt) => ({ ...generationMetadataFromTask(task), prompt });
  data.imageProjects = [
    { id: "project", userId: "owner", name: "Project", archivedAt: null, createdAt: now, updatedAt: now }
  ];
  data.generatedImages = [
    ...Array.from({ length: 65 }, (_, index) => image(`newer-${index}`, { createdAt: "2026-12-10T00:00:00.000Z" })),
    image("a", { projectId: "project", generationMetadata: metadata("Camera 100% shot_ path\\") }),
    image("b", { generationMetadata: metadata("camera portrait") }),
    image("legacy", { taskId: "legacy-task", generationMetadata: {}, createdAt: "2026-12-09T01:00:00.000Z" }),
    image("unfavored", { generationMetadata: metadata("camera unfavored") }),
    image("hidden", { visibility: "HIDDEN", generationMetadata: metadata("camera hidden") }),
    image("deleted", { deletedAt: now, generationMetadata: metadata("camera deleted") }),
    image("foreign", { userId: "other", generationMetadata: metadata("camera foreign") })
  ];
  data.imageFavorites = data.generatedImages
    .filter((item) => item.id !== "unfavored")
    .map((item) => ({ userId: "owner", imageId: item.id, createdAt: now }));
  data.imageFavorites.push({ userId: "other", imageId: "unfavored", createdAt: now });
  await store.write(data);
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) =>
    reply.code(error.name === "ZodError" ? 400 : (error.statusCode ?? 500)).send({ error: error.message })
  );
  registerImageRoutes(app, {
    store,
    imageQuerySchema,
    AppError,
    requireSession: async () => ({ user: { id: "owner" } }),
    envelope: (_request, value) => ({ data: value }),
    withFavorite: (snapshot, userId, item) => ({
      ...item,
      favorite: snapshot.imageFavorites.some((favorite) => favorite.userId === userId && favorite.imageId === item.id)
    })
  });
  t.after(() => app.close());
  return { app, store };
}
