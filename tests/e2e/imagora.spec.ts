import { expect, type Page, type Route, test } from "@playwright/test";
import { aspectRatios } from "@imagora/shared/image-models";
import { createServer } from "node:http";

const now = "2026-07-01T08:00:00.000Z";
const thumbnailUrl = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#0b1215"/><circle cx="32" cy="28" r="16" fill="#8df8d2"/><text x="32" y="52" fill="#fff" font-size="8" text-anchor="middle">THUMB</text></svg>'
)}`;
const fullSizeImageUrl = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><rect width="1024" height="1024" fill="#0b1215"/><circle cx="512" cy="448" r="256" fill="#8df8d2"/><text x="512" y="824" fill="#fff" font-size="96" text-anchor="middle">FULL SIZE</text></svg>'
)}`;
const captchaSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="130"><rect width="180" height="130" fill="#f8fafc"/><rect x="66" y="42" width="48" height="48" rx="8" fill="#10b981"/></svg>';

type GenerationOutcome = "success" | "failed" | "historyCompletesAfterNavigation";

type MockOptions = {
  generationOutcome?: GenerationOutcome;
  completionGate?: Promise<void>;
  initialSessionUser?: User | null;
};

type MockState = {
  adminDashboardRequests: number;
  downloadRequests: number;
  generationTaskPolls: number;
  historyTaskDetailPolls: number;
  historyTaskListRequests: number;
  historyBatchRequests: string[][];
  images: GeneratedImage[];
  projects: ImageProject[];
  orders: Order[];
  rules: SafetyRule[];
  safetyEvents: SafetyEvent[];
  safetyAppeals: SafetyAppeal[];
  tasks: Task[];
  conversations: Conversation[];
};

type Conversation = {
  id: string;
  userId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
};

type User = {
  id: string;
  email: string;
  nickname: string;
  avatarUrl: string | null;
  role: "USER" | "ADMIN";
  status: "ACTIVE" | "SUSPENDED" | "DELETED";
  emailVerifiedAt: string | null;
  createdAt: string;
  lastLoginAt: string | null;
};

type Task = {
  id: string;
  conversationId?: string | null;
  userPrompt?: string;
  parentTaskId?: string | null;
  userId: string;
  clientRequestId: string;
  referenceImageId: string | null;
  prompt: string;
  negativePrompt: string | null;
  style: string;
  aspectRatio: string;
  width: number;
  height: number;
  quantity: number;
  quality: string;
  modelProvider: string;
  modelName: string;
  channel?: string;
  status: "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELED" | "BLOCKED";
  creditCost: number;
  failureCode: string | null;
  failureMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

type GeneratedImage = {
  id: string;
  taskId: string;
  userId: string;
  projectId: string | null;
  thumbnailUrl: string;
  publicUrl: string;
  width: number;
  height: number;
  generationMetadata: GenerationMetadata;
  visibility: "PRIVATE" | "PUBLIC" | "HIDDEN";
  favorite: boolean;
  deletedAt: string | null;
  createdAt: string;
};

type GenerationMetadata = {
  taskId: string;
  prompt: string;
  negativePrompt: string | null;
  style: string;
  aspectRatio: string;
  quality: string;
  quantity: number;
  modelProvider: string;
  modelName: string;
  channel?: string;
  width: number;
  height: number;
  creditCost: number;
  createdAt: string;
};

type ImageProject = {
  id: string;
  userId: string;
  name: string;
  description: string;
  coverImageId: string | null;
  coverThumbnailUrl: string | null;
  imageCount: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
};

type Plan = {
  id: string;
  name: string;
  description: string;
  priceCents: number;
  currency: string;
  credits: number;
  validDays: number | null;
  status: "ACTIVE" | "INACTIVE";
  sortOrder: number;
};

type Order = {
  id: string;
  userId: string;
  orderNo: string;
  planId: string;
  amountCents: number;
  currency: string;
  paymentProvider: string;
  paymentIntentId: string | null;
  status: "PENDING" | "PAID" | "CANCELED" | "REFUNDED" | "CLOSED";
  paidAt: string | null;
  createdAt: string;
  updatedAt: string;
};

type SafetyRule = {
  id: string;
  term: string;
  action: "BLOCK" | "REVIEW";
  status: "ACTIVE" | "INACTIVE";
  createdAt: string;
};

type SafetyEvent = {
  id: string;
  userId: string;
  targetType: "PROMPT" | "UPLOAD_IMAGE" | "GENERATED_IMAGE";
  targetId: string;
  status: "PASSED" | "BLOCKED" | "REVIEW_REQUIRED";
  reasonCode: string;
  reasonMessage: string;
  provider: string;
  createdAt: string;
};

type SafetyAppeal = {
  id: string;
  userId: string;
  safetyEventId: string;
  reason: string;
  status: "PENDING" | "APPROVED" | "REJECTED";
  adminNote: string | null;
  createdAt: string;
  resolvedAt: string | null;
};

const adminUser: User = {
  id: "user-admin",
  email: "admin@imagora.test",
  nickname: "Imagora Admin",
  avatarUrl: null,
  role: "ADMIN",
  status: "ACTIVE",
  emailVerifiedAt: now,
  createdAt: now,
  lastLoginAt: now
};

const creatorUser: User = {
  id: "user-creator",
  email: "creator@imagora.test",
  nickname: "Demo Creator",
  avatarUrl: null,
  role: "USER",
  status: "ACTIVE",
  emailVerifiedAt: now,
  createdAt: now,
  lastLoginAt: now
};

const plans: Plan[] = [
  {
    id: "plan-starter",
    name: "Starter",
    description: "220 credits for prompt exploration",
    priceCents: 900,
    currency: "CNY",
    credits: 220,
    validDays: 30,
    status: "ACTIVE",
    sortOrder: 10
  },
  {
    id: "plan-creator",
    name: "Creator",
    description: "620 credits with HD downloads",
    priceCents: 2900,
    currency: "CNY",
    credits: 620,
    validDays: 90,
    status: "ACTIVE",
    sortOrder: 20
  }
];

for (const width of [1440, 375]) {
  test(`会话三点菜单支持重命名、取消和删除，宽度 ${width}`, async ({ page }, testInfo) => {
    const state = await setupApiMocks(page, { initialSessionUser: creatorUser });
    state.conversations.push(
      {
        id: "active-conversation",
        userId: creatorUser.id,
        title: "产品摄影",
        createdAt: now,
        updatedAt: now,
        archivedAt: null
      },
      {
        id: "other-conversation",
        userId: creatorUser.id,
        title: "空间设计",
        createdAt: now,
        updatedAt: now,
        archivedAt: null
      }
    );
    const images = structuredClone(state.images);
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/chat/active-conversation");
    await expect(page.locator(".chat-title h1")).toHaveText("产品摄影");
    const openSidebar = async () => {
      if (width < 768) await page.getByRole("button", { name: "打开会话列表" }).click();
    };
    await openSidebar();
    const trigger = page.getByRole("button", { name: "空间设计的会话操作", exact: true });
    await trigger.focus();
    await page.keyboard.press("ArrowDown");
    const menu = page.getByRole("menu", { name: "空间设计的会话操作", exact: true });
    await expect(menu.getByRole("menuitem", { name: "重命名" })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(menu.getByRole("menuitem", { name: "从列表删除" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
    await trigger.click();
    await page.getByRole("textbox", { name: "搜索会话" }).click();
    await expect(menu).toBeHidden();
    await trigger.click();
    const bounds = await menu.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(`conversation-menu-${width}.png`) });
    await menu.getByRole("menuitem", { name: "重命名" }).click();
    const rename = page.getByRole("dialog", { name: "重命名会话", exact: true });
    await expect(rename.getByRole("textbox", { name: "会话名称" })).toHaveValue("空间设计");
    await rename.getByRole("textbox", { name: "会话名称" }).fill("   ");
    await expect(rename.getByRole("button", { name: "保存", exact: true })).toBeDisabled();
    await rename.getByRole("textbox", { name: "会话名称" }).fill("  空间设计稿  ");
    await rename.getByRole("button", { name: "保存", exact: true }).click();
    await expect(rename).toBeHidden();
    await expect(page.getByRole("link", { name: "空间设计稿", exact: true })).toBeVisible();
    await expect(page).toHaveURL(/\/chat\/active-conversation$/);
    await page.reload();
    await openSidebar();
    await expect(page.getByRole("link", { name: "空间设计稿", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "产品摄影的会话操作", exact: true }).click();
    await page.getByRole("menuitem", { name: "重命名" }).click();
    await rename.getByRole("textbox", { name: "会话名称" }).fill("产品摄影稿");
    await rename.getByRole("button", { name: "保存", exact: true }).click();
    await expect(rename).toBeHidden();
    await expect(page.locator(".chat-title h1")).toHaveText("产品摄影稿");
    await page.getByRole("button", { name: "空间设计稿的会话操作", exact: true }).click();
    await page.getByRole("menuitem", { name: "从列表删除" }).click();
    const confirmation = page.getByRole("dialog", { name: "从列表删除会话", exact: true });
    await expect(confirmation).toContainText("已生成的图片会保留");
    await confirmation.getByRole("button", { name: "取消", exact: true }).click();
    expect(state.conversations[1].archivedAt).toBeNull();
    await page.getByRole("button", { name: "空间设计稿的会话操作", exact: true }).click();
    await page.getByRole("menuitem", { name: "从列表删除" }).click();
    await confirmation.getByRole("button", { name: "确认删除", exact: true }).click();
    await expect(confirmation).toBeHidden();
    await expect(page.getByRole("link", { name: "空间设计稿", exact: true })).toHaveCount(0);
    await expect(page).toHaveURL(/\/chat\/active-conversation$/);
    await expect(page.locator(".chat-title h1")).toHaveText("产品摄影稿");
    await page.reload();
    await openSidebar();
    await expect(page.getByRole("link", { name: "空间设计稿", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "产品摄影稿的会话操作", exact: true }).click();
    await page.getByRole("menuitem", { name: "从列表删除" }).click();
    await page.screenshot({ path: testInfo.outputPath(`conversation-delete-${width}.png`) });
    await confirmation.getByRole("button", { name: "确认删除", exact: true }).click();
    await expect(page).toHaveURL(/\/chat$/);
    await expect(page.locator(".chat-title h1")).toHaveText("新建对话");
    await openSidebar();
    await expect(page.locator(".chat-list-empty:visible")).toHaveText("第一段创作，从这里开始。");
    expect(state.images).toEqual(images);
  });
}

test("会话三点菜单在长列表底部和窄屏仍完整可见", async ({ page }, testInfo) => {
  const state = await setupApiMocks(page, { initialSessionUser: creatorUser });
  state.conversations = Array.from({ length: 36 }, (_, index) => ({
    id: `conversation-${index}`,
    userId: creatorUser.id,
    title: index === 35 ? "这是一条很长的会话标题，用来检查省略和菜单是否相互遮挡" : `创作记录 ${index + 1}`,
    createdAt: now,
    updatedAt: now,
    archivedAt: null
  }));
  await page.goto("/chat");
  for (const width of [320, 768, 1024]) {
    await page.setViewportSize({ width, height: 768 });
    const mobile = page.getByRole("button", { name: "打开会话列表" });
    if (await mobile.isVisible()) await mobile.click();
    const trigger = page.getByRole("button", { name: `${state.conversations[35].title}的会话操作`, exact: true });
    await trigger.scrollIntoViewIfNeeded();
    await trigger.click();
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitem", { name: "从列表删除" })).toBeVisible();
    const bounds = await menu.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.y).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(768);
    await page.screenshot({ path: testInfo.outputPath(`conversation-long-list-${width}.png`) });
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    if (await mobile.isVisible()) await page.getByRole("button", { name: "关闭会话列表", exact: true }).click();
  }
});

test("会话三点菜单操作失败保留原会话并支持重试", async ({ page }) => {
  const state = await setupApiMocks(page, { initialSessionUser: creatorUser });
  state.conversations.push({
    id: "failed-conversation",
    userId: creatorUser.id,
    title: "原始会话",
    createdAt: now,
    updatedAt: now,
    archivedAt: null
  });
  let fail = true;
  await page.route("**/api/conversations/failed-conversation", async (route) => {
    if (route.request().method() !== "PATCH" || !fail) return route.fallback();
    return fulfillError(route, "服务暂时异常，请稍后重试。", 503);
  });
  await page.goto("/chat");
  await page.getByRole("button", { name: "原始会话的会话操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "重命名" }).click();
  const rename = page.getByRole("dialog", { name: "重命名会话", exact: true });
  await rename.getByRole("textbox", { name: "会话名称" }).fill("新的会话名称");
  await rename.getByRole("button", { name: "保存", exact: true }).click();
  await expect(rename.getByRole("alert")).toContainText("服务暂时异常");
  expect(state.conversations[0].title).toBe("原始会话");
  await rename.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByRole("button", { name: "原始会话的会话操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "从列表删除" }).click();
  const confirmation = page.getByRole("dialog", { name: "从列表删除会话", exact: true });
  await confirmation.getByRole("button", { name: "确认删除", exact: true }).click();
  await expect(confirmation.getByRole("alert")).toContainText("服务暂时异常");
  expect(state.conversations[0].archivedAt).toBeNull();
  fail = false;
  await confirmation.getByRole("button", { name: "确认删除", exact: true }).click();
  await expect(confirmation).toBeHidden();
  await expect(page.getByRole("link", { name: "原始会话", exact: true })).toHaveCount(0);
});

for (const path of ["/login", "/register"]) {
  test(`${path} 验证配置加载失败时禁止提交，重试后保留输入并使用 Turnstile`, async ({ page }) => {
    await setupApiMocks(page, { initialSessionUser: null });
    await installTurnstileMock(page);
    let releaseConfig!: () => void;
    const configGate = new Promise<void>((resolve) => {
      releaseConfig = resolve;
    });
    let configRequests = 0;
    let svgRequests = 0;
    const submissions: Record<string, unknown>[] = [];
    await page.route("**/api/auth/captcha-config", async (route) => {
      if (++configRequests === 1) {
        await configGate;
        return fulfillError(route, "config temporarily unavailable", 503);
      }
      return fulfillData(route, { mode: "turnstile", turnstile: { enabled: true, siteKey: "synthetic-site-key" } });
    });
    await page.route("**/api/auth/captcha", async (route) => {
      svgRequests += 1;
      return route.abort();
    });
    await page.route(`**/api/auth${path}`, async (route) => {
      submissions.push(route.request().postDataJSON());
      await route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "CAPTCHA_INVALID" } })
      });
    });
    await page.goto(path);
    const submit = page.getByRole("button", { name: path === "/login" ? "登录" : "创建账号", exact: true });
    try {
      await page.getByLabel("邮箱").fill("captcha-user@example.test");
      await page.getByLabel("密码", { exact: true }).fill("SecurePass123");
      if (path === "/register") {
        await page.getByLabel("确认密码").fill("SecurePass123");
        await page.getByLabel("邀请码").fill("  test-invite  ");
      }
      await expect(submit).toBeDisabled();
    } finally {
      releaseConfig();
    }
    await expect(page.getByRole("button", { name: "重新加载验证配置" })).toBeVisible();
    await expect(submit).toBeDisabled();
    expect(svgRequests).toBe(0);
    expect(submissions).toHaveLength(0);
    await page.getByRole("button", { name: "重新加载验证配置" }).click();
    await expect(page.getByText("人机验证已就绪")).toBeVisible();
    await expect(page.getByLabel("邮箱")).toHaveValue("captcha-user@example.test");
    await expect(page.getByLabel("密码", { exact: true })).toHaveValue("SecurePass123");
    expect(await page.evaluate(() => (window as unknown as TurnstileTestWindow).__turnstileTest.options.action)).toBe(
      "auth"
    );
    await completeTurnstileMock(page, "first-token");
    await expect(submit).toBeEnabled();
    await page.evaluate(() => (window as unknown as TurnstileTestWindow).__turnstileTest.options["expired-callback"]());
    await expect(submit).toBeDisabled();
    await completeTurnstileMock(page, "fresh-token");
    await submit.click();
    await expect.poll(() => submissions.length).toBe(1);
    expect(submissions[0].turnstileToken).toBe("fresh-token");
    expect(submissions[0].inviteCode).toBe(path === "/register" ? "test-invite" : undefined);
    expect(submissions[0].captchaVerificationIds).toBeUndefined();
    expect(svgRequests).toBe(0);
  });
}

test("Turnstile 密码重试不发送空 token，额度耗尽后要求重新验证", async ({ page }) => {
  await setupApiMocks(page, { initialSessionUser: null });
  await installTurnstileMock(page);
  await page.route("**/api/auth/captcha-config", (route) =>
    fulfillData(route, { mode: "turnstile", turnstile: { enabled: true, siteKey: "synthetic-site-key" } })
  );
  const submissions: Record<string, unknown>[] = [];
  await page.route("**/api/auth/login", async (route) => {
    submissions.push(route.request().postDataJSON());
    const exhausted = submissions.length > 3;
    await route.fulfill({
      status: exhausted ? 400 : 401,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: exhausted ? "CAPTCHA_REQUIRED" : "INVALID_CREDENTIALS" } })
    });
  });
  await page.goto("/login");
  await page.getByLabel("邮箱").fill("captcha-user@example.test");
  await page.getByLabel("密码", { exact: true }).fill("WrongPassword123");
  await expect(page.getByText("人机验证已就绪")).toBeVisible();
  await completeTurnstileMock(page, "first-token");
  const submit = page.getByRole("button", { name: "登录", exact: true });
  await submit.click();
  await expect(page.locator("form").getByRole("alert")).toContainText("邮箱或密码不正确");
  expect(submissions[0].turnstileToken).toBe("first-token");
  for (let index = 2; index <= 3; index += 1) {
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect.poll(() => submissions.length).toBe(index);
    expect(submissions[index - 1].turnstileToken).toBeUndefined();
  }
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect.poll(() => submissions.length).toBe(4);
  await expect(submit).toBeDisabled();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as TurnstileTestWindow).__turnstileTest.renders))
    .toBe(2);
  await completeTurnstileMock(page, "fresh-token");
  await expect(submit).toBeEnabled();
});

test("Turnstile 脚本失败可重新加载，验证服务错误会清除登录 token 并允许重新验证", async ({ page }) => {
  await setupApiMocks(page, { initialSessionUser: null });
  const scriptRequests = await installTurnstileMock(page, true);
  await page.route("**/api/auth/captcha-config", (route) =>
    fulfillData(route, { mode: "turnstile", turnstile: { enabled: true, siteKey: "synthetic-site-key" } })
  );
  await page.route("**/api/auth/login", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "CAPTCHA_UNAVAILABLE" } })
    })
  );
  await page.goto("/login");
  await page.getByLabel("邮箱").fill("captcha-user@example.test");
  await page.getByLabel("密码", { exact: true }).fill("SecurePass123");
  const submit = page.getByRole("button", { name: "登录", exact: true });
  await expect(page.locator("form").getByRole("alert")).toContainText("人机验证加载失败");
  await expect(submit).toBeDisabled();
  await page.getByRole("button", { name: "重新验证", exact: true }).click();
  await expect(page.getByText("人机验证已就绪")).toBeVisible();
  expect(scriptRequests()).toBe(2);
  await completeTurnstileMock(page, "initial-token");
  await submit.click();
  await expect(page.locator("form").getByRole("alert")).toContainText("人机验证服务暂时不可用");
  await expect(submit).toBeDisabled();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as TurnstileTestWindow).__turnstileTest.renders))
    .toBe(2);
  await completeTurnstileMock(page, "retry-token");
  await expect(submit).toBeEnabled();
});

test("认证流程覆盖注册、双轮图片验证登录、退出、找回和重置", async ({ page }) => {
  await setupApiMocks(page, { initialSessionUser: null });

  await page.goto("/register");
  await page.getByLabel("邮箱").fill("new-user@imagora.test");
  await page.getByLabel("密码", { exact: true }).fill("SecurePass123");
  await page.getByLabel("确认密码").fill("SecurePass123");
  const createAccount = page.getByRole("button", { name: "创建账号" });
  await expect(createAccount).toBeDisabled();
  await page.getByLabel("邀请码").fill("test-invite");
  await createAccount.click();
  await expect(page.getByRole("heading", { name: "账号创建成功" })).toBeVisible();
  await expect(page.getByText(/请点击邮件中的链接验证邮箱/)).toBeVisible();
  await expect(page.getByRole("link", { name: "先进入生成工作台" })).toHaveCount(0);
  await page.getByRole("link", { name: "前往登录" }).click();
  await expect(page).toHaveURL("/login");
  await expect(page.getByLabel("邀请码")).toHaveCount(0);

  await page.goto("/login?next=%2Fadmin");
  await page.getByLabel("邮箱").fill("creator@imagora.test");
  await page.getByLabel("密码", { exact: true }).fill("SecurePass123");
  await page.getByLabel(/登录安全准则/).check();
  await page.getByRole("button", { name: "点击文字进行图片验证" }).click();
  await page.getByRole("button", { name: /亮色方块/ }).click({ position: { x: 80, y: 60 } });
  await page.getByRole("button", { name: "检查" }).click();
  await expect(page.getByText("第 2/2 次")).toBeVisible();
  await page.getByRole("button", { name: /亮色方块/ }).click({ position: { x: 80, y: 60 } });
  await page.getByRole("button", { name: "检查" }).click();
  await expect(page.getByRole("button", { name: "图片验证已完成" })).toBeVisible();
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page).toHaveURL(/\/chat$/);
  await page.goto("/admin");
  await expect(page).toHaveURL(/\/chat$/);

  await page.getByRole("button", { name: "退出" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "确认退出" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { name: "登录", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "退出", exact: true })).toHaveCount(0);

  await page.goto("/forgot-password");
  await page.getByLabel("邮箱").fill("creator@imagora.test");
  await page.getByRole("button", { name: "发送重置链接" }).click();
  await expect(page.getByText("如果该邮箱已注册，您将收到密码重置链接。")).toBeVisible();

  await page.goto("/reset-password?token=reset-token-e2e");
  await page.getByLabel("新密码").fill("NewSecurePass123");
  await page.getByLabel("确认密码").fill("NewSecurePass123");
  await page.getByRole("button", { name: "重置密码" }).click();
  await expect(page.getByText("密码重置成功，请使用新密码登录。")).toBeVisible();
});

