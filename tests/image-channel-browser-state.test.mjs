import { execFileSync } from "node:child_process";
import test from "node:test";

test("线路选项只显示配置名称，临时线路使用简短标签", () => {
  execFileSync(
    process.execPath,
    [
      "node_modules/tsx/dist/cli.mjs",
      "-e",
      String.raw`
        import assert from "node:assert/strict";
        import { formatImageApiChannelLabel } from "./apps/web/lib/api/generation.ts";
        import {
          IMAGE_CHANNEL_CATALOG_CHANGED_EVENT,
          IMAGE_CHANNEL_CATALOG_REVISION_KEY,
          notifyImageChannelCatalogChanged
        } from "./apps/web/lib/imageChannelSession.ts";

        assert.equal(
          formatImageApiChannelLabel({ id: "stable-primary", label: "stable-primary", kind: "persistent", role: "primary" }),
          "stable-primary"
        );
        assert.equal(
          formatImageApiChannelLabel({ id: "env-backup", label: "env-backup", kind: "environment", role: "backup" }),
          "env-backup"
        );
        assert.equal(
          formatImageApiChannelLabel({ id: "admin-custom-secret-id", label: "admin-custom-secret-id", kind: "temporary", role: "primary" }),
          "临时线路"
        );

        const values = new Map();
        globalThis.window = Object.assign(new EventTarget(), {
          localStorage: { setItem: (key, value) => values.set(key, value) }
        });
        let changes = 0;
        window.addEventListener(IMAGE_CHANNEL_CATALOG_CHANGED_EVENT, () => { changes++; });
        notifyImageChannelCatalogChanged();
        assert.equal(changes, 1);
        assert.match(values.get(IMAGE_CHANNEL_CATALOG_REVISION_KEY), /^\d+:/);
      `
    ],
    { cwd: process.cwd(), stdio: "pipe" }
  );
});

test("URL 历史规范化去重，只记最近成功地址且不保存敏感 URL", () => {
  execFileSync(
    process.execPath,
    [
      "node_modules/tsx/dist/cli.mjs",
      "-e",
      String.raw`
        import assert from "node:assert/strict";
        import {
          IMAGE_CHANNEL_URL_HISTORY_KEY,
          normalizeImageChannelHistoryUrl,
          normalizeImageChannelUrlHistory,
          readImageChannelUrlHistory,
          rememberImageChannelUrl
        } from "./apps/web/lib/imageChannelHistory.ts";

        const values = new Map();
        globalThis.window = {
          localStorage: {
            getItem: (key) => values.get(key) ?? null,
            setItem: (key, value) => values.set(key, value)
          }
        };
        assert.deepEqual(rememberImageChannelUrl(" https://EXAMPLE.com:443/v1/ "), ["https://example.com/v1"]);
        assert.deepEqual(rememberImageChannelUrl("https://example.com/v1"), ["https://example.com/v1"]);
        for (const url of [
          "https://user:secret@example.com/v1", "https://example.com/v1?key=secret",
          "https://example.com/v1#secret", "javascript:alert(1)", "broken", "https://example.com/v1?"
        ]) assert.equal(normalizeImageChannelHistoryUrl(url), null);
        assert.deepEqual(normalizeImageChannelUrlHistory([false, null, {}, "https://example.com/v1"]), ["https://example.com/v1"]);
        for (let i = 0; i < 12; i++) rememberImageChannelUrl("https://api" + i + ".example.com/v1");
        assert.equal(readImageChannelUrlHistory().length, 10);
        assert.equal(readImageChannelUrlHistory()[0], "https://api11.example.com/v1");
        rememberImageChannelUrl("https://api5.example.com/v1/");
        assert.equal(readImageChannelUrlHistory()[0], "https://api5.example.com/v1");
        assert.equal(readImageChannelUrlHistory().length, 10);
        assert.deepEqual([...values.keys()], [IMAGE_CHANNEL_URL_HISTORY_KEY]);
        values.set(IMAGE_CHANNEL_URL_HISTORY_KEY, "bad-json");
        assert.deepEqual(readImageChannelUrlHistory(), []);
        window.localStorage.getItem = () => { throw new Error("disabled"); };
        window.localStorage.setItem = () => { throw new Error("disabled"); };
        assert.deepEqual(rememberImageChannelUrl("https://example.com/v1"), ["https://example.com/v1"]);
      `
    ],
    { cwd: process.cwd(), stdio: "pipe" }
  );
});

