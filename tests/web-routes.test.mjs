import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const root = process.cwd();

async function readWebApiSource() {
  const files = [
    "apps/web/lib/api.ts",
    "apps/web/lib/api/admin.ts",
    "apps/web/lib/api/auth.ts",
    "apps/web/lib/api/client.ts",
    "apps/web/lib/api/errors.ts",
    "apps/web/lib/api/generation.ts",
    "apps/web/lib/api/images.ts",
    "apps/web/lib/api/orders.ts",
    "apps/web/lib/api/types.ts"
  ];
  return (await Promise.all(files.map((file) => readFile(join(root, file), "utf8")))).join("\n");
}

async function readAdminSource() {
  const files = [
    "apps/web/app/admin/page.tsx",
    "apps/web/app/admin/admin-types.ts",
    "apps/web/app/admin/admin-utils.ts",
    "apps/web/app/admin/hooks/useAdminAccess.ts",
    "apps/web/app/admin/hooks/useAdminFilters.ts",
    "apps/web/app/admin/components/AdminAuditPanel.tsx",
    "apps/web/app/admin/components/AdminDetailDrawer.tsx",
    "apps/web/app/admin/components/AdminFiltersPanel.tsx",
    "apps/web/app/admin/components/AdminGenerationPanels.tsx",
    "apps/web/app/admin/components/AdminModerationPanel.tsx",
    "apps/web/app/admin/components/AdminObservability.tsx",
    "apps/web/app/admin/components/AdminOrdersPanel.tsx",
    "apps/web/app/admin/components/AdminPlansPanel.tsx",
    "apps/web/app/admin/components/AdminUsersPanel.tsx"
  ];
  return (await Promise.all(files.map((file) => readFile(join(root, file), "utf8")))).join("\n");
}

