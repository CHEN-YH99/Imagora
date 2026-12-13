import { expect, test, type Page } from "@playwright/test";
import type { Conversation, GeneratedImage, Task } from "../../apps/web/lib/api/types";

const now = "2026-12-09T10:00:00.000Z";
const imageUrl = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="768" height="768"><rect width="768" height="768" fill="#d6dbd5"/><ellipse cx="390" cy="568" rx="270" ry="40" fill="#333c3422"/><rect x="150" y="260" width="470" height="280" rx="30" fill="#46574e"/><rect x="230" y="220" width="140" height="60" rx="16" fill="#46574e"/><circle cx="400" cy="400" r="112" fill="#263a30"/><circle cx="400" cy="400" r="82" fill="#738c7d"/><circle cx="400" cy="400" r="58" fill="#283f32"/><circle cx="375" cy="375" r="20" fill="#cedfd055"/><rect x="540" y="290" width="48" height="26" rx="6" fill="#b7c8b9"/></svg>')}`;

function task(id: string, conversationId: string | null, prompt: string): Task {
  return {
    id,
    conversationId,
    userId: "user-chat",
    clientRequestId: id,
    userPrompt: prompt,
    prompt,
    negativePrompt: null,
    style: "none",
    aspectRatio: "1:1",
    width: 768,
    height: 768,
    quantity: 1,
    quality: "standard",
    modelName: "mock:default",
    modelProvider: "mock",
    status: "SUCCEEDED",
    creditCost: 6,
    failureCode: null,
    failureMessage: null,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    completedAt: now
  };
}
function image(value: Task): GeneratedImage {
  return {
    id: `image-${value.id}`,
    taskId: value.id,
    userId: value.userId,
    projectId: null,
    thumbnailUrl: imageUrl,
    publicUrl: imageUrl,
    width: 768,
    height: 768,
    visibility: "PRIVATE",
    favorite: false,
    deletedAt: null,
    createdAt: now,
    generationMetadata: { ...value, taskId: value.id }
  };
}

