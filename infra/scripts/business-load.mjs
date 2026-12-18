import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { TextDecoderStream } from "node:stream/web";
import { setTimeout as delay } from "node:timers/promises";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { PrismaInstrumentation } from "@prisma/instrumentation";
import {
  databaseDetails,
  databaseTarget,
  deepOffset,
  openDatabase,
  pageSize,
  percentile,
  searchTerms,
  seedFixtures,
  reuseFixtures
} from "./performance-fixtures.mjs";

const dbTarget = databaseTarget();
const connectionLimit = setting("PERF_POOL_SIZE", 8, 100);
dbTarget.searchParams.set("connection_limit", String(connectionLimit));
const requests = setting("PERF_REQUESTS", 40, 10_000);
const concurrency = setting("PERF_CONCURRENCY", 12, 200);
const subscribers = setting("PERF_SSE_CLIENTS", 12, 100);
const slowMs = setting("PERF_SLOW_QUERY_MS", 25, 10_000);
const apiPort = setting("PERF_API_PORT", 44100, 65535);
const webPort = setting("PERF_WEB_PORT", 43100, 65535);
const webOrigin = `http://127.0.0.1:${webPort}`;
const apiOrigin = `http://127.0.0.1:${apiPort}`;
const cookieName = "imagora_session";
const runId = randomUUID();
const prisma = openDatabase();
const telemetry = new Map();
let recording = false;
const processor = {
  onStart() {},
  onEnd(span) {
    if (!recording || !span.name.startsWith("prisma:engine:")) return;
    const [seconds, nanoseconds] = span.duration;
    const sql = span.attributes["db.query.text"] ?? span.attributes["db.statement"];
    const key = sql
      ? `${span.name}: ${sql.replace(/\s*\/\* traceparent='[^']+' \*\//g, "").replace(/\s+/g, " ")}`
      : span.name;
    if (!telemetry.has(key)) telemetry.set(key, []);
    telemetry.get(key).push(seconds * 1000 + nanoseconds / 1e6);
  },
  async forceFlush() {},
  async shutdown() {}
};
let tracer;
let instrumentation;
let app;
const shutdownStreams = new AbortController();