async function readHomeSource() {
  const files = [
    "apps/web/app/page.tsx",
    "apps/web/app/home/HomeExperience.tsx",
    "apps/web/app/home/HomeGenerator.tsx",
    "apps/web/app/home/HomePromptInput.tsx",
    "apps/web/app/home/HomeModelControls.tsx"
  ];
  const sources = await Promise.all(files.map((file) => readFile(join(root, file), "utf8")));
  const [page, experience, generator] = sources;
  assert.doesNotMatch(page, /["']use client["']/);
  assert.match(page, /<HomeExperience\b/);
  assert.match(experience, /<HomeGenerator\b/);
  assert.match(generator, /<HomePromptInput\b/);
  assert.match(generator, /<HomeModelControls\b/);
  return sources.join("\n");
}

async function readGenerateSource() {
  const files = [
    "apps/web/app/chat/ChatWorkspace.tsx",
    "apps/web/app/chat/ChatComposer.tsx",
    "apps/web/app/chat/GenerationTurn.tsx",
    "apps/web/app/chat/useChatComposer.ts",
    "apps/web/app/chat/useChatSession.ts",
    "apps/web/app/generate/components/GenerationProgress.tsx"
  ];
  const sources = await Promise.all(files.map((file) => readFile(join(root, file), "utf8")));
  const [page, form, results] = sources;
  assert.match(page, /<ChatComposer\b/);
  assert.match(page, /<GenerationTurn\b/);
  assert.match(form, /aria-label="模型"/);
  assert.match(results, /<GenerationProcessingPlaceholder\b/);
  return sources.join("\n");
}

test("web exposes image detail workflow from history and favorites", async () => {
  const detailPage = await readFile(join(root, "apps/web/app/images/[imageId]/page.tsx"), "utf8");
  const historyPage = await readFile(join(root, "apps/web/app/history/HistoryLibrary.tsx"), "utf8");
  const favoriteDetails = await readFile(join(root, "apps/web/app/favorites/FavoriteDetails.tsx"), "utf8");

  assert.match(detailPage, /\/api\/images\/\$\{imageId\}/);
  assert.match(detailPage, /\/api\/generation\/tasks\/\$\{(?:image|imageResult\.image)\.taskId\}/);
  assert.match(detailPage, /downloadGeneratedImage/);
  assert.match(detailPage, /favorite/);
  assert.match(detailPage, /再次生成/);
  assert.match(detailPage, /删除图片/);
  assert.match(historyPage, /href=\{`\/images\/\$\{image\.id\}`\}/);
  assert.match(favoriteDetails, /href=\{`\/images\/\$\{image\.id\}`\}/);
});

test("web auth pages validate inputs and registration does not ask for nickname", async () => {
  const apiClient = await readWebApiSource();
  const apiMain = await readFile(join(root, "apps/api/src/main.ts"), "utf8");
  const apiSchemas = await readFile(join(root, "apps/api/src/schemas.ts"), "utf8");
  const apiAuthRoutes = await readFile(join(root, "apps/api/src/routes/auth.ts"), "utf8");
  const appFrame = await readFile(join(root, "apps/web/components/AppFrame.tsx"), "utf8");
  const forgotPasswordPage = await readFile(join(root, "apps/web/app/forgot-password/page.tsx"), "utf8");
  const loginPage = await readFile(join(root, "apps/web/app/login/page.tsx"), "utf8");
  const nextConfig = await readFile(join(root, "apps/web/next.config.mjs"), "utf8");
  const registerPage = await readFile(join(root, "apps/web/app/register/page.tsx"), "utf8");
  const resetPasswordPage = await readFile(join(root, "apps/web/app/reset-password/page.tsx"), "utf8");
  const verifyEmailPage = await readFile(join(root, "apps/web/app/verify-email/page.tsx"), "utf8");

  assert.match(apiClient, /downloadGeneratedImage/);
  assert.match(apiClient, /download-url/);
  assert.match(appFrame, /role="dialog"/);
  assert.match(appFrame, /确认退出/);
  assert.match(appFrame, /await apiLogout/);
  assert.match(appFrame, /autoFocus/);
  assert.match(loginPage, /validateLoginForm/);
  assert.match(loginPage, /role="alert"/);
  assert.match(loginPage, /captchaSelections/);
  assert.match(loginPage, /captchaVerificationIds/);
  assert.match(loginPage, /requiredCaptchaRounds = 2/);
  assert.match(loginPage, /verifyLoginCaptcha/);
  assert.match(loginPage, /handleCaptchaClick/);
  assert.match(loginPage, /已选择/);
  assert.match(loginPage, /aspect-\[18\/13\]/);
  assert.match(loginPage, /acceptLoginRules/);
  assert.match(loginPage, /loginRetryAvailable/);
  assert.match(loginPage, /error instanceof ApiRequestError && error\.code === "INVALID_CREDENTIALS"/);
  assert.match(loginPage, /error\.code === "CAPTCHA_REQUIRED" \|\| error\.code === "CAPTCHA_INVALID"/);
  assert.doesNotMatch(loginPage, /\$\{baseMessage\}（图片验证已失效，请重新完成验证后再登录）/);
  assert.match(loginPage, /captchaPanelOpen/);
  assert.match(loginPage, /点击文字进行图片验证/);
  assert.match(loginPage, /我已阅读并同意登录安全准则/);
  assert.match(loginPage, /role="dialog"/);
  assert.match(loginPage, /data:image\/svg\+xml;utf8/);
  assert.doesNotMatch(loginPage, /dangerouslySetInnerHTML/);
  assert.match(registerPage, /validateRegisterForm/);
  assert.match(registerPage, /confirmPassword/);
  assert.match(registerPage, /onPaste=\{handleConfirmPasswordPaste\}/);
  assert.match(registerPage, /event\.preventDefault\(\)/);
  assert.match(registerPage, /role="alert"/);
  assert.match(registerPage, /commonPasswordBlocklist/);
  assert.doesNotMatch(registerPage, /昵称/);
  assert.doesNotMatch(registerPage, /nickname/);
  assert.match(resetPasswordPage, /validateResetPasswordForm/);
  assert.match(resetPasswordPage, /密码至少需要 12 位/);
  assert.match(resetPasswordPage, /role=\{success \? "status" : "alert"\}/);
  assert.match(forgotPasswordPage, /validateForgotPasswordForm/);
  assert.match(forgotPasswordPage, /role=\{success \? "status" : "alert"\}/);
  assert.match(verifyEmailPage, /role="status"/);
  assert.match(apiClient, /AbortController/);
  assert.match(apiClient, /verifyLoginCaptcha/);
  assert.match(apiClient, /captchaVerificationIds/);
  assert.match(apiClient, /INVALID_CREDENTIALS: "邮箱或密码不正确。"/);
  assert.match(apiClient, /captchaSelections/);
  assert.match(apiClient, /请求超时，请检查网络后重试。/);
  assert.match(apiClient, /INVALID_RESET_TOKEN/);
  assert.match(apiSchemas, /password: newPasswordSchema/);
  assert.match(apiSchemas, /export const registerSchema/);
  assert.match(apiMain, /from "\.\/schemas\.js"/);
  assert.match(apiMain, /saveCaptchaVerification/);
  assert.match(apiMain, /captchaRequiredRounds/);
  assert.match(apiAuthRoutes, /captchaSelections/);
  assert.match(apiAuthRoutes, /createCaptchaChallenge/);
  assert.match(nextConfig, /X-Content-Type-Options/);
  assert.match(nextConfig, /X-Frame-Options/);
  assert.match(nextConfig, /Permissions-Policy/);
});

test("web auth pages wire Turnstile tokens through the configured captcha mode", async () => {
  const apiClient = await readWebApiSource();
  const apiAuthRoutes = await readFile(join(root, "apps/api/src/routes/auth.ts"), "utf8");
  const loginPage = await readFile(join(root, "apps/web/app/login/page.tsx"), "utf8");
  const registerPage = await readFile(join(root, "apps/web/app/register/page.tsx"), "utf8");

  assert.match(apiAuthRoutes, /\/api\/auth\/captcha-config/);
  assert.match(apiClient, /\/api\/auth\/captcha-config/);
  assert.doesNotMatch(apiClient, /\/api\/auth\/captcha\/config/);

  assert.match(apiClient, /turnstileToken\?: string/);
  assert.match(apiClient, /captchaVerificationIds\?: string\[\]/);
  assert.match(apiClient, /turnstileToken: options\.turnstileToken/);
  assert.match(apiClient, /captchaVerificationIds: options\.captchaVerificationIds/);

  assert.match(loginPage, /validateLoginForm\(\s*email,\s*password,\s*\{/);
  assert.match(loginPage, /turnstileEnabled,/);
  assert.match(loginPage, /turnstileToken,/);
  assert.match(loginPage, /turnstileEnabled \? \{ turnstileToken \} : \{ captchaVerificationIds \}/);
  assert.match(loginPage, /请先完成人机验证。/);
  assert.match(loginPage, /setTurnstileResetKey\(\(key\) => key \+ 1\)/);

  assert.match(registerPage, /const \[turnstileResetKey, setTurnstileResetKey\] = useState\(0\);/);
  assert.match(registerPage, /turnstileEnabled \? \{ turnstileToken \} : \{\}/);
  assert.match(registerPage, /nextPath \? \{ next: nextPath \} : \{\}/);
  assert.match(registerPage, /setTurnstileResetKey\(\(key\) => key \+ 1\)/);
  assert.doesNotMatch(registerPage, /handleToken = useCallback/);
});

test("web falls back to login globally when a protected request returns 401", async () => {
  const apiClient = await readWebApiSource();
  const appFrame = await readFile(join(root, "apps/web/components/AppFrame.tsx"), "utf8");
  const loginPage = await readFile(join(root, "apps/web/app/login/page.tsx"), "utf8");

  // apiFetch 只对非 auth 接口的 401 广播会话过期，避免登录失败被误判为会话过期
  assert.match(apiClient, /SESSION_EXPIRED_EVENT/);
  assert.match(apiClient, /isAuthEndpoint/);
  assert.match(apiClient, /startsWith\("\/api\/auth\/"\)/);
  assert.match(
    apiClient,
    /response\.status === 401 && payload\.error\?\.code === "UNAUTHORIZED" && !isAuthEndpoint\(path\)/
  );
  // AppFrame 订阅事件后清用户态并带 next 跳登录
  assert.match(appFrame, /SESSION_EXPIRED_EVENT/);
  assert.match(appFrame, /addEventListener\(SESSION_EXPIRED_EVENT/);
  assert.match(appFrame, /router\.replace\(`\/login/);
  assert.match(appFrame, /returnPath = window\.location\.pathname \+ window\.location\.search/);
  assert.match(appFrame, /next=\$\{encodeURIComponent\(returnPath\)\}/);
  // 登录页读取 next 并防开放重定向后回跳
  assert.match(loginPage, /safeNextPath\(searchParams\.get\("next"\)\)/);
  assert.match(loginPage, /startsWith\("\/\/"\)/);
});

test("web core pages expose recoverable empty states and confirm destructive actions", async () => {
  const apiSchemas = await readFile(join(root, "apps/api/src/schemas.ts"), "utf8");
  const accountPage = await readFile(join(root, "apps/web/app/account/page.tsx"), "utf8");
  const adminPage = await readAdminSource();
  const appFrame = await readFile(join(root, "apps/web/components/AppFrame.tsx"), "utf8");
  const detailPage = await readFile(join(root, "apps/web/app/images/[imageId]/page.tsx"), "utf8");
  const favoritesPage = await readFile(join(root, "apps/web/app/favorites/page.tsx"), "utf8");
  const generatePage = await readGenerateSource();
  const homePage = await readHomeSource();
  const historyPage = await readFile(join(root, "apps/web/app/history/HistoryLibrary.tsx"), "utf8");
  const ordersPage = await readFile(join(root, "apps/web/app/orders/page.tsx"), "utf8");
  const pricingPage = await readFile(join(root, "apps/web/app/pricing/page.tsx"), "utf8");

  assert.match(appFrame, /export function EmptyState/);
  assert.match(appFrame, /export function InlineNotice/);
  assert.match(appFrame, /export function ConfirmDialog/);
  assert.match(appFrame, /role=\{tone === "danger" \? "alert" : "status"\}/);

  for (const page of [accountPage, detailPage, historyPage, ordersPage, pricingPage]) {
    assert.match(page, /EmptyState/);
    assert.match(page, /InlineNotice/);
  }
  assert.match(favoritesPage, /className="favorites-empty"/);

  assert.match(historyPage, /ConfirmDialog/);
  assert.match(historyPage, /function formatTaskTimestamp\(/);
  assert.match(historyPage, /padTimestampPart/);
  assert.match(historyPage, /创建时间/);
  assert.match(historyPage, /开始时间/);
  assert.match(historyPage, /完成时间/);
  assert.match(historyPage, /更新时间/);
  assert.match(detailPage, /function formatTaskTimestamp\(/);
  assert.match(detailPage, /padTimestampPart/);
  assert.match(detailPage, /创建时间/);
  assert.match(detailPage, /开始时间/);
  assert.match(detailPage, /完成时间/);
  assert.match(detailPage, /更新时间/);
  assert.match(detailPage, /ConfirmDialog/);
  assert.match(favoritesPage, /function FavoriteConfirmDialog\(/);
  assert.match(adminPage, /ConfirmDialog/);
  assert.doesNotMatch(historyPage, /window\.confirm/);
  assert.doesNotMatch(detailPage, /window\.confirm/);
  assert.doesNotMatch(favoritesPage, /window\.confirm/);
  assert.doesNotMatch(adminPage, /window\.confirm/);
  assert.match(accountPage, /emailVerifiedAt/);
  assert.match(accountPage, /重新发送验证邮件/);
  assert.match(accountPage, /\/api\/auth\/resend-verification/);
  assert.match(accountPage, /权益到账/);
  assert.match(accountPage, /异常订单/);
  assert.match(accountPage, /去订单页处理/);
  assert.match(accountPage, /PENDING", "CLOSED", "CANCELED", "REFUNDED/);
  assert.match(ordersPage, /继续支付/);
  assert.match(ordersPage, /checkoutUrl/);
  assert.match(ordersPage, /window\.location\.href/);
  assert.match(ordersPage, /ORDER_NOT_PAYABLE|订单已关闭|订单已取消|订单退款成功/);
  assert.match(ordersPage, /searchParams\.get\("paid"\)/);
  assert.match(ordersPage, /searchParams\.get\("canceled"\)/);
  assert.match(ordersPage, /支付完成回跳/);
  assert.match(ordersPage, /取消了支付/);
  assert.match(ordersPage, /router\.replace/);
  assert.match(pricingPage, /searchParams\.get\("canceled"\)/);
  assert.match(pricingPage, /取消了支付/);
  assert.match(pricingPage, /router\.replace/);
  assert.match(pricingPage, /buyingPlanId/);
  assert.match(pricingPage, /clientRequestId: crypto\.randomUUID\(\)/);
  assert.match(apiSchemas, /export const createOrderSchema/);
  assert.match(apiSchemas, /clientRequestId: z\.string\(\)\.min\(8\)\.max\(120\)/);
  assert.doesNotMatch(
    apiSchemas,
    /export const createOrderSchema[\s\S]{0,300}clientRequestId: z\.string\(\)\.min\(8\)\.max\(120\)\.optional\(\)/
  );
  assert.match(favoritesPage, /重新加载收藏/);
  assert.match(favoritesPage, /取消收藏/);
  assert.match(ordersPage, /重新加载订单/);
  assert.match(pricingPage, /重新加载套餐/);
  assert.match(accountPage, /重新加载账户/);
  assert.match(generatePage, /chat-empty/);
  assert.match(generatePage, /role="alert"/);
  assert.match(generatePage, /validateImageModelSelection/);
  assert.match(generatePage, /quoteKey/);
  assert.match(generatePage, /isActiveChatTask/);
  assert.match(generatePage, /subscribeGenerationTask/);
  assert.match(generatePage, /AbortController/);
  assert.match(generatePage, /重试本轮/);
  assert.match(generatePage, /图片库/);
  assert.match(homePage, /import Link from "next\/link"/);
  assert.match(homePage, /<Link[\s\S]*href="\/(?:chat|generate)"/);
  assert.match(adminPage, /处理原因/);
  assert.match(adminPage, /peekCurrentUser/);
  assert.match(adminPage, /confirmDisabled=\{confirmReason\.trim\(\)\.length < 3\}/);
  assert.match(adminPage, /审计日志/);
});

test("generate entry flows keep prompt drafts out of URLs", async () => {
  const detailPage = await readFile(join(root, "apps/web/app/images/[imageId]/page.tsx"), "utf8");
  const generateDrafts = await readFile(join(root, "apps/web/lib/generateDrafts.ts"), "utf8");
  const generatePage = await readGenerateSource();
  const historyPage = await readFile(join(root, "apps/web/app/history/HistoryLibrary.tsx"), "utf8");
  const homePage = await readHomeSource();
  const registerPage = await readFile(join(root, "apps/web/app/register/page.tsx"), "utf8");

  for (const page of [detailPage, generatePage, historyPage, homePage, registerPage]) {
    assert.doesNotMatch(page, /[?&]prompt=/);
    assert.doesNotMatch(page, /searchParams\.get\("prompt"\)/);
  }

  assert.match(generateDrafts, /GENERATION_DRAFT_STORAGE_KEY/);
  assert.match(generateDrafts, /sessionStorage\.setItem/);
  assert.match(generateDrafts, /sessionStorage\.getItem/);
  assert.match(generateDrafts, /sessionStorage\.removeItem/);
  assert.match(homePage, /saveGenerationDraft/);
  assert.match(historyPage, /saveGenerationDraft/);
  assert.match(detailPage, /saveGenerationDraft/);
  assert.match(generatePage, /consumeGenerationDraft/);
});

test("chat workspace preserves model capabilities, source descriptions and project assets", async () => {
  const source = await readGenerateSource();
  const history = await readFile(join(root, "apps/web/app/history/HistoryLibrary.tsx"), "utf8");
  assert.match(source, /aria-label="画面比例"/);
  assert.match(source, /composer\.selectedModel\.aspectRatios/);
  assert.match(source, /validateImageModelSelection/);
  assert.match(source, /function reuse\(task: Task\)/);
  assert.match(source, /setParentOverride\(task\)/);
  assert.match(source, /setAspectRatio\(task\.aspectRatio\)/);
  assert.match(source, /setQuantity\(task\.quantity\)/);
  assert.match(source, /setRequestedModel\(task\.modelName\)/);
  assert.match(source, /catalogState\.selectChannel\(task\.channel\)/);
  assert.match(source, /复用描述/);
  assert.match(source, /清除描述关联/);
  assert.match(history, /项目工作台/);
  assert.match(history, /\/api\/image-projects/);
  assert.match(history, /\/api\/images\/\$\{image\.id\}\/project/);
});

test("chat composer restores user-scoped drafts only after hydration and session lookup", async () => {
  const composer = await readFile(join(root, "apps/web/app/chat/useChatComposer.ts"), "utf8");
  const componentStart = composer.indexOf("export function useChatComposer(");
  const firstEffect = composer.indexOf("useEffect(() => {", componentStart);
  assert.ok(firstEffect > componentStart);
  assert.doesNotMatch(composer.slice(componentStart, firstEffect), /\b(?:consumeGenerationDraft|readChatDraft)\(/);
  assert.match(composer.slice(firstEffect), /session\.user === undefined[\s\S]*initialized\.current\) return/);
  assert.match(composer.slice(firstEffect), /consumeGenerationDraft\(\)/);
  assert.match(composer.slice(firstEffect), /readChatDraft\(draftKey\)/);
  assert.match(composer, /imagora:chat-draft:\$\{session\.user\?\.id \?\? "guest"\}/);
});

test("admin console exposes enterprise filters, detail drawers, and audit queries", async () => {
  const adminPage = await readAdminSource();
  const apiClient = await readWebApiSource();

  assert.match(adminPage, /usePathname/);
  assert.match(adminPage, /pathname !== "\/admin"/);
  assert.match(adminPage, /Promise\.allSettled/);
  assert.match(adminPage, /status === "fulfilled"/);
  assert.match(adminPage, /selectedDetail/);
  assert.match(adminPage, /openTaskDetail/);
  assert.match(adminPage, /openImageDetail/);
  assert.match(adminPage, /openOrderDetail/);
  assert.match(adminPage, /detailDialogLabel\(/);
  assert.match(adminPage, /aria-label=\{`.*详情`\}/);
  assert.match(adminPage, /\/api\/admin\/generation\/tasks\/\$\{taskId\}/);
  assert.match(adminPage, /\/api\/admin\/images\/\$\{imageId\}/);
  assert.match(adminPage, /\/api\/admin\/orders\/\$\{orderId\}/);
  assert.match(adminPage, /order-refund/);
  assert.match(adminPage, /\/api\/admin\/orders\/\$\{confirmState\.orderId\}\/refund/);
  assert.match(adminPage, /refreshedDetail = await apiFetch<OrderDetail>/);
  assert.match(adminPage, /\/api\/admin\/orders\/\$\{result\.order\.id\}/);
  assert.match(adminPage, /confirm: true/);
  assert.match(adminPage, /clientRequestId/);
  assert.match(adminPage, /发起退款/);
  assert.match(adminPage, /确认退款/);
  assert.match(adminPage, /余额可被扣为负/);
  assert.match(adminPage, /detail\.data\.order\.status === "PAID"/);

  assert.match(adminPage, /时间范围/);
  assert.match(adminPage, /createdFrom/);
  assert.match(adminPage, /createdTo/);
  assert.match(adminPage, /userIdFilter/);
  assert.match(adminPage, /orderNoFilter/);
  assert.match(adminPage, /订单号筛选/);
  assert.match(adminPage, /adminUserId/);
  assert.match(adminPage, /auditActionFilter/);
  assert.match(adminPage, /auditTargetTypeFilter/);
  assert.match(adminPage, /auditTargetIdFilter/);

  assert.match(apiClient, /export type AuditLog/);
  assert.match(apiClient, /adminUserId: string/);
  assert.match(apiClient, /reason: string \| null/);
  assert.match(apiClient, /userId: string/);
  assert.match(apiClient, /paymentIntentId/);
  assert.match(apiClient, /"order\.refund": "订单退款"/);
});

test("admin console exposes operational incidents and alert notifications", async () => {
  const adminPage = await readAdminSource();
  const apiClient = await readWebApiSource();

  assert.match(adminPage, /最近异常/);
  assert.match(adminPage, /处理状态/);
  assert.match(adminPage, /告警通知/);
  assert.match(adminPage, /recentIncidents/);
  assert.match(adminPage, /alertNotifications/);
  assert.match(adminPage, /requestId/);
  assert.match(adminPage, /taskId/);
  assert.match(adminPage, /orderId/);

  assert.match(apiClient, /export type OperationalIncident/);
  assert.match(apiClient, /export type AlertNotification/);
  assert.match(apiClient, /recentIncidents: OperationalIncident\[\]/);
  assert.match(apiClient, /alertNotifications: AlertNotification\[\]/);
  assert.match(apiClient, /averageQueueWaitMs/);
  assert.match(apiClient, /paymentFailuresTotal/);
  assert.match(apiClient, /refundFailuresTotal/);
});

test("admin console exposes safety review queue and manual handling actions", async () => {
  const adminPage = await readAdminSource();
  const apiClient = await readWebApiSource();

  assert.match(adminPage, /安全事件/);
  assert.match(adminPage, /safetyEvents/);
  assert.match(adminPage, /\/api\/admin\/safety-events/);
  assert.match(adminPage, /safety-event/);
  assert.match(adminPage, /人工复核/);
  assert.match(adminPage, /复核通过/);
  assert.match(adminPage, /确认拦截/);

  assert.match(apiClient, /export type SafetyEvent/);
  assert.match(apiClient, /REVIEW_REQUIRED/);
  assert.match(apiClient, /reviewRequiredSafetyEvents/);
});

test("admin console exposes safety appeal queue and review actions", async () => {
  const adminPage = await readAdminSource();
  const apiClient = await readWebApiSource();

  assert.match(adminPage, /申诉处理/);
  assert.match(adminPage, /safetyAppeals/);
  assert.match(adminPage, /safetyAppealStatusFilter/);
  assert.match(adminPage, /\/api\/admin\/safety-appeals/);
  assert.match(adminPage, /requestSafetyAppealReview/);
  assert.match(adminPage, /批准申诉/);
  assert.match(adminPage, /驳回申诉/);
  assert.match(adminPage, /safety-appeal/);

  assert.match(apiClient, /export type SafetyAppeal/);
  assert.match(apiClient, /APPROVED/);
  assert.match(apiClient, /REJECTED/);
});

test("chat keeps safety appeal submission available after a blocked generation", async () => {
  const workspace = await readFile(join(root, "apps/web/app/chat/ChatWorkspace.tsx"), "utf8");
  const appeal = await readFile(join(root, "apps/web/app/chat/SafetyAppeal.tsx"), "utf8");
  const apiClient = await readWebApiSource();
  assert.match(workspace, /<SafetyAppeal/);
  assert.match(appeal, /submitSafetyAppeal/);
  assert.match(appeal, /getSafetyAppeals/);
  assert.match(appeal, /BLOCKED/);
  assert.match(appeal, /REVIEW_REQUIRED/);
  assert.match(apiClient, /body: \{ safetyEventId, reason \}/);
});

test("generation turns surface actual failures and refunds while background recovery remains read-only", async () => {
  const apiMain = await readFile(join(root, "apps/api/src/main.ts"), "utf8");
  const maintenance = await readFile(join(root, "apps/api/src/order-maintenance.ts"), "utf8");
  const turn = await readFile(join(root, "apps/web/app/chat/GenerationTurn.tsx"), "utf8");
  const session = await readFile(join(root, "apps/web/app/chat/useChatSession.ts"), "utf8");
  const worker = await readFile(join(root, "apps/worker/src/main.ts"), "utf8");
  assert.match(apiMain, /startBackgroundGenerationMaintenance/);
  assert.match(maintenance, /GENERATION_MAINTENANCE_INTERVAL_MS/);
  assert.match(turn, /task\.failureMessage/);
  assert.match(turn, /task\.refundedCredits/);
  assert.match(turn, /已退回/);
  assert.match(turn, /重试本轮/);
  assert.match(session, /subscribeGenerationTask/);
  assert.match(session, /\/api\/generation\/tasks\/\$\{encodeURIComponent\(taskId\)\}/);
  assert.doesNotMatch(session, /method: "POST"/);
  assert.match(worker, /refundTaskCredits/);
  assert.match(worker, /deliveredQuote\.creditCost/);
  assert.match(worker, /NO_IMAGES_DELIVERED/);
});

test("chat only offers queue cancellation for pending tasks and applies the server result", async () => {
  const turn = await readFile(join(root, "apps/web/app/chat/GenerationTurn.tsx"), "utf8");
  const workspace = await readFile(join(root, "apps/web/app/chat/ChatWorkspace.tsx"), "utf8");
  assert.match(turn, /task\.status === "PENDING" &&/);
  assert.match(turn, /取消排队/);
  assert.match(workspace, /\/api\/generation\/tasks\/\$\{encodeURIComponent\(task\.id\)\}\/cancel/);
  assert.match(workspace, /session\.applyTask\(\{ task: result\.task, images: \[\] \}\)/);
  assert.match(workspace, /await session\.refreshAccount\(\)/);
});

test("each chat turn owns its real progress and proportional placeholders", async () => {
  const turn = await readFile(join(root, "apps/web/app/chat/GenerationTurn.tsx"), "utf8");
  const progress = await readFile(join(root, "apps/web/app/generate/components/GenerationProgress.tsx"), "utf8");
  assert.match(turn, /<GenerationTaskActivity task=\{task\} images=\{images\} quantity=\{task\.quantity\}/);
  assert.match(turn, /resolvePendingImageIndexes\(task, images\.length\)/);
  assert.match(turn, /<GenerationProcessingPlaceholder/);
  assert.match(turn, /processingAspectRatio=\{`\$\{task\.width\} \/ \$\{task\.height\}`\}/);
  assert.match(progress, /aria-label=\{`第 \$\{index \+ 1\} 张图片正在生成`\}/);
  assert.match(progress, /prefers-reduced-motion: reduce/);
  assert.match(progress, /resolveGenerationProgress/);
  assert.match(turn, /task\.status === "SUCCEEDED" && !images\.length/);
});

test("chat submission appends a new turn without clearing previous results", async () => {
  const composer = await readFile(join(root, "apps/web/app/chat/useChatComposer.ts"), "utf8");
  const workspace = await readFile(join(root, "apps/web/app/chat/ChatWorkspace.tsx"), "utf8");
  assert.match(composer, /submittingRef\.current \|\| active \|\| session\.loading/);
  assert.match(composer, /session\.applyTask\(/);
  assert.doesNotMatch(composer, /setThread\(/);
  assert.match(workspace, /thread\.tasks\.map\(\(task\) =>/);
  assert.match(workspace, /composer\.submitting &&/);
  assert.match(workspace, /composer\.pendingText/);
});

test("legacy generation routes forward parameters into the chat workspace", async () => {
  const generate = await readFile(join(root, "apps/web/app/generate/page.tsx"), "utf8");
  const history = await readFile(join(root, "apps/web/app/history/page.tsx"), "utf8");
  const chat = await readFile(join(root, "apps/web/app/chat/page.tsx"), "utf8");
  const thread = await readFile(join(root, "apps/web/app/chat/[conversationId]/page.tsx"), "utf8");
  assert.match(generate, /await searchParams/);
  assert.match(generate, /params\.set\(key, value\)/);
  assert.match(generate, /redirect\(`\/chat/);
  assert.match(history, /redirect\("\/chat\?view=history"\)/);
  assert.match(chat, /<Suspense/);
  assert.match(chat, /<ChatWorkspace/);
  assert.match(thread, /export \{ default \} from "\.\.\/page"/);
});

test("favorites and history use server-side offset pagination without polling away loaded pages", async () => {
  const favoritesHook = await readFile(join(root, "apps/web/app/favorites/useFavorites.ts"), "utf8");
  const historyPage = await readFile(join(root, "apps/web/app/history/HistoryLibrary.tsx"), "utf8");

  const pages = await readFile(join(root, "apps/web/components/useImagePages.ts"), "utf8");
  const imagesApi = await readFile(join(root, "apps/web/lib/api/images.ts"), "utf8");
  assert.match(favoritesHook, /useImagePages\(project, search, sort, true\)/);
  assert.match(historyPage, /useImagePages\(selectedProjectId, imageSearch, imageSort, onlyFavorites\)/);
  assert.match(imagesApi, /query\.set\("favorite", "true"\)/);
  assert.match(imagesApi, /query\.set\("projectId", project\)/);
  assert.match(pages, /\/api\/images\?\$\{filter\}&limit=\$\{pageSize\}&offset=\$\{offset\}/);
  assert.match(pages, /pageInfo\?\.hasMore/);
  assert.match(pages, /result\.pageInfo\.offset \+ result\.images\.length/);
  assert.doesNotMatch(pages, /offset = .*previous\.images\.length/);

  assert.match(historyPage, /\/api\/generation\/tasks\?limit=\$\{historyPageSize\}&offset=\$\{tasks\.length\}/);
  assert.match(historyPage, /加载更多任务/);
  assert.match(historyPage, /imagePageInfo\?\.total \?\? images\.length/);
  assert.match(historyPage, /加载更多资产/);
  assert.match(historyPage, /detail\?\.task\.id === selectedTaskId/);
  assert.match(historyPage, /detail && detail\.task\.id === selectedTask\?\.id/);
  const pollingSection = historyPage.slice(
    historyPage.indexOf("const refreshActiveTasks"),
    historyPage.indexOf("async function loadHistory")
  );
  assert.doesNotMatch(pollingSection, /loadHistory\(/);
  assert.match(pollingSection, /offset < activeTaskIds\.length; offset \+= 100/);
  assert.match(pollingSection, /activeTaskIds\.slice\(offset, offset \+ 100\)/);
  assert.match(
    pollingSection,
    /\/api\/generation\/tasks\/batch\?ids=\$\{ids\.map\(encodeURIComponent\)\.join\(","\)\}/
  );
  assert.doesNotMatch(pollingSection, /\/api\/generation\/tasks\/\$\{/);
});

test("p2 order and history polish avoids false promises and handles browser/API failures", async () => {
  const historyPage = await readFile(join(root, "apps/web/app/history/HistoryLibrary.tsx"), "utf8");
  const ordersPage = await readFile(join(root, "apps/web/app/orders/page.tsx"), "utf8");

  assert.doesNotMatch(ordersPage, /退款记录/);
  assert.match(ordersPage, /订单状态、金额、支付渠道和创建时间/);

  assert.match(
    historyPage,
    /async function copyPrompt\(prompt: string\) \{[\s\S]*try \{[\s\S]*navigator\.clipboard\.writeText\(prompt\)[\s\S]*\} catch \(error\) \{[\s\S]*复制失败/
  );
  assert.match(
    historyPage,
    /async function toggleFavorite\(image: GeneratedImage\) \{[\s\S]*try \{[\s\S]*apiFetch<\{ imageId: string; favorite: boolean \}>[\s\S]*result\.favorite[\s\S]*\} catch \(error\) \{[\s\S]*收藏状态更新失败/
  );
});

test("generated images expose a DeepPrompt archive flow with account linking and source targets", async () => {
  const turn = await readFile(join(root, "apps/web/app/chat/GenerationTurn.tsx"), "utf8");
  const dialog = await readFile(join(root, "apps/web/app/chat/DeepPromptArchiveDialog.tsx"), "utf8");
  const imageRoutes = await readFile(join(root, "apps/api/src/routes/images.ts"), "utf8");

  assert.ok(turn.includes("DeepPromptArchiveDialog"));
  assert.ok(turn.includes("sourcePromptId"));
  assert.ok(dialog.includes("<dialog"));
  assert.ok(dialog.includes('"draft" | "own" | "submission"'));
  assert.ok(dialog.includes("targets.prompts.map"));
  assert.ok(dialog.includes("targets.source"));
  assert.ok(dialog.includes("前往登录 / 绑定"));
  assert.ok(dialog.includes("重新加载"));
  assert.ok(imageRoutes.includes('"/api/deepprompt/archive-targets"'));
  assert.ok(imageRoutes.includes('"/v1/internal/imagora/archive-targets"'));
  assert.ok(imageRoutes.includes('archivePageUrl: web + "/me/archives?archive="'));
});
