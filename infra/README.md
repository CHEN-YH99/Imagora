# Imagora Local Runtime

This Compose file starts the web app, API, worker, PostgreSQL, and Redis.

```bash
docker compose -f infra/docker-compose.yml up
```

This is a development runtime. The app still uses the local JSON store by default, while PostgreSQL and Redis are available for the Prisma/BullMQ migration checkpoint.

## Production-Style Runtime

The production-style Compose file builds immutable images for Web, API, and Worker instead of running `pnpm install --frozen-lockfile && pnpm run dev` inside containers.

Use the production template as the deployment environment checklist:

```bash
cp .env.production.example .env.production
```

Replace every example value in your deployment platform or secret manager. Do not commit `.env.production` or any real credential file.

```bash
pnpm run deploy:local-prod
```

Equivalent direct command:

```bash
docker compose -f infra/docker-compose.prod.yml up -d --build
```

新 PostgreSQL 库首次启动时，用 `IMAGE_CHANNELS` 或 `OPENAI_BASE_URL` 和 `OPENAI_API_KEY` 的组合提供至少一条生图中转线路。已有启用的后台持久线路时可省略环境线路。单线路部署请把模板中的地址换成中转地址，程序会拒绝 `openai.com` 及其子域名。

Default services:

| Service | Image source | Port |
| --- | --- | --- |
| `web` | `infra/Dockerfile.web` | `3100` |
| `api` | `infra/Dockerfile.api` | `4100` |
| `worker` | `infra/Dockerfile.worker` | internal |
| `postgres` | `postgres:16-alpine` | internal |
| `redis` | `redis:7-alpine` | internal |

Production-style defaults use Prisma/PostgreSQL and BullMQ/Redis:

```text
DATA_STORE=prisma
QUEUE_PROVIDER=bullmq
```

For a real production environment, replace mock providers before accepting paid traffic:

```text
IMAGE_PROVIDER_DEFAULT=openai
PAYMENT_PROVIDER=stripe
STORAGE_PROVIDER=s3 # or r2
MAILER_PROVIDER=smtp
SAFETY_PROVIDER=local
```

Required provider settings:

```text
OPENAI_BASE_URL=https://relay.example/v1 # 单线路时填写实际中转地址
OPENAI_API_KEY=... # 中转密钥
IMAGE_CHANNELS=... # 可选，每条线路必须提供 baseUrl，配置后优先于单线路环境变量
IMAGE_CHANNEL_CONFIG_KEY=... # 必填，强随机值且至少 32 个字符；API 与 Worker 完全一致
IMAGE_CHANNEL_CONFIG_KEY_VERSION=v1
IMAGE_MODEL_DEFAULT=openai:gpt-image-2
S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com
S3_REGION=auto
S3_BUCKET=imagora
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...
STRIPE_SECRET_KEY=sk_...
STRIPE_WEBHOOK_SECRET=whsec_...
SMTP_HOST=smtp.example.com
SMTP_USER=...
SMTP_PASSWORD=...
SMTP_FROM=noreply@example.com
SESSION_COOKIE_SECURE=true
NEXT_PUBLIC_PAYMENT_PROVIDER=stripe
```

后台管理页保存的持久线路加密后写入共享 PostgreSQL，API 和 Worker 必须使用相同 `DATABASE_URL`、当前/旧密钥和版本配置。API 启动时从数据库加载线路后校验是否至少存在一个启用渠道；静态发布演练只检查环境与构建，不能替代这项运行时数据库校验。

Legacy compatibility remains for `AI_PROVIDER` and `OPENAI_IMAGE_MODEL`, but new deployments should use `IMAGE_PROVIDER_DEFAULT` and `IMAGE_MODEL_DEFAULT`.

Railway 独立部署时，先更新 API 和 Worker，再为两个服务设置相同的 `SAFETY_PROVIDER=local`。此模式忽略外部审核地址和令牌，按后台启用的拦截词、复核词依次检查正反向提示词。空词表表示没有启用的规则。图片只做格式和文件特征检查，无法识别画面内容。生图中转仍可能按供应商规则拒绝生成。

