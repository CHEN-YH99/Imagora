import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createImageChannelConfigStore } from "../packages/database/dist/index.js";

test("persistent image channels expose metadata without API keys and preserve credentials on partial updates", async (t) => {
  const fixture = await createFixture(t);
  const verifiedAt = Date.now();
  const config = {
    name: "primary",
    baseUrl: "https://images.example.com/v1",
    apiKey: "persistent-provider-secret",
    manualModel: "gpt-image-2",
    priority: 1,
    enabled: true,
    lastVerifiedAt: verifiedAt
  };

  await fixture.store.upsertPersistent(config);
  assert.deepEqual(await fixture.store.readMetadata(), [
    {
      name: config.name,
      baseUrl: config.baseUrl,
      manualModel: config.manualModel,
      priority: config.priority,
      enabled: true,
      apiKeyConfigured: true,
      lastVerifiedAt: verifiedAt
    }
  ]);
  assert.deepEqual(await fixture.store.read(), [config]);

  assert.equal(await fixture.store.updatePersistent(config.name, { enabled: false }), true);
  assert.deepEqual(await fixture.store.read(), [{ ...config, enabled: false }]);
  assert.equal(
    await fixture.store.updatePersistent(config.name, { apiKey: "replacement-secret", enabled: true }),
    true
  );
  assert.deepEqual(await fixture.store.read(), [{ ...config, apiKey: "replacement-secret", enabled: true }]);
  assert.equal(await fixture.store.deletePersistent(config.name), true);
  assert.deepEqual(await fixture.store.readMetadata(), []);
});

test("persistent image channel credentials rotate from the previous key version", async (t) => {
  const fixture = await createFixture(t, {
    IMAGE_CHANNEL_CONFIG_KEY: "old-image-channel-key-with-at-least-32-characters",
    IMAGE_CHANNEL_CONFIG_KEY_VERSION: "v1"
  });
  const config = {
    name: "rotating",
    baseUrl: "https://images.example.com/v1",
    apiKey: "rotating-provider-secret",
    priority: 1,
    enabled: true
  };
  await fixture.store.upsertPersistent(config);

  process.env.IMAGE_CHANNEL_CONFIG_KEY = "new-image-channel-key-with-at-least-32-characters";
  process.env.IMAGE_CHANNEL_CONFIG_KEY_VERSION = "v2";
  process.env.IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS = "old-image-channel-key-with-at-least-32-characters";
  process.env.IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS_VERSION = "v1";
  assert.deepEqual(await fixture.store.read(), [config]);
  assert.equal(await fixture.store.rotateCredentials(), 1);
  const saved = await readFile(fixture.filePath, "utf8");
  assert.match(saved, /"credentialKeyVersion":"v2"/);
  assert.deepEqual(await fixture.store.read(), [config]);
});

test("persistent channel create is atomic and compare-and-set updates require the verified revision", async (t) => {
  const fixture = await createFixture(t);
  const channels = [
    {
      name: "Primary",
      baseUrl: "https://images.example.com/v1",
      apiKey: "first-provider-secret",
      priority: 1,
      enabled: false
    },
    {
      name: "primary",
      baseUrl: "https://other.example.com/v1",
      apiKey: "second-provider-secret",
      priority: 2,
      enabled: true
    }
  ];

  assert.deepEqual((await Promise.all(channels.map((channel) => fixture.store.createPersistent(channel)))).sort(), [
    false,
    true
  ]);
  const [saved] = await fixture.store.read();
  const winningConfig = channels.find((channel) => channel.name === saved.name);
  assert.deepEqual(saved, winningConfig);
  assert.equal(
    await fixture.store.updatePersistentIfUnchanged(
      saved.name,
      { ...saved, enabled: !saved.enabled },
      { enabled: true }
    ),
    false
  );
  assert.equal(
    await fixture.store.updatePersistentIfUnchanged(saved.name, saved, { enabled: true, lastVerifiedAt: 1234 }),
    true
  );
  assert.deepEqual(await fixture.store.read(), [{ ...saved, enabled: true, lastVerifiedAt: 1234 }]);
  assert.equal(await fixture.store.updatePersistent(saved.name, { lastVerifiedAt: null }), true);
  assert.equal((await fixture.store.read())[0].lastVerifiedAt, undefined);
});

test("persistent protocols survive reload, partial edits, revision checks and reset without exposing credentials", async (t) => {
  const fixture = await createFixture(t);
  const protocol = {
    version: 1,
    generationPath: "/render",
    responseFormat: "url",
    result: { path: "output.url", format: "url" }
  };
  const config = {
    name: "configured",
    baseUrl: "https://provider.example/v1",
    apiKey: "protocol-provider-secret",
    priority: 1,
    enabled: true,
    protocol
  };
  await fixture.store.createPersistent(config);
  assert.deepEqual((await fixture.store.read())[0].protocol, protocol);
  const metadata = await fixture.store.readMetadata();
  assert.deepEqual(metadata[0].protocol, protocol);
  assert.doesNotMatch(JSON.stringify(metadata), /protocol-provider-secret|encryptedApiKey/);
  assert.equal(
    await fixture.store.updatePersistentIfUnchanged(
      config.name,
      { ...config, protocol: { version: 1 } },
      { enabled: false }
    ),
    false
  );
  assert.equal(await fixture.store.updatePersistentIfUnchanged(config.name, config, { priority: 2 }), true);
  assert.deepEqual((await fixture.store.read())[0].protocol, protocol);
  assert.equal(await fixture.store.updatePersistent(config.name, { protocol: null }), true);
  assert.equal((await fixture.store.read())[0].protocol, undefined);
  const saved = await readFile(fixture.filePath, "utf8");
  assert.doesNotMatch(saved, /protocol-provider-secret/);
});

async function createFixture(t, env = {}) {
  const directory = await mkdtemp(join(tmpdir(), "imagora-image-channel-persistent-"));
  const filePath = join(directory, "channels.json");
  const names = [
    "DATA_STORE",
    "NODE_ENV",
    "IMAGE_CHANNEL_CONFIG_KEY",
    "IMAGE_CHANNEL_CONFIG_KEY_VERSION",
    "IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS",
    "IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS_VERSION"
  ];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  process.env.DATA_STORE = "json";
  process.env.NODE_ENV = "test";
  process.env.IMAGE_CHANNEL_CONFIG_KEY = env.IMAGE_CHANNEL_CONFIG_KEY ?? "test-key-with-at-least-thirty-two-characters";
  process.env.IMAGE_CHANNEL_CONFIG_KEY_VERSION = env.IMAGE_CHANNEL_CONFIG_KEY_VERSION ?? "v1";
  for (const name of ["IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS", "IMAGE_CHANNEL_CONFIG_KEY_PREVIOUS_VERSION"]) {
    if (env[name] === undefined) delete process.env[name];
    else process.env[name] = env[name];
  }
  const store = createImageChannelConfigStore({ jsonPath: filePath });
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  return { store, filePath };
}
