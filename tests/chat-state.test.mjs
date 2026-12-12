import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

test("chat merges preserve previous turns, reject stale updates and isolate image replacements", () => {
  const script = String.raw`
    import assert from "node:assert/strict";
    import { mergeChatTasks, mergeChatImages, isActiveChatTask, chatPath, readChatDraft, saveChatDraft } from "./apps/web/app/chat/chatState.ts";
    const task = (id, createdAt, updatedAt, sequence = 0) => ({ id, createdAt, updatedAt, progress: { sequence }, status: "RUNNING" });
    const old = task("old", "2026-12-09T00:00:00Z", "2026-12-09T00:00:01Z");
    const current = task("current", "2026-12-09T00:01:00Z", "2026-12-09T00:01:05Z", 5);
    assert.deepEqual(mergeChatTasks([old], [current]), [old, current]);
    assert.deepEqual(mergeChatTasks([current], [old]), [old, current]);
    assert.deepEqual(mergeChatTasks([old, current], [{ ...current, updatedAt: "2026-12-09T00:01:04Z", status: "SUCCEEDED" }]), [old, current]);
    assert.deepEqual(mergeChatTasks([old, current], [{ ...current, progress: { sequence: 4 }, status: "SUCCEEDED" }]), [old, current]);
    const completed = { ...current, status: "SUCCEEDED", updatedAt: "2026-12-09T00:01:06Z", progress: { sequence: 6 } };
    assert.deepEqual(mergeChatTasks([old, current], [completed, completed]), [old, completed]);
    assert.equal(current.status, "RUNNING", "merging must not mutate previous snapshots");
    for (const status of ["PENDING", "RUNNING"]) assert.equal(isActiveChatTask({ status }), true);
    for (const status of ["SUCCEEDED", "FAILED", "BLOCKED", "CANCELED"]) assert.equal(isActiveChatTask({ status }), false);
    const firstImage = { id: "one", taskId: "old", visibility: "PRIVATE", deletedAt: null };
    const draftImage = { id: "two", taskId: "current", visibility: "PRIVATE", deletedAt: null };
    const finalImage = { id: "three", taskId: "current", visibility: "PRIVATE", deletedAt: null };
    assert.deepEqual(mergeChatImages([firstImage, draftImage], [finalImage], ["current"]), [firstImage, finalImage]);
    assert.deepEqual(mergeChatImages([firstImage, draftImage], [], ["current"]), [firstImage]);
    assert.deepEqual(mergeChatImages([firstImage], [{ ...firstImage, favorite: true }]), [{ ...firstImage, favorite: true }]);
    assert.deepEqual(mergeChatImages([], [{ ...finalImage, deletedAt: "now" }, { ...draftImage, visibility: "HIDDEN" }]), []);
    assert.equal(chatPath("会话/一"), "/chat/%E4%BC%9A%E8%AF%9D%2F%E4%B8%80");
    assert.equal(chatPath(), "/chat");
    const storage = new Map();
    globalThis.sessionStorage = { getItem: key => storage.get(key), setItem: (key,value) => storage.set(key,value), removeItem: key => storage.delete(key) };
    saveChatDraft("user-a:conversation-a", "相机照片");
    saveChatDraft("user-a:conversation-b", "公寓照片");
    assert.equal(readChatDraft("user-a:conversation-a"), "相机照片");
    assert.equal(readChatDraft("user-b:conversation-a"), "");
    saveChatDraft("user-a:conversation-a", "");
    assert.equal(readChatDraft("user-a:conversation-a"), "");
    assert.equal(readChatDraft("user-a:conversation-b"), "公寓照片");
    globalThis.sessionStorage = { getItem: () => { throw Error("blocked"); }, setItem: () => { throw Error("blocked"); } };
    assert.equal(readChatDraft("key"), "");
    assert.doesNotThrow(() => saveChatDraft("key", "draft"));
  `;
  execFileSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "-e", script], {
    cwd: process.cwd(),
    stdio: "pipe"
  });
  assert.ok(true);
});