如果选择 `SAFETY_PROVIDER=http`，两个服务都必须配置 `SAFETY_TEXT_ENDPOINT` 和 `SAFETY_IMAGE_ENDPOINT`。当前 `infra/docker-compose.prod.yml` 固定使用 HTTP 审核，单改环境文件无法切换该模板的审核模式。

生产环境仍需使用真实的生图中转、对象存储、邮件服务、Prisma/PostgreSQL 和安全 Cookie。启用支付时还要验证 Stripe 的 webhook 签名。

## Runtime Checks

Before a gray release, run the local quality gate:

```bash
pnpm run typecheck
pnpm test
pnpm run build
pnpm run release:drill
pnpm run p0:check
npm audit --omit=dev
git diff --check
```

After deployment, run smoke and load checks:

```bash
pnpm run smoke
pnpm run load:smoke
```

By default, `pnpm run load:smoke` starts a local built API on `API_BASE_URL` when `API_BASE_URL` is not set. Use `API_BASE_URL`, `WEB_BASE_URL`, `LOAD_MANAGE_API=0`, `LOAD_REQUESTS`, `LOAD_CONCURRENCY`, `LOAD_TARGETS`, `LOAD_AVG_MS`, `LOAD_P95_MS`, and `LOAD_FAILURE_RATE_MAX` to target another environment and set release thresholds.

`pnpm run load:smoke` checks `/health` and `/api/features` by default. `LOAD_TARGETS` accepts a comma-separated list, for example:

```bash
LOAD_TARGETS=/health,/api/features LOAD_P95_MS=1000 LOAD_FAILURE_RATE_MAX=0 pnpm run load:smoke
```

### PostgreSQL 图库与业务性能测试

准备只监听本机的 PostgreSQL 16 测试实例和空库 `imagora_perf_test`。使用 Docker 时将压测容器的共享内存配置为 `--shm-size=512m`。两项脚本从进程环境读取 `PERF_DATABASE_URL`，只接受本机且符合该命名的数据库，也接受带下划线后缀的独立测试库。默认每次运行追加一批带独立 ID 的合成记录并保留，报告包含实际库表行数。将 `PERF_FIXTURE_RUN_ID` 设为同库图库报告里的 `runId`，业务压测会复用该批记录并签发新的测试会话。

```powershell
$env:PERF_DATABASE_URL = '<本机专用测试库连接串>'
$env:DATABASE_URL = $env:PERF_DATABASE_URL
pnpm --filter ./packages/database run prisma:migrate-deploy
pnpm run build:packages
pnpm --filter ./apps/api run build
pnpm run perf:gallery
pnpm run load:business
```

- `perf:gallery` 每批包含 12 万张图，最大账号 5 万张，另有 100 个各 700 张的账号。脚本捕获实际 Prisma 列表及计数 SQL 和绑定参数，比较普通账号、首屏、深页和不同命中率的搜索，输出 `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` 及耗时分位。
- `load:business` 通过真实 HTTP 访问图库、搜索、收藏、任务历史和后台任务列表，分别测仅 HTTP、以及同时保留活跃 SSE 的场景。SSE 通过测试任务的数据库版本更新验证广播。默认每轮每场景 40 个请求，HTTP 并发 12，SSE 连接 12，Prisma 连接池上限 8。可用 `PERF_REQUESTS`、`PERF_CONCURRENCY`、`PERF_SSE_CLIENTS`、`PERF_POOL_SIZE` 调整。Prisma 引擎追踪记录连接获取耗时（含排队及获取连接的其他开销）与 SQL 延迟，`PERF_SLOW_QUERY_MS` 默认 25 ms。
- 添加 `PERF_BROWSER=1` 可测已认证的 `/chat`、`/history` 和 `/favorites`。先用指向压测 API 的 `NEXT_PUBLIC_API_BASE_URL` 构建 Web。Chromium 默认通过 Playwright 启动本机 Chrome，每页使用五个独立上下文。可以用 `PERF_CHROME_CHANNEL=msedge` 改用 Edge。默认 `PERF_API_PORT=44100`、`PERF_WEB_PORT=43100`，使用其他 API 端口时对应调整 Web 构建参数。