test("管理员登录默认进入管理系统，已登录管理员访问登录页时仍回到管理系统", async ({ page }) => {
  await setupApiMocks(page, { initialSessionUser: null });

  await page.goto("/login");
  await expect(page.getByLabel("邀请码")).toHaveCount(0);
  await page.getByLabel("邮箱").fill("admin@imagora.test");
  await page.getByLabel("密码", { exact: true }).fill("SecurePass123");
  await page.getByLabel(/登录安全准则/).check();
  await page.getByRole("button", { name: "点击文字进行图片验证" }).click();
  await page.getByRole("button", { name: /亮色方块/ }).click({ position: { x: 80, y: 60 } });
  await page.getByRole("button", { name: "检查" }).click();
  await expect(page.getByText("第 2/2 次")).toBeVisible();
  await page.getByRole("button", { name: /亮色方块/ }).click({ position: { x: 80, y: 60 } });
  await page.getByRole("button", { name: "检查" }).click();
  await expect(page.getByRole("button", { name: "图片验证已完成" })).toBeVisible();
  await page.getByRole("button", { name: "登录" }).click();

  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByRole("link", { name: "管理" })).toBeVisible();
  await expect(page.getByRole("link", { name: "创作" })).toHaveCount(0);

  await page.goto("/login");
  await expect(page).toHaveURL(/\/admin$/);
});

test("管理员分发注册邀请码，可以复制、筛选和撤销未使用的码", async ({ page }) => {
  await setupApiMocks(page);
  const codes = [
    { id: "invite-one", code: "111111-222222-333333-444444" },
    { id: "invite-two", code: "555555-666666-777777-888888" }
  ];
  let created = false;
  let used = false;
  let revoked = false;
  const now = new Date().toISOString();
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => {
          document.body.dataset.copied = text;
        }
      }
    });
  });
  await page.route("**/api/admin/invite-codes**", async (route) => {
    const request = route.request();
    if (request.method() === "GET") {
      const invites = codes.map(({ id, code }, index) => ({
        id,
        suffix: code.slice(-6),
        createdAt: now,
        boundAt: index === 0 && used ? now : null,
        boundEmail: index === 0 && used ? creatorUser.email : null,
        revokedAt: index === 1 && revoked ? now : null
      }));
      return fulfillData(route, { invites: created ? invites : [] });
    }
    if (request.url().endsWith("/invite-one/revoke")) {
      used = true;
      return route.fulfill({ status: 409, json: { error: { code: "CONFLICT" } } });
    }
    if (request.url().endsWith("/invite-two/revoke")) {
      revoked = true;
      return fulfillData(route, { ok: true });
    }
    expect(request.postDataJSON()).toEqual({ count: 2 });
    created = true;
    return fulfillData(route, { codes });
  });
  await page.goto("/admin");
  await page.getByRole("button", { name: "邀请码", exact: true }).click();
  const panel = page.getByRole("region", { name: "邀请码管理" });
  await expect(panel.getByText("暂无分发记录")).toBeVisible();
  await panel.getByLabel(/生成数量/).fill("2");
  await panel.getByRole("button", { name: "生成邀请码" }).click();
  await panel.getByRole("button", { name: "复制全部" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-copied", codes.map(({ code }) => code).join("\n"));
  await panel.getByRole("button", { name: "已保存，关闭" }).click();
  await expect(panel.getByText(codes[0].code)).toHaveCount(0);
  await panel.getByRole("listitem").filter({ hasText: "444444" }).getByRole("button", { name: "撤销" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "确认撤销" }).click();
  await expect(panel.getByText("该邀请码已被用于注册，无法撤销。")).toBeVisible();
  const search = panel.getByRole("searchbox");
  await search.fill(creatorUser.email);
  await expect(panel.getByText("已使用", { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "撤销" })).toHaveCount(0);
  await search.clear();
  await panel.getByRole("combobox").selectOption({ label: "未使用" });
  await panel.getByRole("button", { name: "撤销" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "确认撤销" }).click();
  await expect(panel.getByText("没有匹配的邀请码")).toBeVisible();
  await panel.getByRole("combobox").selectOption({ label: "已撤销" });
  await expect(panel.getByText("•••• 888888")).toBeVisible();
});

test("主线路与持久线路重合时，每条线路的同名模型只展示一次", async ({ page }) => {
  await setupApiMocks(page);
  const duplicateKeys: string[] = [];
  page.on("console", (message) => {
    if (message.text().includes("same key")) duplicateKeys.push(message.text());
  });
  const model = { id: "image:image-2.6-158b35d46a", label: "image-2.6", aspectRatios: ["1:1"] };
  const channels = ["gpt-group1", "backup"].map((name) => ({
    name,
    baseUrl: "https://images.example.com",
    enabled: true,
    priority: 15,
    models: [model],
    discovery: { name, error: null, updatedAt: null }
  }));
  await page.route("**/api/admin/generation/models", (route) =>
    fulfillData(route, {
      channel: "gpt-group1",
      models: [{ ...model, aspectRatios: ["16:9"] }],
      customChannel: { baseUrl: "", apiKeyConfigured: false },
      customModels: [],
      discovery: { enabled: true, primaryChannel: "gpt-group1", updatedAt: null, channels: [] }
    })
  );
  await page.route("**/api/admin/generation/channels", (route) => fulfillData(route, { channels }));
  await page.goto("/admin");
  await page.getByRole("button", { name: "模型与线路", exact: true }).click();
  await expect(page.getByRole("row", { name: /image-2\.6 backup/ })).toHaveCount(1);
  const primaryRow = page.getByRole("row", { name: /image-2\.6 gpt-group1/ });
  await expect(primaryRow).toHaveCount(1);
  await expect(primaryRow).toContainText("1:1");
  await expect(page.getByText(/2 个可选模型/)).toBeVisible();
  expect(duplicateKeys).toEqual([]);
});

test("管理员可配置持久生图线路，编辑保留 Key，试连、启停和删除可完成", async ({ page }) => {
  await setupApiMocks(page);
  const apiKey = "persistent-ui-key-never-store";
  const now = new Date().toISOString();
  type PersistentChannel = {
    name: string;
    baseUrl: string;
    priority: number;
    enabled: boolean;
    apiKeyConfigured: boolean;
    manualModel: string | null;
    protocol?: Record<string, unknown> | null;
    lastVerifiedAt: string | null;
    models: [];
    discovery: { name: string; updatedAt: string | null; error: string | null };
  };
  let channels: PersistentChannel[] = [];
  let createBody: Record<string, unknown> | null = null;
  let editBody: Record<string, unknown> | null = null;

  await page.route("**/api/admin/generation/channels**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET" && path === "/api/admin/generation/channels") {
      return fulfillData(route, { channels });
    }
    if (request.method() === "POST" && path === "/api/admin/generation/channels") {
      createBody = request.postDataJSON() as Record<string, unknown>;
      channels = [
        {
          name: String(createBody.name),
          baseUrl: String(createBody.baseUrl),
          priority: Number(createBody.priority),
          enabled: Boolean(createBody.enabled),
          apiKeyConfigured: Boolean(createBody.apiKey),
          manualModel: String(createBody.model || "") || null,
          protocol: createBody.protocol as Record<string, unknown> | null,
          lastVerifiedAt: now,
          models: [],
          discovery: { name: String(createBody.name), updatedAt: null, error: null }
        }
      ];
      return fulfillData(route, { channels });
    }
    const channel = channels[0];
    if (request.method() === "PATCH" && channel && path.endsWith("/" + channel.name)) {
      editBody = request.postDataJSON() as Record<string, unknown>;
      channels = [
        {
          ...channel,
          baseUrl: String(editBody.baseUrl ?? channel.baseUrl),
          priority: Number(editBody.priority ?? channel.priority),
          enabled: Boolean(editBody.enabled ?? channel.enabled),
          manualModel: String(editBody.model ?? channel.manualModel ?? "") || null,
          protocol: (editBody.protocol === undefined ? channel.protocol : editBody.protocol) as Record<
            string,
            unknown
          > | null,
          lastVerifiedAt: editBody.baseUrl || editBody.apiKey || editBody.model ? now : channel.lastVerifiedAt
        }
      ];
      return fulfillData(route, { channels });
    }
    if (request.method() === "POST" && channel && path.endsWith("/" + channel.name + "/test")) {
      channels = [{ ...channel, lastVerifiedAt: now }];
      return fulfillData(route, { channels });
    }
    if (request.method() === "DELETE" && channel && path.endsWith("/" + channel.name)) {
      channels = [];
      return fulfillData(route, { channels });
    }
    return fulfillError(route, "未处理的持久线路请求");
  });

  await page.goto("/admin");
  await page.getByRole("button", { name: "模型与线路", exact: true }).click();
  const panel = page.locator('section[aria-labelledby="persistent-image-channels-title"]');
  await expect(panel.getByText("还没有持久线路。")).toBeVisible();
  await panel.getByRole("button", { name: "添加持久线路" }).click();
  const form = panel.locator("form");
  const channelName = form.getByLabel("线路名称");
  await channelName.fill("gpt组");
  await form.getByLabel("OpenAI 兼容 Base URL").fill("https://images.example.com/v1");
  await form.getByLabel("API Key").fill(apiKey);
  await form.getByLabel("手动模型 ID（可选）").fill("gpt-image-2");
  await form.getByLabel("优先级（数字越小越优先）").fill("1");
  const save = form.getByRole("button", { name: "验证并保存" });
  await save.click();
  await expect(channelName).toBeFocused();
  expect(await channelName.evaluate((input: HTMLInputElement) => input.validity.patternMismatch)).toBe(true);
  expect(createBody).toBeNull();
  await channelName.fill("primary-channel");
  const editPath = form.getByLabel("持久线路图生图接口路径");
  await editPath.fill("/images/edits");
  await editPath.clear();
  await expect(form.getByLabel("持久线路协议模板")).toHaveValue("legacy");
  await form.getByLabel("持久线路协议模板").selectOption("custom");
  await form.getByLabel("持久线路生成接口路径").fill("/custom/render");
  await save.click();
  await expect(panel.getByRole("status")).toContainText("持久线路已保存");
  expect(createBody?.apiKey).toBe(apiKey);
  expect(createBody?.protocol).toMatchObject({ version: 1, responseFormat: "url", generationPath: "/custom/render" });
  await expect(panel.getByText("API Key 已配置")).toBeVisible();
  const browserStorage = await page.evaluate(() =>
    JSON.stringify({ local: Object.values(localStorage), session: Object.values(sessionStorage) })
  );
  expect(browserStorage).not.toContain(apiKey);

  await panel.getByRole("button", { name: "编辑" }).click();
  const editForm = panel.locator("form");
  await expect(editForm.getByLabel("API Key")).toHaveValue("");
  await expect(editForm.getByLabel("持久线路生成接口路径")).toHaveValue("/custom/render");
  await expect(editForm.getByLabel("持久线路图片返回格式")).toHaveValue("url");
  await expect(editPath).toHaveValue("");
  await editPath.fill("/v1/images/edits");
  await editForm.getByLabel("OpenAI 兼容 Base URL").fill("https://images.example.com/v2");
  await editForm.getByRole("button", { name: "验证并保存" }).click();
  await expect(panel.getByRole("status")).toContainText("持久线路已保存");
  expect(editBody?.apiKey).toBeUndefined();
  expect(editBody?.protocol).toMatchObject({ generationPath: "/custom/render", editPath: "/v1/images/edits" });
  await expect(panel.getByText("https://images.example.com/v2")).toBeVisible();
  await panel.getByRole("button", { name: "编辑" }).click();
  await expect(editPath).toHaveValue("/v1/images/edits");
  await editPath.clear();
  await editForm.getByRole("button", { name: "验证并保存" }).click();
  await expect(panel.getByRole("status")).toContainText("持久线路已保存");
  expect(editBody?.protocol).toEqual(createBody?.protocol);

  await panel.getByRole("button", { name: "试连" }).click();
  await expect(panel.getByRole("status")).toContainText("验证通过");
  await panel.getByRole("button", { name: "停用" }).click();
  await expect(panel.getByText("已停用", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "启用" }).click();
  await expect(panel.getByText("已启用", { exact: true })).toBeVisible();
  page.once("dialog", (dialog) => void dialog.accept());
  await panel.getByRole("button", { name: "删除" }).click();
  await expect(panel.getByText("还没有持久线路。")).toBeVisible();
});

test("模型选择同步报价、能力限制和实际任务模型", async ({ page }) => {
  await setupApiMocks(page);
  const quotes: Array<{ model?: string; quality?: string; quantity?: number }> = [];
  const tasks: Array<{ model?: string; quality?: string; quantity?: number }> = [];
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    const path = new URL(request.url()).pathname;
    if (path === "/api/generation/quote") quotes.push(request.postDataJSON());
    if (path === "/api/generation/tasks") tasks.push(request.postDataJSON());
  });
  await page.goto("/generate?quality=high&quantity=4");
  await page.getByRole("textbox", { name: "图片描述" }).fill("电影感茶杯广告图，薄荷色轮廓光");
  const selector = page.getByRole("combobox", { name: "模型", exact: true });
  await expect(selector).toHaveValue("openai:gpt-image-2");
  await selector.selectOption("xai:grok-imagine-image");
  await expect.poll(() => quotes.some((quote) => quote.model === "xai:grok-imagine-image")).toBe(true);
  const quote = quotes.findLast((entry) => entry.model === "xai:grok-imagine-image");
  expect(quote?.quality).toBe("standard");
  expect(quote?.quantity).toBe(2);
  await page.getByRole("button", { name: "发送生成" }).first().click();
  await expect.poll(() => tasks.length).toBe(1);
  expect(tasks[0].model).toBe("xai:grok-imagine-image");
  expect(tasks[0].quality).toBe("standard");
  await expect(selector).toHaveValue("xai:grok-imagine-image");
});

test("所有模型与 API 线路开放全部比例，切换模型保留选择", async ({ page }) => {
  test.setTimeout(90_000);
  await setupApiMocks(page);
  const definitions = [
    { id: "openai:gpt-image-2", label: "GPT Image 2" },
    { id: "openai:gpt-image-2-4k", label: "GPT Image 2 4K" },
    { id: "openai:gpt-image-2.5", label: "GPT Image 2.5" },
    { id: "openai:gpt-image-2.5-4k", label: "GPT Image 2.5 4K" },
    { id: "xai:grok-imagine-image-2.0", label: "Grok 2.0" },
    { id: "xai:grok-imagine-image-pro", label: "Grok Pro" },
    { id: "image:nano-banana-2", label: "Nano Banana 2" },
    { id: "image:nano-banana-2-lite", label: "Nano Banana 2 Lite" },
    { id: "image:nano-banana-pro", label: "Nano Banana Pro" },
    { id: "image:future-image-model", label: "新发现的生图模型" }
  ];
  await page.route("**/api/generation/models*", async (route) => {
    const channel = new URL(route.request().url()).searchParams.get("channel") || "main";
    await fulfillData(route, {
      channel,
      defaultChannel: "main",
      defaultModel: definitions[0].id,
      channels: [
        { id: "main", label: "主线路 API" },
        { id: "backup", label: "备用 API" }
      ],
      models: definitions.map((model) => ({
        ...model,
        qualities: ["standard"],
        maxQuantity: 4,
        aspectRatios: [...aspectRatios],
        aspectRatioSource: "configured"
      }))
    });
  });
  const submissions: Array<{ model: string; aspectRatio: string; channel: string }> = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/generation/tasks")
      submissions.push(request.postDataJSON());
  });
  for (const pathname of ["/", "/generate"]) {
    await page.goto(pathname);
    const selector = page.getByRole("combobox", { name: pathname === "/" ? "选择模型" : "模型", exact: true });
    const ratio = page.getByRole("combobox", { name: pathname === "/" ? "选择比例" : "画面比例", exact: true });
    for (const channel of ["main", "backup"]) {
      await selectChannel(page, channel);
      await expect(ratio).toBeEnabled();
      await ratio.selectOption("4:5");
      for (const model of definitions) {
        await selector.selectOption(model.id);
        await expect(ratio).toHaveValue("4:5");
        await expect
          .poll(() =>
            ratio
              .locator("option:enabled")
              .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value))
          )
          .toEqual([...aspectRatios]);
        await expect(ratio.locator("option:disabled")).toHaveCount(0);
        for (const value of aspectRatios) {
          await ratio.selectOption(value);
          await expect(ratio).toHaveValue(value);
        }
        await ratio.selectOption("4:5");
      }
    }
  }
  await page.getByRole("textbox", { name: "图片描述" }).fill("窗边白色桌面上的蓝色茶杯");
  await page.getByRole("button", { name: "发送生成", exact: true }).first().click();
  await expect.poll(() => submissions.length).toBe(1);
  expect(submissions[0]).toMatchObject({ model: "image:future-image-model", aspectRatio: "4:5", channel: "backup" });
});

test.describe("触屏模型列表", () => {
  test.use({ hasTouch: true, isMobile: true });

  for (const [pathname, width, height] of [
    ["/chat", 320, 568],
    ["/chat", 375, 667],
    ["/chat", 844, 390],
    ["/chat", 768, 1024],
    ["/", 390, 844]
  ] as const) {
    test(`长列表末项可以完整显示并点选 ${pathname} ${width}x${height}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await setupApiMocks(page);
      const models = Array.from({ length: 24 }, (_, index) => ({
        id: `image:model-${index}`,
        label: index === 23 ? "Image-Model-24-Ultra-High-Resolution-Extended-Edition" : `Image Model ${index + 1}`,
        qualities: ["standard"],
        aspectRatios: ["1:1"],
        maxQuantity: 4
      }));
      await page.route("**/api/generation/models*", (route) =>
        fulfillData(route, { defaultModel: models[0].id, models })
      );
      await page.goto(pathname);
      const selector = page.getByRole("combobox", { name: pathname === "/" ? "选择模型" : "模型", exact: true });
      await expect(selector).toHaveValue(models[0].id);
      await selector.tap();
      const last = selector.locator("option").last();
      await last.scrollIntoViewIfNeeded();
      await expect(last).toBeInViewport({ ratio: 1 });
      await last.tap();
      await expect(selector).toHaveValue(models.at(-1)!.id);
      await selector.tap();
      await selector.locator("option").first().tap();
      await expect(selector).toHaveValue(models[0].id);
    });
  }
});

for (const pathname of ["/", "/generate"]) {
  for (const width of [375, 1440]) {
    test(`比例下拉无白色边框且支持鼠标键盘 ${pathname} ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await setupApiMocks(page);
      await page.goto(pathname);
      const ratio = page.getByRole("combobox", { name: pathname === "/" ? "选择比例" : "画面比例", exact: true });
      await expect(ratio).toBeEnabled();
      await ratio.selectOption("1:1");
      if (pathname !== "/") {
        await ratio.selectOption("3:4");
        await expect(ratio).toHaveValue("3:4");
        await ratio.focus();
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("Enter");
        await expect(ratio).toHaveValue("4:3");
        const bounds = await ratio.boundingBox();
        expect(bounds!.x).toBeGreaterThanOrEqual(0);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
        await page.screenshot({ path: testInfo.outputPath("chat-ratio-picker.png") });
        return;
      }
      await ratio.click();
      await expect.poll(() => ratio.evaluate((element) => element.matches(":open"))).toBe(true);
      const picker = await ratio.evaluate((element) => {
        const style = getComputedStyle(element, "::picker(select)");
        return {
          appearance: style.appearance,
          background: style.backgroundColor,
          borders: [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth],
          outline: style.outlineWidth
        };
      });
      expect(picker).toEqual({
        appearance: "base-select",
        background: "rgb(16, 17, 22)",
        borders: ["0px", "0px", "0px", "0px"],
        outline: "0px"
      });
      await expect(ratio.locator("option:enabled")).toHaveCount(12);
      const firstOption = ratio.locator('option[value="1:1"]');
      const bounds = await firstOption.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
      expect(bounds!.y).toBeGreaterThanOrEqual(0);
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(900);
      await page.screenshot({ path: testInfo.outputPath("ratio-picker.png") });
      await ratio.locator('option[value="3:4"]').click();
      await expect(ratio).toHaveValue("3:4");
      await expect.poll(() => ratio.evaluate((element) => element.matches(":open"))).toBe(false);
      await ratio.focus();
      await page.keyboard.press("Space");
      await expect.poll(() => ratio.evaluate((element) => element.matches(":open"))).toBe(true);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await expect(ratio).toHaveValue("4:3");
      await ratio.click();
      await page.keyboard.press("Escape");
      await expect.poll(() => ratio.evaluate((element) => element.matches(":open"))).toBe(false);
      await expect(ratio).toHaveValue("4:3");
    });
  }
}

function selectedChannelCatalog(channel: string, unavailable = false) {
  const baseModel = {
    qualities: ["standard"],
    aspectRatios: ["1:1", "16:9"],
    maxQuantity: 2
  };
  const models = unavailable
    ? []
    : channel === "backup"
      ? [{ ...baseModel, id: "xai:grok-imagine-image", label: "Grok Imagine" }]
      : [
          { ...baseModel, id: "openai:gpt-image-2", label: "GPT Image 2" },
          { ...baseModel, id: "openai:gpt-image-2-4k", label: "gpt-image-2-4k", creditMultiplier: 2 }
        ];
  return {
    channel,
    defaultChannel: "main",
    channels: [
      { id: "main", label: "主线路 API" },
      { id: "backup", label: "备用 API" }
    ],
    models,
    defaultModel: models[0]?.id ?? null,
    error: unavailable ? "备用目录正在维护，请稍后重试。" : null
  };
}

