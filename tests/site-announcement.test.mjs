import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSiteAnnouncementStore } from "@imagora/database";

test("site announcement persists edits and starts disabled", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "imagora-announcement-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const store = createSiteAnnouncementStore({ jsonPath: join(directory, "announcement.json") });

  assert.deepEqual(await store.read(), {
    enabled: false,
    title: "",
    content: "",
    updatedAt: null
  });

  const saved = await store.update({ enabled: true, title: "维护通知", content: "今晚进行维护。" });
  assert.equal(saved.enabled, true);
  assert.equal(saved.title, "维护通知");
  assert.equal(saved.content, "今晚进行维护。");
  assert.ok(saved.updatedAt);
  assert.deepEqual(await store.read(), saved);
});