```powershell
$env:NEXT_PUBLIC_API_BASE_URL = 'http://127.0.0.1:44100'
pnpm --filter ./apps/web run build
$env:PERF_BROWSER = '1'
pnpm run load:business
```

原始 JSON 记录位于 `.tmp/performance/`，其中浏览器报告含 TTFB、FCP、观察窗口内的 LCP/CLS、页面就绪、长任务及网络请求。浏览器使用回环网络和内联样例缩略图。数据库与 HTTP 压测使用本机合成数据和模拟生成状态更新。

#### 2026-12-17 图库查询基线

PostgreSQL 16.16，12 万张合成图，普通账号 700 张，大账号 5 万张。每个场景预热一次、交错执行九次。前两列来自 `EXPLAIN ANALYZE`，最后一列包含 Prisma 事务、关联读取及结果映射。

| 场景 | SQL 取页 p50 | SQL 计数 p50 | Store p95 |
| --- | ---: | ---: | ---: |
| 普通账号首屏 | 0.09 ms | 0.27 ms | 16 ms |
| 普通账号常见词 | 0.84 ms | 3.15 ms | 19 ms |
| 大账号首屏 | 0.11 ms | 31.71 ms | 53 ms |
| 大账号 `offset=40,000` | 32.07 ms | 32.66 ms | 79 ms |
| 大账号 `offset=1,000,000`（空页） | 82.34 ms | 33.04 ms | 73 ms |
| 大账号常见词首页 | 1.19 ms | 91.59 ms | 274 ms |
| 大账号常见词 `offset=5,000` | 137.90 ms | 93.14 ms | 443 ms |
| 大账号少见词（图片元数据命中） | 136.19 ms | 100.62 ms | 470 ms |
| 大账号少见词（任务提示词命中） | 140.87 ms | 97.57 ms | 512 ms |
| 大账号无命中 | 131.72 ms | 99.04 ms | 651 ms |

普通首屏与大账号前 4 万条使用 `generated_images_user_id_created_at_idx`。`offset=40,000` 扫描约 40,025 个索引行，百万偏移的空页走并行扫描和排序。大账号无搜索计数走顺序扫描。常见词首页走有序索引与嵌套循环，计数及少见词取页常走两表扫描和哈希连接。SQL 和 Store 数值来自两组单独计时，受并行计划与缓存波动影响。

下一轮优化实验优先验证把跨表 `OR` 拆成可独立使用索引的两支，并按图片 ID 去重，比较元数据 `lower` 表达式及任务提示词的三元组索引。回归覆盖字面 `%`、`_` 和反斜杠、历史图片回退、项目与收藏过滤及稳定排序。`(created_at,id)` 游标适合连续翻页，同时需要明确现有 `total` 和随机跳页的使用方式。这次提交提供基线脚本，索引和分页契约留待对照实验。

#### 2026-12-17 业务与浏览器基线

同规模 PostgreSQL 16.16 测试库，HTTP 并发 12、连接池上限 8，每阶段 360 个请求。两个阶段共 720 个请求全部通过数据校验。初次测试中 PostgreSQL 日志显示并行查询耗尽容器共享内存，部分搜索返回 HTTP 500。以下结果来自 512 MB 共享内存容器的完整复跑。

| 场景 | 仅 HTTP p95 | 并行 12 条 SSE p95 |
| --- | ---: | ---: |
| 普通图库 | 123 ms | 121 ms |
| 大账号图库 | 150 ms | 139 ms |
| 大账号图库 `offset=40,000` | 207 ms | 197 ms |
| 普通账号搜索 | 89 ms | 94 ms |
| 大账号常见词搜索 | 428 ms | 406 ms |
| 大账号无命中搜索 | 740 ms | 870 ms |
| 收藏 | 125 ms | 156 ms |
| 任务历史 | 123 ms | 142 ms |
| 后台任务列表 | 126 ms | 119 ms |