async function setup(
  page: Page,
  options: { lostResponse?: boolean; active?: boolean; blocked?: boolean; configuredCatalog?: boolean } = {}
) {
  const conversations: Conversation[] = [
    {
      id: "conversation-existing",
      userId: "user-chat",
      title: "相机产品摄影",
      createdAt: now,
      updatedAt: now,
      archivedAt: null
    }
  ];
  const tasks = [
    task("task-existing", "conversation-existing", "银色相机的产品摄影，柔和自然光"),
    task("task-legacy", null, "旧记录中的海边小屋摄影")
  ];
  const images = [image(tasks[0]), image(tasks[1])];
  if (options.blocked) {
    tasks[0].status = "BLOCKED";
    tasks[0].failureMessage = "图片需要安全复核";
    images.shift();
  }
  const submitted: Record<string, unknown>[] = [];
  const quotes: Record<string, unknown>[] = [];
  let lose = options.lostResponse;
  let polls = 0;
  const pageInfo = (total: number) => ({ offset: 0, limit: 30, total, hasMore: false });
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const method = route.request().method();
    const body = method === "POST" || method === "PATCH" ? route.request().postDataJSON() : {};
    const ok = (data: unknown) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ data }) });
    if (path.endsWith("/events")) return route.abort();
    if (path === "/api/auth/me")
      return ok({
        user: {
          id: "user-chat",
          email: "creator@example.test",
          nickname: "Creator",
          role: "USER",
          status: "ACTIVE",
          emailVerifiedAt: now,
          createdAt: now
        }
      });
    if (path === "/api/users/me/credits")
      return ok({ account: { userId: "user-chat", balance: 300, totalEarned: 300, totalSpent: 0 } });
    if (path === "/api/generation/models")
      return ok({
        models: [
          {
            id: "mock:default",
            label: "图像模型",
            qualities: ["standard"],
            aspectRatios: ["1:1", "16:9"],
            maxQuantity: 4
          },
          ...(options.configuredCatalog
            ? [
                {
                  id: "mock:alternate",
                  label: "备用图像模型",
                  qualities: ["standard"],
                  aspectRatios: ["1:1", "16:9"],
                  maxQuantity: 4
                }
              ]
            : [])
        ],
        defaultModel: "mock:default",
        channel: options.configuredCatalog ? (url.searchParams.get("channel") ?? "primary") : null,
        channels: options.configuredCatalog
          ? [
              { id: "primary", label: "主线路", kind: "persistent", role: "primary" },
              { id: "backup", label: "备用线路", kind: "persistent", role: "backup" }
            ]
          : [],
        defaultChannel: options.configuredCatalog ? "primary" : null
      });
    if (path === "/api/generation/quote") {
      quotes.push(body);
      return ok({ creditCost: 6 * body.quantity });
    }
    if (path === "/api/conversations" && method === "GET") {
      const list = conversations.filter(
        (item) => !item.archivedAt && item.title.includes(url.searchParams.get("search") ?? "")
      );
      return ok({ conversations: list, pageInfo: pageInfo(list.length) });
    }
    if (path.startsWith("/api/conversations/")) {
      const conversation = conversations.find((item) => item.id === path.split("/").at(-1));
      if (!conversation)
        return route.fulfill({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "NOT_FOUND" } })
        });
      if (method === "PATCH") {
        if (body.title) conversation.title = body.title;
        if (body.archived) conversation.archivedAt = now;
        return ok({ conversation });
      }
      const current = tasks.filter((item) => item.conversationId === conversation.id);
      return ok({
        conversation,
        tasks: current.toReversed(),
        images: images.filter((item) => current.some((value) => value.id === item.taskId)),
        pageInfo: pageInfo(current.length)
      });
    }
    if (path === "/api/generation/tasks" && method === "GET")
      return ok({
        tasks: tasks.filter((item) => !url.searchParams.has("legacyOnly") || !item.conversationId),
        pageInfo: pageInfo(tasks.length)
      });
    if (path === "/api/generation/tasks" && method === "POST") {
      submitted.push(body);
      const existing = tasks.find((value) => value.clientRequestId === body.clientRequestId);
      if (existing) return ok({ task: existing, balanceAfter: 294 });
      let conversationId = body.conversationId;
      if (!conversationId) {
        conversationId = `conversation-${conversations.length + 1}`;
        conversations.unshift({
          id: conversationId,
          userId: "user-chat",
          title: body.userPrompt.slice(0, 30),
          createdAt: now,
          updatedAt: now,
          archivedAt: null
        });
      }
      if (body.legacyTaskId) tasks.find((value) => value.id === body.legacyTaskId)!.conversationId = conversationId;
      const created = {
        ...task(`task-${tasks.length + 1}`, conversationId, body.userPrompt),
        clientRequestId: body.clientRequestId,
        parentTaskId: body.parentTaskId,
        createdAt: new Date(Date.parse(now) + tasks.length * 1000).toISOString(),
        status: options.active ? ("RUNNING" as const) : ("SUCCEEDED" as const)
      };
      tasks.push(created);
      if (!options.active) images.push(image(created));
      if (lose) {
        lose = false;
        return route.abort("connectionreset");
      }
      return ok({ task: created, balanceAfter: 294 });
    }
    if (path === "/api/generation/tasks/batch") return ok({ tasks, images });
    if (path.startsWith("/api/generation/tasks/")) {
      const value = tasks.find((item) => item.id === path.split("/").at(-1));
      if (value) {
        if (value.status === "RUNNING" && ++polls > 1) {
          value.status = "SUCCEEDED";
          value.updatedAt = new Date(Date.parse(now) + 60_000).toISOString();
          images.push(image(value));
        }
        return ok({ task: value, images: images.filter((item) => item.taskId === value.id) });
      }
    }
    if (path === "/api/images") return ok({ images, pageInfo: pageInfo(images.length) });
    if (path === "/api/image-projects") return ok({ projects: [] });
    if (path.endsWith("/favorite")) {
      const value = images.find((item) => item.id === path.split("/").at(-2))!;
      value.favorite = method === "POST";
      return ok({ imageId: value.id, favorite: value.favorite });
    }
    if (path.endsWith("/preview-url")) return ok({ url: imageUrl });
    if (path === "/api/users/me/safety-events")
      return ok({
        events: options.blocked
          ? [
              {
                id: "event-blocked",
                userId: "user-chat",
                targetType: "GENERATED_IMAGE",
                targetId: "task-existing:0",
                status: "BLOCKED",
                reasonCode: "REVIEW",
                reasonMessage: "需要复核",
                provider: "local",
                createdAt: now
              }
            ]
          : []
      });
    if (path === "/api/safety-appeals")
      return method === "POST"
        ? ok({ appeal: { id: "appeal-1", safetyEventId: body.safetyEventId, status: "PENDING", reason: body.reason } })
        : ok({ appeals: [] });
    return ok({});
  });
  return { tasks, submitted, quotes, conversations, images };
}

