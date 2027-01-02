import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
  DEFAULT_CHANNEL_COOLDOWN_MS,
  DEFAULT_CHANNEL_FAILURE_THRESHOLD,
  OpenAiImageGenerationProvider,
  assertSafeImageChannelBaseUrl,
  assertSafeOpenAiRemoteImageUrl,
  createChannelHealthStore,
  createResilientChannelHealthStore,
  getImageModelConfig,
  hasConfiguredImageChannel,
  parseImageChannels,
  readChannelHealthSettings,
  resolveChannelHealthProvider,
  resolveImageChannels,
  setManagedImageChannels
} from "../packages/ai-providers/dist/index.js";

const onePixelPngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";

const baseInput = {
  taskId: "task-1",
  prompt: "a calm harbour at dawn",
  style: "realistic",
  aspectRatio: "1:1",
  width: 1024,
  height: 1024,
  quantity: 1,
  quality: "standard"
};

test("parseImageChannels normalizes priority, enabled flag and rejects bad config", () => {
  const channels = parseImageChannels(
    JSON.stringify([
      { name: "slow", baseUrl: "https://b.example.com/v1/", apiKey: "sk-b", priority: 5 },
      { name: "fast", baseUrl: "https://a.example.com/v1", apiKey: "sk-a", priority: 1, costCentsPerImage: 7 },
      { name: "off", baseUrl: "https://c.example.com/v1", apiKey: "sk-c", enabled: false }
    ])
  );

  // parseImageChannels 只做解析校验，保留声明顺序；排序是 resolveImageChannels 的职责
  assert.deepEqual(
    channels.map((channel) => channel.name),
    ["slow", "fast", "off"]
  );
  // 尾部斜杠必须规范化掉，否则拼出 //images/generations
  assert.equal(channels.find((channel) => channel.name === "slow").baseUrl, "https://b.example.com/v1");
  assert.equal(channels.find((channel) => channel.name === "fast").costCentsPerImage, 7);
  assert.equal(channels.find((channel) => channel.name === "off").enabled, false);

  assert.throws(() => parseImageChannels("not json"), /must be valid JSON/);
  assert.throws(() => parseImageChannels('{"name":"a"}'), /must be a JSON array/);
  assert.throws(() => parseImageChannels('[{"baseUrl":"https://a.example.com","apiKey":"k"}]'), /name is required/);
  assert.throws(() => parseImageChannels('[{"name":"a","baseUrl":"https://a.example.com"}]'), /apiKey is required/);
  assert.throws(
    () => parseImageChannels('[{"name":"a","baseUrl":"http://relay.example.com","apiKey":"k"}]'),
    /must use https/
  );
  assert.throws(
    () => parseImageChannels('[{"name":"a","baseUrl":"https://user:pass@example.com/v1","apiKey":"k"}]'),
    /must not contain credentials/
  );
  assert.throws(
    () => parseImageChannels('[{"name":"a","baseUrl":"https://example.com/v1?token=x","apiKey":"k"}]'),
    /must not contain credentials/
  );
  assert.throws(
    () => parseImageChannels('[{"name":"a","baseUrl":"https://192.168.1.10/v1","apiKey":"k"}]'),
    /private or reserved IP/
  );
  assert.throws(
    () =>
      parseImageChannels(
        '[{"name":"dup","baseUrl":"https://a.example.com","apiKey":"k"},{"name":"dup","baseUrl":"https://b.example.com","apiKey":"k"}]'
      ),
    /duplicate channel name/
  );
});

test("image channels require an explicit relay and reject direct official endpoints", async () => {
  const channel = { name: "primary", apiKey: "synthetic", priority: 0, enabled: true };
  assert.throws(() => resolveImageChannels({ OPENAI_API_KEY: channel.apiKey }), /OPENAI_BASE_URL/);
  assert.throws(() => parseImageChannels(JSON.stringify([channel])), /baseUrl/);
  const baseUrl = "https://API.OpenAI.com./v1";
  assert.throws(() => resolveImageChannels({ OPENAI_API_KEY: channel.apiKey, OPENAI_BASE_URL: baseUrl }), /relay/);
  assert.throws(() => parseImageChannels(JSON.stringify([{ ...channel, baseUrl }])), /relay/);
  assert.throws(() => setManagedImageChannels([{ ...channel, baseUrl }]), /relay/);
  await assert.rejects(assertSafeImageChannelBaseUrl(baseUrl), /relay/);
  await assert.rejects(assertSafeOpenAiRemoteImageUrl("https://api.openai.com/file.png"), /relay/);
  try {
    setManagedImageChannels([{ ...channel, baseUrl, enabled: false }]);
    assert.ok(!resolveImageChannels().some((entry) => entry.baseUrl === baseUrl));
  } finally {
    setManagedImageChannels([]);
  }
});