混合阶段，连接获取 p95 为 58 ms，SQL p95 为 60 ms。3,072 个 SQL 语句样本中，243 个耗时至少 25 ms。搜索计数和取页两组 SQL 的 p95 分别为 337 ms 和 477 ms，合计出现 120 次达到慢查询阈值的调用。12 条 SSE 都收到更改，首条快照 p95 为 1,054 ms，数据库提交后推送 p95 为 593 ms。请求延迟随缓存、查询并发与计划变化。

| 桌面 Chrome，五次冷浏览器上下文取中位数 | FCP | LCP | CLS | 页面就绪 |
| --- | ---: | ---: | ---: | ---: |
| `/chat` | 32 ms | 148 ms | 0.191 | 177 ms |
| `/history`，重定向到 `/chat?view=history` | 44 ms | 228 ms | 0.310 | 284 ms |
| `/favorites` | 36 ms | 132 ms | 0.181 | 203 ms |

三页均验证已登录，历史和收藏均验证缩略图成功解码。三页最大的共同位移记录包含页头导航及其下方内容区。这里的页面就绪要求创作页能看到输入区，历史与收藏能看到已解码缩略图。采样使用桌面 1366×768、无网络节流的回环连接和内联缩略图。

`pnpm run release:drill` performs a local gray-release rehearsal without deploying: it verifies the production configuration checklist, build artifacts, JSON backup/restore hashing, and rollback checklist. Missing real provider credentials are warnings by default because local development cannot invent external accounts; set `RELEASE_DRILL_STRICT=1` before an actual gray release to fail on those gaps.

`pnpm run p0:check` 会以严格模式运行 `release:drill`。生图中转、S3/R2、邮件服务和已开启的支付功能需要在灰度环境中联调。仅在 `SAFETY_PROVIDER=http` 时需要联调外部审核服务。没有实际联调记录时，`external-provider-smoke` 保持 `manual`。

最终灰度 P0 签收前，先对已部署的灰度环境运行 smoke 和 load 检查：

```bash
API_BASE_URL=https://<gray-api> WEB_BASE_URL=https://<gray-web> SMOKE_MANAGE_SERVICES=0 pnpm run smoke
API_BASE_URL=https://<gray-api> LOAD_MANAGE_API=0 LOAD_FAILURE_RATE_MAX=0 pnpm run load:smoke
```

然后强制要求外部联调证据：

```bash
P0_REQUIRE_EXTERNAL_SMOKE=1 P0_EXTERNAL_SMOKE_PASSED=1 P0_EXTERNAL_SMOKE_EVIDENCE=<run-id-or-url> pnpm run p0:check
```

最终签收也可以使用等价入口：

```bash
P0_EXTERNAL_SMOKE_PASSED=1 P0_EXTERNAL_SMOKE_EVIDENCE=<run-id-or-url> pnpm run p0:check:external
```

The API health probe is:

```bash
curl http://127.0.0.1:4100/health
```

The admin operational metrics endpoint is:

```bash
GET /api/admin/metrics
```

It returns service uptime, HTTP counters, domain counters, feature flags, and order maintenance counters.

## Alert Thresholds

The MVP exposes operational alerts in `GET /api/admin/metrics`. The defaults are intentionally conservative for a gray release:

| Variable | Default | Meaning |
| --- | ---: | --- |
| `ALERT_GENERATION_FAILURE_RATE` | `0.35` | Alert when failed generation tasks exceed this terminal-task ratio. |
| `ALERT_GENERATION_BACKLOG_MAX` | `25` | Alert when pending plus running generation tasks exceed this count. |
| `ALERT_STALE_RUNNING_MINUTES` | `10` | Running tasks older than this are treated as stale. |
| `ALERT_STALE_RUNNING_TASKS_MAX` | `0` | Alert when stale running tasks exceed this count. |
| `ALERT_PENDING_ORDERS_MAX` | `50` | Alert when pending payment orders exceed this count. |
| `ALERT_PAYMENT_AMOUNT_MISMATCH_MAX` | `0` | Alert when payment succeeded events have amount mismatches. |
| `ALERT_HTTP_FAILURE_RATE` | `0.05` | Alert when HTTP 5xx responses exceed this request ratio. |