test("提示词悬停显示四个操作，复制和填入不触发生图", async ({ page }, testInfo) => {
  const state = await setup(page);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/chat/conversation-existing");
  const turn = page.locator('[data-task-id="task-existing"]');
  const actions = turn.getByRole("group", { name: "提示词操作" });
  const input = page.getByRole("textbox", { name: "图片描述" });
  await expect(input).toBeEnabled();
  await page.mouse.move(0, 0);
  await expect(actions).toHaveCSS("opacity", "0");
  await turn.locator(".chat-user-message p").hover();
  await expect(actions).toHaveCSS("opacity", "1");
  await expect(actions.getByRole("button")).toHaveCount(4);
  await page.screenshot({ path: testInfo.outputPath("chat-prompt-toolbar.png") });
  await actions.getByRole("button", { name: "复制提示词" }).click();
  await expect(page.getByText("提示词已复制", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(state.tasks[0].userPrompt);
  await input.fill("另一条尚未发送的草稿");
  await page.getByLabel("画面比例", { exact: true }).selectOption("16:9");
  await page.getByLabel("生成数量", { exact: true }).selectOption("3");
  await turn.locator(".chat-user-message p").hover();
  await actions.getByRole("button", { name: "填入输入框" }).click();
  await expect(input).toHaveValue(state.tasks[0].userPrompt!);
  await expect(input).toBeFocused();
  await expect(page.getByLabel("画面比例", { exact: true })).toHaveValue("16:9");
  await expect(page.getByLabel("生成数量", { exact: true })).toHaveValue("3");
  expect(state.submitted).toHaveLength(0);
  await page.mouse.move(0, 0);
  await actions.getByRole("button", { name: "复制提示词" }).focus();
  await expect(actions).toHaveCSS("opacity", "1");
  await page.keyboard.press("Tab");
  await expect(actions.getByRole("button", { name: "编辑提示词" })).toBeFocused();
});

test("提示词重发使用当前模型、线路、比例和数量，并保留输入框草稿", async ({ page }) => {
  const state = await setup(page, { configuredCatalog: true });
  await page.goto("/chat/conversation-existing");
  const input = page.getByRole("textbox", { name: "图片描述" });
  await expect(input).toBeEnabled();
  await input.fill("输入框里的另一条尚未发送的草稿");
  await page.getByRole("button", { name: "生成设置" }).click();
  await page.getByLabel("API 线路", { exact: true }).selectOption("backup");
  await page.getByLabel("模型", { exact: true }).selectOption("mock:alternate");
  await page.getByLabel("画面比例", { exact: true }).selectOption("16:9");
  await page.getByLabel("生成数量", { exact: true }).selectOption("3");
  const turn = page.locator('[data-task-id="task-existing"]');
  await turn.locator(".chat-user-message p").hover();
  await turn.getByRole("button", { name: "重发提示词" }).click();
  await expect.poll(() => state.submitted.length).toBe(1);
  const expected = {
    prompt: state.tasks[0].userPrompt,
    userPrompt: state.tasks[0].userPrompt,
    model: "mock:alternate",
    channel: "backup",
    aspectRatio: "16:9",
    quantity: 3,
    quality: "standard",
    style: "none",
    conversationId: "conversation-existing",
    parentTaskId: null
  };
  expect(state.submitted[0]).toMatchObject(expected);
  expect(state.quotes.find((quote) => quote.prompt === expected.prompt)).toMatchObject(expected);
  await expect(page.locator(".chat-turn")).toHaveCount(2);
  await expect(input).toHaveValue("输入框里的另一条尚未发送的草稿");
});

test("提示词原地编辑可取消，确认失败保留修改并重试", async ({ page }, testInfo) => {
  const state = await setup(page);
  const attempts: Record<string, unknown>[] = [];
  let rejectOnce = true;
  await page.route("**/api/generation/tasks", async (route) => {
    if (route.request().method() === "POST") attempts.push(route.request().postDataJSON());
    if (route.request().method() === "POST" && rejectOnce) {
      rejectOnce = false;
      return route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "SERVICE_UNAVAILABLE", message: "生图服务暂不可用，请重试。" } })
      });
    }
    return route.fallback();
  });
  await page.goto("/chat/conversation-existing");
  const turn = page.locator('[data-task-id="task-existing"]');
  const edit = turn.getByRole("button", { name: "编辑提示词" });
  await turn.locator(".chat-user-message p").hover();
  await edit.click();
  const editor = turn.getByRole("textbox", { name: "编辑提示词" });
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue(state.tasks[0].userPrompt!);
  await editor.fill("尚未确认的修改");
  await editor.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(edit).toBeFocused();
  expect(state.submitted).toHaveLength(0);
  await edit.click();
  const editedPrompt = "银色相机放在木质桌面上，窗外自然光与清晰纹理";
  await editor.fill(editedPrompt);
  await page.getByLabel("画面比例", { exact: true }).selectOption("16:9");
  await page.getByLabel("生成数量", { exact: true }).selectOption("2");
  await page.screenshot({ path: testInfo.outputPath("chat-prompt-editor.png") });
  await turn.getByRole("button", { name: "确认并生图" }).click();
  await expect(page.locator(".chat-error")).toContainText("请求失败，请稍后重试。（503）");
  await expect(editor).toHaveValue(editedPrompt);
  expect(state.submitted).toHaveLength(0);
  await turn.getByRole("button", { name: "确认并生图" }).click();
  await expect.poll(() => state.submitted.length).toBe(1);
  expect(attempts[0].clientRequestId).toBe(attempts[1].clientRequestId);
  expect(state.submitted[0]).toMatchObject({
    prompt: editedPrompt,
    userPrompt: editedPrompt,
    aspectRatio: "16:9",
    quantity: 2,
    parentTaskId: null
  });
  await expect(editor).toHaveCount(0);
  await expect(page.locator(".chat-turn")).toHaveCount(2);
  await expect(turn.locator(".chat-user-message p")).toHaveText(state.tasks[0].userPrompt!);
});

