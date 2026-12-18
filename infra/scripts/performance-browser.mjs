/* global PerformanceObserver, document, performance */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "@playwright/test";
import { percentile } from "./performance-fixtures.mjs";

const webDir = new URL("../../apps/web/", import.meta.url);
const webRequire = createRequire(new URL("package.json", webDir));
const viewport = { width: 1366, height: 768 };
const routes = [
  { path: "/chat", finalPath: "/chat", heading: "新建对话", images: false },
  { path: "/history", finalPath: "/chat?view=history", heading: "图片库", images: true },
  { path: "/favorites", finalPath: "/favorites", heading: "我的收藏", images: true }
];

export async function measureBrowser({ webOrigin, apiOrigin, cookieName, token }) {
  await access(new URL(".next/BUILD_ID", webDir));
  const webPort = new URL(webOrigin).port;
  const server = spawn(
    process.execPath,
    [webRequire.resolve("next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", webPort],
    {
      cwd: fileURLToPath(webDir),
      env: { ...process.env, NODE_ENV: "production" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    }
  );
  const closed = once(server, "exit");
  let output = "";
  for (const stream of [server.stdout, server.stderr]) {
    stream.on("data", (chunk) => {
      output = (output + chunk.toString()).slice(-3000);
    });
  }
  let browser;
  try {
    const deadline = Date.now() + 30_000;
    while (!output.includes("Ready in") && server.exitCode === null && Date.now() < deadline) await delay(100);
    assert.ok(output.includes("Ready in") && server.exitCode === null, `Next failed to start: ${output}`);
    browser = await chromium.launch({ channel: process.env.PERF_CHROME_CHANNEL ?? "chrome" });
    const results = Object.fromEntries(routes.map(({ path }) => [path, []]));
    for (let round = 0; round < 5; round += 1) {
      for (const route of routes) {
        results[route.path].push(await sample(browser, route, webOrigin, apiOrigin, cookieName, token));
      }
    }
    return {
      browser: browser.version(),
      viewport,
      rounds: 5,
      throttled: false,
      routes: Object.fromEntries(
        Object.entries(results).map(([path, samples]) => [
          path,
          {
            median: Object.fromEntries(
              [
                "ttfbMs",
                "fcpMs",
                "lcpMs",
                "cls",
                "readyMs",
                "longTaskCount",
                "longTaskMs",
                "transferBytes",
                "apiRequests"
              ].map((metric) => [
                metric,
                percentile(
                  samples.map((item) => item[metric]).filter((value) => value !== null),
                  0.5
                )
              ])
            ),
            samples
          }
        ])
      )
    };
  } finally {
    await browser?.close();
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await closed;
  }
}

async function sample(browser, route, webOrigin, apiOrigin, cookieName, token) {
  const context = await browser.newContext({ viewport });
  try {
    await context.addCookies([{ name: cookieName, value: token, url: webOrigin, httpOnly: true, sameSite: "Strict" }]);
    await context.addInitScript(() => {
      const metrics = { lcpMs: null, shifts: [], longTasks: [] };
      globalThis.performanceSample = metrics;
      for (const [type, record] of [
        [
          "largest-contentful-paint",
          (item) => {
            metrics.lcpMs = item.startTime;
          }
        ],
        [
          "layout-shift",
          (item) => {
            if (!item.hadRecentInput) {
              const sources = item.sources.map(({ node }) => {
                const element = node?.nodeType === 1 ? node : node?.parentElement;
                return element ? [element.localName, ...[...element.classList].slice(0, 3)].join(".") : "unknown";
              });
              metrics.shifts.push([item.startTime, item.value, sources]);
            }
          }
        ],
        [
          "longtask",
          (item) => {
            metrics.longTasks.push(item.duration);
          }
        ]
      ]) {
        new PerformanceObserver((list) => list.getEntries().forEach(record)).observe({ type, buffered: true });
      }
    });
    const page = await context.newPage();
    const errors = [];
    const api = [];
    const browserFailures = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") browserFailures.push(message.text());
    });
    page.on("requestfailed", (request) => {
      const url = new URL(request.url());
      if (!request.failure()?.errorText.includes("ERR_ABORTED")) {
        browserFailures.push(`${request.method()} ${url.origin}${url.pathname} ${request.failure()?.errorText}`);
      }
    });
    page.on("response", (response) => {
      const url = new URL(response.url());
      if (url.origin === apiOrigin && response.request().method() === "GET") {
        api.push({ path: url.pathname, status: response.status() });
      }
    });
    const auth = page.waitForResponse(
      (response) => {
        const url = new URL(response.url());
        return (
          url.origin === apiOrigin &&
          ["/api/auth/me", "/api/users/me"].includes(url.pathname) &&
          response.request().method() === "GET"
        );
      },
      { timeout: 15_000 }
    );
    const [response, identity] = await Promise.all([
      page.goto(`${webOrigin}${route.path}`, { waitUntil: "load" }),
      auth
    ]).catch((error) => {
      throw new Error(`${route.path}: ${error.message}\n${[...errors, ...browserFailures].join("\n")}`);
    });
    assert.ok(response?.ok(), route.path);
    assert.ok(identity.ok(), `Fixture authentication failed for ${route.path}: HTTP ${identity.status()}`);
    assert.equal(page.url(), `${webOrigin}${route.finalPath}`);
    await page.getByRole("heading", { name: route.heading, exact: true }).first().waitFor({ timeout: 15_000 });
    if (route.images) {
      await page.waitForFunction(
        () =>
          [...document.images].some(
            (image) => image.currentSrc.startsWith("data:image/") && image.complete && image.naturalWidth > 0
          ),
        undefined,
        { timeout: 15_000 }
      );
      assert.ok(
        api.some(({ path, status }) => path === "/api/images" && status === 200),
        route.path
      );
    } else {
      await page.locator("textarea").first().waitFor({ timeout: 15_000 });
    }
    const readyMs = await page.evaluate(() => performance.now());
    await delay(1200);
    const metrics = await page.evaluate(() => {
      const nav = performance.getEntriesByType("navigation")[0];
      const fcp = performance.getEntriesByName("first-contentful-paint")[0];
      const { lcpMs, shifts, longTasks } = globalThis.performanceSample;
      let cls = 0;
      let windowStart = -Infinity;
      let previous = -Infinity;
      let sum = 0;
      for (const [time, value] of shifts) {
        if (time - previous >= 1000 || time - windowStart >= 5000) {
          windowStart = time;
          sum = 0;
        }
        sum += value;
        previous = time;
        cls = Math.max(cls, sum);
      }
      return {
        ttfbMs: nav.responseStart,
        fcpMs: fcp?.startTime ?? null,
        lcpMs,
        cls,
        largestShifts: [...shifts].sort((a, b) => b[1] - a[1]).slice(0, 3),
        longTaskCount: longTasks.length,
        longTaskMs: longTasks.reduce((a, b) => a + b, 0),
        transferBytes:
          nav.transferSize +
          performance.getEntriesByType("resource").reduce((sum, entry) => sum + entry.transferSize, 0)
      };
    });
    return { ...metrics, readyMs, finalUrl: page.url(), apiRequests: api.length, api, errors, browserFailures };
  } finally {
    await context.close();
  }
}
