import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

const root = process.cwd();

test("generation wait estimates use conditional model-line samples and fail closed below the sample floor", () => {
  const script = String.raw`
    import assert from "node:assert/strict";
    import { resolveGenerationWaitEstimate } from "./apps/api/src/generation-wait-estimate.ts";

    const now = Date.parse("2027-01-02T00:00:00.000Z");
    const task = { id: "pending", status: "PENDING", createdAt: new Date(now - 60_000).toISOString() };
    const samples = Array.from({ length: 20 }, (_, index) => 60_000 + (index + 1) * 60_000);
    const estimate = resolveGenerationWaitEstimate({ task, pendingAheadCount: 2, sampleWaitMs: samples }, now);
    assert.equal(estimate.queuePosition, 3);
    assert.equal(estimate.sampleCount, 20);
    assert.deepEqual(estimate.remainingWaitMinutes, { typical: 10, slower: 18 });

    const insufficient = resolveGenerationWaitEstimate({ task, pendingAheadCount: 0, sampleWaitMs: samples.slice(1) }, now);
    assert.equal(insufficient.queuePosition, 1);
    assert.equal(insufficient.remainingWaitMinutes, null);
    assert.equal(insufficient.sampleCount, 19);

    const completed = resolveGenerationWaitEstimate({ task: { ...task, status: "RUNNING" }, pendingAheadCount: 0, sampleWaitMs: samples }, now);
    assert.deepEqual(completed, { queuePosition: null, sampleCount: 0, remainingWaitMinutes: null });
  `;
  execFileSync("node", ["node_modules/tsx/dist/cli.mjs", "-e", script], { cwd: root, stdio: "pipe" });
});

test("JSON wait snapshots report global pending position and only same model-line history", async () => {
  const script = String.raw`
    import assert from "node:assert/strict";
    import fs from "node:fs/promises";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import { JsonStore } from "./packages/database/dist/index.js";
    import { createEmptyStoreData } from "./packages/database/dist/prisma-store-persistence.js";

    (async () => {
    const now = Date.now();
    const at = (offset) => new Date(now + offset).toISOString();
    const makeTask = (id, options = {}) => ({
      id,
      userId: "owner",
      clientRequestId: id,
      referenceImageId: null,
      prompt: "fixture",
      negativePrompt: null,
      style: "none",
      aspectRatio: "1:1",
      width: 1024,
      height: 1024,
      quantity: 1,
      quality: "standard",
      modelProvider: options.provider ?? "openai",
      modelName: options.model ?? "image-model",
      channel: options.channel ?? "line-a",
      status: options.status ?? "PENDING",
      creditCost: 1,
      providerCostCents: 0,
      failureCode: null,
      failureMessage: null,
      startedAt: options.startedAt ?? null,
      completedAt: null,
      createdAt: options.createdAt ?? at(-120_000),
      updatedAt: at(-120_000),
      progress: null
    });
    const data = createEmptyStoreData();
    data.generationTasks = [
      makeTask("ahead", { createdAt: at(-60_000) }),
      makeTask("current", { createdAt: at(0) }),
      makeTask("sample-match", { status: "RUNNING", createdAt: at(-180_000), startedAt: at(-120_000) }),
      makeTask("sample-other-line", { status: "RUNNING", channel: "line-b", createdAt: at(-240_000), startedAt: at(-120_000) }),
      makeTask("sample-other-model", { status: "RUNNING", model: "other-model", createdAt: at(-240_000), startedAt: at(-120_000) }),
      makeTask("sample-old", { status: "RUNNING", createdAt: at(-40 * 24 * 60 * 60_000), startedAt: at(-40 * 24 * 60 * 60_000 + 60_000) })
    ];
    const directory = await fs.mkdtemp(join(tmpdir(), "imagora-generation-wait-"));
    const store = new JsonStore(join(directory, "store.json"));
    await store.write(data);
    const snapshot = await store.readGenerationWaitSnapshot({
      taskId: "current",
      userId: "owner",
      since: at(-30 * 24 * 60 * 60_000),
      sampleLimit: 200
    });
    assert.equal(snapshot.task.id, "current");
    assert.equal(snapshot.pendingAheadCount, 1);
    assert.deepEqual(snapshot.sampleWaitMs, [60_000]);
    assert.equal((await store.readGenerationWaitSnapshot({
      taskId: "current",
      userId: "other-user",
      since: at(-30 * 24 * 60 * 60_000),
      sampleLimit: 200
    })).task, null);
    })().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  `;
  execFileSync("node", ["node_modules/tsx/dist/cli.mjs", "-e", script], { cwd: root, stdio: "pipe" });
});

test("Prisma wait snapshot bounds the history query and filters the selected channel in SQL", async () => {
  const script = String.raw`
    import assert from "node:assert/strict";
    import { PrismaStore } from "./packages/database/dist/index.js";

    (async () => {
    const now = new Date().toISOString();
    const row = {
      id: "pending", userId: "owner", clientRequestId: "request", conversationId: null, userPrompt: null,
      parentTaskId: null, retryOfTaskId: null, referenceImageId: null, prompt: "fixture", negativePrompt: null,
      style: "none", aspectRatio: "1:1", width: 1024, height: 1024, quantity: 1, quality: "standard",
      modelProvider: "openai", modelName: "image-model", modelSnapshot: {
        model: { primaryChannel: "line-a" }, channels: [{ name: "line-a" }]
      }, progress: null, status: "PENDING", creditCost: 1, providerCostCents: 0, failureCode: null,
      failureMessage: null, startedAt: null, completedAt: null, createdAt: new Date(now), updatedAt: new Date(now)
    };
    const calls = [];
    const tx = {
      generationTask: {
        async findFirst(args) { calls.push(["current", args]); return row; },
        async count(args) { calls.push(["ahead", args]); return 4; },
        async findMany(args) { calls.push(["samples", args]); return []; }
      }
    };
    const store = new PrismaStore({
      async $transaction(run, options) {
        assert.equal(options.isolationLevel, "RepeatableRead");
        return run(tx);
      }
    });
    const result = await store.readGenerationWaitSnapshot({ taskId: row.id, userId: row.userId, since: now, sampleLimit: 200 });
    assert.equal(result.pendingAheadCount, 4);
    assert.deepEqual(calls.map(([kind]) => kind), ["current", "ahead", "samples"]);
    assert.deepEqual(calls[0][1].where, { id: row.id, userId: row.userId });
    assert.equal(calls[2][1].take, 200);
    assert.deepEqual(calls[2][1].where.OR, [
      { modelSnapshot: { path: ["model", "primaryChannel"], equals: "line-a" } },
      { modelSnapshot: { path: ["channels", "0", "name"], equals: "line-a" } }
    ]);
    })().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  `;
  execFileSync("node", ["node_modules/tsx/dist/cli.mjs", "-e", script], { cwd: root, stdio: "pipe" });
});
