import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { PrismaStore } from "../../packages/database/dist/index.js";
import {
  databaseDetails,
  deepOffset,
  openDatabase,
  pageSize,
  percentile,
  searchTerms,
  seedFixtures
} from "./performance-fixtures.mjs";

const runId = randomUUID();
const prisma = openDatabase({ log: [{ emit: "event", level: "query" }] });
const store = new PrismaStore(prisma);
let events;
prisma.$on("query", (event) => events?.push(event));

try {
  const fixtures = await seedFixtures(prisma, runId);
  const database = await databaseDetails(prisma);
  const [heavy, regular] = fixtures.pool;
  const scenarios = [
    ["regular-first", regular, 0, undefined, pageSize],
    ["regular-search", regular, 0, searchTerms.common, pageSize],
    ["heavy-first", heavy, 0, undefined, pageSize],
    ["heavy-offset-5000", heavy, 5000, undefined, pageSize],
    ["heavy-offset-40000", heavy, deepOffset, undefined, pageSize],
    ["heavy-offset-1000000", heavy, 1_000_000, undefined, 0],
    ["heavy-search-common", heavy, 0, searchTerms.common, pageSize],
    ["heavy-search-offset-5000", heavy, 5000, searchTerms.common, pageSize],
    ["heavy-search-metadata", heavy, 0, searchTerms.metadata, pageSize],
    ["heavy-search-task", heavy, 0, searchTerms.task, pageSize],
    ["heavy-search-missing", heavy, 0, searchTerms.missing, 0]
  ].map(([name, account, offset, search, expectedRows]) => ({
    name,
    offset,
    search,
    expectedRows,
    userId: account.userId,
    limit: pageSize,
    imageCount: account.imageCount,
    durations: [],
    statementSamples: { page: [], count: [] },
    plans: {}
  }));
  for (const scenario of scenarios) await read(scenario);
  for (let round = 0; round < 9; round += 1) {
    for (const scenario of scenarios) {
      events = [];
      const start = performance.now();
      const result = await read(scenario);
      scenario.durations.push(performance.now() - start);
      await setImmediate();
      const imageQueries = events.filter(
        ({ query }) => /^SELECT\b/.test(query) && /\bFROM "public"\."generated_images"/.test(query)
      );
      events = undefined;
      assert.equal(imageQueries.length, 2, `${scenario.name} should emit one list and one count query`);
      const count = imageQueries.find(({ query }) => /COUNT\(/i.test(query));
      const page = imageQueries.find((query) => query !== count);
      assert.ok(count && page);
      for (const [name, event] of Object.entries({ page, count })) {
        const { query, params } = event;
        const [row] = await prisma.$queryRawUnsafe(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
          ...JSON.parse(params)
        );
        const [plan] = row["QUERY PLAN"];
        scenario.statementSamples[name].push(plan["Execution Time"]);
        scenario.plans[name] = { query, parameters: JSON.parse(params), ...plan };
      }
      scenario.total = result.total;
    }
  }
  const results = scenarios.map(
    ({ name, offset, search, expectedRows, imageCount, total, durations, statementSamples, plans }) => ({
      name,
      offset,
      search,
      returnedRows: expectedRows,
      imageCount,
      total,
      storeP50Ms: round(percentile(durations, 0.5)),
      storeP95Ms: round(percentile(durations, 0.95)),
      pageP50Ms: round(percentile(statementSamples.page, 0.5)),
      countP50Ms: round(percentile(statementSamples.count, 0.5)),
      pageP95Ms: round(percentile(statementSamples.page, 0.95)),
      countP95Ms: round(percentile(statementSamples.count, 0.95)),
      statementSamples,
      plans
    })
  );
  const directory = ".tmp/performance";
  const reportPath = `${directory}/gallery-plan-${runId}.json`;
  await mkdir(directory, { recursive: true });
  await writeFile(reportPath, JSON.stringify({ runId, database, rounds: 9, warmup: 1, results }, null, 2) + "\n");
  console.log(
    JSON.stringify(
      { reportPath, database, results: results.map(({ plans, statementSamples, ...result }) => result) },
      null,
      2
    )
  );
} finally {
  await prisma.$disconnect();
}

async function read(scenario) {
  const result = await store.readImages(scenario);
  assert.equal(result.generatedImages.length, scenario.expectedRows, scenario.name);
  if (!scenario.search) assert.equal(result.total, scenario.imageCount, scenario.name);
  else if (scenario.search === searchTerms.missing) assert.equal(result.total, 0, scenario.name);
  else assert.ok(result.total > scenario.offset, `${scenario.name}: expected matching rows`);
  return result;
}

function round(value) {
  return Number(value.toFixed(3));
}
