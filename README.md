# Imagora

AI 图片生成平台。基于多 Provider 架构，支持图片生成、积分管理、订单支付、安全审核等完整业务流程。

## 这是什么

Imagora 是一个**面向 C 端付费用户的 AI 出图 SaaS**，完整实现了"注册 → 充值 → 消耗积分出图 → 管理"的商业闭环：

- **用户侧**：使用邀请码注册并验证邮箱 → 购买套餐充值积分 → 在聊天页描述图片并连续创作 → 回看会话、收藏、下载。
- **运营侧**：管理后台管理套餐定价、审核内容、处理申诉、订单对账与退款、查看运营指标与告警。
- **平台方（部署者）**：持有全局密钥（OpenAI / 存储 / 支付 / 邮件 / 安全审核），承担出图成本，靠用户充值覆盖。

整个系统围绕**积分（credits）**运转：出图前先扣积分，任务失败自动退还，充值通过套餐订单 + 支付回调发放。所有积分变动走一张带幂等键的流水账（ledger），可追溯、防重复发放。

> 面向普通用户的部署里，**用户不接触任何 API 密钥**——密钥是平台方的，藏在服务端。只有 clone 本仓库自建部署的人，才需要配置自己的密钥（见「环境变量」与「生产部署」）。

## 图片创作聊天页

创作入口为 `/chat`，会话地址为 `/chat/[conversationId]`。左侧查找会话，正文保留每轮描述、图片和真实任务进度，底部输入框提供模型、比例、数量和报价。图片库承接原历史页的项目归类、下载、收藏与删除功能。

- `/generate` 的旧参数和 `taskId` 链接会重定向到聊天页；`/history` 打开图片库。旧任务首次续作时才归入会话，不批量合并或删除历史数据。
- 会话保存在服务端；浏览器按账号和会话缓存输入草稿、参数及尚未确认的请求 ID。断线重发复用请求 ID，明确重试生成才创建新任务。
- 同一会话同时只执行一轮。后续文本在服务端结合父轮描述，保存用户原话和最终提示词；清除引用后可独立创作。
- 连续描述生成仍是文生图；当前 OpenAI provider 未接入真实原图编辑，不提供“修改指定图片”或未经实现的取消任务按钮。
- PostgreSQL 部署须先应用仓库中所有待执行的 Prisma migration，再启动新版 API/Worker。使用目标部署环境执行 `pnpm --filter ./packages/database run prisma:migrate-deploy`；JSON Store 自动兼容旧数据。不要用 `prisma migrate reset` 升级已有数据。
- 验证入口：`pnpm test`、`pnpm run typecheck`、`pnpm run build`，以及 `pnpm exec playwright test tests/e2e/chat.spec.ts`。浏览器测试使用隔离接口数据，不产生真实生图费用。

## 技术栈

| 层 | 技术 |
|---|---|
| 前端 | Next.js 16 + React 19 + Tailwind CSS + Lucide Icons |
| 后端 | Fastify 5 + Zod + Pino |
| Worker | Node.js 异步任务消费 |
| 数据库 | PostgreSQL 16 + Prisma ORM |
| 缓存/队列 | Redis 7 |
| 存储 | 可切换（内联 / S3 兼容） |
| AI | 可切换（Mock / OpenAI，默认模型 `openai:gpt-image-2`） |
| 支付 | 可切换（Mock / Stripe） |
| 安全审核 | 可切换（本地规则 / 外部服务） |
| 容器化 | Docker Compose |

## 项目结构

```
imagora/
├── apps/
│   ├── api/           # REST API 服务（Fastify）
│   ├── web/           # 前端应用（Next.js）
│   └── worker/        # 后台任务消费（图片生成）
├── packages/
│   ├── shared/        # 公共类型、工具函数
│   ├── database/      # Prisma schema 与数据访问层
│   ├── ai-providers/  # AI 图片生成 Provider 抽象
│   ├── storage/       # 对象存储 Provider 抽象
│   ├── payments/      # 支付 Provider 抽象
│   ├── safety/        # 内容安全审核 Provider 抽象
│   └── queue/         # 任务队列抽象
├── infra/             # Docker Compose、Dockerfile、运维脚本
├── tests/             # 集成测试
└── .env.example       # 环境变量模板
```

## 快速开始

### 环境要求

- **必需**：Node.js >= 22、npm（自带 workspaces）
- **可选**：PostgreSQL 16、Redis 7 —— 本地开发默认用 JSON 文件存储 + 内存队列，**不装这两个也能跑**（见下方说明）