test("image relay uses the configured model, path and key reference", async (t) => {
  const gateway = await startImageGateway(() => ({ status: 200, body: { data: [{ b64_json: onePixelPngBase64 }] } }));
  t.after(() => gateway.close());
  const channels = resolveImageChannels({
    OPENAI_API_KEY: "synthetic-image-key",
    IMAGE_CHANNELS: JSON.stringify([
      { name: "mengma", baseUrl: gateway.baseUrl, apiKeyEnv: "OPENAI_API_KEY", upstreamModel: "gpt-image-2.6-flare" }
    ])
  });
  const provider = new OpenAiImageGenerationProvider({
    channels,
    healthStore: createChannelHealthStore({ provider: "memory" })
  });
  t.after(() => provider.close());
  const result = await provider.generateImage(baseInput);
  assert.deepEqual(result.channels, ["mengma"]);
  assert.equal(gateway.requests.length, 1);
  assert.equal(gateway.requests[0].authorization, "Bearer synthetic-image-key");
  assert.equal(gateway.requests[0].url, "/v1/images/generations");
  assert.equal(gateway.requests[0].body.model, "gpt-image-2.6-flare");
  assert.equal(gateway.requests[0].body.response_format, "b64_json");
});

test("resolveImageChannels falls back to legacy single OPENAI_API_KEY config", () => {
  const previous = snapshotEnv(["IMAGE_CHANNELS", "OPENAI_API_KEY", "OPENAI_BASE_URL"]);
  try {
    delete process.env.IMAGE_CHANNELS;
    process.env.OPENAI_API_KEY = "sk-legacy";
    process.env.OPENAI_BASE_URL = "https://relay.example.com/v1/";

    const channels = resolveImageChannels();
    assert.equal(channels.length, 1);
    assert.equal(channels[0].name, "default");
    assert.equal(channels[0].baseUrl, "https://relay.example.com/v1");
    assert.equal(channels[0].apiKey, "sk-legacy");
    assert.equal(hasConfiguredImageChannel(), true);

    delete process.env.OPENAI_API_KEY;
    assert.deepEqual(resolveImageChannels(), []);
    assert.equal(hasConfiguredImageChannel(), false);
  } finally {
    restoreEnv(previous);
  }
});

test("resolveImageChannels drops disabled channels and prefers IMAGE_CHANNELS over legacy key", () => {
  const previous = snapshotEnv(["IMAGE_CHANNELS", "OPENAI_API_KEY", "OPENAI_BASE_URL"]);
  try {
    process.env.OPENAI_API_KEY = "sk-legacy";
    process.env.IMAGE_CHANNELS = JSON.stringify([
      { name: "primary", baseUrl: "https://a.example.com/v1", apiKey: "sk-a" },
      { name: "disabled", baseUrl: "https://b.example.com/v1", apiKey: "sk-b", enabled: false }
    ]);

    const channels = resolveImageChannels();
    assert.deepEqual(
      channels.map((channel) => channel.name),
      ["primary"]
    );
  } finally {
    restoreEnv(previous);
  }
});

test("channel health store trips after threshold failures and clears on success", async () => {
  const store = createChannelHealthStore({
    provider: "memory",
    settings: { failureThreshold: 2, cooldownMs: 60_000, failureWindowMs: 60_000 }
  });

  assert.equal(await store.isTripped("a"), false);
  assert.equal(await store.recordFailure("a"), false);
  assert.equal(await store.isTripped("a"), false);
  assert.equal(await store.recordFailure("a"), true);
  assert.equal(await store.isTripped("a"), true);

  await store.recordSuccess("a");
  assert.equal(await store.isTripped("a"), false);

  const snapshot = await store.snapshot(["a", "b"]);
  assert.deepEqual(snapshot, [
    { channel: "a", tripped: false, failures: 0 },
    { channel: "b", tripped: false, failures: 0 }
  ]);

  await store.close();
});

test("channel health cooldown expires so a recovered channel is retried", async () => {
  const store = createChannelHealthStore({
    provider: "memory",
    settings: { failureThreshold: 1, cooldownMs: 20, failureWindowMs: 60_000 }
  });

  assert.equal(await store.recordFailure("a"), true);
  assert.equal(await store.isTripped("a"), true);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(await store.isTripped("a"), false);

  await store.close();
});

test("resilient health store keeps generation alive when the backing store fails", async () => {
  const broken = {
    provider: "redis",
    isTripped: async () => {
      throw new Error("redis down");
    },
    recordSuccess: async () => {
      throw new Error("redis down");
    },
    recordFailure: async () => {
      throw new Error("redis down");
    },
    snapshot: async () => {
      throw new Error("redis down");
    },
    close: async () => undefined
  };
  const errors = [];
  const store = createResilientChannelHealthStore(broken, (error, operation) => errors.push(operation));

  // 熔断只是优化项：存储挂了必须按「渠道可用」放行，不能让生图整体瘫掉
  assert.equal(await store.isTripped("a"), false);
  assert.equal(await store.recordFailure("a"), false);
  await store.recordSuccess("a");
  assert.deepEqual(await store.snapshot(["a"]), [{ channel: "a", tripped: false, failures: 0 }]);
  assert.deepEqual(errors, ["isTripped", "recordFailure", "recordSuccess", "snapshot"]);
});