try {
  const fixtureRunId = process.env.PERF_FIXTURE_RUN_ID ?? runId;
  const fixtures =
    fixtureRunId === runId ? await seedFixtures(prisma, runId) : await reuseFixtures(prisma, fixtureRunId);
  const database = await databaseDetails(prisma);
  console.log(`Fixture ${fixtureRunId}: ${database.images} PostgreSQL images`);
  tracer = new NodeTracerProvider({ spanProcessors: [processor] });
  tracer.register();
  instrumentation = new PrismaInstrumentation();
  Object.assign(process.env, {
    API_NO_LISTEN: "true",
    NODE_ENV: "test",
    WEB_ORIGIN: webOrigin,
    DATABASE_URL: dbTarget.href,
    DATA_STORE: "prisma",
    IMAGORA_SEED_DEMO_DATA: "false",
    DISABLE_PRISMA_DEV_FALLBACK: "true",
    SESSION_COOKIE_NAME: cookieName,
    STORAGE_PROVIDER: "inline",
    PAYMENT_PROVIDER: "mock",
    RATE_LIMIT_PROVIDER: "memory",
    MAILER_PROVIDER: "console",
    QUEUE_PROVIDER: "inline",
    SAFETY_PROVIDER: "local",
    LOG_LEVEL: process.env.PERF_LOG_LEVEL ?? "silent"
  });
  ({ app } = await import("../../apps/api/dist/main.js"));
  await app.listen({ host: "127.0.0.1", port: apiPort });
  console.log(
    `Running ${requests * 9} HTTP requests per phase with ${concurrency} clients against ${database.database}`
  );

  const regular = fixtures.pool.slice(1);
  const [heavy] = fixtures.pool;
  const getRegular = (index) => regular[index % regular.length];
  const tests = [
    { name: "images", path: "/api/images", account: getRegular, list: "images", expected: pageSize },
    { name: "images-heavy", path: "/api/images", account: () => heavy, list: "images", expected: pageSize },
    {
      name: "images-deep",
      path: `/api/images?offset=${deepOffset}`,
      account: () => heavy,
      list: "images",
      expected: pageSize
    },
    {
      name: "search",
      path: `/api/images?search=${searchTerms.common}`,
      account: getRegular,
      list: "images",
      expected: pageSize
    },
    {
      name: "search-heavy",
      path: `/api/images?search=${searchTerms.common}`,
      account: () => heavy,
      list: "images",
      expected: pageSize
    },
    {
      name: "search-missing-heavy",
      path: `/api/images?search=${searchTerms.missing}`,
      account: () => heavy,
      list: "images",
      expected: 0
    },
    { name: "favorites", path: "/api/images?favorite=true", account: getRegular, list: "images", expected: pageSize },
    {
      name: "history",
      path: "/api/generation/tasks?legacyOnly=true",
      account: getRegular,
      list: "tasks",
      expected: pageSize
    },
    {
      name: "admin-tasks",
      path: "/api/admin/generation/tasks?status=SUCCEEDED",
      account: () => fixtures.admin,
      list: "tasks",
      expected: pageSize
    }
  ];
  const scenarios = tests.map((test) => ({
    ...test,
    path: `${test.path}${test.path.includes("?") ? "&" : "?"}limit=${pageSize}`
  }));
  for (const test of scenarios) await httpSample(test, 0);
  recording = true;
  const httpOnly = await runHttp(scenarios);
  const httpOnlyDatabase = databaseTelemetry();
  telemetry.clear();
  console.log(`HTTP-only phase finished in ${httpOnly.elapsedMs} ms, opening ${subscribers} SSE connections`);

  const connections = await Promise.all(regular.slice(0, subscribers).map(openSubscription));
  const mixedHttp = runHttp(scenarios);
  await delay(1500);
  const changedAt = new Date();
  const changes = Promise.all(
    connections.map(async (stream) => {
      const task = await stream.next();
      assert.equal(task.id, stream.taskId);
      assert.equal(task.status, "RUNNING");
      assert.equal(task.updatedAt, changedAt.toISOString());
      return performance.now();
    })
  );
  const updateStarted = performance.now();
  const updated = await prisma.generationTask.updateMany({
    where: { id: { in: connections.map(({ taskId }) => taskId) }, status: "RUNNING" },
    data: { updatedAt: changedAt }
  });
  const committed = performance.now();
  assert.equal(updated.count, subscribers);
  const [mixed, received] = await Promise.all([mixedHttp, changes]);
  const mixedDatabase = databaseTelemetry();
  shutdownStreams.abort();
  recording = false;
  const overlapMs = Math.max(0, Math.min(mixed.finished, Math.max(...received)) - mixed.started);
  const report = {
    runId,
    database,
    connectionLimit,
    requestsPerScenario: requests,
    concurrency,
    slowMs,
    httpOnly: { ...httpOnly, database: httpOnlyDatabase },
    httpWithSse: { ...mixed, database: mixedDatabase },
    sse: {
      subscribers,
      receivedUpdates: received.length,
      httpOverlapMs: round(overlapMs),
      firstEvent: summarize(connections.map(({ firstMs }) => firstMs)),
      updateFromWriteStart: summarize(received.map((time) => time - updateStarted)),
      updateAfterCommit: summarize(received.map((time) => Math.max(0, time - committed)))
    },
    fixture: {
      runId: fixtureRunId,
      users: fixtures.accountCount,
      heavyImages: fixtures.heavyImageCount,
      regularImages: fixtures.regularImageCount
    }
  };
  const directory = ".tmp/performance";
  const reportPath = `${directory}/business-load-${runId}.json`;
  await mkdir(directory, { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
  console.log(`HTTP/SSE report: ${reportPath}`);
  if (process.env.PERF_BROWSER === "1") {
    const { measureBrowser } = await import("./performance-browser.mjs");
    report.browser = await measureBrowser({ webOrigin, apiOrigin, cookieName, token: heavy.token });
  }
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
  console.log(
    JSON.stringify(
      {
        reportPath,
        ...report,
        browser:
          report.browser &&
          Object.fromEntries(Object.entries(report.browser.routes).map(([path, { median }]) => [path, median]))
      },
      null,
      2
    )
  );
  if (
    [...httpOnly.scenarios, ...mixed.scenarios].some(({ failures }) => failures.length) ||
    !mixedDatabase.acquisition.samples ||
    !mixedDatabase.sql.samples ||
    Object.values(report.browser?.routes ?? {}).some(({ samples }) =>
      samples.some(({ errors, api }) => errors.length || api.some(({ status }) => status >= 400))
    )
  ) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  shutdownStreams.abort();
  if (app) {
    const closing = app.close();
    app.server.closeAllConnections();
    await closing;
  }
  instrumentation?.disable();
  await tracer?.shutdown();
  await prisma.$disconnect();
}

async function httpSample(test, index) {
  const { token } = test.account(index);
  const start = performance.now();
  const response = await fetch(`${apiOrigin}${test.path}`, {
    headers: { cookie: `${cookieName}=${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(15_000)
  });
  const body = await response.json();
  const duration = performance.now() - start;
  assert.ok(response.ok, `HTTP ${response.status} ${body.error?.code ?? ""}`);
  const rows = body.data?.[test.list];
  assert.equal(rows?.length, test.expected, `unexpected ${test.list} length`);
  if (test.list === "images") assert.ok(rows.every((row) => row.userId === test.account(index).userId));
  return duration;
}

async function runHttp(scenarios) {
  const started = performance.now();
  const samples = scenarios.map(() => []);
  const failures = scenarios.map(() => []);
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < requests * scenarios.length) {
        const index = next++;
        const scenario = index % scenarios.length;
        try {
          samples[scenario].push(await httpSample(scenarios[scenario], Math.floor(index / scenarios.length)));
        } catch (error) {
          failures[scenario].push(error.message);
        }
      }
    })
  );
  const finished = performance.now();
  return {
    started,
    finished,
    elapsedMs: round(finished - started),
    scenarios: scenarios.map(({ name, path }, i) => ({
      name,
      path,
      ...summarize(samples[i]),
      failures: failures[i]
    }))
  };
}

async function openSubscription({ taskId, token }) {
  const start = performance.now();
  const response = await fetch(`${apiOrigin}/api/generation/tasks/${encodeURIComponent(taskId)}/events`, {
    headers: { cookie: `${cookieName}=${token}` },
    redirect: "error",
    signal: AbortSignal.any([shutdownStreams.signal, AbortSignal.timeout(60_000)])
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const next = async () => {
    for (;;) {
      const separator = buffer.indexOf("\n\n");
      if (separator < 0) {
        const { done, value } = await reader.read();
        assert.ok(!done, "SSE closed before the expected task event");
        buffer += value;
        continue;
      }
      const event = buffer.slice(0, separator);
      buffer = buffer.slice(separator + 2);
      assert.ok(!event.startsWith("event: unavailable"), "SSE reported unavailable");
      const data = event.split("\n").find((line) => line.startsWith("data: "));
      if (data && event.startsWith("id: ")) return JSON.parse(data.slice(6)).task;
    }
  };
  const initial = await next();
  assert.equal(initial.id, taskId);
  assert.equal(initial.status, "RUNNING");
  return { taskId, firstMs: performance.now() - start, next };
}

function databaseTelemetry() {
  const acquisition = telemetry.get("prisma:engine:connection") ?? [];
  const queries = [...telemetry.entries()].filter(([key]) => key.startsWith("prisma:engine:db_query:"));
  const durations = queries.flatMap(([, values]) => values);
  return {
    acquisition: summarize(acquisition),
    sql: { ...summarize(durations), slowCalls: durations.filter((value) => value >= slowMs).length },
    slowStatements: queries
      .map(([key, values]) => ({
        statement: key.slice("prisma:engine:db_query: ".length),
        ...summarize(values),
        slowCalls: values.filter((value) => value >= slowMs).length
      }))
      .filter(({ slowCalls }) => slowCalls > 0)
      .sort((a, b) => b.slowCalls - a.slowCalls)
  };
}

function summarize(values) {
  return {
    samples: values.length,
    p50Ms: round(percentile(values, 0.5)),
    p95Ms: round(percentile(values, 0.95)),
    p99Ms: round(percentile(values, 0.99)),
    maxMs: values.length ? round(values.reduce((max, value) => Math.max(max, value))) : null
  };
}

function round(value) {
  return value === null ? null : Number(value.toFixed(3));
}

function setting(name, fallback, max) {
  const value = Number(process.env[name] ?? fallback);
  assert.ok(Number.isSafeInteger(value) && value > 0 && value <= max, `${name} must be an integer from 1 to ${max}`);
  return value;
}