### 本地开发（零外部依赖，最快上手）

clone 下来 `pnpm install --frozen-lockfile` 后即可运行，无需 Postgres、Redis 或任何真实密钥：

```bash
# 1. 克隆仓库
git clone https://github.com/CHEN-YH99/Imagora.git
cd Imagora

# 2. 安装依赖（workspaces 单体仓，根目录一次装全部子包）
pnpm install --frozen-lockfile

# 3. 构建内部依赖包（shared/database 等是 api/web 的依赖，先编译一次）
pnpm run build:packages

# 4. 生成本地环境变量文件，并配置仅供本机使用的管理员账号
cp .env.example .env
# 修改 IMAGORA_BOOTSTRAP_ADMIN_EMAIL 和 IMAGORA_BOOTSTRAP_ADMIN_PASSWORD

# 5. 分别在三个终端启动三个服务
pnpm run dev:api       # API 服务   -> http://127.0.0.1:4100
pnpm run dev:web       # 前端        -> http://127.0.0.1:3100
pnpm run dev:worker    # Worker 任务消费（出图靠它）
```

打开 http://127.0.0.1:3100，使用以下本地管理员账号登录：

- 邮箱：``
- 密码：``

> dev 脚本会自动跑 `infra/scripts/dev-preflight.mjs`，清理 Windows 上残留的端口占用和 Prisma 临时文件，无需手动处理。

### 默认能跑到什么程度

本地服务和 Mock 流程可使用 `.env.example` 中的本地兜底配置。首次初始化管理员账号前，仍需按上方说明设置本地邮箱和唯一密码；不要将示例凭据用于公网部署。

| 能力 | 默认表现 |
|---|---|
| 数据存储 | JSON 文件（`data/imagora-store.json`），不需要 Postgres。即便 `DATA_STORE=prisma`，开发环境下 Prisma 连不上也会自动回退 JSON store |
| 任务队列 | 内存内联（`QUEUE_PROVIDER=inline`），不需要 Redis |
| 图片存储 | base64 内联（`STORAGE_PROVIDER=inline`），不落磁盘 |
| 出图 | 没有任何启用线路时走 `mock` 并返回占位图；可使用环境线路、旧版 OpenAI Key，或在后台配置持久线路 |
| 支付 | `mock`，模拟下单，不真实收费 |
| 邮件 | 验证码/邮件直接打印到控制台，不真发信 |
| 安全审核 | `local`，本地关键词 + 图片格式校验 |
| 验证码 | `builtin`，内置 SVG 点选 |

新用户注册需要邀请码。管理员登录后，在管理后台的「邀请码」中一次可生成 1 至 50 个码，完整码仅在生成时显示，请及时复制分发。每个码只能成功注册一个账号，未使用的码可以撤销。注册成功后请查收验证邮件，再前往登录。所有已有账号（包括管理员）登录时均无需邀请码。

也就是说：**只想在本地把整套流程点一遍（注册、出图、积分、订单、后台）——什么密钥都不用配。** 本地没有配置任何生图线路时会返回占位图；要出真图，可以在 `.env` 配 `IMAGE_CHANNELS` 或 `OPENAI_API_KEY`，也可以在后台添加持久线路。

### 用 Postgres + Redis 跑（可选，贴近生产形态）

想在本地验证 Prisma/BullMQ 真实链路时，先起数据库和 Redis：

```bash
docker compose -f infra/docker-compose.yml up -d postgres redis
```

然后在 `.env` 中设置 `DATA_STORE=prisma`、`QUEUE_PROVIDER=bullmq`，并确保 `DATABASE_URL`、`REDIS_URL` 指向上面起的服务。

### Docker Compose 一键启动（开发形态全套）

```bash
docker compose -f infra/docker-compose.yml up -d
```

启动后访问：
- 前端：http://127.0.0.1:3100
- API：http://127.0.0.1:4100

## 常用命令

| 命令 | 说明 |
|---|---|
| `pnpm run dev` | 启动前端开发服务 |
| `pnpm run dev:api` | 启动 API 开发服务 |
| `pnpm run dev:worker` | 启动 Worker 开发服务 |
| `pnpm run build` | 构建全部 |
| `pnpm run typecheck` | 全量类型检查 |
| `pnpm run test` | 运行集成测试 |
| `pnpm run lint` | ESLint 检查 |
| `pnpm run lint:fix` | ESLint 自动修复 |
| `pnpm run format` | Prettier 格式化 |
| `pnpm run format:check` | Prettier 检查 |
| `pnpm run smoke` | 冒烟测试 |
| `pnpm run p0:check` | P0 生产就绪检查 |
| `pnpm run start` | 生产模式启动前端 |
| `pnpm run start:api` | 生产模式启动 API |
| `pnpm run start:worker` | 生产模式启动 Worker |