test("channel health settings and provider read env overrides", () => {
  const previous = snapshotEnv([
    "IMAGE_CHANNEL_FAILURE_THRESHOLD",
    "IMAGE_CHANNEL_COOLDOWN_MS",
    "IMAGE_CHANNEL_FAILURE_WINDOW_MS",
    "IMAGE_CHANNEL_HEALTH_PROVIDER",
    "RUNTIME_STATE_PROVIDER"
  ]);
  try {
    const defaults = readChannelHealthSettings({});
    assert.equal(defaults.failureThreshold, DEFAULT_CHANNEL_FAILURE_THRESHOLD);
    assert.equal(defaults.cooldownMs, DEFAULT_CHANNEL_COOLDOWN_MS);

    const overridden = readChannelHealthSettings({
      IMAGE_CHANNEL_FAILURE_THRESHOLD: "5",
      IMAGE_CHANNEL_COOLDOWN_MS: "30000"
    });
    assert.equal(overridden.failureThreshold, 5);
    assert.equal(overridden.cooldownMs, 30_000);

    // 未单独配置时继承 RUNTIME_STATE_PROVIDER，避免两套开关打架
    assert.equal(resolveChannelHealthProvider({ RUNTIME_STATE_PROVIDER: "redis" }), "redis");
    assert.equal(resolveChannelHealthProvider({ IMAGE_CHANNEL_HEALTH_PROVIDER: "memory" }), "memory");
    assert.equal(resolveChannelHealthProvider({ NODE_ENV: "production" }), "redis");
    assert.throws(() => resolveChannelHealthProvider({ IMAGE_CHANNEL_HEALTH_PROVIDER: "sqlite" }), /must be memory/);
  } finally {
    restoreEnv(previous);
  }
});

test("provider fails over to the next channel when the first one returns 500", async () => {
  const failing = await startImageGateway(() => ({ status: 500, body: { error: { message: "upstream boom" } } }));
  const healthy = await startImageGateway(() => ({
    status: 200,
    body: { id: "req-ok", data: [{ b64_json: onePixelPngBase64 }] }
  }));

  try {
    const events = [];
    const provider = new OpenAiImageGenerationProvider({
      channels: [
        { name: "broken", baseUrl: failing.baseUrl, apiKey: "sk-broken", priority: 0, enabled: true },
        { name: "backup", baseUrl: healthy.baseUrl, apiKey: "sk-backup", priority: 1, enabled: true }
      ],
      healthStore: createChannelHealthStore({ provider: "memory" }),
      onChannelEvent: (event) => events.push(event)
    });

    const result = await provider.generateImage(baseInput);

    assert.equal(result.images.length, 1);
    assert.deepEqual(result.channels, ["backup"]);
    // 5xx 属于可重试错误：先在原渠道按 OPENAI_MAX_RETRIES 重试一次，仍失败才切渠道
    assert.equal(failing.requests.length, 2);
    assert.equal(healthy.requests.length, 1);
    assert.equal(healthy.requests[0].authorization, "Bearer sk-backup");

    const failed = events.find((event) => event.type === "channel_failed");
    assert.equal(failed.channel, "broken");
    assert.equal(failed.willFailover, true);

    await provider.close();
  } finally {
    await failing.close();
    await healthy.close();
  }
});

test("provider does not fail over on content block or client error", async () => {
  const blocking = await startImageGateway(() => ({
    status: 400,
    body: { error: { message: "blocked by policy", code: "content_policy_violation" } }
  }));
  const healthy = await startImageGateway(() => ({ status: 200, body: { data: [{ b64_json: onePixelPngBase64 }] } }));

  try {
    const provider = new OpenAiImageGenerationProvider({
      channels: [
        { name: "blocking", baseUrl: blocking.baseUrl, apiKey: "sk-a", priority: 0, enabled: true },
        { name: "backup", baseUrl: healthy.baseUrl, apiKey: "sk-b", priority: 1, enabled: true }
      ],
      healthStore: createChannelHealthStore({ provider: "memory" })
    });

    await assert.rejects(
      () => provider.generateImage(baseInput),
      (error) => {
        assert.equal(error.code, "PROVIDER_CONTENT_BLOCKED");
        return true;
      }
    );
    // 内容拦截换渠道一样被拦，不能浪费第二个站的额度
    assert.equal(healthy.requests.length, 0);

    await provider.close();
  } finally {
    await blocking.close();
    await healthy.close();
  }
});

test("provider keeps timeouts on the same channel but still records the failure", async () => {
  const stalling = await startImageGateway(() => ({ status: 200, body: {}, delayMs: 400 }));
  const healthy = await startImageGateway(() => ({ status: 200, body: { data: [{ b64_json: onePixelPngBase64 }] } }));

  const previous = snapshotEnv(["OPENAI_TIMEOUT_MS", "OPENAI_MAX_RETRIES"]);
  try {
    process.env.OPENAI_TIMEOUT_MS = "80";
    process.env.OPENAI_MAX_RETRIES = "0";

    const healthStore = createChannelHealthStore({
      provider: "memory",
      settings: { failureThreshold: 1, cooldownMs: 60_000, failureWindowMs: 60_000 }
    });
    const provider = new OpenAiImageGenerationProvider({
      channels: [
        { name: "stalling", baseUrl: stalling.baseUrl, apiKey: "sk-a", priority: 0, enabled: true },
        { name: "backup", baseUrl: healthy.baseUrl, apiKey: "sk-b", priority: 1, enabled: true }
      ],
      healthStore,
      failoverOnTimeout: false
    });

    await assert.rejects(
      () => provider.generateImage(baseInput),
      (error) => {
        assert.equal(error.code, "PROVIDER_TIMEOUT");
        return true;
      }
    );

    // 超时不换渠道重发（上游可能仍在出图，重发会双份计费）……
    assert.equal(healthy.requests.length, 0);
    // ……但必须计入熔断，后续任务才会自动绕开这个摆烂的渠道
    assert.equal(await healthStore.isTripped("stalling"), true);

    await provider.close();
  } finally {
    restoreEnv(previous);
    await stalling.close();
    await healthy.close();
  }
});