test("提示词重发单独检查报价与余额", async ({ page }) => {
  const state = await setup(page);
  await page.route("**/api/generation/quote", async (route) => {
    const body = route.request().postDataJSON();
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { creditCost: body.prompt === state.tasks[0].userPrompt ? 999 : 6 } })
    });
  });
  await page.goto("/chat/conversation-existing");
  await page.getByRole("textbox", { name: "图片描述" }).fill("另一个价格不同的草稿");
  await expect(page.getByRole("button", { name: "发送生成" })).toBeEnabled();
  const turn = page.locator('[data-task-id="task-existing"]');
  await turn.locator(".chat-user-message p").hover();
  await turn.getByRole("button", { name: "重发提示词" }).click();
  await expect(page.locator(".chat-error")).toContainText("积分不足");
  expect(state.submitted).toHaveLength(0);
});

test.describe("触屏提示词操作", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 375, height: 812 } });
  test("提示词操作直接显示并保持触控尺寸", async ({ page }, testInfo) => {
    await setup(page);
    await page.goto("/chat/conversation-existing");
    const actions = page.getByRole("group", { name: "提示词操作" });
    await expect(actions).toHaveCSS("opacity", "1");
    await expect(actions.getByRole("button")).toHaveCount(4);
    await expect(actions.getByRole("button").first()).toHaveCSS("width", "44px");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await actions.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("chat-prompt-touch.png") });
    await actions.getByRole("button", { name: "填入输入框" }).tap();
    await expect(page.getByRole("textbox", { name: "图片描述" })).toBeFocused();
  });
});