test("API 切换保留首页跳转、刷新、报价与任务线路", async ({ page }) => {
  const state = await setupApiMocks(page);
  await page.route("**/api/generation/models*", async (route) => {
    const channel = new URL(route.request().url()).searchParams.get("channel") || "main";
    await fulfillData(route, selectedChannelCatalog(channel));
  });
  const quotes: Array<{ model?: string; channel?: string }> = [];
  const tasks: Array<{ model?: string; channel?: string }> = [];
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    const path = new URL(request.url()).pathname;
    if (path === "/api/generation/quote") quotes.push(request.postDataJSON());
    if (path === "/api/generation/tasks") tasks.push(request.postDataJSON());
  });
  await page.goto("/");
  const api = page.getByRole("group", { name: "API 线路", exact: true });
  const models = page.getByRole("combobox", { name: "选择模型", exact: true });
  await expect(models.locator("option")).toHaveText(["GPT Image 2", "gpt-image-2-4k"]);
  await expect(models.locator("optgroup")).toHaveCount(0);
  await api.getByRole("button", { name: "备用 API", exact: true }).click();
  await expect(models).toHaveValue("xai:grok-imagine-image");
  await expect(models.locator("option")).toHaveText(["Grok Imagine"]);
  await page.getByRole("button", { name: "生成预览", exact: true }).click();
  await expect(page).toHaveURL(/channel=backup/);
  const workspaceModel = page.getByRole("combobox", { name: "模型", exact: true });
  await expect(workspaceModel).toHaveValue("xai:grok-imagine-image");
  await expect.poll(() => quotes.at(-1)?.channel).toBe("backup");
  await page.reload();
  await expect(await channelSelector(page)).toHaveValue("backup");
  await expect(workspaceModel).toHaveValue("xai:grok-imagine-image");
  await page.getByRole("button", { name: "发送生成" }).first().click();
  await expect.poll(() => tasks.length).toBe(1);
  expect(tasks[0]).toMatchObject({ channel: "backup", model: "xai:grok-imagine-image" });
  await expect.poll(() => state.generationTaskPolls).toBeGreaterThan(1);
  await expect(await channelSelector(page)).toHaveValue("backup");
  await expect(workspaceModel).toHaveValue("xai:grok-imagine-image");
  await expect(workspaceModel).toBeEnabled();
});

test("API 快速切换隔离迟到目录，维护与失效线路可恢复", async ({ page }) => {
  await setupApiMocks(page);
  let releaseBackup = () => {};
  const delayedBackup = new Promise<void>((resolve) => {
    releaseBackup = resolve;
  });
  let backupCalls = 0;
  let backupFinished = false;
  await page.route("**/api/generation/models*", async (route) => {
    const channel = new URL(route.request().url()).searchParams.get("channel") || "main";
    if (channel === "removed") {
      await fulfillError(route, "所选 API 线路已停用", 400);
      return;
    }
    if (channel === "backup") {
      backupCalls++;
      if (backupCalls === 1) {
        await delayedBackup;
        await fulfillData(route, selectedChannelCatalog(channel));
        backupFinished = true;
        return;
      }
      await fulfillData(route, selectedChannelCatalog(channel, true));
      return;
    }
    await fulfillData(route, selectedChannelCatalog(channel));
  });
  await page.goto("/generate");
  const model = page.getByRole("combobox", { name: "模型", exact: true });
  await expect(model).toHaveValue("openai:gpt-image-2");
  await selectChannel(page, "backup");
  await expect.poll(() => backupCalls).toBe(1);
  await expect(model).toBeDisabled();
  await expect(page.getByRole("button", { name: "发送生成" }).first()).toBeDisabled();
  await selectChannel(page, "main");
  await expect(model).toHaveValue("openai:gpt-image-2");
  releaseBackup();
  await expect.poll(() => backupFinished).toBe(true);
  await expect(await channelSelector(page)).toHaveValue("main");
  await expect(model.locator("option")).toHaveText(["GPT Image 2", "gpt-image-2-4k"]);
  await selectChannel(page, "backup");
  await expect(page.getByText("备用目录正在维护，请稍后重试。", { exact: true }).first()).toBeVisible();
  await expect(model).toBeDisabled();
  await expect(model.locator("option")).toHaveText(["该线路模型目录不可用"]);
  await page.goto("/generate?channel=removed");
  // 无法读取已失效线路的目录时，仍可选择默认线路来恢复。
  await selectChannel(page, "");
  await expect(await channelSelector(page)).toHaveValue("main");
  await expect(model).toHaveValue("openai:gpt-image-2");
});

test("不可用模型不会被静默切回 GPT 或产生报价请求", async ({ page }) => {
  await setupApiMocks(page);
  const generationRequests: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && ["/api/generation/quote", "/api/generation/tasks"].includes(path))
      generationRequests.push(path);
  });
  await page.goto("/generate?model=xai%3Aremoved-model");
  await expect(page.getByRole("combobox", { name: "模型", exact: true })).toHaveValue("xai:removed-model");
  await expect(page.locator(".chat-composer-hint").filter({ hasText: "所选模型未配置或已停用" })).toBeVisible();
  await expect(page.getByRole("button", { name: "发送生成" }).first()).toBeDisabled();
  expect(generationRequests).toHaveLength(0);
});

test("首页使用同一模型目录并保留所选模型进入工作台", async ({ page }) => {
  await setupApiMocks(page);
  await page.goto("/");
  const selector = page.getByRole("combobox", { name: "选择模型", exact: true });
  await expect(selector).toHaveValue("openai:gpt-image-2");
  await selector.selectOption("xai:grok-imagine-image");
  await page.getByRole("button", { name: "生成预览", exact: true }).click();
  await expect(page).toHaveURL(/model=xai%3Agrok-imagine-image/);
  await expect(page.getByRole("combobox", { name: "模型", exact: true })).toHaveValue("xai:grok-imagine-image");
});

test("生成表单拦截超长提示词并保留完整输入", async ({ page }) => {
  await setupApiMocks(page);
  let invalidRequests = 0;
  let submittedPromptLength = 0;
  const quotedPromptLengths: number[] = [];
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (request.method() !== "POST" || !["/api/generation/quote", "/api/generation/tasks"].includes(pathname)) return;
    const payload = request.postDataJSON() as { prompt?: string; negativePrompt?: string };
    if ((payload.prompt?.length ?? 0) > 7000 || (payload.negativePrompt?.length ?? 0) > 800) invalidRequests += 1;
    if (pathname === "/api/generation/quote") quotedPromptLengths.push(payload.prompt?.length ?? 0);
    if (pathname === "/api/generation/tasks") submittedPromptLength = payload.prompt?.length ?? 0;
  });

  await page.goto("/generate");
  const promptInput = page.getByRole("textbox", { name: "图片描述", exact: true });
  const submitButton = page.getByRole("button", { name: "发送生成" }).first();
  const oversizedPrompt = "图".repeat(7001);
  await expect(page.getByRole("combobox", { name: "模型", exact: true })).toHaveValue("openai:gpt-image-2");
  await promptInput.fill(oversizedPrompt);
  await expect(promptInput).toHaveValue(oversizedPrompt);
  await expect(promptInput).toHaveAttribute("aria-invalid", "true");
  await expect(submitButton).toBeDisabled();
  await expect(page.locator(".chat-composer-hint").filter({ hasText: "描述不能超过 7000 个字符" })).toBeVisible();
  await page.waitForTimeout(650);
  expect(invalidRequests).toBe(0);

  await promptInput.fill("图".repeat(7000));
  await expect(submitButton).toBeEnabled();
  await expect(promptInput).toHaveAttribute("aria-invalid", "false");
  await expect(promptInput).toHaveValue("图".repeat(7000));
  await expect.poll(() => quotedPromptLengths.includes(7000)).toBe(true);
  await submitButton.click();
  await expect.poll(() => submittedPromptLength).toBe(7000);
  expect(invalidRequests).toBe(0);
});

test("精简表单只保留比例高级选项，新比例报价与任务一致且旧草稿不注入隐藏预设", async ({ page }) => {
  await setupApiMocks(page);
  const quotes: Array<Record<string, unknown>> = [];
  const tasks: Array<Record<string, unknown>> = [];
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    const path = new URL(request.url()).pathname;
    if (path === "/api/generation/quote") quotes.push(request.postDataJSON());
    if (path === "/api/generation/tasks") tasks.push(request.postDataJSON());
  });
  await page.addInitScript(() =>
    sessionStorage.setItem(
      "imagora:generation-draft",
      JSON.stringify({
        prompt: "清晨的海岸公寓，自然光，简洁构图",
        style: "anime",
        negativePrompt: "旧负向预设",
        quality: "high",
        aspectRatio: "4:5",
        quantity: 1
      })
    )
  );
  await page.goto("/generate?style=poster&quality=high");
  await expect(page.getByText("风格预设", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "增强提示词" })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "负向提示词", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "精细", exact: true })).toHaveCount(0);
  const ratio = page.getByRole("combobox", { name: "画面比例", exact: true });
  await expect(ratio.locator("option")).toHaveCount(12);
  await expect(ratio).toHaveValue("4:5");
  await ratio.selectOption("21:9");
  await expect.poll(() => quotes.at(-1)?.aspectRatio).toBe("21:9");
  expect(quotes.at(-1)).toMatchObject({ style: "none", quality: "standard", quantity: 1 });
  expect(quotes.at(-1)?.negativePrompt).toBeUndefined();
  await expect(page.getByRole("combobox", { name: "生成数量" })).toBeVisible();
  await page.getByRole("button", { name: "发送生成" }).first().click();
  await expect.poll(() => tasks.length).toBe(1);
  expect(tasks[0]).toMatchObject({ style: "none", quality: "standard", aspectRatio: "21:9", quantity: 1 });
  expect(tasks[0].negativePrompt).toBeUndefined();
});

test("生成接口校验失败展示具体长度限制", async ({ page }) => {
  await setupApiMocks(page);
  await page.route("**/api/generation/tasks", async (route) => {
    if (route.request().method() !== "POST") {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid request payload",
          details: { fieldErrors: { prompt: ["String must contain at most 7000 character(s)"] } }
        }
      })
    });
  });
  await page.goto("/generate");
  await page.getByRole("textbox", { name: "图片描述", exact: true }).fill("电影感茶杯广告图，薄荷色轮廓光");
  await page.getByRole("button", { name: "发送生成" }).first().click();
  await expect(page.getByRole("alert").filter({ hasText: "提示词最多支持 7000 个字符，请精简后重试。" })).toBeVisible();
});

test("生成进度显示真实阶段和耗时，不推算百分比，断线与刷新可恢复", async ({ page }) => {
  await setupApiMocks(page);
  // 冻结轮询时钟后主动派发服务端事件，验证界面确实消费推送。
  await page.addInitScript(() => {
    class ProgressSource extends EventTarget {
      onmessage: ((event: MessageEvent) => void) | null = null;
      private listener = (event: Event) => {
        this.onmessage?.(new MessageEvent("message", { data: JSON.stringify((event as CustomEvent).detail) }));
      };
      constructor() {
        super();
        window.addEventListener("test:generation-progress", this.listener);
      }
      close() {
        window.removeEventListener("test:generation-progress", this.listener);
      }
    }
    Object.defineProperty(window, "EventSource", { value: ProgressSource });
  });
  let snapshot = {
    ...createTask("task-real-progress", "真实步骤进度验证", "RUNNING"),
    startedAt: "2026-09-25T12:00:00.000Z",
    quantity: 4,
    progress: {
      stage: "GENERATING",
      imageSteps: [1, 0, 0, 0],
      sequence: 1,
      generatedImages: 0,
      reviewedImages: 0,
      savedImages: 0,
      updatedAt: "2026-09-24T12:00:00.000Z"
    },
    updatedAt: "2026-09-24T12:00:00.000Z"
  };
  let reads = 0;
  await page.route("**/api/generation/tasks/task-real-progress", (route) => {
    reads += 1;
    return fulfillData(route, { task: snapshot, images: [] });
  });
  const push = () =>
    page.evaluate((task) => {
      window.dispatchEvent(new CustomEvent("test:generation-progress", { detail: { task, images: [] } }));
    }, snapshot);
  await page.clock.install({ time: new Date("2026-09-25T12:00:00Z") });
  await page.clock.pauseAt(new Date("2026-09-25T12:00:01Z"));
  await page.goto("/generate?taskId=task-real-progress");
  const card = page.getByRole("status", { name: "第 1 张图片正在生成" });
  const cards = page.getByRole("status", { name: /第 \d+ 张图片正在生成/ });
  const activity = page.getByRole("region", { name: "任务进度" });
  const elapsed = activity.getByLabel("任务已用时间");
  const second = page.getByRole("status", { name: "第 2 张图片正在生成" });
  await expect(cards).toHaveCount(4);
  await expect(cards.getByRole("list")).toHaveCount(0);
  await expect(page.getByRole("progressbar")).toHaveCount(0);
  await expect(card.getByText(/^\d+%$/)).toHaveCount(0);
  await expect(card.getByText("等待模型返回", { exact: true })).toBeVisible();
  await expect(second.getByText("等待生成", { exact: true })).toBeVisible();
  await expect(elapsed).toContainText("00:01");
  await expect(activity).toContainText("已接收 0 / 4 张");
  await page.clock.fastForward(30_000);
  await expect(card.getByText("等待模型返回", { exact: true })).toBeVisible();
  await expect(elapsed).toContainText("00:31");
  await expect(activity).toContainText("已接收 0 / 4 张");
  snapshot = {
    ...snapshot,
    progress: { ...snapshot.progress, imageSteps: [2, 0, 0, 0], sequence: 2, stage: "RECEIVING" },
    updatedAt: "2026-09-24T12:00:00.500Z"
  };
  await push();
  await expect(card.getByText("接收图片中", { exact: true })).toBeVisible();
  await expect(activity).toContainText("已接收 0 / 4 张");
  snapshot = {
    ...snapshot,
    progress: { ...snapshot.progress, stage: "GENERATING", imageSteps: [2, 1, 0, 0], sequence: 3, generatedImages: 1 },
    updatedAt: "2026-09-24T12:00:01.000Z"
  };
  const readsBeforePush = reads;
  await push();
  await expect(card.getByText("接收图片中", { exact: true })).toBeVisible();
  await expect(second).toContainText("等待模型返回");
  expect(reads).toBe(readsBeforePush);
  await expect(activity).toContainText("已接收 1 / 4 张");
  const beforeReload = await elapsed.innerText();
  await page.reload();
  await expect(card.getByText("接收图片中", { exact: true })).toBeVisible();
  await expect(elapsed).toHaveText(beforeReload);
  snapshot = {
    ...snapshot,
    progress: { ...snapshot.progress, imageSteps: [3, 2, 2, 2], sequence: 4, stage: "REVIEWING", generatedImages: 4 },
    updatedAt: "2026-09-24T12:00:02.000Z"
  };
  await push();
  await expect(card.getByText("图片审核中", { exact: true })).toBeVisible();
  await expect(second.getByText("接收图片中", { exact: true })).toBeVisible();
  await expect(activity).toContainText("已接收 4 / 4 张");
  snapshot = {
    ...snapshot,
    progress: {
      ...snapshot.progress,
      imageSteps: [5, 3, 3, 3],
      sequence: 5,
      stage: "SAVING",
      reviewedImages: 4,
      savedImages: 1
    },
    updatedAt: "2026-09-24T12:00:03.000Z"
  };
  await push();
  await expect(card.getByText("已保存，确认结果中", { exact: true })).toBeVisible();
  await expect(second.getByText("图片审核中", { exact: true })).toBeVisible();
  await expect(activity).toContainText("已保存 1 / 4 张");
  // 减少动态效果不会影响真实阶段或计时。
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(card.getByText("已保存，确认结果中", { exact: true })).toBeVisible();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(page.locator(".chat-image-card img")).toHaveCount(0);
  // 不再推送，超出心跳期限后只读轮询接回失败结果。
  snapshot = { ...snapshot, status: "FAILED", failureMessage: "测试保存失败", updatedAt: "2026-09-24T12:00:04.000Z" };
  await page.clock.runFor(22_100);
  await expect(page.locator(".chat-task-error").filter({ hasText: "测试保存失败" })).toBeVisible();
  await expect(cards).toHaveCount(0);
  await expect(page.locator(".chat-image-card img")).toHaveCount(0);

  // 重新进入进行中的任务，验证成功交接和刷新已完成结果。
  snapshot = { ...snapshot, status: "RUNNING", failureMessage: null, updatedAt: "2026-09-24T12:00:05.000Z" };
  await page.reload();
  await expect(card.getByText("已保存，确认结果中", { exact: true })).toBeVisible();
  const completedTask = {
    ...snapshot,
    status: "SUCCEEDED",
    completedAt: "2026-09-25T12:00:50.000Z",
    updatedAt: "2026-09-24T12:00:06.000Z"
  };
  const completedImages = [createGeneratedImage("image-progress-completed", completedTask.id)];
  await page.route("**/api/generation/tasks/task-real-progress", (route) =>
    fulfillData(route, { task: completedTask, images: completedImages })
  );
  await page.evaluate(
    ({ task, images }) => {
      window.dispatchEvent(new CustomEvent("test:generation-progress", { detail: { task, images } }));
    },
    { task: completedTask, images: completedImages }
  );
  // 时钟保持暂停，结果仍立即出现，不补播百分比或延迟交付。
  await expect(cards).toHaveCount(0);
  await expect(page.locator(".chat-image-card img")).toHaveCount(1);
  await expect(activity).toContainText("已交付 1 / 4 张图片");
  await expect(elapsed).toContainText("00:50");
  await page.clock.fastForward(30_000);
  await expect(elapsed).toContainText("00:50");
  await page.reload();
  await expect(page.locator(".chat-image-card img")).toHaveCount(1);
  await expect(page.getByRole("progressbar")).toHaveCount(0);
});

test("真实阶段反馈在手机和宽幅图片中完整显示", async ({ page }, testInfo) => {
  await setupApiMocks(page);
  const task = {
    ...createTask("task-stage-layout", "宽幅真实阶段反馈", "RUNNING"),
    quantity: 4,
    width: 2100,
    height: 900,
    aspectRatio: "21:9",
    startedAt: new Date().toISOString(),
    progress: {
      stage: "GENERATING",
      imageSteps: [2, 1, 0, 0],
      sequence: 1,
      generatedImages: 1,
      reviewedImages: 0,
      savedImages: 0,
      updatedAt: new Date().toISOString()
    }
  };
  await page.route("**/api/generation/tasks/task-stage-layout", (route) => fulfillData(route, { task, images: [] }));
  await page.goto("/generate?taskId=task-stage-layout");
  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    const cards = page.getByRole("status", { name: /第 \d+ 张图片正在生成/ });
    await expect(cards).toHaveCount(4);
    await expect(page.getByRole("region", { name: "任务进度" })).toContainText("已接收 1 / 4 张");
    for (const card of await cards.all()) {
      const fits = await card.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        return (
          element.scrollWidth <= element.clientWidth &&
          element.scrollHeight <= element.clientHeight &&
          [...element.querySelectorAll("p, canvas")].every((child) => {
            const rect = child.getBoundingClientRect();
            return (
              rect.left >= bounds.left &&
              rect.right <= bounds.right &&
              rect.top >= bounds.top &&
              rect.bottom <= bounds.bottom &&
              child.scrollWidth <= child.clientWidth
            );
          })
        );
      });
      expect(fits).toBe(true);
    }
    await expect(page.getByRole("progressbar")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath(`generation-core-${width}.png`), fullPage: true });
  }
});

test("生成卡片的流体光核只在处理中播放，支持减少动态效果", async ({ page }, testInfo) => {
  await setupApiMocks(page);
  const task = {
    ...createTask("task-stage-motion", "生成卡片光核反馈", "RUNNING"),
    quantity: 4,
    startedAt: new Date().toISOString(),
    progress: {
      stage: "GENERATING",
      imageSteps: [2, 1, 0, 0],
      sequence: 1,
      generatedImages: 1,
      reviewedImages: 0,
      savedImages: 0,
      updatedAt: new Date().toISOString()
    }
  };
  await page.route("**/api/generation/tasks/task-stage-motion", (route) => fulfillData(route, { task, images: [] }));
  await page.clock.install({ time: new Date("2026-09-25T12:00:00Z") });
  await page.clock.pauseAt(new Date("2026-09-25T12:00:01Z"));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/generate?taskId=task-stage-motion");
  const active = page.getByRole("status", { name: "第 2 张图片正在生成" });
  const cores = page.getByRole("status", { name: /第 \d+ 张图片正在生成/ }).locator("canvas");
  const frames = () => cores.evaluateAll((nodes: HTMLCanvasElement[]) => nodes.map((canvas) => canvas.toDataURL()));
  await expect(cores).toHaveCount(4);
  await active.scrollIntoViewIfNeeded();
  await expect(active).toHaveText("第 2 张等待模型返回");
  await expect(cores.nth(1)).toBeVisible();
  const before = await frames();
  const bounds = await active.boundingBox();
  await page.screenshot({ path: testInfo.outputPath("generation-motion-start.png"), fullPage: true });
  await page.clock.runFor(500);
  const after = await frames();
  expect(after[0]).not.toBe(before[0]);
  expect(after[1]).not.toBe(before[1]);
  expect(after.slice(2)).toEqual(before.slice(2));
  expect(await active.boundingBox()).toEqual(bounds);
  await expect(page.getByRole("progressbar")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("generation-motion-later.png"), fullPage: true });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.clock.runFor(100);
  const reduced = await frames();
  await page.clock.runFor(500);
  expect(await frames()).toEqual(reduced);
  await expect(active.getByText("等待模型返回", { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("generation-motion-reduced.png"), fullPage: true });
});