## Gray Release Checklist

1. Confirm `FEATURE_GENERATION_ENABLED`, `FEATURE_PAYMENTS_ENABLED`, `FEATURE_UPLOADS_ENABLED`, and `FEATURE_DOWNLOADS_ENABLED` match the release plan.
2. Confirm `ORDER_PENDING_TTL_MINUTES` is set. The default is 30 minutes.
3. Confirm production secrets are injected through environment variables only.
4. Run the quality gate above from a clean install.
5. Confirm an admin can open `/admin`, read metrics, and trigger order reconciliation.
6. Submit one mock generation task and verify it reaches `SUCCEEDED`.
7. Submit one blocked prompt and verify it returns `CONTENT_BLOCKED`.
8. Create one order, simulate a successful payment webhook, and verify credits are granted once.
9. Upload one valid reference image and one disguised invalid file.
10. Watch generation success rate, payment event count, HTTP failures, and order maintenance counters for 24 to 48 hours before full rollout.
11. Run `pnpm run smoke` against the gray environment.
12. Run `pnpm run load:smoke` against the API health and feature endpoints and keep p95 below the release target.
13. Run `pnpm run release:drill`; for real gray release rehearsal, use `RELEASE_DRILL_STRICT=1`.

## API Contracts

### Generation

`POST /api/generation/tasks` creates an async task and returns immediately with a task id. The API validates feature flags, auth, reference image ownership, prompt safety, credit balance, and `clientRequestId` idempotency before enqueueing work.

`GET /api/generation/tasks/:taskId` is the polling endpoint. Terminal statuses are `SUCCEEDED`, `FAILED`, `CANCELED`, and `BLOCKED`.

`POST /api/generation/tasks/:taskId/retry` creates a new task from a failed or blocked task and charges credits again through the normal ledger path.

### Payments

`POST /api/orders` creates a pending order from the server-side plan snapshot. Frontend prices are not trusted.

`POST /api/payments/webhooks/:provider` verifies the provider payload, stores the raw payment event once, checks the amount against the order, and grants credits through `order-grant:{orderId}` idempotency.

`POST /api/admin/maintenance/reconcile` closes expired pending orders, replays valid succeeded payment events, and backfills missing paid-order credit grants.

### Worker

The worker processes generation jobs from BullMQ or the inline JSON-store scanner. It moves tasks through `PENDING -> RUNNING -> SUCCEEDED|FAILED`, stores generated images, and refunds failed tasks once through `task-refund:{taskId}` idempotency.

## Error Code Guide

| Code | User-facing copy | Operator action |
| --- | --- | --- |
| `VALIDATION_ERROR` | Some submitted fields are invalid. | Check request payload and field limits. |
| `UNAUTHORIZED` | Please sign in again. | Confirm token/session expiry. |
| `FORBIDDEN` | This account cannot access the requested resource. | Check role, ownership, or account status. |
| `NOT_FOUND` | The requested item was not found. | Check resource id and ownership. |
| `CONFLICT` | This action conflicts with existing data. | Check duplicate email or idempotency key. |
| `INSUFFICIENT_CREDITS` | Not enough credits for this generation. | Ask the user to top up or lower quantity/quality. |
| `CONTENT_BLOCKED` | The prompt or upload did not pass safety checks. | Review safety rule hit and user appeal context. |
| `TASK_NOT_RETRYABLE` | This task cannot be retried. | Confirm task status is failed or blocked. |
| `PLAN_UNAVAILABLE` | This plan is no longer available. | Check plan status in admin. |
| `ORDER_NOT_PAYABLE` | This order can no longer be paid. | Create a new order unless a late provider webhook is being reconciled. |
| `RATE_LIMITED` | Too many requests. Please retry later. | Check IP activity and rate-limit headers. |
| `FEATURE_DISABLED` | This feature is temporarily unavailable. | Confirm feature flags and incident status. |
| `INTERNAL_ERROR` | Something went wrong. | Search logs by `requestId`. |