test("四图并发乱序完成时显示真实未完成请求，最后一张返回后结束", async ({ page }) => {
  const state = await setup(page);
  const current = state.tasks[0];
  current.quantity = 4;
  current.status = "RUNNING";
  current.completedAt = null;
  current.progress = {
    sequence: 17,
    stage: "SAVING",
    generatedImages: 2,
    reviewedImages: 2,
    savedImages: 2,
    imageSteps: [5, 1, 1, 5],
    updatedAt: now,
    events: []
  };
  state.images.push({ ...image(current), id: "image-fourth-request" });
  await page.route("**/api/generation/tasks/task-existing", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: { task: current, images: state.images.filter((value) => value.taskId === current.id) }
      })
    })
  );
  await page.goto("/chat/conversation-existing");
  const turn = page.locator('[data-task-id="task-existing"]');
  await expect(turn.getByRole("button", { name: "预览第 2 张图片" })).toBeVisible();
  await expect(turn.locator(".generation-processing-card")).toHaveCount(2);
  await expect(turn.getByRole("status", { name: "第 2 张图片正在生成", exact: true })).toBeVisible();
  await expect(turn.getByRole("status", { name: "第 3 张图片正在生成", exact: true })).toBeVisible();
  await expect(turn.getByRole("status", { name: "第 4 张图片正在生成", exact: true })).toHaveCount(0);
  await expect(turn.getByText("等待模型返回", { exact: true })).toHaveCount(2);
  await expect(turn.getByText("等待进度同步", { exact: true })).toHaveCount(0);
  const thirdAt = new Date(Date.parse(now) + 60_000).toISOString();
  state.images.push({ ...image(current), id: "image-second-request", createdAt: thirdAt });
  current.updatedAt = thirdAt;
  current.progress = {
    ...current.progress,
    sequence: 23,
    generatedImages: 3,
    reviewedImages: 3,
    savedImages: 3,
    imageSteps: [5, 5, 1, 5],
    updatedAt: thirdAt
  };
  await expect(turn.getByRole("button", { name: "预览第 3 张图片" })).toBeVisible();
  await expect(turn.locator(".generation-processing-card")).toHaveCount(1);
  await expect(turn.getByRole("status", { name: "第 3 张图片正在生成", exact: true })).toBeVisible();
  const completedAt = new Date(Date.parse(now) + 120_000).toISOString();
  state.images.push({ ...image(current), id: "image-third-request", createdAt: completedAt });
  current.status = "SUCCEEDED";
  current.completedAt = completedAt;
  current.updatedAt = completedAt;
  current.progress = {
    ...current.progress,
    sequence: 31,
    stage: "COMPLETED",
    generatedImages: 4,
    reviewedImages: 4,
    savedImages: 4,
    imageSteps: [5, 5, 5, 5],
    updatedAt: completedAt
  };
  await expect(turn.getByRole("button", { name: "预览第 4 张图片" })).toBeVisible();
  await expect(turn.locator(".generation-processing-card")).toHaveCount(0);
  await expect(turn.getByRole("button", { name: "预览第 1 张图片" })).toBeVisible();
});

