import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createImageChannelConfigStore } from "../packages/database/dist/index.js";

test("image channel credentials are encrypted at rest and require the matching key to decrypt", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "imagora-image-channel-"));
  const filePath = join(directory, "channels.json");
  const previous = {
    DATA_STORE: process.env.DATA_STORE,
    IMAGE_CHANNEL_CONFIG_KEY: process.env.IMAGE_CHANNEL_CONFIG_KEY
  };
  process.env.DATA_STORE = "json";
  process.env.IMAGE_CHANNEL_CONFIG_KEY = "test-key-with-at-least-thirty-two-characters";
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
    restore("DATA_STORE", previous.DATA_STORE);
    restore("IMAGE_CHANNEL_CONFIG_KEY", previous.IMAGE_CHANNEL_CONFIG_KEY);
  });

  const store = createImageChannelConfigStore({ jsonPath: filePath });
  const config = {
    name: "admin-custom",
    baseUrl: "https://images.example.com/v1",
    apiKey: "secret-provider-key",
    priority: 50,
    enabled: true
  };
  await store.upsert(config);
  assert.deepEqual(await store.read(), [config]);
  const saved = await readFile(filePath, "utf8");
  assert.doesNotMatch(saved, /secret-provider-key/);
  assert.match(saved, /encryptedApiKey/);

  process.env.IMAGE_CHANNEL_CONFIG_KEY = "a-different-key-with-at-least-32-characters";
  await assert.rejects(store.read());
  process.env.IMAGE_CHANNEL_CONFIG_KEY = "test-key-with-at-least-thirty-two-characters";
  await store.delete(config.name);
  assert.deepEqual(await store.read(), []);
  await store.close();
});

const config = {
  name: "admin-custom",
  baseUrl: "https://images.example.com/v1",
  apiKey: "synthetic-provider-secret",
  priority: 50,
  enabled: true
};

test("development stores share an automatically created encryption key without storing plaintext API keys", async (t) => {
  const { directory, filePath, store } = await fixture(t, { autoKey: true });
  const secondPath = join(directory, "other-channels.json");
  const second = createImageChannelConfigStore({ jsonPath: secondPath });
  const reader = createImageChannelConfigStore({ jsonPath: filePath });
  t.after(async () => {
    await second.close();
    await reader.close();
  });
  // 不同配置文件同时首次写入，共享密钥的独占创建也必须可靠。
  await Promise.all([
    store.saveTemporary(config, "first-page", Date.now() + 60_000),
    second.saveTemporary({ ...config, apiKey: "another-synthetic-secret" }, "second-page", Date.now() + 60_000)
  ]);
  assert.equal((await reader.read())[0].apiKey, config.apiKey);
  assert.equal((await second.read())[0].apiKey, "another-synthetic-secret");
  const key = await readFile(join(directory, ".image-channel-config.key"));
  assert.equal(key.length, 32);
  assert.equal(key.includes(Buffer.from(config.apiKey)), false);
  for (const path of [filePath, secondPath]) {
    const stored = await readFile(path, "utf8");
    assert.doesNotMatch(stored, /synthetic-provider-secret|another-synthetic-secret/);
    assert.match(stored, /encryptedApiKey/);
  }
});

test("production JSON stores still require a configured encryption key", async (t) => {
  const { store } = await fixture(t, { autoKey: true });
  process.env.NODE_ENV = "production";
  await assert.rejects(store.upsert(config), /IMAGE_CHANNEL_CONFIG_KEY/);
});

test("closing a page before its slow save arrives prevents saving or renewing that lease", async (t) => {
  const { store, filePath } = await fixture(t);
  const leaseId = "closed-during-discovery";
  await store.closeTemporary(leaseId);
  assert.equal(await store.saveTemporary(config, leaseId, Date.now() + 60_000), false);
  assert.equal(await store.renewTemporary(leaseId, Date.now() + 60_000), false);
  assert.deepEqual(await store.read(), []);
  const [revoked] = JSON.parse(await readFile(filePath, "utf8"));
  assert.equal(revoked.encryptedApiKey, "");
  assert.equal(revoked.baseUrl, "");
  assert.ok(revoked.expiresAt >= Date.now() + 150_000);
});