## 环境变量

完整变量见 `.env.example`，核心配置说明：

| 变量 | 说明 | 默认值 |
|---|---|---|
| `API_PORT` | API 服务端口 | `4100` |
| `WEB_ORIGIN` | 前端地址 | `http://127.0.0.1:3100` |
| `DATABASE_URL` | PostgreSQL 连接串 | - |
| `REDIS_URL` | Redis 连接串 | - |
| `IMAGE_PROVIDER_DEFAULT` | 默认图片 Provider（`mock` / `openai`） | 自动：有可用 `IMAGE_CHANNELS` 或 `OPENAI_API_KEY` 则 `openai`，否则 `mock` |
| `IMAGE_MODEL_DEFAULT` | 默认图片模型（如 `openai:gpt-image-2`） | Provider 内置默认 |
| `IMAGE_CHANNELS` | 部署级生图 API 通道池：地址、密钥或 `apiKeyEnv`、优先级、启用状态 | 未配置时读取后台持久线路，再兼容旧 OpenAI 配置 |
| `IMAGE_CHANNEL_CONFIG_KEY` | 后台持久线路与临时线路凭据的服务端加密密钥；生产环境至少 32 个字符，API 与 Worker 必须相同 | 本地开发自动生成共享加密密钥，无需手工填写 |
| `IMAGE_CHANNEL_CONFIG_KEY_VERSION` | 当前加密密钥版本；轮换时用于标记新密文 | `v1` |
| `IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS` / `_VERSION` | 轮换期间用于解密旧密文，完成重新加密后移除 | - |
| `IMAGE_MODELS` | 模型目录：展示名、上游模型、请求格式、绑定通道、价格及能力 | 兼容旧的 GPT Image 2 / Mock 模式 |
| `OPENAI_API_KEY` | OpenAI API Key | - |
| `STORAGE_PROVIDER` | 存储 Provider（`inline` / `filesystem` / `s3` / `r2`） | `inline` |
| `PAYMENT_PROVIDER` | 支付 Provider（`mock` / `stripe`） | `mock` |
| `DATA_STORE` | 数据存储方式（非 `prisma` 即走 JSON 文件） | `prisma`（开发环境连不上会自动回退 JSON） |
| `QUEUE_PROVIDER` | 队列 Provider（`inline` / `bullmq`） | `inline` |
| `SAFETY_PROVIDER` | 安全审核 Provider（`local` / `http`） | `local` |
| `CAPTCHA_PROVIDER` | 验证码 Provider；生产环境必须使用 `turnstile` | 本地/测试为 `builtin` |
| `TURNSTILE_SITE_KEY` | Cloudflare Turnstile 公开 Site Key；生产必填，拒绝测试密钥和占位值 | - |
| `TURNSTILE_SECRET_KEY` | Turnstile 服务端 Secret Key；生产必填，仅传给 API 容器 | - |
| `TURNSTILE_TIMEOUT_MS` | Turnstile 校验超时，必须为正整数（毫秒） | `10000` |

生产部署前，在 Cloudflare Turnstile 中添加与 `WEB_ORIGIN` 主机名一致的域名，并在部署环境配置真实的 Site Key 和 Secret Key。生产 Compose 固定使用 `turnstile`，缺少密钥时拒绝启动；API 校验返回的 `hostname` 和 `action=auth`，并通过 Redis 一次性消费 token 摘要。官方测试密钥仅可用于非生产环境。

前端通过 `/api/auth/captcha-config` 获取公开 Site Key，配置加载失败时禁止登录和注册，可点击重新加载；不会退回内置 SVG 验证码。升级后旧登录重试 Cookie 需要重新完成人机验证，通过后仍可在有限次数内重试密码。

兼容说明：旧字段 `AI_PROVIDER`、`OPENAI_IMAGE_MODEL` 仍可识别，但新配置统一建议使用 `IMAGE_PROVIDER_DEFAULT`、`IMAGE_MODEL_DEFAULT`。存在启用的后台持久线路、有效环境通道池或 `OPENAI_API_KEY` 时，系统默认使用 `openai` 兼容接口适配器；否则默认走 `mock`。