test("四图并发只交付三张时明确显示部分失败和退款", async ({ page }) => {
  const state = await setup(page);
  const current = state.tasks[0];
  current.quantity = 4;
  current.refundedCredits = 9;
  current.progress = {
    sequence: 24,
    stage: "COMPLETED",
    generatedImages: 3,
    reviewedImages: 3,
    savedImages: 3,
    imageSteps: [5, 5, 5, 1],
    updatedAt: now,
    events: []
  };
  state.images.push({ ...image(current), id: "partial-image-2" }, { ...image(current), id: "partial-image-3" });
  await page.goto("/chat/conversation-existing");
  const turn = page.locator('[data-task-id="task-existing"]');
  await expect(turn.getByRole("button", { name: "预览第 3 张图片" })).toBeVisible();
  await expect(turn.getByText("本轮已完成 3 / 4 张，部分图片未能生成。", { exact: true })).toBeVisible();
  await expect(turn.getByText(/已退回.*9/)).toBeVisible();
  await expect(turn.locator(".generation-processing-card")).toHaveCount(0);
});

test("聊天生成保留多轮、刷新恢复、收藏与会话切换", async ({ page }) => {
  const state = await setup(page);
  await page.goto("/chat");
  await expect(page.getByRole("heading", { name: "把脑海中的画面，聊出来。" })).toBeVisible();
  await page.getByLabel("图片描述").fill("拍一台银色相机，白色背景，柔和自然光");
  await expect(page.getByRole("button", { name: "发送生成" })).toBeEnabled();
  await page.getByRole("button", { name: "发送生成" }).click();
  await expect(page).toHaveURL(/\/chat\/conversation-2$/);
  await expect(page.getByRole("button", { name: "预览第 1 张图片" })).toHaveCount(1);
  await page.getByLabel("图片描述").fill("背景换成绿色");
  await expect(page.getByRole("button", { name: "发送生成" })).toBeEnabled();
  await page.getByLabel("图片描述").press("Enter");
  await expect.poll(() => state.submitted.length).toBe(2);
  expect(state.submitted[1].parentTaskId).toBe("task-3");
  await page.reload();
  await expect(page.locator(".chat-turn")).toHaveCount(2);
  await page.getByRole("button", { name: "收藏", exact: true }).first().click();
  await expect(page.getByRole("button", { name: "已收藏", exact: true })).toHaveCount(1);
  await page.getByLabel("图片描述").fill("这是一条尚未发送的草稿");
  await page.getByRole("link", { name: "相机产品摄影", exact: true }).click();
  await expect(page.locator(".chat-turn")).toHaveCount(1);
  await page.goBack();
  await expect(page.getByLabel("图片描述")).toHaveValue("这是一条尚未发送的草稿");
});

test("接纳后丢失响应的重发复用请求 ID，不重复创建任务", async ({ page }) => {
  const state = await setup(page, { lostResponse: true });
  await page.goto("/chat");
  await page.getByLabel("图片描述").fill("一个温暖的室内摄影场景");
  await expect(page.getByRole("button", { name: "发送生成" })).toBeEnabled();
  await page.getByRole("button", { name: "发送生成" }).click();
  await expect(page.locator(".chat-error")).toContainText("网络连接失败");
  await expect(page.getByLabel("图片描述")).toHaveValue("一个温暖的室内摄影场景");
  await page.reload();
  await expect(page.getByRole("button", { name: "发送生成" })).toBeEnabled();
  await page.getByRole("button", { name: "发送生成" }).click();
  await expect(page).toHaveURL(/\/chat\/conversation-2$/);
  expect(state.submitted).toHaveLength(2);
  expect(state.submitted[0].clientRequestId).toBe(state.submitted[1].clientRequestId);
  expect(state.tasks).toHaveLength(3);
});

test("旧链接保留任务、短描述续作归入会话，历史页打开图片库", async ({ page }) => {
  const state = await setup(page);
  await page.goto("/generate?taskId=task-legacy");
  await expect(page).toHaveURL(/\/chat\?taskId=task-legacy$/);
  await expect(page.locator(".chat-turn")).toHaveCount(1);
  await page.getByLabel("图片描述").fill("夜晚");
  await expect(page.getByRole("button", { name: "发送生成" })).toBeEnabled();
  await page.getByRole("button", { name: "发送生成" }).click();
  await expect(page).toHaveURL(/\/chat\/conversation-2$/);
  expect(state.submitted[0].legacyTaskId).toBe("task-legacy");
  await expect(page.locator(".chat-turn")).toHaveCount(2);
  await page.goto("/history");
  await expect(page.getByRole("dialog", { name: "图片库" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "项目工作台" })).toBeVisible();
});