test("closing or saving an old lease cannot remove or replace a new page using the same URL", async (t) => {
  const { store } = await fixture(t);
  const expiresAt = Date.now() + 60_000;
  assert.equal(await store.saveTemporary(config, "old-page", expiresAt), true);
  const replacement = { ...config, apiKey: "replacement-synthetic-secret" };
  assert.equal(await store.saveTemporary(replacement, "new-page", expiresAt), true);
  await store.closeTemporary("old-page");
  assert.equal(await store.renewTemporary("old-page", expiresAt), false);
  assert.equal(await store.saveTemporary(config, "old-page", expiresAt), false);
  assert.deepEqual(await store.read(), [{ ...replacement, leaseId: "new-page", expiresAt }]);
  await store.closeTemporary("new-page");
  assert.deepEqual(await store.read(), []);
});

test("different channel leases sharing one URL are isolated when a page closes", async (t) => {
  const { store } = await fixture(t);
  const expiresAt = Date.now() + 60_000;
  await store.saveTemporary(config, "first-page", expiresAt);
  const second = { ...config, name: "second-custom" };
  await store.saveTemporary(second, "second-page", expiresAt);
  await store.closeTemporary("first-page");
  assert.deepEqual(await store.read(), [{ ...second, leaseId: "second-page", expiresAt }]);
});

test("manual model survives encrypted temporary storage and is removed with its lease", async (t) => {
  const { store, filePath } = await fixture(t);
  const reader = createImageChannelConfigStore({ jsonPath: filePath });
  t.after(() => reader.close());
  const manual = { ...config, manualModel: "gpt-image-2.6" };
  const expiresAt = Date.now() + 60_000;
  assert.equal(await store.saveTemporary(manual, "manual-page", expiresAt), true);
  assert.deepEqual(await reader.read(), [{ ...manual, leaseId: "manual-page", expiresAt }]);
  const encrypted = await readFile(filePath, "utf8");
  assert.match(encrypted, /gpt-image-2\.6/);
  assert.doesNotMatch(encrypted, /synthetic-provider-secret/);
  await store.closeTemporary("manual-page");
  assert.deepEqual(await reader.read(), []);
  assert.doesNotMatch(await readFile(filePath, "utf8"), /gpt-image-2\.6|synthetic-provider-secret/);
});

test("expired credentials are physically removed before decryption and cannot be renewed", async (t) => {
  const { store, filePath } = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await store.saveTemporary(config, "expired-page", now + 1_000);
  now += 1_001;
  process.env.IMAGE_CHANNEL_CONFIG_KEY = "a-different-key-with-at-least-32-characters";
  assert.deepEqual(await store.read(), []);
  assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), []);
  assert.equal(await store.renewTemporary("expired-page", now + 60_000), false);
  assert.equal(await store.saveTemporary(config, "expired-page", now - 1), false);
});

test("renewal extends live leases without shortening them and purge removes expired ciphertext and tombstones", async (t) => {
  const { store, filePath } = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await store.saveTemporary(config, "active-page", now + 1_000);
  assert.equal(await store.renewTemporary("active-page", now + 3_000), true);
  assert.equal(await store.renewTemporary("active-page", now + 2_000), true);
  assert.equal((await store.read())[0].expiresAt, now + 3_000);
  await store.closeTemporary("other-page");
  now += 6 * 60_000;
  await store.purgeExpired();
  assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), []);
  assert.equal(await store.renewTemporary("active-page", now + 60_000), false);
});

test("concurrent writers cannot leave a closed page credential active", async (t) => {
  const { store, filePath } = await fixture(t);
  const second = createImageChannelConfigStore({ jsonPath: filePath });
  t.after(() => second.close());
  await Promise.all([
    store.saveTemporary(config, "racing-page", Date.now() + 60_000),
    second.closeTemporary("racing-page")
  ]);
  assert.deepEqual(await store.read(), []);
  assert.equal(await second.saveTemporary(config, "racing-page", Date.now() + 60_000), false);
});

async function fixture(t, { autoKey = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "imagora-image-channel-lease-"));
  const filePath = join(directory, "channels.json");
  const previous = {
    DATA_STORE: process.env.DATA_STORE,
    IMAGE_CHANNEL_CONFIG_KEY: process.env.IMAGE_CHANNEL_CONFIG_KEY,
    NODE_ENV: process.env.NODE_ENV
  };
  process.env.DATA_STORE = "json";
  process.env.NODE_ENV = "test";
  if (autoKey) delete process.env.IMAGE_CHANNEL_CONFIG_KEY;
  else process.env.IMAGE_CHANNEL_CONFIG_KEY = "test-key-with-at-least-thirty-two-characters";
  const store = createImageChannelConfigStore({ jsonPath: filePath });
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
    for (const [name, value] of Object.entries(previous)) restore(name, value);
  });
  return { directory, filePath, store };
}

function restore(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