test("provider skips a tripped channel and reports per-channel cost", async () => {
  const primary = await startImageGateway(() => ({ status: 200, body: { data: [{ b64_json: onePixelPngBase64 }] } }));
  const backup = await startImageGateway(() => ({ status: 200, body: { data: [{ b64_json: onePixelPngBase64 }] } }));

  try {
    const healthStore = createChannelHealthStore({
      provider: "memory",
      settings: { failureThreshold: 1, cooldownMs: 60_000, failureWindowMs: 60_000 }
    });
    await healthStore.recordFailure("primary");

    const provider = new OpenAiImageGenerationProvider({
      channels: [
        { name: "primary", baseUrl: primary.baseUrl, apiKey: "sk-a", priority: 0, enabled: true, costCentsPerImage: 4 },
        { name: "backup", baseUrl: backup.baseUrl, apiKey: "sk-b", priority: 1, enabled: true, costCentsPerImage: 9 }
      ],
      healthStore
    });

    const result = await provider.generateImage(baseInput);

    // 冷却中的渠道降级到队尾，健康渠道优先
    assert.deepEqual(result.channels, ["backup"]);
    assert.equal(primary.requests.length, 0);
    // 命中哪个渠道就按哪个渠道记账，否则毛利报表会骗人
    assert.equal(result.providerCostCents, 9);

    const health = await provider.channelHealth();
    assert.equal(health.channels.find((channel) => channel.name === "primary").tripped, true);

    await provider.close();
  } finally {
    await primary.close();
    await backup.close();
  }
});

test("provider uses the per-channel upstream model override", async () => {
  const gateway = await startImageGateway(() => ({ status: 200, body: { data: [{ b64_json: onePixelPngBase64 }] } }));

  try {
    const provider = new OpenAiImageGenerationProvider({
      channels: [
        {
          name: "renamed",
          baseUrl: gateway.baseUrl,
          apiKey: "sk-a",
          priority: 0,
          enabled: true,
          upstreamModel: "gpt-image-2-vip"
        }
      ],
      healthStore: createChannelHealthStore({ provider: "memory" })
    });

    await provider.generateImage(baseInput);
    assert.equal(gateway.requests[0].body.model, "gpt-image-2-vip");

    await provider.close();
  } finally {
    await gateway.close();
  }
});

test("provider throws when every channel is exhausted", async () => {
  const first = await startImageGateway(() => ({ status: 503, body: { error: { message: "down" } } }));
  const second = await startImageGateway(() => ({ status: 502, body: { error: { message: "also down" } } }));

  const previous = snapshotEnv(["OPENAI_MAX_RETRIES"]);
  try {
    process.env.OPENAI_MAX_RETRIES = "0";
    const provider = new OpenAiImageGenerationProvider({
      channels: [
        { name: "a", baseUrl: first.baseUrl, apiKey: "sk-a", priority: 0, enabled: true },
        { name: "b", baseUrl: second.baseUrl, apiKey: "sk-b", priority: 1, enabled: true }
      ],
      healthStore: createChannelHealthStore({ provider: "memory" })
    });

    await assert.rejects(
      () => provider.generateImage(baseInput),
      (error) => {
        assert.equal(error.code, "PROVIDER_FAILED");
        return true;
      }
    );
    assert.equal(first.requests.length, 1);
    assert.equal(second.requests.length, 1);

    await provider.close();
  } finally {
    restoreEnv(previous);
    await first.close();
    await second.close();
  }
});

test("provider construction fails when no channel is configured", () => {
  const previous = snapshotEnv(["IMAGE_CHANNELS", "OPENAI_API_KEY"]);
  try {
    delete process.env.IMAGE_CHANNELS;
    delete process.env.OPENAI_API_KEY;
    assert.throws(() => new OpenAiImageGenerationProvider(), /IMAGE_CHANNELS/);
  } finally {
    restoreEnv(previous);
  }
});