test("生成任务覆盖创建、轮询、成功和失败状态", async ({ page }) => {
  const successState = await setupApiMocks(page, { generationOutcome: "success" });

  await page.goto("/generate");
  await page.getByRole("textbox", { name: "图片描述", exact: true }).fill("电影感茶杯广告图，薄荷色轮廓光");
  await page.getByRole("button", { name: "发送生成" }).first().click();
  await expect(page.locator(".chat-image-card img").first()).toBeVisible({
    timeout: 8_000
  });
  await expect(page).toHaveURL((url) => url.pathname === "/chat/conversation-task-e2e");
  await expect(page.locator(".chat-image-card img")).toHaveCount(1);
  await page.reload();
  await expect(page.locator(".chat-image-card img")).toHaveCount(1);
  await expect(page.locator(".chat-user-message")).toContainText("电影感茶杯广告图，薄荷色轮廓光");
  expect(successState.generationTaskPolls).toBeGreaterThanOrEqual(2);

  const failedPage = await page.context().newPage();
  await setupApiMocks(failedPage, { generationOutcome: "failed" });
  await failedPage.goto("/generate");
  await failedPage.getByRole("textbox", { name: "图片描述", exact: true }).fill("触发失败场景的广告图");
  await failedPage.getByRole("button", { name: "发送生成" }).first().click();
  await expect(
    failedPage.locator(".chat-task-error").filter({ hasText: "模型服务暂时不可用，请稍后重试。" })
  ).toBeVisible({
    timeout: 8_000
  });
  await failedPage.close();
});

test("生成任务轮询短暂失败后无需刷新也会继续显示结果", async ({ page }) => {
  const completion = deferred();
  const state = await setupApiMocks(page);
  let taskPolls = 0;
  await page.route("**/api/generation/tasks/task-e2e", async (route) => {
    taskPolls += 1;
    if (taskPolls === 1) {
      await fulfillError(route, "Temporary task polling failure", 503);
      return;
    }
    await completion.promise;
    const createdTask = state.tasks.find((task) => task.id === "task-e2e")!;
    await fulfillData(route, {
      task: { ...createdTask, status: "SUCCEEDED", completedAt: now, updatedAt: now },
      images: [createGeneratedImage("image-e2e", "task-e2e")]
    });
  });

  await page.goto("/generate");
  await page.getByRole("textbox", { name: "图片描述", exact: true }).fill("电影感茶杯广告图，薄荷色轮廓光");
  const taskResponse = page.waitForResponse((response) => {
    const request = response.request();
    return request.method() === "POST" && new URL(request.url()).pathname === "/api/generation/tasks";
  });
  await page.getByRole("button", { name: "发送生成" }).first().click();
  await taskResponse;
  await expect.poll(() => taskPolls).toBeGreaterThanOrEqual(2);
  await expect(page.getByRole("status", { name: "第 1 张图片正在生成" })).toBeVisible();

  completion.resolve();
  await expect(page.locator(".chat-image-card img")).toHaveCount(1, { timeout: 10_000 });
  await expect(page.locator(".chat-image-card img").first()).toBeVisible();
  await expect(page.getByRole("status", { name: "第 1 张图片正在生成" })).toBeHidden();
});

test("生成中切到历史页后会继续同步任务直到显示结果", async ({ page }) => {
  const state = await setupApiMocks(page, { generationOutcome: "historyCompletesAfterNavigation" });

  await page.goto("/generate");
  await page.getByRole("textbox", { name: "图片描述", exact: true }).fill("电影感茶杯广告图，薄荷色轮廓光");
  await page.getByRole("button", { name: "发送生成" }).first().click();
  await expect(page.getByRole("status", { name: "第 1 张图片正在生成" })).toBeVisible();

  await page.goto("/history");
  await page.getByRole("button", { name: "任务", exact: true }).click();
  await expect(page.getByText("电影感茶杯广告图，薄荷色轮廓光").first()).toBeVisible();
  await expect(page.getByAltText("历史生成图片")).toHaveCount(0);

  await expect(page.getByAltText("历史生成图片")).toHaveCount(1, { timeout: 10_000 });
  await expect(page.getByText("已完成").first()).toBeVisible();
  expect(state.historyBatchRequests.length).toBeGreaterThanOrEqual(2);
});

test("历史、收藏、下载、删除和再次生成链路可回归", async ({ page }) => {
  const state = await setupApiMocks(page);

  await page.goto("/history");
  await page.getByRole("button", { name: "任务", exact: true }).click();
  await page.getByRole("button", { name: "再次生成" }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/chat" && !url.searchParams.has("prompt"));
  await expect(page.getByRole("textbox", { name: "图片描述", exact: true })).toHaveValue(/半透明智能相机/);

  await page.goto("/history");
  await page.getByRole("button", { name: "任务", exact: true }).click();
  await page.getByRole("button", { name: "切换收藏" }).click();
  await page.goto("/favorites");
  await page.getByRole("button", { name: "查看收藏第 1 张图片详情" }).click();
  const favoriteDetails = page.getByRole("dialog", { name: "收藏图片详情" });
  await expect(favoriteDetails).toBeVisible();
  await favoriteDetails.getByRole("button", { name: "取消收藏" }).click();
  await page.getByRole("dialog", { name: "确认取消收藏？" }).getByRole("button", { name: "取消收藏" }).click();
  await expect(page.getByText("已取消收藏。")).toBeVisible();

  await page.goto("/history");
  await page.getByRole("button", { name: "任务", exact: true }).click();
  await page.getByRole("button", { name: "下载图片" }).click();
  await expect.poll(() => state.downloadRequests).toBe(1);
  await page.getByRole("button", { name: "删除图片" }).click();
  await page
    .getByRole("dialog", { name: "确认删除图片？", exact: true })
    .getByRole("button", { name: "删除图片" })
    .click();
  await expect(page.getByText("图片已删除。")).toBeVisible();
  expect(state.images.some((image) => image.id === "image-history")).toBe(false);
});

test("收藏与历史任务可以加载后续页，活动任务轮询不会清掉已加载内容", async ({ page }) => {
  const state = await setupApiMocks(page);
  state.images = Array.from({ length: 51 }, (_, index) => ({
    ...createGeneratedImage(`favorite-page-${index + 1}`, "task-history"),
    favorite: true
  }));

  await page.goto("/favorites");
  await expect(page.getByRole("listitem")).toHaveCount(50);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(page.getByRole("listitem")).toHaveCount(51);

  state.tasks = Array.from({ length: 52 }, (_, index) =>
    createTask(`history-page-${index + 1}`, `分页历史任务 ${index + 1}`, index === 0 ? "RUNNING" : "SUCCEEDED")
  );
  state.images = [createGeneratedImage("history-pagination-image", state.tasks[0].id)];

  await page.goto("/history");
  await page.getByRole("button", { name: "任务", exact: true }).click();
  await page.getByRole("button", { name: /加载更多任务/ }).scrollIntoViewIfNeeded();
  await expect(page.getByText("分页历史任务 52", { exact: true })).toBeVisible();
  const listRequestsAfterLoadingMore = state.historyTaskListRequests;
  await expect.poll(() => state.historyBatchRequests.length, { timeout: 5000 }).toBeGreaterThan(1);
  await expect(page.getByText("分页历史任务 52", { exact: true })).toBeVisible();
  expect(state.historyTaskListRequests).toBe(listRequestsAfterLoadingMore);
});

test("收藏页支持检索、项目筛选、排序、详情操作和移动图片", async ({ page }, testInfo) => {
  const state = await setupApiMocks(page);
  state.projects = [
    {
      id: "project-lighting",
      userId: creatorUser.id,
      name: "灯光试验",
      description: "产品摄影测试",
      coverImageId: null,
      coverThumbnailUrl: null,
      imageCount: 1,
      createdAt: now,
      updatedAt: now,
      archivedAt: null
    }
  ];
  state.images = [
    createFavoriteImage("favorite-newest", "蓝调棚拍相机", "2026-07-03T08:00:00.000Z", "project-lighting"),
    createFavoriteImage("favorite-oldest", "蓝色玻璃杯静物", "2026-07-01T08:00:00.000Z"),
    createFavoriteImage("favorite-middle", "暖色光线相机", "2026-07-02T08:00:00.000Z")
  ];

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto("/favorites");
  await expect(page.getByRole("listitem")).toHaveCount(3);
  await page.screenshot({ path: testInfo.outputPath("favorites-desktop.png"), fullPage: true });

  const prompts = page.getByRole("button", { name: /查看收藏第 \d+ 张图片详情/ });
  await expect(prompts).toHaveText(["蓝调棚拍相机", "暖色光线相机", "蓝色玻璃杯静物"]);
  await page.getByRole("combobox", { name: "收藏排序" }).selectOption("oldest");
  await expect(page).toHaveURL(/sort=oldest/);
  await expect(prompts).toHaveText(["蓝色玻璃杯静物", "暖色光线相机", "蓝调棚拍相机"]);

  await page.getByRole("textbox", { name: "搜索收藏描述" }).fill("玻璃杯");
  await page.getByRole("button", { name: "搜索", exact: true }).click();
  await expect(page).toHaveURL(/q=%E7%8E%BB%E7%92%83%E6%9D%AF/);
  await expect(page.getByRole("listitem")).toHaveCount(1);
  await expect(prompts).toHaveText(["蓝色玻璃杯静物"]);

  await page.getByRole("button", { name: "清除搜索" }).click();
  const categories = page.getByRole("navigation", { name: "收藏分类" });
  await categories.getByRole("button", { name: "灯光试验" }).click();
  await expect(page).toHaveURL(/project=project-lighting/);
  await expect(page.getByRole("listitem")).toHaveCount(1);
  await expect(prompts).toHaveText(["蓝调棚拍相机"]);
  await categories.getByRole("button", { name: "未分组" }).click();
  await expect(page).toHaveURL(/project=ungrouped/);
  await expect(page.getByRole("listitem")).toHaveCount(2);

  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole("combobox", { name: "筛选收藏项目" }).selectOption("project-lighting");
  await expect(page.getByRole("listitem")).toHaveCount(1);
  await page.getByRole("combobox", { name: "筛选收藏项目" }).selectOption("");
  await expect(page.getByRole("listitem")).toHaveCount(3);
  await page.screenshot({ path: testInfo.outputPath("favorites-mobile.png"), fullPage: true });

  await page.getByRole("button", { name: "查看收藏第 1 张图片详情" }).click();
  const details = page.getByRole("dialog", { name: "收藏图片详情" });
  await expect(details).toBeVisible();
  await expect(details.getByText("蓝色玻璃杯静物")).toBeVisible();
  await details.getByRole("combobox", { name: "图片所属项目" }).selectOption("project-lighting");
  await expect(details.locator(".favorites-toast")).toContainText("图片已移入项目。");

  const previewTrigger = details.getByRole("button", { name: "查看收藏原图" });
  await previewTrigger.click();
  const preview = page.getByRole("dialog", { name: "收藏原图预览" });
  await expect(preview).toBeVisible();
  await expect(preview.getByAltText("蓝色玻璃杯静物")).toBeVisible();
  const closePreview = preview.getByRole("button", { name: "关闭大图预览" });
  await expect(closePreview).toBeFocused();
  await closePreview.click({ timeout: 4000 });
  await expect(preview).toBeHidden();
  await expect(details).toBeVisible();
  await expect(previewTrigger).toBeFocused();
  await previewTrigger.click();
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
  await expect(details).toBeVisible();
  await expect(previewTrigger).toBeFocused();

  await details.getByRole("button", { name: "取消收藏" }).click();
  await page.getByRole("dialog", { name: "确认取消收藏？" }).getByRole("button", { name: "取消收藏" }).click();
  await expect(page.getByText("已取消收藏。")).toBeVisible();
  await expect(page.getByRole("listitem")).toHaveCount(2);
});

test("收藏页在手机、平板和桌面视口没有横向溢出", async ({ page }, testInfo) => {
  const state = await setupApiMocks(page);
  state.images = [createFavoriteImage("favorite-responsive", "响应式收藏测试", now)];

  for (const width of [320, 375, 390, 430, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: width < 500 ? 812 : 960 });
    await page.goto("/favorites");
    await expect(page.getByRole("listitem")).toHaveCount(1);
    const horizontalOverflow = await page.evaluate(
      () => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth
    );
    expect(horizontalOverflow, `收藏页在 ${width}px 不应横向溢出`).toBeLessThanOrEqual(2);
    await page.screenshot({ path: testInfo.outputPath(`favorites-${width}.png`), fullPage: true });
  }
});

test("历史页切换项目会取消旧筛选请求并保留最新资产", async ({ page }) => {
  const state = await setupApiMocks(page);
  state.projects = ["a", "b"].map((suffix) => ({
    id: "project-" + suffix,
    userId: creatorUser.id,
    name: "项目 " + suffix.toUpperCase(),
    description: "",
    coverImageId: null,
    coverThumbnailUrl: null,
    imageCount: 1,
    createdAt: now,
    updatedAt: now
  }));
  state.images = ["a", "b"].map((suffix) => ({
    ...createGeneratedImage("project-image-" + suffix, "task-history"),
    projectId: "project-" + suffix
  }));
  const pending = deferred();
  let pendingStarted = false;
  let pendingFinished = false;
  await page.route("**/api/images?*", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("projectId") !== "project-a") return route.fallback();
    pendingStarted = true;
    await pending.promise;
    await fulfillData(route, {
      images: [state.images[0]],
      pageInfo: { offset: 0, limit: 50, total: 1, hasMore: false }
    }).catch(() => undefined);
    pendingFinished = true;
  });

  await page.goto("/history");
  await page.getByText("项目工作台", { exact: true }).click();
  await expect(page.getByRole("link", { name: "详情", exact: true })).toHaveCount(2);
  await page.getByRole("button", { name: "项目 A · 1", exact: true }).click();
  await expect.poll(() => pendingStarted).toBe(true);
  const canceled = page.waitForEvent("requestfailed", {
    predicate: (request) => new URL(request.url()).searchParams.get("projectId") === "project-a"
  });
  await page.getByRole("button", { name: "项目 B · 1", exact: true }).click();
  await canceled;
  await expect(page.getByRole("link", { name: "详情", exact: true })).toHaveAttribute(
    "href",
    "/images/project-image-b"
  );
  pending.resolve();
  await expect.poll(() => pendingFinished).toBe(true);
  await expect(page.getByRole("link", { name: "详情", exact: true })).toHaveAttribute(
    "href",
    "/images/project-image-b"
  );
  await expect(page.getByText("生成历史加载失败，请稍后重试。")).toHaveCount(0);
});

test("历史页慢轮询完成后才安排下一轮请求", async ({ page }) => {
  const state = await setupApiMocks(page);
  state.tasks = [createTask("task-slow", "慢轮询测试任务", "RUNNING")];
  state.images = [];
  const pending = deferred();
  let requests = 0;
  await page.route("**/api/generation/tasks/batch?*", async (route) => {
    requests += 1;
    if (requests === 1) await pending.promise;
    await fulfillData(route, { tasks: state.tasks, images: [] });
  });
  await page.clock.install();
  await page.goto("/history");
  await expect.poll(() => requests).toBe(1);
  await page.clock.fastForward(6000);
  expect(requests).toBe(1);

  pending.resolve();
  await expect.poll(() => requests, { timeout: 5000 }).toBe(2);
});

test("历史页后台暂停轮询并在回到前台时立即恢复", async ({ page }) => {
  const state = await setupApiMocks(page);
  state.tasks = [createTask("task-visibility", "后台暂停测试任务", "RUNNING")];
  state.images = [];
  const pending = deferred();
  let requests = 0;
  await page.route("**/api/generation/tasks/batch?*", async (route) => {
    requests += 1;
    if (requests === 1) await pending.promise;
    await fulfillData(route, { tasks: state.tasks, images: [] }).catch(() => undefined);
  });
  await page.clock.install();
  await page.goto("/history");
  await expect.poll(() => requests).toBe(1);
  const canceled = page.waitForEvent("requestfailed", {
    predicate: (request) => new URL(request.url()).pathname === "/api/generation/tasks/batch"
  });
  await setPageHidden(page, true);
  await canceled;
  pending.resolve();
  await page.clock.fastForward(10_000);
  expect(requests).toBe(1);
  await setPageHidden(page, false);
  await expect.poll(() => requests, { timeout: 1500 }).toBe(2);
  await page.getByRole("button", { name: "任务", exact: true }).click();
  await expect(page.getByText("后台暂停测试任务").first()).toBeVisible();
});

test("历史页多页活动任务按最多 100 个 ID 分批刷新", async ({ page }) => {
  const state = await setupApiMocks(page);
  state.tasks = Array.from({ length: 152 }, (_, index) =>
    createTask("batch-task-" + (index + 1), "批量活动任务 " + (index + 1), "RUNNING")
  );
  state.images = [];

  await page.goto("/history");
  await page.getByRole("button", { name: "任务", exact: true }).click();
  await page.getByRole("button", { name: /加载更多任务/ }).scrollIntoViewIfNeeded();
  await expect(page.getByText("批量活动任务 100", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /加载更多任务/ }).scrollIntoViewIfNeeded();
  await expect(page.getByText("批量活动任务 150", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /加载更多任务/ }).scrollIntoViewIfNeeded();
  await expect(page.getByText("批量活动任务 152", { exact: true })).toBeVisible();
  await expect.poll(() => state.historyBatchRequests.some((ids) => ids.includes("batch-task-152"))).toBe(true);
  expect(state.historyBatchRequests.every((ids) => ids.length > 0 && ids.length <= 100)).toBe(true);
  expect(state.historyBatchRequests.some((ids) => ids.length === 100)).toBe(true);
  expect(new Set(state.historyBatchRequests.flat()).size).toBe(152);
  expect(state.historyTaskListRequests).toBe(4);
});