test("临时线路按文档隔离，关闭、BFCache、过期和登出会清理，迟到响应不能复活", () => {
  execFileSync(
    process.execPath,
    [
      "node_modules/tsx/dist/cli.mjs",
      "-e",
      String.raw`
        import assert from "node:assert/strict";
        import {
          beginImageChannelSession, clearImageChannelSession, confirmImageChannelSession,
          getImageChannelSession, IMAGE_CHANNEL_SESSION_CLEARED_EVENT
        } from "./apps/web/lib/imageChannelSession.ts";
        import { apiFetch, closeImageChannelLease, SESSION_EXPIRED_EVENT } from "./apps/web/lib/api/client.ts";
        import { logout } from "./apps/web/lib/api/auth.ts";
        import { startImageChannelLifecycle } from "./apps/web/components/ImageChannelLifecycle.tsx";

        async function main() {
          const timers = new Map();
          let timerId = 0;
          let now = 1000;
          Date.now = () => now;
          globalThis.window = Object.assign(new EventTarget(), {
            location: { hostname: "localhost", protocol: "http:" },
            setInterval: (callback) => { timers.set(++timerId, callback); return timerId; },
            clearInterval: (id) => timers.delete(id)
          });
          for (const name of ["sessionStorage", "localStorage"]) {
            Object.defineProperty(window, name, { get: () => { throw new Error("lease must not use storage"); } });
          }
          globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
          const calls = [];
          let heartbeatActive = true;
          globalThis.fetch = async (url, options) => {
            calls.push({ url, ...options });
            const data = url.endsWith("/heartbeat") ? { active: heartbeatActive } : { closed: true, ok: true };
            return new Response(JSON.stringify({ data }), { status: 200 });
          };
          let cleared = 0;
          window.addEventListener(IMAGE_CHANNEL_SESSION_CLEARED_EVENT, () => { cleared++; });
          const stop = startImageChannelLifecycle();
          const tick = async () => {
            for (const callback of timers.values()) callback();
            await new Promise((resolve) => setTimeout(resolve, 10));
          };

          assert.equal(getImageChannelSession(), null);
          const pendingId = beginImageChannelSession();
          await apiFetch("/api/generation/models");
          assert.equal(calls.at(-1).headers["X-Image-Channel-Lease"], pendingId);
          window.dispatchEvent(new Event("pagehide"));
          assert.equal(getImageChannelSession(), null);
          assert.equal(confirmImageChannelSession(pendingId), false);
          assert.equal(calls.at(-1).keepalive, true);
          assert.deepEqual(JSON.parse(calls.at(-1).body), { leaseId: pendingId });
          await apiFetch("/api/generation/models");
          assert.equal(calls.at(-1).headers["X-Image-Channel-Lease"], undefined);

          const activeId = beginImageChannelSession();
          assert.equal(confirmImageChannelSession(activeId), true);
          now += 30_000;
          await tick();
          assert.equal(getImageChannelSession().confirmedAt, now);
          assert.equal(getImageChannelSession().leaseId, activeId);
          const oldId = activeId;
          await closeImageChannelLease("replaced");
          const newerId = beginImageChannelSession();
          assert.notEqual(newerId, oldId);
          assert.equal(confirmImageChannelSession(oldId), false);
          clearImageChannelSession("expired", oldId);
          assert.equal(getImageChannelSession().leaseId, newerId);

          const restored = new Event("pageshow");
          Object.defineProperty(restored, "persisted", { value: true });
          window.dispatchEvent(restored);
          assert.equal(getImageChannelSession(), null);

          const expiredId = beginImageChannelSession();
          confirmImageChannelSession(expiredId);
          now += 120_001;
          await tick();
          assert.equal(getImageChannelSession(), null);

          confirmImageChannelSession(beginImageChannelSession());
          heartbeatActive = false;
          await tick();
          assert.equal(getImageChannelSession(), null);
          heartbeatActive = true;

          confirmImageChannelSession(beginImageChannelSession());
          window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
          assert.equal(getImageChannelSession(), null);

          confirmImageChannelSession(beginImageChannelSession());
          await logout();
          assert.equal(getImageChannelSession(), null);
          assert.equal(calls.at(-2).url.endsWith("/channel/close"), true);
          assert.equal(calls.at(-1).url.endsWith("/auth/logout"), true);
          assert.ok(cleared >= 7);
          stop();
          assert.equal(timers.size, 0);
        }
        main().catch((error) => { console.error(error); process.exitCode = 1; });
      `
    ],
    { cwd: process.cwd(), stdio: "pipe" }
  );
});
