import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const root = process.cwd();

// 活跃生成任务指针：切换页面且 URL 丢失 taskId 时兜底恢复正在进行的任务。
// 这些是静态契约断言，与项目既有前端测试风格一致（web 无独立 dist，node --test 只能读源文件）。

test("generateDrafts exposes an active generation task pointer independent of URL", async () => {
  const draftsFile = await readFile(join(root, "apps/web/lib/generateDrafts.ts"), "utf8");

  assert.match(draftsFile, /ACTIVE_GENERATION_TASK_STORAGE_KEY/);
  assert.match(draftsFile, /export function saveActiveGenerationTaskId/);
  assert.match(draftsFile, /export function readActiveGenerationTaskId/);
  assert.match(draftsFile, /export function clearActiveGenerationTaskId/);
  // 指针必须持久化到 sessionStorage，而不是只存内存态。
  assert.match(draftsFile, /sessionStorage\.setItem\(ACTIVE_GENERATION_TASK_STORAGE_KEY/);
  assert.match(draftsFile, /sessionStorage\.getItem\(ACTIVE_GENERATION_TASK_STORAGE_KEY\)/);
  assert.match(draftsFile, /sessionStorage\.removeItem\(ACTIVE_GENERATION_TASK_STORAGE_KEY\)/);
});

test("chat restores persisted conversations and subscribes only to their active tasks", async () => {
  const session = await readFile(join(root, "apps/web/app/chat/useChatSession.ts"), "utf8");
  const workspace = await readFile(join(root, "apps/web/app/chat/ChatWorkspace.tsx"), "utf8");
  assert.match(session, /\/api\/conversations\/\$\{encodeURIComponent\(conversationId\)\}/);
  assert.match(session, /\/api\/generation\/tasks\/\$\{encodeURIComponent\(legacyTaskId!\)\}/);
  assert.match(session, /filter\(isActiveChatTask\)/);
  assert.match(session, /subscribeGenerationTask\(taskId/);
  assert.match(session, /controller\.abort\(\)/);
  assert.match(session, /unsubscribe\(\)/);
  assert.match(session, /clearTimeout\(timer\)/);
  assert.match(workspace, /key=\{`\$\{conversationId \?\? legacyTaskId \?\? "new"\}/);
  assert.doesNotMatch(session, /readActiveGenerationTaskId/);
});