test("历史页图片支持 hover 预览大图并显示实际比例", async ({ page }) => {
  await setupApiMocks(page);

  await page.goto("/history");
  const previewButton = page.getByRole("button", { name: "预览历史第 1 张生成图片" });
  await previewButton.hover();
  await expect(previewButton.getByText("查看原图")).toBeVisible();

  await previewButton.click();
  const dialog = page.getByRole("dialog", { name: "生成图片大图预览" });
  await expect(dialog).toBeVisible();
  const dialogImage = dialog.getByRole("img", { name: "生成图片大图预览" });
  await expect(dialogImage).toBeVisible();
  await expect.poll(() => dialogImage.evaluate((image) => (image as HTMLImageElement).src)).toBe(fullSizeImageUrl);
  await expect.poll(() => dialogImage.evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBe(1024);
  await expect(dialogImage).toHaveCSS("object-fit", "contain");
  await expect(dialog.getByText("1024 × 1024")).toBeVisible();
  await expect(dialog.getByText("比例 1:1")).toBeVisible();
  await expect(dialog.getByRole("link", { name: "详情" })).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

for (const path of ["/favorites", "/history"]) {
  test(`${path} 长图库只挂载可视卡片，滚动和预览保持完整图片序号`, async ({ page }) => {
    const state = await setupApiMocks(page);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    state.images = Array.from({ length: 500 }, (_, index) => ({
      ...createFavoriteImage(`windowed-${index}`, `长图库 ${index + 1}`, now),
      width: [768, 1024, 1536][index % 3]
    }));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => Reflect.deleteProperty(window, "IntersectionObserver"));
    await page.goto(path);
    const history = path === "/history";
    const library = history ? page.getByRole("dialog", { name: "图片库", exact: true }) : page.locator("html");
    const grid = library.getByRole("list", { name: history ? "历史图片" : "收藏图片", exact: true });
    const cards = grid.getByRole("listitem");
    await expect(cards).toHaveCount(50);
    for (let loaded = 50; loaded < 500; loaded += 50) {
      const button = library.getByRole("button", {
        name: new RegExp(history ? `加载更多资产（已载入 ${loaded}/` : `加载更多（已显示 ${loaded}/`)
      });
      await button.click();
      if (loaded < 450) {
        await expect(
          library.getByRole("button", {
            name: new RegExp(history ? `加载更多资产（已载入 ${loaded + 50}/` : `加载更多（已显示 ${loaded + 50}/`)
          })
        ).toBeVisible();
      }
    }
    await expect(cards.first()).toHaveAttribute("aria-setsize", "500");
    const scrollTo = async (fraction: number) => {
      await library.evaluate((element, fraction) => {
        const target = element.tagName === "HTML" ? document.scrollingElement! : element;
        target.scrollTo({ top: (target.scrollHeight - target.clientHeight) * fraction, behavior: "instant" });
      }, fraction);
    };
    for (const fraction of [0, 0.5, 1, 0]) {
      await scrollTo(fraction);
      await expect.poll(() => cards.count()).toBeGreaterThan(0);
      await expect.poll(() => cards.count()).toBeLessThan(70);
      await expect
        .poll(() =>
          cards.evaluateAll((elements) => {
            const dialog = elements[0]?.closest("dialog");
            const bounds = dialog?.getBoundingClientRect();
            return elements.some((element) => {
              const rect = element.getBoundingClientRect();
              return rect.bottom > (bounds?.top ?? 0) && rect.top < (bounds?.bottom ?? window.innerHeight);
            });
          })
        )
        .toBe(true);
    }
    for (const width of [768, 1440, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect
        .poll(() => library.evaluate((element) => element.scrollWidth - element.clientWidth))
        .toBeLessThanOrEqual(2);
      await expect.poll(() => cards.count()).toBeLessThan(100);
    }
    await scrollTo(0.5);
    let position = 0;
    await expect
      .poll(async () => {
        position = await grid.evaluate((element) => {
          const dialog = element.closest("dialog");
          const bounds = dialog?.getBoundingClientRect();
          const top = bounds?.top ?? 0;
          const bottom = bounds?.bottom ?? window.innerHeight;
          const card = [...element.querySelectorAll<HTMLElement>("[aria-posinset]")].find((item) => {
            const rect = item.getBoundingClientRect();
            return rect.top >= top && rect.bottom <= bottom;
          });
          return Number(card?.getAttribute("aria-posinset") ?? 0);
        });
        return position;
      })
      .toBeGreaterThan(100);
    const trigger = grid.getByRole("button", {
      name: `${history ? "预览历史" : "预览收藏"}第 ${position} 张生成图片`,
      exact: true
    });
    await expect(trigger).toBeVisible();
    const card = trigger.locator("xpath=ancestor::article");
    await expect(card).toHaveAttribute("aria-posinset", String(position));
    const scroll = await library.evaluate((element) =>
      element.tagName === "HTML" ? window.scrollY : element.scrollTop
    );
    await trigger.click();
    const preview = page.getByRole("dialog", { name: history ? "生成图片大图预览" : "收藏原图预览", exact: true });
    await expect(preview.getByText(`${position} / 500`, { exact: true })).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(preview.getByText(`${position + 1} / 500`, { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    expect(await library.evaluate((element) => (element.tagName === "HTML" ? window.scrollY : element.scrollTop))).toBe(
      scroll
    );
    expect(errors).toEqual([]);
  });
}

test.describe("图库性能采样 @gallery-performance", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  for (const count of [50, 200, 500]) {
    test(`连续浏览 ${count} 张图片`, async ({ page, context }, testInfo) => {
      test.skip(process.env.GALLERY_PERF !== "1", "设置 GALLERY_PERF=1 运行浏览器性能采样");
      test.setTimeout(120_000);
      const state = await setupApiMocks(page);
      state.images = Array.from({ length: count }, (_, index) =>
        createFavoriteImage(`perf-${index}`, `图库性能样本 ${index + 1}`, now)
      );
      const cdp = await context.newCDPSession(page);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 6 });
      await cdp.send("Performance.enable");
      await page.goto("/favorites");
      const grid = page.getByRole("list", { name: "收藏图片" });
      await expect(grid.getByRole("listitem").first()).toBeVisible();
      for (let loaded = 50; loaded < count; loaded += 50) {
        await page.getByRole("button", { name: new RegExp(`加载更多（已显示 ${loaded}/`) }).click();
        await expect(
          page.getByText(`${Math.min(loaded + 50, count)} / ${count} 张图片`, { exact: true })
        ).toBeVisible();
      }
      await page.evaluate(() => window.scrollTo(0, 0));
      await cdp.send("HeapProfiler.collectGarbage");
      const metrics = await cdp.send("Performance.getMetrics");
      const memory = metrics.metrics.find((metric) => metric.name === "JSHeapUsedSize")!.value;
      const nodes = await grid.locator("*").count();
      const cards = await grid.getByRole("listitem").count();
      const frames = await page.evaluate(async () => {
        const samples: number[] = [];
        const max = document.documentElement.scrollHeight - window.innerHeight;
        const distance = 2400;
        const legDuration = 2000;
        if (max < distance) throw new Error("Gallery is too short for the fixed-distance scroll sample");
        let last = performance.now();
        const start = last;
        await new Promise<void>((resolve) => {
          function step(time: number) {
            samples.push(time - last);
            last = time;
            const elapsed = time - start;
            const progress = Math.min(2, elapsed / legDuration);
            const position = progress <= 1 ? progress : 2 - progress;
            window.scrollTo({
              top: distance * position,
              behavior: "instant"
            });
            if (elapsed < legDuration * 2) requestAnimationFrame(step);
            else resolve();
          }
          requestAnimationFrame(step);
        });
        window.scrollTo({ top: 0, behavior: "instant" });
        return samples.slice(1);
      });
      const interactions: number[] = [];
      for (let sample = 0; sample < 6; sample++) {
        await page.evaluate(() => {
          (window as unknown as { galleryPaint: Promise<number> }).galleryPaint = new Promise((resolve) => {
            document.addEventListener(
              "click",
              (event) => {
                const start = event.timeStamp;
                requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - start)));
              },
              { once: true, capture: true }
            );
          });
        });
        await page.getByRole("button", { name: "第 1 张图片的更多操作", exact: true }).click();
        interactions.push(
          await page.evaluate(() => (window as unknown as { galleryPaint: Promise<number> }).galleryPaint)
        );
        await page.keyboard.press("Escape");
      }
      const percentile = (values: number[], p: number) =>
        [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * p)];
      const result = {
        count,
        cards,
        nodes,
        heapMiB: memory / 1024 / 1024,
        frameP95: percentile(frames, 0.95),
        slowFrames: frames.filter((time) => time > 32).length,
        frames: frames.length,
        interactionMedian: percentile(interactions, 0.5),
        interactionP95: percentile(interactions, 0.95)
      };
      console.log("GALLERY_PERF", JSON.stringify(result));
      await testInfo.attach(`gallery-${count}.json`, {
        body: JSON.stringify(result, null, 2),
        contentType: "application/json"
      });
      if (count === 500) await page.screenshot({ path: testInfo.outputPath("gallery-500.png") });
    });
  }
});

test("图片库跨视口布局、预览滚动恢复与资产分页相互独立", async ({ page }, testInfo) => {
  const state = await setupApiMocks(page);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  // 在不支持 IntersectionObserver 的环境下，验证手动分页和删除后的偏移量。
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, "IntersectionObserver");
  });
  state.images = Array.from({ length: 52 }, (_, i) => ({
    ...createGeneratedImage(`library-${i}`, i === 51 ? "task-history" : "task-old"),
    width: [1024, 768, 1536][i % 3]
  }));
  await page.goto("/history");
  const library = page.getByRole("dialog", { name: "图片库" });
  const cards = library.getByRole("listitem");
  await expect(cards).toHaveCount(50);
  for (const width of [320, 375, 390, 430, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: width < 500 ? 812 : 960 });
    await expect
      .poll(() => library.evaluate((element) => element.scrollWidth - element.clientWidth))
      .toBeLessThanOrEqual(1);
    await expect
      .poll(() =>
        cards.evaluateAll((elements) => {
          const boxes = elements.map((element) => element.getBoundingClientRect());
          return boxes.filter((box) => box.top === boxes[0].top).length;
        })
      )
      .toBe(width < 600 ? 2 : width === 768 ? 3 : width === 1024 ? 4 : 5);
    await page.screenshot({ path: testInfo.outputPath(`library-${width}.png`) });
  }
  await library.getByRole("button", { name: "任务", exact: true }).click();
  await expect(library.getByAltText("历史生成图片")).toHaveCount(1);
  await library.getByRole("button", { name: "图片", exact: true }).click();
  await expect(cards).toHaveCount(50);
  await expect(cards.first().getByRole("link")).toHaveAttribute("href", "/images/library-0");
  const trigger = library.getByRole("button", { name: "预览历史第 42 张生成图片" });
  await trigger.scrollIntoViewIfNeeded();
  const scroll = await library.evaluate((node) => node.scrollTop);
  expect(scroll).toBeGreaterThan(0);
  await trigger.click();
  const preview = page.getByRole("dialog", { name: "生成图片大图预览" });
  await page.keyboard.press("ArrowRight");
  await expect(preview.getByText("43 / 50")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  expect(await library.evaluate((node) => node.scrollTop)).toBe(scroll);
  await cards
    .last()
    .getByRole("button", { name: /更多操作/ })
    .click();
  await page.getByRole("dialog", { name: "图片操作" }).getByRole("button", { name: "删除图片" }).click();
  await page.getByRole("dialog", { name: "确认删除图片？" }).getByRole("button", { name: "删除图片" }).click();
  await expect(cards).toHaveCount(49);
  await library.getByRole("button", { name: /加载更多资产/ }).click();
  await expect(cards).toHaveCount(51);
  await expect(cards.last().getByRole("link")).toHaveAttribute("href", "/images/library-51");
  expect(pageErrors).toEqual([]);
});

test.describe("移动图片浏览", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test("触控切图、双击、双指缩放和拖动互不干扰，弹窗逐层返回", async ({ page }, testInfo) => {
    const state = await setupApiMocks(page);
    state.images = [createGeneratedImage("first", "task-history"), createGeneratedImage("last", "task-history")];
    const client = await page.context().newCDPSession(page);
    async function touch(type: "touchStart" | "touchMove" | "touchEnd", ...positions: number[]) {
      await client.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: positions.map((x, id) => ({ x, y: 375, id }))
      });
    }
    async function drag(from: number, to: number) {
      await touch("touchStart", from);
      await touch("touchMove", to);
      await touch("touchEnd");
    }
    await page.goto("/history");
    const trigger = page.getByRole("button", { name: "预览历史第 1 张生成图片" });
    await trigger.tap();
    const preview = page.getByRole("dialog", { name: "生成图片大图预览" });
    const image = preview.getByRole("img", { name: "生成图片大图预览" });
    const close = preview.getByRole("button", { name: "关闭大图预览" });
    await expect(close).toBeFocused();
    await expect(preview.getByRole("button", { name: "上一张" })).toBeDisabled();
    await expect(image).toHaveAttribute("src", fullSizeImageUrl);
    await page.screenshot({ path: testInfo.outputPath("preview.png") });
    await drag(86, 292);
    await expect(preview.getByText("1 / 2")).toBeVisible();
    await drag(294, 80);
    await expect(preview.getByText("2 / 2")).toBeVisible();
    await expect(preview.getByRole("button", { name: "下一张" })).toBeDisabled();
    await expect(preview.getByRole("link", { name: "详情" })).toHaveAttribute("href", "/images/last");
    await page.touchscreen.tap(195, 422);
    await expect(close).toBeHidden();
    await page.touchscreen.tap(195, 422);
    await expect(close).toBeVisible();
    await page.touchscreen.tap(195, 422);
    await page.touchscreen.tap(195, 422);
    await expect(preview.getByText("200%")).toBeVisible();
    const x = await image.evaluate((element) => element.getBoundingClientRect().left);
    await drag(110, 250);
    await expect.poll(() => image.evaluate((element) => element.getBoundingClientRect().left)).toBeGreaterThan(x);
    await expect(preview.getByText("2 / 2")).toBeVisible();
    await page.touchscreen.tap(195, 422);
    await page.touchscreen.tap(195, 422);
    await expect(preview.getByText("200%")).toBeHidden();
    await touch("touchStart", 160, 230);
    await touch("touchMove", 80, 310);
    await touch("touchEnd");
    await expect.poll(() => image.evaluate((element) => element.getBoundingClientRect().width)).toBeGreaterThan(780);
    await expect(preview.getByText("2 / 2")).toBeVisible();
    await preview.getByRole("button", { name: "上一张" }).tap();
    await expect(preview.getByText("1 / 2")).toBeVisible();
    await expect.poll(() => image.evaluate((element) => element.getBoundingClientRect().width)).toBe(390);
    await preview.getByRole("button", { name: "添加收藏" }).tap();
    await expect(preview.getByRole("button", { name: "取消收藏" })).toBeVisible();
    const more = preview.getByRole("button", { name: "更多操作" });
    await more.tap();
    const sheet = page.getByRole("dialog", { name: "图片操作" });
    await expect(sheet).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("sheet.png") });
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
    await expect(more).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(preview).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(page.getByRole("dialog", { name: "图片库" })).toBeVisible();
  });

  test("收藏操作菜单可复制提示词、下载和确认删除，取消后保留图片", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const state = await setupApiMocks(page);
    state.projects = [
      {
        id: "project-mobile",
        userId: creatorUser.id,
        name: "手机作品",
        description: "",
        coverImageId: null,
        coverThumbnailUrl: null,
        imageCount: 0,
        createdAt: now,
        updatedAt: now
      }
    ];
    state.images = [
      createFavoriteImage("mobile-a", "江面上的一叶小舟", now),
      createFavoriteImage("mobile-b", "晨光", now)
    ];
    await page.goto("/favorites");
    const menu = page.getByRole("button", { name: "第 1 张图片的更多操作" });
    await menu.tap();
    const sheet = page.getByRole("dialog", { name: "图片操作" });
    await sheet.getByRole("button", { name: "复制提示词" }).tap();
    await expect(sheet.getByText("提示词已复制。")).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("江面上的一叶小舟");
    await sheet.getByRole("combobox", { name: "移动到项目" }).selectOption("project-mobile");
    await expect.poll(() => state.images.find((image) => image.id === "mobile-a")?.projectId).toBe("project-mobile");
    await expect(sheet).toBeHidden();
    await menu.tap();
    await sheet.getByRole("button", { name: "下载原图" }).tap();
    await expect.poll(() => state.downloadRequests).toBe(1);
    await page.getByRole("button", { name: "预览收藏第 1 张生成图片" }).tap();
    const preview = page.getByRole("dialog", { name: "收藏原图预览" });
    await preview.getByRole("button", { name: "下一张" }).tap();
    await expect(preview.getByAltText("晨光")).toBeVisible();
    const confirm = page.getByRole("dialog", { name: "确认删除图片？" });
    for (const choice of ["取消", "删除图片"]) {
      await preview.getByRole("button", { name: "更多操作" }).tap();
      await sheet.getByRole("button", { name: "删除图片" }).tap();
      expect(state.images).toHaveLength(2);
      await confirm.getByRole("button", { name: choice, exact: true }).tap();
    }
    await expect(preview).toBeHidden();
    await expect(page.getByRole("listitem")).toHaveCount(1);
    expect(state.images.map((image) => image.id)).toEqual(["mobile-a"]);
    await menu.tap();
    await sheet.getByRole("button", { name: "复用生成参数" }).tap();
    await expect(page.getByRole("textbox", { name: "图片描述", exact: true })).toHaveValue("江面上的一叶小舟");
  });
});

test("套餐、订单和支付沙箱链路可回归", async ({ page }) => {
  await setupApiMocks(page);

  await page.goto("/pricing");
  await expect(page.getByRole("heading", { name: "积分套餐" })).toBeVisible();
  await page.getByRole("button", { name: "购买积分" }).first().click();
  await expect(page.getByText(/订单已支付，支付后余额为/)).toBeVisible();

  await page.goto("/orders?paid=1");
  await expect(page.getByText("支付完成回跳成功。我们正在等待支付平台回调")).toBeVisible();
  await page.getByRole("button", { name: "继续支付" }).first().click();
  await expect(page.getByText("订单已支付成功，当前余额已同步到账。")).toBeVisible();
});

test("账户工作区可切换资料、积分、安全和设备模块", async ({ page }) => {
  await setupApiMocks(page);

  await page.goto("/account");
  await expect(page.getByRole("heading", { name: "账户中心" })).toBeVisible();
  await expect(page.locator(".collection-frame-content").getByText("admin@imagora.test")).toBeVisible();
  await expect(page.getByText("980 积分", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "积分流水", exact: true }).click();
  await expect(page.getByRole("heading", { name: "积分流水", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "账户安全" }).click();
  await expect(page.getByRole("heading", { name: "账户安全", exact: true })).toBeVisible();
  await expect(page.locator("input[type=password]")).toHaveCount(0);
  await page.getByRole("button", { name: "修改密码" }).click();
  await expect(page.getByRole("button", { name: "更新密码" })).toBeDisabled();
  await page.getByLabel("修改密码时的当前密码").click();
  await page.getByLabel("修改密码时的当前密码").fill("test-current");
  await page.getByRole("button", { name: "注销账户" }).click();
  await expect(page.getByLabel("确认注销的当前密码")).toHaveValue("");
  await expect(page.getByLabel("修改密码时的当前密码")).toHaveCount(0);
  await page.getByRole("button", { name: "取消" }).click();

  await page.getByRole("button", { name: "登录设备" }).click();
  await expect(page.getByRole("heading", { name: "登录设备", exact: true })).toBeVisible();
  await expect(page.getByText("暂无登录设备记录。")).toBeVisible();
});

test("普通账户更换邮箱时分步输入，自动回填、取消与离开栏目均不保留敏感内容", async ({ page }) => {
  await setupApiMocks(page, { initialSessionUser: creatorUser });
  const replacement = "replacement@imagora.test";
  let submitted = 0;
  let profile = creatorUser;
  await page.route("**/api/users/me", (route) => fulfillData(route, { user: profile }));
  await page.route("**/api/auth/change-email", (route) => {
    submitted++;
    expect(route.request().postDataJSON()).toEqual({ currentPassword: "test-current", newEmail: replacement });
    profile = { ...creatorUser, email: replacement, emailVerifiedAt: null };
    return fulfillData(route, { user: profile });
  });
  await page.goto("/account");
  const security = page.getByRole("button", { name: "账户安全" });
  const securityPanel = page.getByRole("region", { name: "账户安全", exact: true });
  const edit = page.getByRole("button", { name: "修改邮箱" });
  const email = page.getByLabel("新邮箱地址");
  const password = page.getByLabel("更换邮箱时的当前密码");
  const next = page.getByRole("button", { name: "下一步" });
  const save = page.getByRole("button", { name: "更新邮箱" });
  await security.click();
  await expect(securityPanel).toBeVisible();
  await expect(page.locator("header")).toContainText(creatorUser.email);
  await expect(page.locator("body")).not.toContainText(adminUser.email);
  await expect(securityPanel.locator("input")).toHaveCount(0);
  await edit.click();
  await expect(email).toHaveValue("");
  await expect(securityPanel.locator("input[type=password]")).toHaveCount(0);
  // 模拟未聚焦时的表单回填，只使用虚构测试数据。
  await email.evaluate((field, value) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }, adminUser.email);
  await expect(email).toHaveValue("");
  await expect(next).toBeDisabled();
  await email.click();
  await email.fill(replacement);
  await next.click();
  await expect(email).toHaveCount(0);
  await expect(password).toHaveValue("");
  await expect(page.getByRole("button", { name: "显示密码" })).toHaveCount(0);
  await password.click();
  await password.fill("not-submitted");
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await edit.click();
  await expect(email).toHaveValue("");
  await email.click();
  await email.fill(replacement);
  await page.getByRole("button", { name: "个人资料" }).click();
  await security.click();
  await expect(email).toHaveCount(0);
  await edit.click();
  await expect(email).toHaveValue("");
  await email.click();
  await email.fill(replacement);
  await next.click();
  await expect(password).toHaveValue("");
  await expect(save).toBeDisabled();
  expect(submitted).toBe(0);
  await password.click();
  await password.fill("test-current");
  await save.click();
  await expect(page.locator("header")).toContainText(replacement);
  await expect(securityPanel.locator("input")).toHaveCount(0);
  expect(submitted).toBe(1);
});

test("账户页同步到另一账号时丢弃前一账号的编辑内容和页头邮箱", async ({ page }) => {
  await setupApiMocks(page);
  let profile = adminUser;
  await page.route("**/api/users/me", (route) => fulfillData(route, { user: profile }));
  await page.goto("/account");
  await expect(page.locator("header")).toContainText(adminUser.email);
  const security = page.getByRole("button", { name: "账户安全" });
  const edit = page.getByRole("button", { name: "修改邮箱" });
  const email = page.getByLabel("新邮箱地址");
  await security.click();
  await edit.click();
  await email.click();
  await email.fill("private-draft@example.test");
  await page.getByRole("button", { name: "下一步" }).click();
  const password = page.getByLabel("更换邮箱时的当前密码");
  await password.click();
  await password.fill("previous-draft");
  profile = creatorUser;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator("header")).toContainText(creatorUser.email);
  await expect(page.locator("body")).not.toContainText(adminUser.email);
  await expect(page.locator("body")).not.toContainText("private-draft@example.test");
  await expect(password).toHaveCount(0);
  await security.click();
  await edit.click();
  await expect(email).toHaveValue("");
});

test("账户页恢复期间不显示旧资料，迟到的邮箱修改响应不会覆盖新账号", async ({ page }) => {
  await setupApiMocks(page);
  const profileGate = deferred();
  const updateGate = deferred();
  const pendingEmail = "old-draft@imagora.test";
  let switched = false;
  await page.route("**/api/users/me", async (route) => {
    if (!switched) return fulfillData(route, { user: adminUser });
    await profileGate.promise;
    return fulfillData(route, { user: creatorUser });
  });
  await page.route("**/api/auth/change-email", async (route) => {
    await updateGate.promise;
    return fulfillData(route, { user: { ...adminUser, email: pendingEmail } });
  });
  await page.goto("/account");
  const header = page.locator("header");
  await expect(header).toContainText(adminUser.email);
  await page.getByRole("button", { name: "账户安全" }).click();
  await page.getByRole("button", { name: "修改邮箱" }).click();
  const email = page.getByLabel("新邮箱地址");
  await email.click();
  await email.fill(pendingEmail);
  await page.getByRole("button", { name: "下一步" }).click();
  const password = page.getByLabel("更换邮箱时的当前密码");
  await password.click();
  await password.fill("synthetic-input");
  const updateStarted = page.waitForRequest("**/api/auth/change-email");
  await page.getByRole("button", { name: "更新邮箱" }).click();
  await updateStarted;
  try {
    await setPageHidden(page, true);
    switched = true;
    const profileStarted = page.waitForRequest("**/api/users/me");
    await setPageHidden(page, false);
    await profileStarted;
    await expect(page.locator("body")).not.toContainText(adminUser.email);
    await expect(password).toHaveCount(0);
    const updateFinished = page.waitForResponse("**/api/auth/change-email");
    updateGate.resolve();
    await (await updateFinished).finished();
    await expect(page.getByRole("status").filter({ hasText: "账户信息加载中" })).toBeVisible();
    await expect(page.locator("body")).not.toContainText(pendingEmail);
  } finally {
    updateGate.resolve();
    profileGate.resolve();
  }
  await expect(header).toContainText(creatorUser.email);
  await expect(page.locator(".collection-frame-content")).toContainText(creatorUser.email);
  await expect(page.locator("body")).not.toContainText(pendingEmail);
});