test("进度断流后轮询恢复，中文选字不会发送", async ({ page }) => {
  await setup(page, { active: true });
  await page.goto("/chat");
  await page.getByLabel("图片描述").fill("一个安静的城市街角");
  await expect(page.getByRole("button", { name: "发送生成" })).toBeEnabled();
  await page.getByLabel("图片描述").dispatchEvent("keydown", { key: "Enter", isComposing: true, keyCode: 229 });
  await expect(page).toHaveURL(/\/chat$/);
  await page.getByLabel("图片描述").press("Shift+Enter");
  await expect(page).toHaveURL(/\/chat$/);
  await page.getByRole("button", { name: "发送生成" }).click();
  await expect(page).toHaveURL(/\/chat\/conversation-2$/);
  await expect(page.getByRole("button", { name: "预览第 1 张图片" })).toBeVisible({ timeout: 15_000 });
});

test("会话重命名、归档和搜索", async ({ page }) => {
  await setup(page);
  await page.goto("/chat/conversation-existing");
  await page.getByLabel("会话操作").click();
  await page.getByRole("button", { name: "重命名", exact: true }).click();
  await page.getByRole("textbox", { name: "会话名称" }).fill("相机视觉探索");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("heading", { name: "相机视觉探索", exact: true })).toBeVisible();
  await page.getByLabel("搜索会话").fill("不存在");
  await expect(page.getByText("没有找到匹配的会话。")).toBeVisible();
  await page.getByLabel("会话操作").click();
  await page.getByRole("button", { name: "归档会话", exact: true }).click();
  await expect(page).toHaveURL(/\/chat$/);
});

test("被拦截图片的申诉关联到当前任务的图片审核事件", async ({ page }) => {
  await setup(page, { blocked: true });
  await page.goto("/chat/conversation-existing");
  await page.getByText("认为是误判？查看申诉").click();
  await page.getByLabel("申诉说明").fill("用于普通相机产品摄影，请重新审核这张图片。");
  const request = page.waitForRequest(
    (value) => value.url().endsWith("/api/safety-appeals") && value.method() === "POST"
  );
  await page.getByRole("button", { name: "提交申诉", exact: true }).click();
  expect((await request).postDataJSON().safetyEventId).toBe("event-blocked");
  await expect(page.getByText("申诉状态：待审核")).toBeVisible();
});

test("桌面和手机布局、抽屉焦点及截图", async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await setup(page);
  for (const width of [320, 375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/chat/conversation-existing");
    await expect(page.getByLabel("图片描述")).toBeVisible();
    await expect(
      page.getByRole("link", { name: "相机产品摄影", exact: true, includeHidden: true }).first()
    ).toBeAttached();
    await expect(page.locator(".chat-image-card img")).toHaveCount(1);
    await page.locator(".chat-image-card img").evaluateAll(async (images) => {
      await Promise.all(images.map((image) => (image as HTMLImageElement).decode()));
    });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (width < 768) {
      await page.getByRole("button", { name: "打开会话列表" }).click();
      await expect(page.getByRole("dialog", { name: "会话列表" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("button", { name: "打开会话列表" })).toBeFocused();
    }
    if (width === 375 || width === 1440)
      await page.screenshot({ path: testInfo.outputPath(`chat-${width}.png`), fullPage: true });
  }
  await page.goto("/chat");
  await expect(page.getByRole("heading", { name: "把脑海中的画面，聊出来。" })).toBeVisible();
  await expect(page.getByRole("link", { name: "相机产品摄影", exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("chat-empty.png"), fullPage: true });
  expect(errors).toEqual([]);
});