test("a dynamic provider starts without keys in mock mode and uses a later OpenAI task snapshot", async () => {
  const previous = snapshotEnv([
    "IMAGE_PROVIDER_DEFAULT",
    "AI_PROVIDER",
    "IMAGE_MODEL_DEFAULT",
    "IMAGE_CHANNELS",
    "OPENAI_API_KEY"
  ]);
  const gateway = await startImageGateway(() => ({ status: 200, body: { data: [{ b64_json: onePixelPngBase64 }] } }));
  let channels = [];
  let provider;
  try {
    process.env.IMAGE_PROVIDER_DEFAULT = "mock";
    process.env.AI_PROVIDER = "mock";
    process.env.IMAGE_MODEL_DEFAULT = "mock:default";
    delete process.env.IMAGE_CHANNELS;
    delete process.env.OPENAI_API_KEY;
    provider = new OpenAiImageGenerationProvider({
      resolveChannels: () => channels,
      healthStore: createChannelHealthStore({ provider: "memory" })
    });
    const channel = {
      name: "temporary",
      baseUrl: gateway.baseUrl,
      apiKey: "synthetic-page-secret",
      priority: 50,
      enabled: true
    };
    const input = { ...baseInput, model: "openai:gpt-image-2", modelSnapshot: temporarySnapshot(channel) };
    await assert.rejects(() => provider.generateImage(input), /暂无可用的生图通道/);
    channels = [channel];
    const result = await provider.generateImage(input);
    assert.equal(result.images.length, 1);
    assert.equal(gateway.requests[0].authorization, "Bearer synthetic-page-secret");
    assert.doesNotMatch(JSON.stringify(provider), /synthetic-page-secret/);
    channels = [];
    await assert.rejects(() => provider.generateImage(input), /暂无可用的生图通道/);
    assert.equal(gateway.requests.length, 1);
    assert.deepEqual((await provider.channelHealth()).channels, []);
  } finally {
    await provider?.close();
    restoreEnv(previous);
    await gateway.close();
  }
});

test("closing a temporary lease allows issued concurrent requests and prevents later generation", async () => {
  let channels = [];
  const gateway = await startImageGateway(() => {
    channels = [];
    return { status: 200, body: { data: [{ b64_json: onePixelPngBase64 }] } };
  });
  const channel = {
    name: "temporary",
    baseUrl: gateway.baseUrl,
    apiKey: "synthetic-page-secret",
    priority: 50,
    enabled: true
  };
  channels = [channel];
  const provider = new OpenAiImageGenerationProvider({
    resolveChannels: () => channels,
    healthStore: createChannelHealthStore({ provider: "memory" }),
    maxConcurrency: 4,
    staggerDelayMs: 0
  });
  try {
    const result = await provider.generateImage({
      ...baseInput,
      quantity: 2,
      modelSnapshot: temporarySnapshot(channel)
    });
    assert.equal(result.images.length, 2);
    await assert.rejects(
      () => provider.generateImage({ ...baseInput, modelSnapshot: temporarySnapshot(channel) }),
      /暂无可用的生图通道/
    );
    assert.equal(gateway.requests.length, 2);
    assert.doesNotMatch(JSON.stringify(provider), /synthetic-page-secret/);
  } finally {
    await provider.close();
    await gateway.close();
  }
});

test("closing a temporary lease during a failed request prevents retry with the old key", async () => {
  const previous = snapshotEnv(["OPENAI_MAX_RETRIES", "OPENAI_RETRY_BASE_MS"]);
  let channels = [];
  const gateway = await startImageGateway(() => {
    channels = [];
    return { status: 503, body: { error: { message: "retry later" } } };
  });
  let provider;
  try {
    process.env.OPENAI_MAX_RETRIES = "1";
    process.env.OPENAI_RETRY_BASE_MS = "1";
    const channel = {
      name: "temporary",
      baseUrl: gateway.baseUrl,
      apiKey: "synthetic-page-secret",
      priority: 50,
      enabled: true
    };
    channels = [channel];
    provider = new OpenAiImageGenerationProvider({
      resolveChannels: () => channels,
      healthStore: createChannelHealthStore({ provider: "memory" })
    });
    await assert.rejects(
      () => provider.generateImage({ ...baseInput, modelSnapshot: temporarySnapshot(channel) }),
      /线路已失效/
    );
    assert.equal(gateway.requests.length, 1);
    assert.doesNotMatch(JSON.stringify(provider), /synthetic-page-secret/);
  } finally {
    await provider?.close();
    restoreEnv(previous);
    await gateway.close();
  }
});

function temporarySnapshot(channel) {
  return {
    version: 1,
    model: getImageModelConfig("openai:gpt-image-2"),
    channels: [{ name: channel.name, baseUrl: channel.baseUrl, priority: channel.priority }]
  };
}

async function startImageGateway(handler) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      requests.push({ url: req.url, authorization: req.headers.authorization, body });
      const response = await handler(requests.length);
      const send = () => {
        res.writeHead(response.status, { "content-type": "application/json" });
        res.end(JSON.stringify(response.body));
      };
      if (response.delayMs) {
        setTimeout(send, response.delayMs);
      } else {
        send();
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      })
  };
}