test("恢复账户资料失败后进入订单页不沿用上一账号的邮箱", async ({ page }) => {
  await setupApiMocks(page, { initialSessionUser: creatorUser });
  let switched = false;
  await page.route("**/api/users/me", (route) =>
    switched ? fulfillError(route, "Profile unavailable", 503) : fulfillData(route, { user: adminUser })
  );
  await page.goto("/account");
  await expect(page.locator("header")).toContainText(adminUser.email);
  switched = true;
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  await expect(page.getByRole("button", { name: "重新加载账户" })).toBeVisible();
  await expect(page.locator("body")).not.toContainText(adminUser.email);
  await page.getByRole("link", { name: "订单记录", exact: true }).click();
  await expect(page).toHaveURL("/orders");
  await expect(page.locator("header")).toContainText(creatorUser.email);
  await expect(page.locator("header")).not.toContainText(adminUser.email);
});

test("用户表格按全量条件查询、排序、分页并在请求失败后重试", async ({ page }) => {
  await setupApiMocks(page);
  const users = Array.from({ length: 35 }, (_, i) => ({
    ...creatorUser,
    id: `member-${i + 1}`,
    email: `member-${i + 1}@imagora.test`,
    nickname: `创作者 ${i + 1}`,
    balance: i + 1,
    status: i === 34 ? "SUSPENDED" : "ACTIVE",
    emailVerifiedAt: i === 34 ? null : now
  }));
  let failOnce = true;
  await page.route("**/api/admin/users?*", async (route) => {
    if (failOnce) {
      failOnce = false;
      return fulfillError(route, "Loading failed", 500);
    }
    const query = new URL(route.request().url()).searchParams;
    const offset = Number(query.get("offset"));
    const limit = Number(query.get("limit"));
    const rows = users.filter(
      (user) =>
        (!query.has("role") || user.role === query.get("role")) &&
        (!query.has("status") || user.status === query.get("status")) &&
        (!query.has("emailVerified") || String(Boolean(user.emailVerifiedAt)) === query.get("emailVerified")) &&
        user.id.includes(query.get("search") ?? "")
    );
    if (query.get("sortBy") === "balance" && query.get("direction") === "desc") rows.reverse();
    await fulfillData(route, { users: rows.slice(offset, offset + limit), total: rows.length });
  });
  await page.goto("/admin?section=users");
  await page.getByRole("button", { name: "重试", exact: true }).click();
  const table = page.getByRole("table", { name: "用户列表" });
  const pager = page.getByRole("navigation", { name: "用户分页" });
  await expect(pager).toContainText("1–10 / 共 35 人");
  await expect(pager.getByRole("button", { name: "上一页" })).toBeDisabled();
  await pager.getByRole("button", { name: "下一页" }).click();
  await expect(table).toContainText(users[10].email);
  await pager.getByLabel("跳转页码").fill("4");
  await pager.getByRole("button", { name: "跳转" }).click();
  await expect(pager).toContainText("31–35 / 共 35 人");
  await expect(pager.getByRole("button", { name: "下一页" })).toBeDisabled();
  await page.getByLabel("每页条数").selectOption("20");
  await expect(pager).toContainText("1–20 / 共 35 人");
  await table.getByRole("button", { name: "积分余额" }).click();
  await expect(table.getByRole("rowheader").first()).toContainText(users[34].email);
  await pager.getByRole("button", { name: "第 2 页" }).click();
  await expect(pager).toContainText("21–35 / 共 35 人");
  await page.getByLabel("角色筛选").selectOption("USER");
  await page.getByLabel("状态筛选").selectOption("SUSPENDED");
  await page.getByLabel("邮箱验证筛选").selectOption("false");
  await page.getByLabel("用户搜索").fill("member-35");
  await expect(pager).toContainText("1–1 / 共 1 人");
  await expect(table).toContainText(users[34].email);
  await page.getByLabel("角色筛选").selectOption("ADMIN");
  await expect(page.getByText("暂无符合条件的用户")).toBeVisible();
  await page.getByRole("button", { name: "清空筛选" }).click();
  await expect(pager).toContainText("1–20 / 共 35 人");
  await expect(page.getByLabel("用户搜索")).toHaveValue("");
  await expect(table.getByRole("rowheader").first()).toContainText(users[0].email);
});

test("用户表格确认操作后刷新余额，末页变空后回退并保留筛选", async ({ page }) => {
  await setupApiMocks(page);
  let balance = 980;
  let total = 11;
  await page.route("**/api/admin/users?*", async (route) => {
    const query = new URL(route.request().url()).searchParams;
    const offset = Number(query.get("offset"));
    const rows = [
      { ...adminUser, balance: 0 },
      ...Array.from({ length: 9 }, (_, i) => ({
        ...creatorUser,
        email: `sample${i}@imagora.test`,
        id: `sample${i}`,
        balance: 0
      })),
      { ...creatorUser, balance }
    ];
    await fulfillData(route, { users: rows.slice(offset, Math.min(offset + 10, total)), total });
  });
  await page.route("**/api/admin/users/user-creator/credits/adjust", async (route) => {
    balance += route.request().postDataJSON().amount;
    await fulfillData(route, { account: { balance } });
  });
  await page.route("**/api/admin/users/user-creator/status", async (route) => {
    if (route.request().postDataJSON().status === "SUSPENDED") total = 10;
    await fulfillData(route, { user: { ...creatorUser, status: "SUSPENDED" } });
  });
  await page.goto("/admin?section=users");
  const table = page.getByRole("table", { name: "用户列表" });
  const pager = page.getByRole("navigation", { name: "用户分页" });
  await page.getByLabel("状态筛选").selectOption("ACTIVE");
  await table.getByRole("row").filter({ hasText: adminUser.email }).getByRole("button", { name: "管理" }).click();
  await expect(table.getByText("取消管理员")).toHaveCount(0);
  await pager.getByRole("button", { name: "下一页" }).click();
  const row = table.getByRole("row").filter({ hasText: creatorUser.email }).first();
  await row.getByRole("button", { name: "管理" }).click();
  await table.getByRole("button", { name: "设为管理员" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "确认设为管理员" })).toBeDisabled();
  await dialog.getByRole("button", { name: "取消" }).click();
  await table.getByLabel("调整数量").fill("12");
  await table.getByRole("button", { name: "调整积分" }).click();
  await dialog.getByRole("button", { name: "确认调整" }).click();
  await expect(row).toContainText("992");
  await row.getByRole("button", { name: "管理" }).click();
  await table.getByRole("button", { name: "停用", exact: true }).click();
  await dialog.getByLabel("处理原因").fill("测试账号暂停使用");
  await dialog.getByRole("button", { name: "确认停用" }).click();
  await expect(pager).toContainText("1–10 / 共 10 人");
  await expect(page.getByLabel("状态筛选")).toHaveValue("ACTIVE");
  await expect(table).not.toContainText(creatorUser.email);
});

test("用户表格可直接修改普通用户、本人和其他管理员的余额并核对差额", async ({ page }) => {
  await setupApiMocks(page);
  const rows = [
    { ...creatorUser, balance: 125 },
    { ...adminUser, balance: 0 },
    { ...adminUser, id: "second-admin", email: "second@imagora.test", balance: 88 }
  ];
  await page.route("**/api/admin/users?*", (route) => fulfillData(route, { users: rows, total: rows.length }));
  await page.route("**/api/admin/users/*/credits/adjust", async (route) => {
    const user = rows.find((row) => route.request().url().endsWith(`/${row.id}/credits/adjust`))!;
    const body = route.request().postDataJSON();
    expect(body).toMatchObject({ expectedBalance: user.balance, reason: "测试余额修改", confirm: true });
    expect(body.clientRequestId).toBeTruthy();
    user.balance += body.amount;
    await fulfillData(route, { account: { balance: user.balance } });
  });
  await page.goto("/admin?section=users");
  const table = page.getByRole("table", { name: "用户列表" });
  const dialog = page.getByRole("dialog");
  for (const [index, target] of [0, 1200, 99].entries()) {
    const user = rows[index];
    const row = table.getByRole("row").filter({ hasText: user.email });
    await row.getByRole("button", { name: "修改余额" }).click();
    const input = table.getByLabel("新余额");
    const review = table.getByRole("button", { name: "下一步" });
    if (index === 0) {
      for (const invalid of ["", "-1", "1.5", "125", "100126"]) {
        await input.fill(invalid);
        await expect(review).toBeDisabled();
      }
    }
    await input.fill(String(target));
    await review.click();
    const formatted = target.toLocaleString("zh-CN");
    await expect(dialog).toContainText(`${user.email} 的余额将从 ${user.balance} 积分 变为 ${formatted} 积分`);
    const confirm = dialog.getByRole("button", { name: target === 1200 ? "确认大额调整" : "确认调整" });
    await expect(confirm).toBeDisabled();
    await dialog.getByLabel("处理原因").fill("测试余额修改");
    await confirm.click();
    await expect(dialog).toBeHidden();
    await expect(row.getByRole("cell", { name: formatted, exact: true })).toBeVisible();
  }
});

test("用户表格修改余额遇到并发变动时刷新列表并要求重新核对", async ({ page }) => {
  await setupApiMocks(page);
  const user = { ...creatorUser, balance: 125 };
  await page.route("**/api/admin/users?*", (route) => fulfillData(route, { users: [user], total: 1 }));
  await page.route("**/api/admin/users/user-creator/credits/adjust", async (route) => {
    user.balance = 115;
    await route.fulfill({ status: 409, json: { error: { code: "CONFLICT", message: "积分余额已变化" } } });
  });
  await page.goto("/admin?section=users");
  const table = page.getByRole("table", { name: "用户列表" });
  await table.getByRole("button", { name: "修改余额" }).click();
  await table.getByLabel("新余额").fill("150");
  await table.getByRole("button", { name: "下一步" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("处理原因").fill("测试并发修改");
  await dialog.getByRole("button", { name: "确认调整" }).click();
  await expect(dialog).toBeHidden();
  await expect(table.getByRole("cell", { name: "115", exact: true })).toBeVisible();
  await expect(page.getByText(/本次修改未生效/).first()).toBeVisible();
});

test("用户表格在窄屏上可以筛选和操作长邮箱账号", async ({ page }) => {
  await setupApiMocks(page);
  const user = {
    ...creatorUser,
    nickname: "长昵称".repeat(12),
    email: `${"account".repeat(7)}@imagora.test`,
    balance: 125
  };
  await page.route("**/api/admin/users?*", (route) => fulfillData(route, { users: [user], total: 1 }));
  await page.goto("/admin?section=users");
  const table = page.getByRole("table", { name: "用户列表" });
  const toggle = table.getByRole("button", { name: /^(管理|收起)$/ });
  const measureWidths = () =>
    table.evaluate((node) => ({ table: node.clientWidth, userColumn: node.querySelector("th")!.clientWidth }));
  for (const width of [1440, 1024, 768, 375, 320]) {
    await page.setViewportSize({ width, height: 850 });
    if ((await toggle.getAttribute("aria-expanded")) === "true") await toggle.click();
    const widthsBeforeExpand = await measureWidths();
    await table.getByRole("button", { name: "修改余额" }).click();
    await expect(table.getByLabel("新余额")).toBeFocused();
    await expect.poll(measureWidths).toEqual(widthsBeforeExpand);
    await toggle.click();
    await expect(table.getByRole("button", { name: "调整积分" })).toBeVisible();
    await expect.poll(measureWidths).toEqual(widthsBeforeExpand);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await expect
      .poll(() => table.evaluate((node) => node.parentElement!.scrollWidth <= node.parentElement!.clientWidth))
      .toBe(true);
  }
  await table.getByRole("button", { name: "修改余额" }).click();
  await table.getByLabel("新余额").fill("200");
  await table.getByRole("button", { name: "下一步" }).click();
  const review = page.getByRole("dialog");
  await expect(review).toContainText(user.email);
  expect(await review.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await review.getByRole("button", { name: "取消" }).click();
  await page.getByLabel("用户排序").selectOption("balance:asc");
  await expect(table.getByRole("button", { name: "管理", exact: true })).toBeVisible();
  await table.getByRole("button", { name: "详情" }).click();
  await expect(page.getByRole("dialog", { name: "用户详情" })).toBeVisible();
});

test("管理概览按分类查看指标，直达已付订单和失败任务", async ({ page }) => {
  const state = await setupApiMocks(page);
  state.tasks.push(createTask("task-failed", "生成失败的测试任务", "FAILED"));
  await page.route("**/api/admin/orders?*", (route) => {
    const status = new URL(route.request().url()).searchParams.get("status");
    return fulfillData(route, { orders: state.orders.filter((order) => !status || order.status === status) });
  });
  await page.goto("/admin");
  const table = page.getByRole("table", { name: "分类指标" });
  const alerts = page.getByRole("table", { name: "运营告警" });
  await expect(table.getByRole("rowheader")).toHaveCount(8);
  await page.getByRole("button", { name: "业务数据" }).click();
  await expect(table.getByRole("rowheader")).toHaveCount(4);
  await expect(alerts).toBeHidden();
  await table.getByRole("button", { name: "已付订单" }).click();
  await expect(page.getByLabel("订单状态")).toHaveValue("PAID");
  await expect(page.getByText("IG-E2E-PAID", { exact: true })).toBeVisible();
  await expect(page.getByText("IG-E2E-PENDING", { exact: true })).toBeHidden();
  await page.goBack();
  await expect(page.getByRole("button", { name: "业务数据" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "运行指标" }).click();
  await expect(table.getByRole("rowheader")).toHaveCount(4);
  await expect(alerts).toContainText("2% / 1%");
  const failedTasks = page.waitForRequest(/\/api\/admin\/generation\/tasks\?.*status=FAILED/);
  await table.getByRole("button", { name: "失败任务" }).click();
  await failedTasks;
  await expect(page.getByLabel("任务状态")).toHaveValue("FAILED");
  await expect(page.getByText("生成失败的测试任务")).toBeVisible();
  await expect(page.getByText(state.tasks[0].prompt, { exact: true })).toBeHidden();
});

test("管理概览在窄屏筛选待办，打开异常详情并定位待复核事件", async ({ page }) => {
  const state = await setupApiMocks(page);
  await page.route("**/api/admin/generation/tasks/task-history", (route) =>
    fulfillData(route, { task: state.tasks[0], user: creatorUser, images: state.images })
  );
  await page.setViewportSize({ width: 320, height: 680 });
  await page.goto("/admin");
  await page.getByRole("button", { name: "只看待处理" }).click();
  await expect(page.getByRole("table", { name: "分类指标" }).getByRole("rowheader")).toHaveText(["安全审核"]);
  await expect(page.getByRole("table", { name: "运营告警" })).toBeVisible();
  const incidents = page.getByRole("table", { name: "最近异常" });
  await incidents.getByText(/PROVIDER_TIMEOUT/).click();
  await expect(incidents).toContainText("req-e2e");
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await incidents.getByRole("button", { name: "任务详情" }).click();
  await expect(page.getByRole("dialog", { name: "任务详情" })).toContainText(state.tasks[0].prompt);
  await page.keyboard.press("Escape");
  const reviews = page.waitForRequest(/\/api\/admin\/safety-events\?.*status=REVIEW_REQUIRED/);
  await page.getByRole("button", { name: "去复核" }).click();
  await reviews;
  await expect(page.getByRole("checkbox", { name: "只看待复核" })).toBeChecked();
  const heading = page.getByRole("heading", { name: "安全事件" });
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport({ ratio: 1 });
  await expect(heading).toBeVisible();
  await heading.click({ trial: true });
  await expect(page.getByRole("button", { name: "复核通过" })).toBeVisible();
});

test("管理概览部分加载失败时保留业务数据，恢复后排除已解决异常", async ({ page }) => {
  const state = await setupApiMocks(page);
  state.safetyEvents = [];
  await page.route("**/api/admin/metrics", (route) => fulfillError(route, "指标暂时不可用", 503), { times: 1 });
  await page.goto("/admin");
  await expect(page.getByRole("table", { name: "分类指标" })).toContainText("用户与积分");
  await page.getByRole("button", { name: "只看待处理" }).click();
  await expect(page.getByText("运行指标暂不可用")).toBeVisible();
  await expect(page.getByText("暂无待处理事项")).toBeHidden();
  await page.route("**/api/admin/metrics", (route) =>
    fulfillData(route, {
      http: {},
      domain: {},
      maintenance: {},
      alerts: [],
      alertNotifications: [],
      recentIncidents: [
        {
          id: "resolved",
          status: "RESOLVED",
          message: "已恢复的服务异常",
          area: "generation",
          severity: "warning",
          createdAt: now
        }
      ]
    })
  );
  await page.getByRole("button", { name: "刷新指标" }).click();
  await expect(page.getByText("暂无待处理事项")).toBeVisible();
  await page.getByRole("button", { name: "全部", exact: true }).click();
  await expect(page.getByRole("table", { name: "最近异常" })).toContainText("已恢复的服务异常");
});

test("管理后台关键操作覆盖详情、对账和安全规则", async ({ page }) => {
  const state = await setupApiMocks(page);

  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "管理控制台" })).toBeVisible();
  await expect(page.getByText("生成失败率", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "最近异常", exact: true })).toBeVisible();
  await expect(page.getByText("Provider timeout while generating image.")).toBeVisible();

  await expect.poll(() => state.adminDashboardRequests).toBeGreaterThan(0);
  const initialDashboardRequests = state.adminDashboardRequests;
  await page.getByRole("button", { name: "用户", exact: true }).click();
  await expect(page.getByRole("heading", { name: "用户管理", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "概览", exact: true }).click();
  await page.getByRole("button", { name: "刷新数据", exact: true }).click();
  await expect(page.getByText("生成失败率", { exact: true })).toBeVisible();
  await expect.poll(() => state.adminDashboardRequests).toBeGreaterThan(initialDashboardRequests);

  await page.getByRole("button", { name: "订单", exact: true }).click();
  await page.getByRole("button", { name: "订单对账" }).click();
  await page.getByRole("dialog").getByLabel("处理原因").fill("E2E 对账演练");
  await page.getByRole("dialog").getByRole("button", { name: "执行对账" }).click();
  await expect(page.getByText(/对账完成：关闭过期订单/)).toBeVisible();

  await page.getByRole("button", { name: "用户", exact: true }).click();
  const userRow = page.getByRole("table", { name: "用户列表" }).getByRole("row").filter({ hasText: creatorUser.email });
  await userRow.getByRole("button", { name: "详情" }).click();
  await expect(page.getByRole("dialog", { name: "用户详情" })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "用户详情" }).getByText("creator@imagora.test")).toBeVisible();
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "安全审核", exact: true }).click();
  const safetyPanel = page.getByRole("heading", { name: "安全规则" }).locator("xpath=ancestor::section[1]");
  await safetyPanel.getByLabel("拦截词").fill("e2e-block");
  await safetyPanel.getByRole("button", { name: "新增" }).click();
  await expect(page.getByText("安全规则已新增，后续生成会按新规则执行。")).toBeVisible();

  const safetyEventPanel = page.getByRole("heading", { name: "安全事件" }).locator("xpath=ancestor::section[1]");
  await expect(safetyEventPanel.getByText("e2e-review").first()).toBeVisible();
  await safetyEventPanel.getByRole("button", { name: "复核通过" }).click();
  await page.getByRole("dialog").getByLabel("处理原因").fill("E2E 人工复核通过");
  await page.getByRole("dialog").getByRole("button", { name: "复核通过" }).click();
  await expect(page.getByText("安全事件已标记为已通过。")).toBeVisible();

  const safetyAppealPanel = page.getByRole("heading", { name: "申诉处理" }).locator("xpath=ancestor::section[1]");
  await expect(safetyAppealPanel.getByText("e2e 用户申诉复核结果").first()).toBeVisible();
  await safetyAppealPanel.getByRole("button", { name: "批准申诉" }).click();
  await page.getByRole("dialog").getByLabel("处理原因").fill("E2E 批准安全申诉");
  await page.getByRole("dialog").getByRole("button", { name: "批准申诉" }).click();
  await expect(page.getByText("安全申诉已批准。")).toBeVisible();
});