多 API、多模型的完整配置示例见 [多模型生图配置](docs/多模型生图配置.md)。后台“生图模型”面板分为数据库持久线路与标签页临时试连。持久线路适合正式运营，由管理员创建、编辑、启停、试连或删除，凭据只在服务端加密保存；临时线路用于个人试用，仍按当前用户和标签页租约隔离，关闭标签页或刷新后需要重新填写 Key。临时凭据在最后一次续期 120 秒后失效，由每 15 秒运行的清理任务移除；已经发送给上游的请求不会因此自动撤销。

URL 历史仅在本浏览器保存，规范化后去重。API Key 不写入浏览器存储，验证后输入框会清空。生产环境必须为 API 和 Worker 配置相同的 `IMAGE_CHANNEL_CONFIG_KEY`（至少 32 个字符）、密钥版本和 `DATABASE_URL`；`OPENAI_API_KEY` 与 `IMAGE_CHANNELS` 可留空，前提是数据库里有启用的持久线路。迁移到 PostgreSQL 前要先执行增量 Prisma migration，API 与 Worker 启动时会从共享数据库加载持久线路并校验渠道。首页和生成工作台通过 `GET /api/generation/models` 获取可用目录。更换环境线路或加密密钥后要同时重启 API 和 Worker。

## 架构设计

### 多 Provider 模式

核心业务模块均采用 Provider 抽象，通过环境变量切换实现：

- **AI Provider**：`mock`（开发用）/ `openai`（生产用），模型通过 `IMAGE_MODEL_DEFAULT` 选择；如果未显式指定 Provider，本地会在检测到 `OPENAI_API_KEY` 时自动切到 `openai`
- **Storage Provider**：`inline`（本地文件）/ `s3`、`r2`（S3 兼容存储）
- **Payment Provider**：`mock`（模拟支付）/ `stripe`（Stripe 真实支付）
- **Queue Provider**：`inline`（内存队列）/ `bullmq`（Redis 队列）
- **Mailer Provider**：`console`（开发输出）/ `smtp`（真实邮件投递）
- **Safety Provider**：`local`（本地规则）/ `http`（第三方审核服务）

### 请求流程

```
用户 -> Web (Next.js) -> API (Fastify)
                          ├── 验证 & 限流
                          ├── 创建生成任务 -> Queue
                          └── 返回任务 ID

Worker <- Queue 消费任务
  ├── Safety 审核
  ├── AI Provider 生成图片
  ├── Storage 上传存储
  └── 更新任务状态

用户 -> Web 轮询任务状态 -> 获取结果
```

### 前端页面

| 路径 | 功能 |
|---|---|
| `/` | 首页 |
| `/generate` | 图片生成 |
| `/history` | 生成历史 |
| `/favorites` | 收藏夹 |
| `/pricing` | 套餐定价 |
| `/orders` | 订单管理 |
| `/account` | 账户设置 |
| `/admin` | 管理后台 |
| `/login` | 登录 |
| `/register` | 使用一次性邀请码注册 |

## 核心概念

理解这几个领域概念，才能看懂业务流转：

| 概念 | 说明 |
|---|---|
| **积分 Credits** | 平台内的消费货币。每个用户一个积分账户（余额 / 累计获得 / 累计消耗）。出图消耗、充值发放、失败退还都作用于它。 |
| **积分流水 Ledger** | 每一笔积分变动（`GRANT` 发放 / `SPEND` 消费 / `REFUND` 退还 / `EXPIRE` 过期 / `ADJUST` 调整）都记一条带**唯一幂等键**的流水，防止重复扣费或重复发放。 |
| **套餐 Plan** | 充值商品，定义价格、货币、发放积分数、有效期。管理后台维护。 |
| **订单 Order** | 用户购买套餐产生的订单，状态机 `PENDING → PAID / CANCELED / REFUNDED / CLOSED`。价格以服务端套餐快照为准，不信任前端传值。 |
| **支付事件 PaymentEvent** | 支付 Provider 回调（webhook）落库的原始事件，按 `(provider, providerEventId)` 唯一，校验金额后通过 `order-grant:{orderId}` 幂等发放积分。 |
| **生成任务 Task** | 一次出图请求，状态机 `PENDING → RUNNING → SUCCEEDED / FAILED / CANCELED / BLOCKED`。创建时校验积分、安全、幂等（`clientRequestId`），由 worker 消费；失败通过 `task-refund:{taskId}` 幂等退款一次。 |
| **安全审核 Safety** | 提示词与上传图片先过审核，结果 `PASSED / BLOCKED / REVIEW_REQUIRED`。命中拦截返回 `CONTENT_BLOCKED`，用户可发起申诉（Appeal）走人工复核。 |