test(
  "multi-image generation sends all requests together and delivers completed images before the batch finishes",
  { timeout: 10_000 },
  async () => {
    const responses = [];
    const delivered = [];
    const progress = [];
    let allStarted;
    const started = new Promise((resolve) => {
      allStarted = resolve;
    });
    const gateway = await startImageGateway(
      (index) =>
        new Promise((resolve) => {
          responses[index - 1] = resolve;
          if (responses.filter(Boolean).length === 4) allStarted();
        })
    );
    const provider = new OpenAiImageGenerationProvider({
      channels: [
        { name: "concurrent", baseUrl: gateway.baseUrl, apiKey: "test-key", enabled: true, costCentsPerImage: 4 }
      ],
      healthStore: createChannelHealthStore({ provider: "memory" }),
      maxConcurrency: 4,
      staggerDelayMs: 0
    });
    const received = Array.from({ length: 4 }, () => {
      let resolve;
      const promise = new Promise((value) => {
        resolve = value;
      });
      return { promise, resolve };
    });
    let finished = false;
    const generation = provider
      .generateImage({
        ...baseInput,
        quantity: 4,
        onProgress: (value) => progress.push(value.completedImages),
        onImage(image) {
          delivered.push(image.index);
          received[delivered.length - 1].resolve();
        }
      })
      .then((result) => {
        finished = true;
        return result;
      });
    void generation.catch(() => {});
    try {
      await started;
      assert.equal(gateway.requests.length, 4, "Every request must start before any response is released");
      for (const [step, index] of [3, 0, 2, 1].entries()) {
        responses[index]({ status: 200, body: { id: `request-${index}`, data: [{ b64_json: onePixelPngBase64 }] } });
        await received[step].promise;
        if (index !== 1) assert.equal(finished, false);
      }
      const result = await generation;
      assert.deepEqual([...delivered].sort(), [0, 1, 2, 3]);
      assert.deepEqual(progress, [1, 2, 3, 4]);
      assert.deepEqual(
        result.images.map((image) => image.index),
        [0, 1, 2, 3]
      );
      assert.deepEqual(result.channels, ["concurrent", "concurrent", "concurrent", "concurrent"]);
      assert.equal(result.providerCostCents, 16);
    } finally {
      for (const resolve of responses) resolve?.({ status: 500, body: {} });
      await provider.close();
      await gateway.close();
    }
  }
);

test("concurrent generation retains successful images when one request fails", async () => {
  const previous = snapshotEnv(["OPENAI_MAX_RETRIES"]);
  const gateway = await startImageGateway((index) =>
    index === 4
      ? { status: 503, body: { error: { message: "synthetic failure" } } }
      : { status: 200, body: { data: [{ b64_json: onePixelPngBase64 }] } }
  );
  let provider;
  try {
    process.env.OPENAI_MAX_RETRIES = "0";
    provider = new OpenAiImageGenerationProvider({
      channels: [
        { name: "partial", baseUrl: gateway.baseUrl, apiKey: "test-key", enabled: true, costCentsPerImage: 4 }
      ],
      healthStore: createChannelHealthStore({ provider: "memory" })
    });
    const delivered = [];
    const result = await provider.generateImage({
      ...baseInput,
      quantity: 4,
      onImage: (image) => {
        delivered.push(image.index);
      }
    });
    assert.equal(gateway.requests.length, 4);
    assert.equal(result.images.length, 3);
    assert.deepEqual(
      delivered.sort(),
      result.images.map((image) => image.index)
    );
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].code, "PROVIDER_FAILED");
    assert.equal(result.failures[0].message, "图片生成失败，请稍后重试。");
    assert.ok(!delivered.includes(result.failures[0].index));
    assert.equal(result.providerCostCents, 12);
  } finally {
    await provider?.close();
    restoreEnv(previous);
    await gateway.close();
  }
});

test("generic Images gateway requests URLs and delivers four images concurrently", { timeout: 10_000 }, async () => {
  const assetRequests = [];
  const assetServer = createServer((request, response) => {
    assetRequests.push({ url: request.url, authorization: request.headers.authorization });
    response.writeHead(200, { "content-type": "image/png" });
    response.end(Buffer.from(onePixelPngBase64, "base64"));
  });
  await new Promise((resolve) => assetServer.listen(0, "127.0.0.1", resolve));
  const imageUrl = `http://127.0.0.1:${assetServer.address().port}/image.png`;
  const waitingResponses = [];
  const gateway = await startImageGateway(
    (requestIndex) =>
      new Promise((resolve) => {
        const body = gateway.requests[requestIndex - 1].body;
        if (body.response_format !== "url") {
          resolve({ status: 400, body: { error: { message: "站点用户 API 目前仅支持 response_format=url" } } });
          return;
        }
        waitingResponses.push(resolve);
        if (waitingResponses.length === 4) {
          waitingResponses.forEach((complete) => complete({ status: 200, body: { data: [{ url: imageUrl }] } }));
        }
      })
  );
  const channel = {
    name: "gpt-group1",
    baseUrl: gateway.baseUrl,
    apiKey: "synthetic-url-gateway-key",
    enabled: true,
    priority: 0,
    protocol: { version: 1, responseFormat: "url" }
  };
  const model = {
    ...getImageModelConfig("openai:gpt-image-2"),
    modelId: "custom:url-image",
    upstreamModel: "image-2.6",
    apiFormat: "openai-images"
  };
  const provider = new OpenAiImageGenerationProvider({
    channels: [channel],
    healthStore: createChannelHealthStore({ provider: "memory" }),
    maxConcurrency: 4,
    staggerDelayMs: 0
  });
  try {
    const delivered = [];
    const result = await provider.generateImage({
      ...baseInput,
      quantity: 4,
      model: model.modelId,
      modelSnapshot: {
        version: 1,
        model,
        channels: [
          {
            name: channel.name,
            baseUrl: channel.baseUrl,
            priority: 0,
            upstreamModel: model.upstreamModel,
            protocol: channel.protocol
          }
        ]
      },
      onImage(image) {
        delivered.push(image.index);
      }
    });
    assert.equal(gateway.requests.length, 4);
    for (const request of gateway.requests) {
      assert.equal(request.body.model, "image-2.6");
      assert.equal(request.body.n, 1);
      assert.equal(request.body.response_format, "url");
      assert.equal(request.body.async, undefined);
      assert.equal(request.body.quality, undefined);
      assert.equal(request.body.output_format, undefined);
    }
    assert.deepEqual(delivered.sort(), [0, 1, 2, 3]);
    assert.equal(result.images.length, 4);
    assert.ok(result.images.every((image) => image.bytes === onePixelPngBase64 && image.mimeType === "image/png"));
    assert.equal(assetRequests.length, 4);
    assert.ok(
      assetRequests.every((request) => request.authorization === undefined),
      "Provider credentials must not be sent to image download URLs"
    );
  } finally {
    waitingResponses.forEach((complete) => complete({ status: 500, body: {} }));
    await provider.close();
    await gateway.close();
    assetServer.closeAllConnections();
    await new Promise((resolve) => assetServer.close(resolve));
  }
});