test("临时 API 页面保留去重 URL 历史，SPA 导航保活且刷新和新标签页必须重填 Key", async ({ page, context }) => {
  const leases = new Map<string, string>();
  const closed: string[] = [];
  const heartbeats: string[] = [];
  const modelRequests: string[] = [];
  const fakeKey = "test-only-key-never-store";
  const model = {
    id: "openai:gpt-image-2",
    label: "GPT Image 2",
    qualities: ["standard"],
    aspectRatios: [...aspectRatios],
    maxQuantity: 4
  };
  function snapshot(leaseId: string) {
    const baseUrl = leases.get(leaseId) ?? "";
    return {
      models: [model],
      defaultModel: model.id,
      customChannel: { baseUrl, apiKeyConfigured: Boolean(baseUrl) },
      customModels: baseUrl ? [model] : [],
      discovery: { enabled: false, primaryChannel: "primary", updatedAt: null, channels: [] }
    };
  }
  async function mockTemporaryChannel() {
    await setupApiMocks(context);
    await context.route("**/api/admin/generation/**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path !== "/api/admin/generation/models" && !path.startsWith("/api/admin/generation/channel")) {
        return route.fallback();
      }
      const leaseId = request.headers()["x-image-channel-lease"] ?? "";
      if (path === "/api/admin/generation/channels") return fulfillData(route, { channels: [] });
      if (request.method() === "GET") return fulfillData(route, snapshot(leaseId));
      const body = request.postDataJSON() as { leaseId: string; baseUrl?: string; apiKey?: string };
      expect(body.leaseId).toBe(leaseId);
      if (path.endsWith("/heartbeat")) {
        heartbeats.push(leaseId);
        return fulfillData(route, { active: leases.has(leaseId) });
      }
      if (path.endsWith("/close")) {
        closed.push(leaseId);
        leases.delete(leaseId);
        return fulfillData(route, { closed: true });
      }
      expect(body.apiKey).toBe(fakeKey);
      expect(leaseId).toMatch(/^[a-f0-9-]{36}$/);
      leases.set(leaseId, new URL(body.baseUrl!).toString().replace(/\/+$/, ""));
      return fulfillData(route, snapshot(leaseId));
    });
    await context.route("**/api/generation/models*", async (route) => {
      const leaseId = route.request().headers()["x-image-channel-lease"] ?? "";
      modelRequests.push(leaseId);
      return fulfillData(route, {
        models: [model],
        defaultModel: model.id,
        channel: "primary",
        defaultChannel: "primary",
        channels: [{ id: "primary", label: "默认线路" }]
      });
    });
  }
  await mockTemporaryChannel();
  await page.goto("/admin");
  await page.getByRole("button", { name: "模型与线路", exact: true }).click();
  const baseUrl = page.getByLabel("OpenAI 兼容 Base URL", { exact: true });
  const key = page.getByLabel("API Key", { exact: true });
  const enable = page.getByRole("button", { name: "验证并启用", exact: true });
  await expect(baseUrl).toHaveValue("");
  await expect(key).toHaveValue("");
  await baseUrl.fill("https://EXAMPLE.com:443/v1/");
  await key.fill(fakeKey);
  await enable.click();
  await expect(page.getByRole("status")).toContainText("接口验证通过");
  await expect(key).toHaveValue("");
  await baseUrl.fill("https://example.com/v1");
  await key.fill(fakeKey);
  await enable.click();
  await expect(enable).toBeEnabled();
  await expect(page.getByRole("status")).toContainText("接口验证通过");
  await expect(page.locator('[aria-label="URL 历史记录"] button')).toHaveCount(1);
  await expect(page.locator('[aria-label="URL 历史记录"] button')).toHaveText("https://example.com/v1");
  const stored = await page.evaluate(() =>
    JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } })
  );
  expect(stored).not.toContain(fakeKey);
  const activeLease = [...leases.keys()][0];
  expect(stored).not.toContain(activeLease);

  const closedBeforeNavigation = closed.length;
  await page.getByRole("link", { name: "进入创作", exact: true }).click();
  await expect(page).toHaveURL(/\/chat/);
  await expect.poll(() => modelRequests.at(-1)).toBe(activeLease);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => heartbeats.includes(activeLease)).toBe(true);
  expect(closed).toHaveLength(closedBeforeNavigation);
  await page.getByRole("link", { name: "管理", exact: true }).click();
  await expect(page).toHaveURL(/\/admin$/);
  await page.getByRole("button", { name: "模型与线路", exact: true }).click();
  await expect(baseUrl).toHaveValue("https://example.com/v1");
  await expect(key).toHaveValue("");

  const otherPage = await context.newPage();
  await otherPage.goto("/admin");
  await otherPage.getByRole("button", { name: "模型与线路", exact: true }).click();
  await expect(otherPage.getByLabel("API Key", { exact: true })).toHaveValue("");
  await expect(otherPage.getByLabel("OpenAI 兼容 Base URL", { exact: true })).toHaveValue("");
  await expect(otherPage.locator('[aria-label="URL 历史记录"] button')).toHaveCount(1);
  await otherPage.getByLabel("OpenAI 兼容 Base URL", { exact: true }).fill("https://other.example.com/v1");
  await otherPage.getByLabel("API Key", { exact: true }).fill(fakeKey);
  await otherPage.getByRole("button", { name: "验证并启用", exact: true }).click();
  await expect(otherPage.getByRole("status")).toContainText("接口验证通过");
  const otherLease = [...leases.keys()].find((leaseId) => leaseId !== activeLease)!;
  expect(otherLease).toBeTruthy();
  const closeRequests: Array<{ method: string; leaseId: string; headerLeaseId: string }> = [];
  const closeServer = createServer((request, response) => {
    response.setHeader("Access-Control-Allow-Origin", request.headers.origin ?? "");
    response.setHeader("Access-Control-Allow-Credentials", "true");
    response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "content-type, x-image-channel-lease");
    response.setHeader("Access-Control-Max-Age", "600");
    if (request.method === "OPTIONS") {
      closeRequests.push({ method: "OPTIONS", leaseId: "", headerLeaseId: "" });
      response.writeHead(204).end();
      return;
    }
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (body += chunk));
    request.on("end", () => {
      const { leaseId } = JSON.parse(body) as { leaseId: string };
      closeRequests.push({
        method: request.method ?? "",
        leaseId,
        headerLeaseId: String(request.headers["x-image-channel-lease"] ?? "")
      });
      closed.push(leaseId);
      leases.delete(leaseId);
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ data: { closed: true } }));
    });
  });
  await new Promise<void>((resolve) => closeServer.listen(0, "127.0.0.1", resolve));
  try {
    const address = closeServer.address();
    if (!address || typeof address === "string") throw new Error("Close test server has no port");
    await otherPage.evaluate((closeUrl) => {
      const originalFetch = window.fetch.bind(window);
      window.fetch = (input, init) =>
        originalFetch(typeof input === "string" && input.endsWith("/channel/close") ? closeUrl : input, init);
    }, `http://127.0.0.1:${address.port}/channel-close`);
    await otherPage.close({ runBeforeUnload: true });
    await expect
      .poll(() => closeRequests)
      .toContainEqual({
        method: "POST",
        leaseId: otherLease,
        headerLeaseId: otherLease
      });
    expect(leases.has(activeLease)).toBe(true);
    await page.bringToFront();
    const heartbeatCount = heartbeats.length;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect.poll(() => heartbeats.length).toBeGreaterThan(heartbeatCount);
    expect(heartbeats.at(-1)).toBe(activeLease);
    // 为跨域测试接收器完成预检，卸载时无需新建预检请求。
    await page.evaluate(async (closeUrl) => {
      await fetch(closeUrl, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", "X-Image-Channel-Lease": "preflight-probe" },
        body: JSON.stringify({ leaseId: "preflight-probe" })
      });
    }, `http://127.0.0.1:${address.port}/channel-close`);
    // page.reload 与 close 一样会卸载旧文档；keepalive 请求使用真实 HTTP 接收器，
    // 避免依赖 Playwright 已销毁文档上的路由拦截时序。
    await page.evaluate((closeUrl) => {
      const originalFetch = window.fetch.bind(window);
      window.fetch = (input, init) =>
        originalFetch(typeof input === "string" && input.endsWith("/channel/close") ? closeUrl : input, init);
    }, `http://127.0.0.1:${address.port}/channel-close`);
    // 取消 CDP 请求拦截，保证卸载中的 keepalive 不被已销毁文档的暂停请求阻塞。
    await context.unrouteAll({ behavior: "wait" });
    await page.reload();
    await expect
      .poll(() => closeRequests)
      .toContainEqual({
        method: "POST",
        leaseId: activeLease,
        headerLeaseId: activeLease
      });
    // 新文档的认证/API 使用模拟服务恢复，再检查刷新后必须重新填写密钥。
    await mockTemporaryChannel();
    await page.reload();
  } finally {
    closeServer.closeAllConnections();
    await new Promise<void>((resolve, reject) => closeServer.close((error) => (error ? reject(error) : resolve())));
  }
  expect(leases.has(activeLease)).toBe(false);
  await expect(baseUrl).toHaveValue("");
  await expect(key).toHaveValue("");
  await expect(key).toHaveAttribute("required", "");
  await expect(page.locator('[aria-label="URL 历史记录"] button')).toHaveCount(2);
  await page.getByText("URL 历史（2）", { exact: true }).click();
  await page.getByRole("button", { name: "https://example.com/v1", exact: true }).click();
  await expect(baseUrl).toHaveValue("https://example.com/v1");
});

