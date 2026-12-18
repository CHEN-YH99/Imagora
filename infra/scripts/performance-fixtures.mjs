import { randomUUID } from "node:crypto";
import { PrismaClient } from "../../packages/database/generated/client/index.js";

export const pageSize = 24;
export const deepOffset = 40_000;
export const searchTerms = { common: "studio", metadata: "copperplate", task: "bluehour", missing: "no-such-fixture" };
export const thumbnail =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5uoAAAAASUVORK5CYII=";

export function databaseTarget() {
  const url = new URL(process.env.PERF_DATABASE_URL ?? "postgresql://127.0.0.1/imagora_perf_test");
  if (
    !process.env.PERF_DATABASE_URL ||
    !["postgresql:", "postgres:"].includes(url.protocol) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    !/^\/imagora_perf_test(?:_[a-z0-9_]+)?$/.test(url.pathname) ||
    (url.searchParams.has("schema") && url.searchParams.get("schema") !== "public") ||
    url.searchParams.has("host")
  ) {
    throw new Error("Set PERF_DATABASE_URL to a dedicated local imagora_perf_test database (schema public)");
  }
  return url;
}

function fixtureAccounts(runId) {
  const accountCount = 101;
  const heavyImageCount = 50_000;
  const regularImageCount = 700;
  const user = (index) => `${runId}:user:${index}`;
  const activeTask = (index) => `${runId}:active:${index}`;
  const pool = Array.from({ length: accountCount }, (_, index) => ({
    userId: user(index),
    taskId: activeTask(index),
    token: randomUUID(),
    imageCount: index === 0 ? heavyImageCount : regularImageCount
  }));
  const admin = { userId: `${runId}:admin`, token: randomUUID() };
  return { runId, accountCount, heavyImageCount, regularImageCount, pool, admin };
}

export async function seedFixtures(prisma, runId) {
  const fixture = fixtureAccounts(runId);
  const { accountCount, heavyImageCount, regularImageCount, pool, admin } = fixture;

  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`
      INSERT INTO users (id, email, password_hash, nickname, role, email_verified_at, updated_at)
      SELECT ${runId} || ':user:' || n, ${runId} || '-u' || n || '@example.invalid',
             'synthetic-no-password', 'Imagora performance fixture', 'USER'::"UserRole", now(), now()
      FROM generate_series(0, ${accountCount}::int - 1) AS users(n)
      UNION ALL
      SELECT ${admin.userId}, ${runId} || '-admin@example.invalid',
             'synthetic-no-password', 'Imagora performance administrator', 'ADMIN'::"UserRole", now(), now()`;
      await createFixtureAccounts(tx, fixture);
      await tx.$executeRaw`
      INSERT INTO generation_tasks (id, user_id, client_request_id, prompt, style, aspect_ratio, width, height,
                                    quantity, quality, model_provider, model_name, status, credit_cost, created_at, updated_at)
      SELECT ${runId} || ':task:' || account || ':' || n, ${runId} || ':user:' || account, 'fixture-' || n,
             CASE WHEN n % 991 = 0 THEN 'BlueHour ' ELSE '' END ||
             CASE WHEN n % 7 = 0 THEN 'Studio ' ELSE '' END ||
             repeat('Rainy street photo with window reflections and soft natural light. ', 4),
             'photographic', '1:1', 1024, 1024, 1, 'standard', 'fixture', 'fixture', 'SUCCEEDED', 1,
             now() - n * interval '1 second', now() - n * interval '1 second'
      FROM generate_series(0, ${accountCount}::int - 1) AS accounts(account)
      CROSS JOIN LATERAL generate_series(1, CASE WHEN account = 0 THEN ${heavyImageCount}::int ELSE ${regularImageCount}::int END) AS images(n)`;
      await tx.generationTask.createMany({
        data: pool.map(({ taskId, userId }) => ({
          id: taskId,
          userId,
          clientRequestId: taskId,
          prompt: "Synthetic active generation",
          style: "photographic",
          aspectRatio: "1:1",
          width: 1024,
          height: 1024,
          quantity: 1,
          quality: "standard",
          modelProvider: "fixture",
          modelName: "fixture",
          status: "RUNNING",
          creditCost: 1,
          startedAt: new Date()
        }))
      });
      await tx.$executeRaw`
      INSERT INTO generated_images (id, task_id, user_id, storage_key, thumbnail_key, thumbnail_url, width, height,
                                    file_size, mime_type, visibility, generation_metadata, created_at)
      SELECT replace(id, ':task:', ':image:'), id, user_id, id || '.png', id || '.thumb.png', ${thumbnail},
             1024, 1024, 750000, 'image/png', 'PRIVATE',
             CASE WHEN split_part(id, ':', 4)::int % 5 = 0 THEN '{}'::jsonb
                  ELSE jsonb_build_object('prompt', (CASE WHEN split_part(id, ':', 4)::int % 997 = 0
                                                         THEN 'CopperPlate ' ELSE '' END) || prompt) END,
             created_at
      FROM generation_tasks WHERE user_id IN (SELECT id FROM users WHERE id LIKE ${`${runId}:user:%`})
        AND status = 'SUCCEEDED'`;
      await tx.$executeRaw`
      INSERT INTO image_favorites (user_id, image_id)
      SELECT user_id, id FROM generated_images
      WHERE user_id IN (SELECT id FROM users WHERE id LIKE ${`${runId}:user:%`})
        AND split_part(id, ':', 4)::int % 11 = 0`;
    },
    { timeout: 120_000 }
  );
  await prisma.$executeRaw`ANALYZE generated_images, generation_tasks, image_favorites, users, sessions`;
  return fixture;
}

export async function reuseFixtures(prisma, runId) {
  if (!/^[a-f0-9-]{36}$/.test(runId)) throw new Error("PERF_FIXTURE_RUN_ID must be a fixture UUID");
  const fixture = fixtureAccounts(runId);
  const count = await prisma.generatedImage.count({ where: { userId: fixture.pool[0].userId } });
  if (count !== fixture.heavyImageCount) throw new Error("The selected fixture set is missing or incomplete");
  await createFixtureAccounts(prisma, fixture);
  return fixture;
}

async function createFixtureAccounts(prisma, { pool, admin }) {
  const accounts = [...pool, admin];
  await prisma.userCreditAccount.createMany({
    data: accounts.map(({ userId }) => ({ userId, balance: 120, totalEarned: 120 })),
    skipDuplicates: true
  });
  await prisma.session.createMany({
    data: accounts.map(({ token, userId }) => ({ token, userId, expiresAt: new Date(Date.now() + 3_600_000) }))
  });
}

export async function databaseDetails(prisma) {
  const [details] = await prisma.$queryRaw`
    SELECT version() AS version, current_database() AS database,
           current_setting('shared_buffers') AS "sharedBuffers", current_setting('work_mem') AS "workMem",
           (SELECT count(*)::int FROM generated_images) AS images,
           (SELECT count(*)::int FROM generation_tasks) AS tasks,
           (SELECT count(*)::int FROM users) AS users`;
  return details;
}

export function percentile(values, ratio) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(values.length * ratio) - 1] ?? null;
}

export function openDatabase(options = {}) {
  return new PrismaClient({ datasourceUrl: databaseTarget().href, ...options });
}