test("assertSafeOpenAiRemoteImageUrl blocks private IPs, loopback variants, IPv6 mapped addresses, non-443 ports, and private DNS", async () => {
  const blockedUrls = [
    "https://localhost/image.png",
    "https://127.0.0.1/image.png",
    "https://127.0.0.2/image.png",
    "https://[::1]/image.png",
    "https://[::ffff:127.0.0.1]/image.png",
    "https://[::ffff:7f00:1]/image.png",
    "https://[::ffff:169.254.169.254]/latest/meta-data",
    "https://10.0.0.1/image.png",
    "https://172.16.5.4/image.png",
    "https://192.168.1.10/image.png",
    "https://169.254.169.254/latest/meta-data",
    "https://100.64.0.1/image.png",
    "https://0.0.0.0/image.png",
    "https://[fc00::1]/image.png",
    "https://[fe80::1]/image.png",
    "https://metadata.internal/image.png",
    "https://93.184.216.34:8443/image.png",
    "http://93.184.216.34/image.png",
    "https://user:pass@93.184.216.34/image.png"
  ];

  for (const blocked of blockedUrls) {
    await assert.rejects(
      () => assertSafeOpenAiRemoteImageUrl(blocked),
      (error) => error?.code === "PROVIDER_BAD_RESPONSE",
      `should block ${blocked}`
    );
  }

  // DNS 解析返回私网地址或混合公私网地址必须拒绝
  await assert.rejects(
    () =>
      assertSafeOpenAiRemoteImageUrl("https://evil.example.com/a.png", {
        lookup: async () => [{ address: "127.0.0.2", family: 4 }]
      }),
    (error) => error?.code === "PROVIDER_BAD_RESPONSE"
  );
  await assert.rejects(
    () =>
      assertSafeOpenAiRemoteImageUrl("https://dual.example.com/a.png", {
        lookup: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "10.0.0.8", family: 4 }
        ]
      }),
    (error) => error?.code === "PROVIDER_BAD_RESPONSE"
  );

  // 白名单校验：非白名单拒绝，白名单精确/子域放行并返回固定解析 IP
  await assert.rejects(
    () =>
      assertSafeOpenAiRemoteImageUrl("https://other.example.org/a.png", {
        allowedHosts: ["cdn.example.com"],
        lookup: async () => [{ address: "93.184.216.34", family: 4 }]
      }),
    (error) => error?.code === "PROVIDER_BAD_RESPONSE"
  );
  const allowed = await assertSafeOpenAiRemoteImageUrl("https://img.cdn.example.com/a.png", {
    allowedHosts: ["cdn.example.com"],
    lookup: async () => [{ address: "93.184.216.34", family: 4 }]
  });
  assert.equal(allowed.address, "93.184.216.34");
  assert.equal(allowed.family, 4);
});