test("核心页面在 320、375、768、1024、1440 视口保持可访问且无页面级横向溢出", async ({ page }) => {
  await setupApiMocks(page);

  const responsivePages = [
    { path: "/", heading: /Imagora 将清晰提示词转化为可交付视觉资产/ },
    { path: "/chat", heading: "新建对话", exact: true },
    { path: "/history", heading: "图片库", exact: true },
    { path: "/favorites", heading: "我的收藏", exact: true },
    { path: "/account", heading: "账户中心", exact: true },
    { path: "/pricing", heading: "积分套餐", exact: true },
    { path: "/orders", heading: "订单记录", exact: true },
    { path: "/admin", heading: "管理控制台", exact: true }
  ];

  for (const viewport of [
    { width: 320, height: 760 },
    { width: 375, height: 812 },
    { width: 768, height: 1024 },
    { width: 1024, height: 900 },
    { width: 1440, height: 900 }
  ]) {
    await page.setViewportSize(viewport);

    for (const responsivePage of responsivePages) {
      await page.goto(responsivePage.path);
      await expect(
        page.getByRole("heading", { exact: responsivePage.exact, name: responsivePage.heading })
      ).toBeVisible();
      if (["/account", "/orders", "/pricing"].includes(responsivePage.path)) {
        const workspaceSurface = await page
          .locator("main.collection-frame")
          .evaluate((element) => getComputedStyle(element).backgroundColor);
        expect(workspaceSurface, `${responsivePage.path} should load the shared workspace surface`).toBe(
          "rgb(17, 20, 21)"
        );
      }
      const horizontalOverflow = await page.evaluate(
        () => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth
      );
      const overflowingElements =
        horizontalOverflow > 2
          ? await page.evaluate(() =>
              Array.from(document.body.querySelectorAll("*"))
                .map((element) => {
                  const rect = element.getBoundingClientRect();
                  return {
                    tag: element.tagName.toLowerCase(),
                    id: element.id,
                    className: typeof element.className === "string" ? element.className.slice(0, 100) : "",
                    left: Math.round(rect.left),
                    right: Math.round(rect.right),
                    width: Math.round(rect.width),
                    scrollWidth: element.scrollWidth,
                    text: (element.textContent ?? "").trim().slice(0, 50)
                  };
                })
                .filter((element) => element.right > window.innerWidth + 1 || element.left < -1)
                .slice(0, 12)
            )
          : [];
      expect(
        horizontalOverflow,
        `${responsivePage.path} should not overflow horizontally at ${viewport.width}px: ${JSON.stringify(overflowingElements)}`
      ).toBeLessThanOrEqual(2);
    }
  }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function setPageHidden(page: Page, hidden: boolean) {
  await page.evaluate((value) => {
    Object.defineProperty(document, "hidden", { configurable: true, value });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: value ? "hidden" : "visible"
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

async function setupApiMocks(page: Pick<Page, "route">, options: MockOptions = {}): Promise<MockState> {
  const state = createMockState();
  let sessionUser: User | null = options.initialSessionUser === undefined ? adminUser : options.initialSessionUser;
  const generationOutcome = options.generationOutcome ?? "success";
  if (generationOutcome === "historyCompletesAfterNavigation") {
    state.images = state.images.filter((image) => image.taskId !== "task-e2e");
  }

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();

    if (path.endsWith("/events")) return route.abort();
    if (method === "GET" && path === "/api/conversations") {
      const conversations = state.conversations.filter(
        (item) => !item.archivedAt && item.title.includes(url.searchParams.get("search") ?? "")
      );
      await fulfillData(route, {
        conversations,
        pageInfo: { offset: 0, limit: 30, total: conversations.length, hasMore: false }
      });
      return;
    }
    if (path.startsWith("/api/conversations/")) {
      const conversation = state.conversations.find((item) => item.id === path.split("/").at(-1));
      if (!conversation) return fulfillError(route, "会话不存在");
      if (method === "PATCH") {
        const body = request.postDataJSON() as { title?: string; archived?: boolean };
        if (body.title) conversation.title = body.title;
        if (body.archived !== undefined) conversation.archivedAt = body.archived ? now : null;
        return fulfillData(route, { conversation });
      }
      const tasks = state.tasks.filter((item) => item.conversationId === conversation.id);
      await fulfillData(route, {
        conversation,
        tasks,
        images: state.images.filter((image) =>
          tasks.some((task) => task.id === image.taskId && task.status === "SUCCEEDED")
        ),
        pageInfo: { offset: 0, limit: 30, total: tasks.length, hasMore: false }
      });
      return;
    }

    if (method === "GET" && path === "/api/auth/me") {
      if (!sessionUser) {
        await route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Not authenticated" } })
        });
        return;
      }
      await fulfillData(route, { user: sessionUser });
      return;
    }
    if (method === "GET" && path === "/api/auth/captcha-config") {
      await fulfillData(route, { mode: "builtin", turnstile: { enabled: false, siteKey: "" } });
      return;
    }
    if (method === "GET" && path === "/api/auth/captcha") {
      await fulfillData(route, {
        captchaId: `captcha-${Date.now()}`,
        imageSvg: captchaSvg,
        instruction: "请选择图中的亮色方块",
        targetLabel: "亮色方块",
        requiredSelections: 1,
        optionCount: 1,
        expiresAt: now
      });
      return;
    }
    if (method === "POST" && path === "/api/auth/captcha/verify") {
      await fulfillData(route, { verificationId: `captcha-ok-${Date.now()}`, expiresAt: now });
      return;
    }
    if (method === "POST" && path === "/api/auth/login") {
      sessionUser = route.request().postDataJSON().email === adminUser.email ? adminUser : creatorUser;
      await fulfillData(route, { user: sessionUser });
      return;
    }
    if (method === "POST" && path === "/api/auth/register") {
      await fulfillData(route, { user: creatorUser, emailDelivered: true });
      return;
    }
    if (method === "POST" && path === "/api/auth/logout") {
      sessionUser = null;
      await fulfillData(route, { ok: true });
      return;
    }
    if (method === "POST" && path === "/api/auth/request-password-reset") {
      await fulfillData(route, { ok: true, message: "reset sent" });
      return;
    }
    if (method === "POST" && path === "/api/auth/reset-password") {
      await fulfillData(route, { ok: true, message: "reset ok" });
      return;
    }
    if (method === "GET" && path === "/api/users/me/credits") {
      await fulfillData(route, {
        account: { userId: creatorUser.id, balance: 980, totalEarned: 1200, totalSpent: 220 }
      });
      return;
    }
    if (method === "GET" && path === "/api/users/me") {
      await fulfillData(route, { user: sessionUser ?? creatorUser });
      return;
    }
    if (method === "GET" && path === "/api/users/me/credit-ledger") {
      await fulfillData(route, { entries: [] });
      return;
    }
    if (method === "GET" && path === "/api/auth/sessions") {
      await fulfillData(route, { sessions: [] });
      return;
    }
    if (method === "GET" && path === "/api/generation/models") {
      await fulfillData(route, {
        defaultModel: "openai:gpt-image-2",
        models: [
          {
            id: "openai:gpt-image-2",
            label: "GPT Image 2",
            qualities: ["draft", "standard", "high"],
            aspectRatios: [...aspectRatios],
            maxQuantity: 4
          },
          {
            id: "xai:grok-imagine-image",
            label: "Grok Imagine",
            qualities: ["standard"],
            aspectRatios: ["1:1", "16:9"],
            maxQuantity: 2
          }
        ]
      });
      return;
    }
    if (method === "POST" && path === "/api/generation/quote") {
      const body = request.postDataJSON() as { model?: string };
      await fulfillData(route, { creditCost: body.model === "xai:grok-imagine-image" ? 3 : 24 });
      return;
    }
    if (method === "POST" && path === "/api/generation/tasks") {
      const task =
        generationOutcome === "failed"
          ? createTask("task-failed", "触发失败场景的广告图", "RUNNING")
          : createTask("task-e2e", "电影感茶杯广告图，薄荷色轮廓光", "RUNNING");
      const body = request.postDataJSON() as {
        model?: string;
        quality?: string;
        channel?: string;
        prompt?: string;
        userPrompt?: string;
        quantity?: number;
        aspectRatio?: string;
        conversationId?: string;
        parentTaskId?: string;
        clientRequestId?: string;
      };
      task.modelName = body.model ?? task.modelName;
      task.quality = body.quality ?? task.quality;
      task.channel = body.channel;
      task.prompt = body.prompt ?? task.prompt;
      task.userPrompt = body.userPrompt ?? task.prompt;
      task.quantity = body.quantity ?? task.quantity;
      task.aspectRatio = body.aspectRatio ?? task.aspectRatio;
      task.conversationId = body.conversationId ?? `conversation-${task.id}`;
      task.parentTaskId = body.parentTaskId ?? null;
      task.clientRequestId = body.clientRequestId ?? task.clientRequestId;
      if (!state.conversations.some((item) => item.id === task.conversationId)) {
        state.conversations.unshift({
          id: task.conversationId,
          userId: task.userId,
          title: task.userPrompt.slice(0, 30),
          createdAt: now,
          updatedAt: now,
          archivedAt: null
        });
      }
      state.tasks = [task, ...state.tasks.filter((item) => item.id !== task.id)];
      await fulfillData(route, { task, balanceAfter: 956 });
      return;
    }
    if (method === "GET" && path === "/api/generation/tasks") {
      state.historyTaskListRequests += 1;
      const offset = parsePaginationNumber(url.searchParams.get("offset"), 0);
      const limit = parsePaginationNumber(url.searchParams.get("limit"), 30);
      const tasks = state.tasks.slice(offset, offset + limit);
      await fulfillData(route, {
        tasks,
        pageInfo: {
          offset,
          limit,
          total: state.tasks.length,
          hasMore: offset + tasks.length < state.tasks.length
        }
      });
      return;
    }
    if (method === "GET" && path === "/api/generation/tasks/batch") {
      const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
      state.historyBatchRequests.push(ids);
      if (generationOutcome === "historyCompletesAfterNavigation" && ids.includes("task-e2e")) {
        state.historyTaskDetailPolls += 1;
        const task = createTask(
          "task-e2e",
          "电影感茶杯广告图，薄荷色轮廓光",
          state.historyTaskDetailPolls > 2 ? "SUCCEEDED" : "RUNNING"
        );
        state.tasks = state.tasks.map((item) => (item.id === task.id ? task : item));
        if (task.status === "SUCCEEDED" && !state.images.some((image) => image.taskId === task.id)) {
          state.images = [createGeneratedImage("image-e2e", task.id), ...state.images];
        }
      }
      const tasks = state.tasks.filter((task) => ids.includes(task.id));
      await fulfillData(route, {
        tasks,
        images: state.images.filter((image) => tasks.some((task) => task.id === image.taskId))
      });
      return;
    }
    if (method === "GET" && /^\/api\/generation\/tasks\/[^/]+$/.test(path)) {
      state.generationTaskPolls += 1;
      const taskId = path.split("/").at(-1) ?? "task-e2e";
      if (taskId === "task-failed" || generationOutcome === "failed") {
        const failed = {
          ...createTask(taskId, "触发失败场景的广告图", state.generationTaskPolls > 1 ? "FAILED" : "RUNNING"),
          conversationId: state.tasks.find((item) => item.id === taskId)?.conversationId,
          failureCode: state.generationTaskPolls > 1 ? "PROVIDER_UNAVAILABLE" : null,
          failureMessage: state.generationTaskPolls > 1 ? "模型服务暂时不可用，请稍后重试。" : null
        };
        state.tasks = state.tasks.map((item) => (item.id === taskId ? failed : item));
        await fulfillData(route, { task: failed, images: [] });
        return;
      }
      // 历史里已存在的真实任务，按其自身数据返回，避免详情 prompt 与列表不一致
      const existing = state.tasks.find((item) => item.id === taskId);
      if (existing && existing.id !== "task-e2e") {
        await fulfillData(route, {
          task: existing,
          images: state.images.filter((image) => image.taskId === existing.id)
        });
        return;
      }
      if (taskId === "task-e2e" && generationOutcome === "historyCompletesAfterNavigation") {
        state.historyTaskDetailPolls += state.historyTaskListRequests > 0 ? 1 : 0;
        const task = createTask(
          taskId,
          "电影感茶杯广告图，薄荷色轮廓光",
          state.historyTaskDetailPolls > 2 ? "SUCCEEDED" : "RUNNING"
        );
        if (task.status === "SUCCEEDED" && !state.images.some((image) => image.taskId === taskId)) {
          state.images = [createGeneratedImage("image-e2e", taskId), ...state.images];
        }
        const images = task.status === "SUCCEEDED" ? state.images.filter((image) => image.taskId === taskId) : [];
        await fulfillData(route, { task, images });
        return;
      }
      const task = createTask(
        taskId,
        "电影感茶杯广告图，薄荷色轮廓光",
        state.generationTaskPolls > 1 ? "SUCCEEDED" : "RUNNING"
      );
      task.modelName = existing?.modelName ?? task.modelName;
      task.channel = existing?.channel;
      task.quality = existing?.quality ?? task.quality;
      task.conversationId = existing?.conversationId;
      task.userPrompt = existing?.userPrompt;
      task.prompt = existing?.prompt ?? task.prompt;
      task.quantity = existing?.quantity ?? task.quantity;
      task.aspectRatio = existing?.aspectRatio ?? task.aspectRatio;
      state.tasks = state.tasks.map((item) => (item.id === task.id ? task : item));
      if (task.status === "SUCCEEDED" && !state.images.some((image) => image.taskId === taskId)) {
        state.images = [createGeneratedImage("image-e2e", taskId), ...state.images];
      }
      const images = task.status === "SUCCEEDED" ? state.images.filter((image) => image.taskId === taskId) : [];
      if (task.status === "SUCCEEDED") await options.completionGate;
      await fulfillData(route, { task, images });
      return;
    }
    if (method === "GET" && path === "/api/images") {
      const projectId = url.searchParams.get("projectId");
      const favorite = url.searchParams.get("favorite");
      const ungrouped = url.searchParams.get("ungrouped") === "true";
      const search = url.searchParams.get("search")?.toLocaleLowerCase("zh-CN");
      const sort = url.searchParams.get("sort");
      const offset = parsePaginationNumber(url.searchParams.get("offset"), 0);
      const limit = parsePaginationNumber(url.searchParams.get("limit"), 30);
      const filteredImages = state.images
        .filter((image) => (projectId ? image.projectId === projectId : true))
        .filter((image) => (ungrouped ? image.projectId === null : true))
        .filter((image) => (favorite === null ? true : image.favorite === (favorite === "true")))
        .filter((image) => !search || image.generationMetadata.prompt.toLocaleLowerCase("zh-CN").includes(search))
        .sort((left, right) => {
          const direction = sort === "oldest" ? 1 : -1;
          return direction * (Date.parse(left.createdAt) - Date.parse(right.createdAt));
        });
      const images = filteredImages.slice(offset, offset + limit);
      await fulfillData(route, {
        images,
        pageInfo: {
          offset,
          limit,
          total: filteredImages.length,
          hasMore: offset + images.length < filteredImages.length
        }
      });
      return;
    }
    if (method === "GET" && path === "/api/image-projects") {
      await fulfillData(route, { projects: state.projects });
      return;
    }
    if (method === "POST" && /^\/api\/images\/[^/]+\/project$/.test(path)) {
      const imageId = path.split("/").at(-2);
      const body = readJson(route);
      state.images = state.images.map((image) =>
        image.id === imageId ? { ...image, projectId: body.projectId ?? null } : image
      );
      const image = state.images.find((item) => item.id === imageId);
      await fulfillData(route, { image });
      return;
    }
    if (method === "POST" && /^\/api\/images\/[^/]+\/favorite$/.test(path)) {
      const imageId = path.split("/").at(-2);
      state.images = state.images.map((image) => (image.id === imageId ? { ...image, favorite: true } : image));
      await fulfillData(route, { imageId, favorite: true });
      return;
    }
    if (method === "DELETE" && /^\/api\/images\/[^/]+\/favorite$/.test(path)) {
      const imageId = path.split("/").at(-2);
      state.images = state.images.map((image) => (image.id === imageId ? { ...image, favorite: false } : image));
      await fulfillData(route, { imageId, favorite: false });
      return;
    }
    if (method === "POST" && /^\/api\/images\/[^/]+\/download-url$/.test(path)) {
      state.downloadRequests += 1;
      await fulfillData(route, { url: "data:text/plain,e2e-download", fileName: "imagora-e2e.txt" });
      return;
    }
    if (method === "POST" && /^\/api\/images\/[^/]+\/preview-url$/.test(path)) {
      await fulfillData(route, { url: fullSizeImageUrl, expiresAt: new Date(Date.now() + 60_000).toISOString() });
      return;
    }
    if (method === "DELETE" && /^\/api\/images\/[^/]+$/.test(path)) {
      const imageId = path.split("/").at(-1);
      state.images = state.images.filter((image) => image.id !== imageId);
      await fulfillData(route, { imageId, deleted: true });
      return;
    }
    if (method === "GET" && path === "/api/features") {
      await fulfillData(route, {
        features: { generation: true, payments: true, uploads: true, downloads: true }
      });
      return;
    }
    if (method === "GET" && path === "/api/plans") {
      await fulfillData(route, { plans });
      return;
    }
    if (method === "POST" && path === "/api/orders") {
      const order = createOrder("order-new", "IG-E2E-NEW", "PENDING");
      state.orders = [order, ...state.orders.filter((item) => item.id !== order.id)];
      await fulfillData(route, { order: { id: order.id }, checkoutUrl: null });
      return;
    }
    if (method === "GET" && path === "/api/orders") {
      await fulfillData(route, { orders: state.orders });
      return;
    }
    if (method === "POST" && /^\/api\/orders\/[^/]+\/pay$/.test(path)) {
      const orderId = path.split("/").at(-2);
      const paidOrder = {
        ...(state.orders.find((order) => order.id === orderId) ??
          createOrder(orderId ?? "order-new", "IG-E2E-NEW", "PENDING")),
        status: "PAID" as const,
        paidAt: now
      };
      state.orders = state.orders.map((order) => (order.id === paidOrder.id ? paidOrder : order));
      await fulfillData(route, { order: paidOrder, balanceAfter: 1_420, checkoutUrl: null });
      return;
    }
    if (await handleAdminRoute(route, state, path, method)) {
      return;
    }

    await fulfillError(route, `Unhandled E2E route ${method} ${path}`);
  });

  return state;
}

async function handleAdminRoute(route: Route, state: MockState, path: string, method: string): Promise<boolean> {
  if (method === "GET" && path === "/api/admin/dashboard") {
    state.adminDashboardRequests += 1;
    await fulfillData(route, {
      metrics: {
        users: 2,
        tasks: state.tasks.length,
        images: state.images.length,
        paidOrders: 1,
        paidRevenueCents: 900,
        aiCostCents: 120,
        grossProfitCents: 780,
        blockedSafetyEvents: 1,
        reviewRequiredSafetyEvents: state.safetyEvents.filter((event) => event.status === "REVIEW_REQUIRED").length
      }
    });
    return true;
  }
  if (method === "GET" && path === "/api/admin/metrics") {
    await fulfillData(route, {
      service: {
        uptimeSeconds: 360,
        startedAt: now,
        features: { generation: true, payments: true, uploads: true, downloads: true }
      },
      http: { requestsTotal: 128, failuresTotal: 2 },
      domain: {
        generationSuccessRate: 0.98,
        generationFailureRate: 0.02,
        averageGenerationDurationMs: 1500,
        averageQueueWaitMs: 240,
        referenceImagesTotal: 3,
        paymentEventsTotal: 4,
        paymentFailuresTotal: 1,
        refundFailuresTotal: 0,
        blockedSafetyEventsTotal: 1,
        creditsOutstanding: 980,
        creditsExpiringSoon: 120,
        creditsExpiredTotal: 20,
        paidRevenueCents: 900,
        aiCostCents: 120,
        grossProfitCents: 780
      },
      maintenance: {
        closedExpiredOrders: 1,
        reconciledPaidOrders: 1,
        reconciledPaymentEvents: 1,
        expiredCredits: 2
      },
      alerts: [
        {
          id: "alert-1",
          severity: "warning",
          area: "generation",
          metric: "generationFailureRate",
          value: 0.02,
          threshold: 0.01,
          message: "Generation failure rate is above threshold.",
          runbook:
            "Disable generation, inspect provider failures, and restart/scale workers after provider health is confirmed."
        }
      ],
      recentIncidents: [
        {
          id: "incident-1",
          severity: "warning",
          area: "generation",
          status: "OPEN",
          message: "Provider timeout while generating image.",
          errorCode: "PROVIDER_TIMEOUT",
          requestId: "req-e2e",
          userId: creatorUser.id,
          taskId: "task-history",
          orderId: null,
          route: "/api/generation/tasks",
          createdAt: now,
          updatedAt: now,
          resolvedAt: null
        }
      ],
      alertNotifications: [
        {
          id: "notification-1",
          alertId: "alert-1",
          channel: "local",
          status: "SENT",
          severity: "warning",
          dedupeKey: "generationFailureRate:warning",
          message: "Generation failure rate is above threshold.",
          createdAt: now,
          sentAt: now
        }
      ]
    });
    return true;
  }
  if (method === "GET" && path === "/api/admin/users") {
    await fulfillData(route, {
      users: [
        { ...adminUser, balance: 0 },
        { ...creatorUser, balance: 980 }
      ],
      total: 2
    });
    return true;
  }
  if (method === "GET" && path === "/api/admin/users/user-creator") {
    await fulfillData(route, {
      user: creatorUser,
      account: { balance: 980, totalEarned: 1200, totalSpent: 220 },
      stats: { totalOrders: 2, paidOrders: 1, totalTasks: 1, succeededTasks: 1, totalImages: 1 },
      recentOrders: state.orders,
      recentTasks: state.tasks
    });
    return true;
  }
  if (method === "GET" && path === "/api/admin/generation/tasks") {
    await fulfillData(route, { tasks: state.tasks });
    return true;
  }
  if (method === "GET" && path === "/api/admin/images") {
    await fulfillData(route, { images: state.images });
    return true;
  }
  if (method === "GET" && path === "/api/admin/orders") {
    await fulfillData(route, { orders: state.orders });
    return true;
  }
  if (method === "GET" && path === "/api/admin/plans") {
    await fulfillData(route, { plans });
    return true;
  }
  if (method === "GET" && path === "/api/admin/safety-rules") {
    await fulfillData(route, { rules: state.rules });
    return true;
  }
  if (method === "GET" && path === "/api/admin/safety-events") {
    await fulfillData(route, { events: state.safetyEvents });
    return true;
  }
  if (method === "GET" && path === "/api/admin/safety-appeals") {
    const url = new URL(route.request().url());
    const status = url.searchParams.get("status");
    const limit = Number(url.searchParams.get("limit") ?? state.safetyAppeals.length);
    const appeals = state.safetyAppeals
      .filter((appeal) =>
        status !== "PENDING" && status !== "APPROVED" && status !== "REJECTED" ? true : appeal.status === status
      )
      .slice(0, Number.isFinite(limit) && limit > 0 ? limit : state.safetyAppeals.length);
    await fulfillData(route, { appeals });
    return true;
  }
  if (method === "PATCH" && /^\/api\/admin\/safety-appeals\/[^/]+$/.test(path)) {
    const body = readJson(route);
    const appealId = path.split("/").at(-1);
    const appeal = state.safetyAppeals.find((item) => item.id === appealId);
    if (!appeal) {
      await fulfillError(route, "Appeal was not found", 404);
      return true;
    }
    appeal.status = body.status === "REJECTED" ? "REJECTED" : "APPROVED";
    appeal.adminNote = typeof body.adminNote === "string" ? body.adminNote : null;
    appeal.resolvedAt = now;
    await fulfillData(route, { appeal });
    return true;
  }
  if (method === "PATCH" && /^\/api\/admin\/safety-events\/[^/]+$/.test(path)) {
    const body = readJson(route);
    const eventId = path.split("/").at(-1);
    const event = state.safetyEvents.find((item) => item.id === eventId);
    if (!event) {
      await fulfillError(route, "Safety event was not found", 404);
      return true;
    }
    event.status = body.status === "BLOCKED" ? "BLOCKED" : "PASSED";
    await fulfillData(route, { event });
    return true;
  }
  if (method === "POST" && path === "/api/admin/safety-rules") {
    const body = readJson(route);
    const rule = {
      id: `rule-${state.rules.length + 1}`,
      term: String(body.term ?? "e2e-block"),
      action: "BLOCK" as const,
      status: "ACTIVE" as const,
      createdAt: now
    };
    state.rules = [rule, ...state.rules];
    await fulfillData(route, { rule });
    return true;
  }
  if (method === "GET" && path === "/api/admin/audit-logs") {
    await fulfillData(route, {
      logs: [
        {
          id: "audit-1",
          adminUserId: adminUser.id,
          action: "maintenance.reconcile",
          targetType: "ORDER",
          targetId: "order-pending",
          reason: "E2E 对账演练",
          before: null,
          after: null,
          ipAddress: "127.0.0.1",
          userAgent: "Playwright",
          createdAt: now
        }
      ]
    });
    return true;
  }
  if (method === "POST" && path === "/api/admin/maintenance/reconcile") {
    await fulfillData(route, {
      maintenance: {
        closedExpiredOrders: 1,
        reconciledPaidOrders: 1,
        reconciledPaymentEvents: 1,
        expiredCredits: 2
      }
    });
    return true;
  }
  return false;
}

function createMockState(): MockState {
  return {
    conversations: [],
    adminDashboardRequests: 0,
    downloadRequests: 0,
    generationTaskPolls: 0,
    historyTaskDetailPolls: 0,
    historyTaskListRequests: 0,
    historyBatchRequests: [],
    images: [createGeneratedImage("image-history", "task-history"), createGeneratedImage("image-e2e", "task-e2e")],
    projects: [],
    orders: [
      createOrder("order-pending", "IG-E2E-PENDING", "PENDING"),
      createOrder("order-paid", "IG-E2E-PAID", "PAID")
    ],
    rules: [
      {
        id: "rule-existing",
        term: "terrorist",
        action: "BLOCK",
        status: "ACTIVE",
        createdAt: now
      }
    ],
    safetyEvents: [
      {
        id: "safety-event-1",
        userId: creatorUser.id,
        targetType: "PROMPT",
        targetId: "e2e-review",
        status: "REVIEW_REQUIRED",
        reasonCode: "LOCAL_REVIEW_HIT",
        reasonMessage: "提示词需要人工复核：e2e-review",
        provider: "local-rules",
        createdAt: now
      }
    ],
    safetyAppeals: [
      {
        id: "safety-appeal-1",
        userId: creatorUser.id,
        safetyEventId: "safety-event-1",
        reason: "e2e 用户申诉复核结果",
        status: "PENDING",
        adminNote: null,
        createdAt: now,
        resolvedAt: null
      }
    ],
    tasks: [createTask("task-history", "半透明智能相机的电影感产品摄影，薄荷色轮廓光", "SUCCEEDED")]
  };
}

function createGeneratedImage(id: string, taskId: string): GeneratedImage {
  const task =
    taskId === "task-history"
      ? createTask(taskId, "半透明智能相机的电影感产品摄影，薄荷色轮廓光", "SUCCEEDED")
      : createTask(taskId, "电影感茶杯广告图，薄荷色轮廓光", "SUCCEEDED");
  return {
    id,
    taskId,
    userId: creatorUser.id,
    projectId: null,
    thumbnailUrl,
    publicUrl: "",
    width: 1024,
    height: 1024,
    generationMetadata: {
      taskId: task.id,
      prompt: task.prompt,
      negativePrompt: task.negativePrompt,
      style: task.style,
      aspectRatio: task.aspectRatio,
      quality: task.quality,
      quantity: task.quantity,
      modelProvider: task.modelProvider,
      modelName: task.modelName,
      width: task.width,
      height: task.height,
      creditCost: task.creditCost,
      createdAt: task.createdAt
    },
    visibility: "PRIVATE",
    favorite: false,
    deletedAt: null,
    createdAt: now
  };
}

function createFavoriteImage(id: string, prompt: string, createdAt: string, projectId: string | null = null) {
  const image = createGeneratedImage(id, "task-history");
  return {
    ...image,
    createdAt,
    projectId,
    favorite: true,
    generationMetadata: { ...image.generationMetadata, prompt, createdAt }
  };
}

function createTask(id: string, prompt: string, status: Task["status"]): Task {
  const failed = status === "FAILED";
  return {
    id,
    userId: creatorUser.id,
    clientRequestId: `client-${id}`,
    referenceImageId: null,
    prompt,
    negativePrompt: "低质量、模糊、水印、变形",
    style: "realistic",
    aspectRatio: "1:1",
    width: 1024,
    height: 1024,
    quantity: 1,
    quality: "standard",
    modelProvider: "openai",
    modelName: "openai:gpt-image-2",
    status,
    creditCost: 24,
    failureCode: failed ? "PROVIDER_UNAVAILABLE" : null,
    failureMessage: failed ? "模型服务暂时不可用，请稍后重试。" : null,
    startedAt: status === "PENDING" ? null : now,
    completedAt: status === "SUCCEEDED" || failed ? now : null,
    createdAt: now,
    updatedAt: now
  };
}

function createOrder(id: string, orderNo: string, status: Order["status"]): Order {
  return {
    id,
    userId: creatorUser.id,
    orderNo,
    planId: "plan-starter",
    amountCents: 900,
    currency: "CNY",
    paymentProvider: "mock",
    paymentIntentId: status === "PAID" ? `mock-${id}` : null,
    status,
    paidAt: status === "PAID" ? now : null,
    createdAt: now,
    updatedAt: now
  };
}

function readJson(route: Route): Record<string, unknown> {
  try {
    return route.request().postDataJSON() as Record<string, unknown>;
  } catch {
    return {};
  }
}

function parsePaginationNumber(value: string | null, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

type TurnstileTestWindow = {
  __turnstileTest: {
    renders: number;
    options: { action: string; callback: (token: string) => void; "expired-callback": () => void };
  };
};

async function installTurnstileMock(page: Page, failFirst = false): Promise<() => number> {
  let requests = 0;
  await page.route("https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit", async (route) => {
    if (++requests === 1 && failFirst) return route.abort();
    await route.fulfill({
      status: 200,
      contentType: "application/javascript",
      body: `window.__turnstileTest = { renders: 0 }; window.turnstile = {
        render(container, options) { window.__turnstileTest.renders++; window.__turnstileTest.options = options;
          container.textContent = "人机验证已就绪"; return "test-widget-" + window.__turnstileTest.renders; },
        remove() {}, reset() {}
      };`
    });
  });
  return () => requests;
}

async function completeTurnstileMock(page: Page, token: string): Promise<void> {
  await page.evaluate(
    (value) => (window as unknown as TurnstileTestWindow).__turnstileTest.options.callback(value),
    token
  );
}

async function fulfillData(route: Route, data: unknown): Promise<void> {
  await route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ data })
  });
}

async function fulfillError(route: Route, message: string, status = 404): Promise<void> {
  await route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify({ error: { code: status >= 500 ? "INTERNAL_ERROR" : "NOT_FOUND", message } })
  });
}

test("未确认比例显示禁用原因，刷新能力后恢复报价与提交", async ({ page }, testInfo) => {
  await setupApiMocks(page);
  let supported = false;
  let holdRefresh = false;
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  await page.route("**/api/generation/models*", async (route) => {
    if (holdRefresh) await refreshGate;
    await fulfillData(route, {
      channel: "main",
      defaultChannel: "main",
      defaultModel: "openai:gpt-image-2.5",
      channels: [{ id: "main", label: "主线路 API" }],
      models: [
        {
          id: "openai:gpt-image-2.5",
          label: "gpt-image-2.5",
          qualities: ["standard"],
          aspectRatios: supported ? ["3:4"] : [],
          maxQuantity: 4
        }
      ]
    });
  });
  const submissions: Array<{ model?: string; aspectRatio?: string }> = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/api/generation/tasks")
      submissions.push(request.postDataJSON());
  });
  await page.goto("/generate?model=openai%3Agpt-image-2.5&aspectRatio=3%3A4");
  await page.getByRole("textbox", { name: "图片描述", exact: true }).fill("窗边白色桌面上的蓝色茶杯");
  const submit = page.getByRole("button", { name: "发送生成", exact: true }).first();
  await expect(submit).toBeDisabled();
  await expect(page.locator(".chat-composer-hint")).toContainText("该型号的可用画面比例尚未确认");
  await expect(page.getByRole("button", { name: "重试提交", exact: true })).toHaveCount(0);
  expect(submissions).toHaveLength(0);
  await page.setViewportSize({ width: 375, height: 900 });
  await page.screenshot({ path: testInfo.outputPath("blocked-model-375.png"), fullPage: true });
  holdRefresh = true;
  await channelSelector(page);
  await page.getByRole("button", { name: "刷新模型目录", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "模型", exact: true })).toBeDisabled();
  await expect(submit).toBeDisabled();
  supported = true;
  releaseRefresh();
  await expect(submit).toBeEnabled();
  await expect(page.getByRole("combobox", { name: "画面比例", exact: true })).toHaveValue("3:4");
  await expect(page.locator(".chat-composer-hint")).toContainText(/本次预计 \d+ 积分/);
  await page.screenshot({ path: testInfo.outputPath("supported-model-375.png"), fullPage: true });
  await submit.click();
  await expect.poll(() => submissions.length).toBe(1);
  expect(submissions[0]).toMatchObject({ model: "openai:gpt-image-2.5", aspectRatio: "3:4" });
});

test("重试提交会重新发送请求，模型能力失效时改为更新模型信息", async ({ page }) => {
  await setupApiMocks(page);
  let supported = true;
  await page.route("**/api/generation/models*", (route) =>
    fulfillData(route, {
      channel: "main",
      defaultChannel: "main",
      defaultModel: "openai:gpt-image-2.5",
      channels: [{ id: "main", label: "主线路 API" }],
      models: [
        {
          id: "openai:gpt-image-2.5",
          label: "gpt-image-2.5",
          qualities: ["standard"],
          aspectRatios: supported ? ["3:4"] : [],
          maxQuantity: 4
        }
      ]
    })
  );
  let submissions = 0;
  await page.route("**/api/generation/tasks", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    submissions += 1;
    await fulfillError(route, "生成请求暂时失败，请重试。", 503);
  });
  await page.goto("/generate?model=openai%3Agpt-image-2.5&aspectRatio=3%3A4");
  await page.getByRole("textbox", { name: "图片描述", exact: true }).fill("窗边白色桌面上的蓝色茶杯");
  const submit = page.getByRole("button", { name: "发送生成", exact: true }).first();
  await submit.click();
  await expect(page.locator(".chat-error")).toContainText("服务暂时异常，请稍后重试。");
  await expect(submit).toBeEnabled();
  await submit.evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  await expect.poll(() => submissions).toBe(2);
  supported = false;
  await channelSelector(page);
  await page.getByRole("button", { name: "刷新模型目录", exact: true }).click();
  await expect(submit).toBeDisabled();
  await expect(page.locator(".chat-composer-hint")).toContainText("该型号的可用画面比例尚未确认");
  expect(submissions).toBe(2);
  supported = true;
  await page.getByRole("button", { name: "刷新模型目录", exact: true }).click();
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect.poll(() => submissions).toBe(3);
});

async function channelSelector(page: Page) {
  const settings = page.getByRole("button", { name: "生成设置", exact: true });
  if ((await settings.getAttribute("aria-expanded")) !== "true") await settings.click();
  return page.getByRole("combobox", { name: "API 线路", exact: true });
}

async function selectChannel(page: Page, channel: string) {
  if (new URL(page.url()).pathname === "/") {
    await page
      .getByRole("group", { name: "API 线路", exact: true })
      .getByRole("button", { name: channel === "main" ? "主线路 API" : "备用 API", exact: true })
      .click();
    return;
  }
  await (await channelSelector(page)).selectOption(channel || "main");
}