## Rollback

Use feature flags before rolling back infrastructure:

1. Payment incident: set `FEATURE_PAYMENTS_ENABLED=false`, keep generation and history online, then run `POST /api/admin/maintenance/reconcile` after the provider recovers.
2. AI provider incident: set `FEATURE_GENERATION_ENABLED=false`, keep account, pricing, history, and orders online.
3. Storage incident: set `FEATURE_DOWNLOADS_ENABLED=false`, keep task status and history visible.
4. Upload incident: set `FEATURE_UPLOADS_ENABLED=false`, keep text-to-image generation online.
5. Bad deploy: restore the previous app image or commit, keep the data volume, then run the quality gate and health probe.

Never delete the PostgreSQL volume or JSON store during rollback. Data rollback must be a restore from a verified backup, not a volume wipe.

## Incident Runbook

### Payment credits did not arrive

1. Open `/admin` and check operational metrics.
2. Trigger `Reconcile orders`.
3. Verify `reconciledPaidOrders` or `reconciledPaymentEvents` increased.
4. Check the affected user credit ledger for `order-grant:{orderId}`.
5. If the payment provider webhook amount does not match the order amount, do not manually grant credits until the provider event is verified.

### Pending orders pile up

1. Confirm `ORDER_PENDING_TTL_MINUTES`.
2. Trigger `POST /api/admin/maintenance/reconcile`.
3. Verify `closedExpiredOrders` increased.
4. If new orders keep piling up, disable payments and inspect provider status.

### Generation tasks are stuck

1. Check `/api/admin/metrics` for failed and running task counts.
2. Restart the worker.
3. Keep `FEATURE_GENERATION_ENABLED=false` if the provider failure rate is high.
4. Verify failed tasks refund credits once, not repeatedly.

### Unsafe upload or prompt bypass

1. Add or update the safety rule in `/admin`.
2. Confirm the rule writes an audit log.
3. Re-test the prompt or upload path.
4. Keep `FEATURE_UPLOADS_ENABLED=false` if file validation is suspected to be broken.

## Database Migration Notes

生产环境使用 Prisma/PostgreSQL 时，先将 `DATABASE_URL` 指向目标数据库，再把已提交的迁移作为一次性发布步骤执行。此步骤应在 API 启动前完成，API 启动本身不会自动应用迁移：

```bash
pnpm --filter ./packages/database run prisma:migrate-deploy
```

本地性能测试库也使用该迁移命令。不要在生产环境用 `prisma:push` 代替已提交的迁移。

For Prisma checkpoints:

```bash
pnpm --filter ./packages/database run prisma:validate
pnpm --filter ./packages/database run prisma:generate
pnpm --filter ./packages/database run prisma:push
```

Migration rollback must use a database backup taken before the migration. Do not rely on `prisma db push` as a reversible migration tool.

## JSON Store Backup

The production-style runtime should use PostgreSQL. For local JSON-store environments, use:

```bash
pnpm run backup:json
pnpm run restore:json -- backups/imagora-store-YYYY-MM-DDTHH-MM-SS-000Z.json
```

`IMAGORA_STORE_PATH` controls the source/target store path. `BACKUP_DIR` controls the backup directory.

Backups now validate JSON before copying, write a sibling `.manifest.json` with `sha256`, and verify the copied file hash. Restore validates JSON and checks the manifest hash when it is present before copying back to the target store.

## Object Storage Lifecycle

The inline storage provider is only for local and smoke environments. Production S3/R2/OSS/COS buckets must enforce:

1. Default private objects.
2. Lifecycle expiration for temporary reference uploads. The worker also removes expired reference rows and objects in bounded batches; bucket lifecycle rules remain the recovery backstop when the worker is unavailable.
3. No permanent CDN cache for private generated images.
4. Versioning or object-lock policy for rollback-sensitive assets.
5. Periodic review of orphaned objects whose database rows were deleted.

The repository cannot verify the live S3/R2/OSS/COS bucket policy. Confirm the lifecycle rule in the deployment account before production launch.