test("remote image download aborts oversized chunked and gzip streams immediately", { timeout: 10_000 }, async () => {
  const savedEnv = snapshotEnv(["OPENAI_MAX_REMOTE_IMAGE_BYTES"]);
  process.env.OPENAI_MAX_REMOTE_IMAGE_BYTES = "4096";

  let chunkedBytesSent = 0;
  let chunkedAbortedEarly = false;
  const gzipBomb = gzipSync(Buffer.alloc(32 * 1024, 0x41));
  assert.ok(gzipBomb.byteLength < 1024, "compressed payload should look smaller than byte limit");

  const assetServer = createServer((request, response) => {
    if (request.url === "/chunked-huge.png") {
      response.writeHead(200, { "content-type": "image/png" });
      let chunks = 0;
      const timer = setInterval(() => {
        if (response.destroyed || chunks >= 128) {
          clearInterval(timer);
          if (chunks < 128) chunkedAbortedEarly = true;
          return;
        }
        const buf = Buffer.alloc(1024, 0x61);
        chunkedBytesSent += buf.byteLength;
        chunks += 1;
        response.write(buf);
      }, 5);
      response.on("close", () => {
        clearInterval(timer);
        if (chunks < 128) chunkedAbortedEarly = true;
      });
      return;
    }
    if (request.url === "/gzip-bomb.png") {
      response.writeHead(200, { "content-type": "image/png", "content-encoding": "gzip" });
      response.end(gzipBomb);
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => assetServer.listen(0, "127.0.0.1", resolve));
  const assetPort = assetServer.address().port;

  let currentImagePath = "/chunked-huge.png";
  const gateway = await startImageGateway(() => ({
    status: 200,
    body: { data: [{ url: `http://127.0.0.1:${assetPort}${currentImagePath}` }] }
  }));

  const channel = {
    name: "limit-test",
    baseUrl: gateway.baseUrl,
    apiKey: "synthetic-limit-key",
    enabled: true,
    priority: 0,
    protocol: { version: 1, responseFormat: "url" }
  };
  const provider = new OpenAiImageGenerationProvider({
    channels: [channel],
    healthStore: createChannelHealthStore({ provider: "memory" }),
    maxConcurrency: 4,
    staggerDelayMs: 0
  });

  try {
    await assert.rejects(
      () => provider.generateImage({ ...baseInput, model: "openai:gpt-image-2" }),
      (error) => error?.code === "PROVIDER_BAD_RESPONSE"
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(chunkedAbortedEarly, "oversized chunked download should abort before reading entire stream");
    assert.ok(chunkedBytesSent < 64 * 1024, `expected early abort, sent ${chunkedBytesSent} bytes`);

    currentImagePath = "/gzip-bomb.png";
    await assert.rejects(
      () => provider.generateImage({ ...baseInput, model: "openai:gpt-image-2" }),
      (error) => error?.code === "PROVIDER_BAD_RESPONSE"
    );
  } finally {
    restoreEnv(savedEnv);
    await provider.close();
    await gateway.close();
    assetServer.closeAllConnections();
    await new Promise((resolve) => assetServer.close(resolve));
  }
});

test("OpenAI JSON response aborts oversized chunked stream immediately", { timeout: 10_000 }, async () => {
  const savedEnv = snapshotEnv(["OPENAI_MAX_JSON_RESPONSE_BYTES"]);
  process.env.OPENAI_MAX_JSON_RESPONSE_BYTES = "2048";

  const oversizedServer = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.write('{"data":[{"b64_json":"');
    for (let i = 0; i < 8; i += 1) {
      response.write("A".repeat(1024));
    }
    response.end('"}]}');
  });
  await new Promise((resolve) => oversizedServer.listen(0, "127.0.0.1", resolve));
  const port = oversizedServer.address().port;

  const provider = new OpenAiImageGenerationProvider({
    channels: [
      {
        name: "json-limit-test",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "synthetic-json-limit-key",
        enabled: true,
        priority: 0
      }
    ],
    healthStore: createChannelHealthStore({ provider: "memory" })
  });

  try {
    await assert.rejects(
      () => provider.generateImage({ ...baseInput, model: "openai:gpt-image-2" }),
      (error) => error?.code === "PROVIDER_BAD_RESPONSE"
    );
  } finally {
    restoreEnv(savedEnv);
    await provider.close();
    oversizedServer.closeAllConnections();
    await new Promise((resolve) => oversizedServer.close(resolve));
  }
});

test("multi-image generation respects maxConcurrency limit and delivers all images", { timeout: 10_000 }, async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const gateway = await startImageGateway(async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 25));
    inFlight -= 1;
    return { status: 200, body: { data: [{ b64_json: onePixelPngBase64 }] } };
  });

  const provider = new OpenAiImageGenerationProvider({
    channels: [
      { name: "pool-test", baseUrl: gateway.baseUrl, apiKey: "synthetic-pool-key", enabled: true, priority: 0 }
    ],
    healthStore: createChannelHealthStore({ provider: "memory" }),
    maxConcurrency: 2,
    staggerDelayMs: 10
  });

  try {
    const result = await provider.generateImage({ ...baseInput, quantity: 4, model: "openai:gpt-image-2" });
    assert.equal(result.images.length, 4);
    assert.ok(maxInFlight <= 2, `expected at most 2 concurrent requests, saw ${maxInFlight}`);
    assert.equal(gateway.requests.length, 4);
  } finally {
    await provider.close();
    await gateway.close();
  }
});

test("rate-limited (429) image requests honor Retry-After and retry up to twice", { timeout: 10_000 }, async () => {
  const savedEnv = snapshotEnv(["OPENAI_MAX_RETRIES", "OPENAI_RETRY_BASE_MS"]);
  process.env.OPENAI_MAX_RETRIES = "1";
  process.env.OPENAI_RETRY_BASE_MS = "10";

  let attempts = 0;
  const server = createServer((_request, response) => {
    attempts += 1;
    if (attempts <= 2) {
      response.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
      response.end(JSON.stringify({ error: { message: "rate limited" } }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [{ b64_json: onePixelPngBase64 }] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  const provider = new OpenAiImageGenerationProvider({
    channels: [
      {
        name: "retry-429",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "synthetic-429-key",
        enabled: true,
        priority: 0
      }
    ],
    healthStore: createChannelHealthStore({ provider: "memory" })
  });

  try {
    const result = await provider.generateImage({ ...baseInput, quantity: 1, model: "openai:gpt-image-2" });
    assert.equal(result.images.length, 1);
    assert.equal(attempts, 3, "should succeed on the 3rd attempt after 2 rate-limit retries");
  } finally {
    restoreEnv(savedEnv);
    await provider.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

function snapshotEnv(names) {
  return names.map((name) => [name, process.env[name]]);
}

function restoreEnv(entries) {
  for (const [name, value] of entries) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
}