### 出图积分链路（一次典型流程）

```
提交任务 → 校验(功能开关/登录/安全/积分余额/幂等) → 扣积分(SPEND) → 入队
   worker 消费 → Safety 审核 → AI 出图 → 存储落库 → 标记 SUCCEEDED
   若失败 → 标记 FAILED → 退还积分(REFUND，幂等一次)
```

## 数据模型

完整定义见 [`packages/database/prisma/schema.prisma`](packages/database/prisma/schema.prisma)。核心表：

| 分组 | 表 |
|---|---|
| 账号 | `User`、`Session`、`EmailVerificationToken`、`PasswordResetToken` |
| 积分 | `UserCreditAccount`、`CreditLedgerEntry` |
| 出图 | `GenerationTask`、`GeneratedImage`、`ReferenceImage`、`ImageProject`、`ImageFavorite` |
| 交易 | `Plan`、`Order`、`PaymentEvent` |
| 安全 | `SafetyEvent`、`SafetyAppeal`、`SafetyRule` |
| 运维 | `AdminAuditLog`、`OperationalIncident`、`AlertNotification` |

## 延伸文档

代码里已有一套完整的维护与运维文档，按需查阅：

| 文档 | 内容 |
|---|---|
| [`docs/maintenance/00-项目总览.md`](docs/maintenance/00-项目总览.md) | 代码分层、模块责任、推荐阅读顺序 |
| [`docs/maintenance/01`~`07`](docs/maintenance/) | 本地启动、认证、出图主链路、积分支付、存储预览、后台安全、问题排查 |
| [`docs/maintenance/generated/`](docs/maintenance/generated/) | 自动生成地图：API 路由、Web 页面、包结构、环境变量（`pnpm run docs:maintenance` 更新） |
| [`infra/README.md`](infra/README.md) | API 契约、错误码表、告警阈值、回滚与事故处置 runbook |
| [`docs/生产部署与验证手册.md`](docs/生产部署与验证手册.md) | Docker Compose 生产形态部署与验证流程 |

## 生产部署

### 构建镜像

```bash
docker compose -f infra/docker-compose.prod.yml build
```

### 生产环境变量

生产部署时需要配置：

- 从 `.env.production.example` 复制到部署平台的环境变量/Secret 管理处，并替换所有示例值；不要把真实密钥写回仓库。
- `DATABASE_URL`：指向生产 PostgreSQL
- `REDIS_URL`：指向生产 Redis
- `IMAGE_PROVIDER_DEFAULT=openai`，并至少配置一条可用生图线路：后台持久线路、`IMAGE_CHANNELS` 环境线路，或旧版 `OPENAI_API_KEY`
- 新 PostgreSQL 库首次启动时还没有后台持久线路，先临时保留一条环境线路（`IMAGE_CHANNELS` 或 `OPENAI_API_KEY`）让 API 与 Worker 启动；登录后台添加并试连持久线路后，再移除环境线路并同时重启 API 与 Worker。已有持久线路的数据库可跳过这一步。
- 可选：`IMAGE_MODEL_DEFAULT=openai:gpt-image-2`
- `STORAGE_PROVIDER=s3` 或 `STORAGE_PROVIDER=r2` + S3 兼容存储配置
- `PAYMENT_PROVIDER=stripe` + Stripe 相关配置
- `MAILER_PROVIDER=smtp` + `SMTP_HOST` / `SMTP_USER` / `SMTP_PASSWORD` / `SMTP_FROM`
- `SAFETY_PROVIDER=http` + `SAFETY_TEXT_ENDPOINT` / `SAFETY_IMAGE_ENDPOINT`
- `SESSION_COOKIE_SECURE=true`

### P0 生产就绪检查

仓库内 P0 收口命令：

```bash
pnpm run p0:check
```

它会强制执行生产配置、构建产物、备份恢复和灰度清单检查。真实 OpenAI、S3/R2、Stripe、SMTP、第三方安全审核必须在灰度环境拿真实账号与密钥再做 smoke，不能用本地 mock 结果冒充。

最终灰度签收使用强制外部验收入口：

```bash
pnpm run p0:check:external
```

这个命令要求 `P0_EXTERNAL_SMOKE_PASSED=1` 且 `P0_EXTERNAL_SMOKE_EVIDENCE` 指向灰度 smoke/load 运行记录。

## 测试

```bash
# 运行集成测试（需要先构建 packages 和 apps）
pnpm run test

# 冒烟测试
pnpm run smoke
```

## License

Private
