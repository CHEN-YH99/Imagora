import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import {
  buildImageProtocolBody,
  parseImageChannelProtocol,
  readImageProtocolValues,
  resolveImageEditPath,
  resolveImageProtocolUrl
} from "../packages/shared/dist/index.js";
import {
  OpenAiImageGenerationProvider,
  createChannelHealthStore,
  getImageModelConfig
} from "../packages/ai-providers/dist/index.js";
import { createGenerationProgressReporter } from "../apps/worker/dist/generation-progress-runtime.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
const baseUrl = "https://gateway.example/v1";
const protocol = {
  version: 1,
  generationPath: "/render",
  responseFormat: "url",
  extraBody: { async: true },
  result: { path: "output.images.*.href", format: "url" },
  polling: {
    path: "/jobs/{taskId}",
    taskIdPath: "job.id",
    statusPath: "job.state",
    pendingStatuses: ["queued", "running"],
    successStatuses: ["done"],
    failureStatuses: ["failed"],
    intervalMs: 100,
    timeoutMs: 1000
  }
};
const input = {
  taskId: "protocol-test",
  prompt: "synthetic image",
  style: "none",
  aspectRatio: "1:1",
  width: 1024,
  height: 1024,
  quantity: 1,
  quality: "standard",
  model: "custom:protocol"
};

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

async function fixture(config, fetch, run, currentProtocol, channelBaseUrl = baseUrl) {
  const oldFetch = globalThis.fetch;
  const oldRetries = process.env.OPENAI_MAX_RETRIES;
  const oldNodeEnv = process.env.NODE_ENV;
  const downloadErrors = [];
  // The downloader pins its connection after URL validation, so exercise it with a real local server.
  const downloads = createServer(async (request, response) => {
    try {
      assert.equal(request.headers.authorization, undefined, "image downloads must not forward the provider key");
      const result = await fetch("https://cdn.example" + request.url, {
        method: request.method,
        headers: request.headers
      });
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(Buffer.from(await result.arrayBuffer()));
    } catch (error) {
      downloadErrors.push(error);
      response.writeHead(500);
      response.end("test image download failed");
    }
  });
  await new Promise((resolve, reject) => {
    downloads.once("error", reject);
    downloads.listen(0, "127.0.0.1", resolve);
  });
  const localOrigin = "http://127.0.0.1:" + downloads.address().port;
  const configuredUrl = new URL(channelBaseUrl);
  const localBaseUrl = localOrigin + configuredUrl.pathname.replace(/\/$/, "");
  process.env.NODE_ENV = "development";
  process.env.OPENAI_MAX_RETRIES = "2";
  globalThis.fetch = async (url, options) => {
    const logicalUrl = String(url).replace(localOrigin, configuredUrl.origin);
    const result = await fetch(logicalUrl, options);
    if (!result.headers.get("content-type")?.includes("application/json")) return result;
    return new Response((await result.text()).replaceAll("https://cdn.example", localOrigin), {
      status: result.status,
      headers: result.headers
    });
  };
  const channel = {
    name: "configured",
    baseUrl: localBaseUrl,
    apiKey: "synthetic-server-only-key",
    enabled: true,
    priority: 0,
    protocol: parseImageChannelProtocol(config)
  };
  const model = { ...getImageModelConfig("openai:gpt-image-2"), modelId: input.model, upstreamModel: "provider-image" };
  const snapshot = {
    version: 1,
    model,
    channels: [{ name: channel.name, baseUrl: localBaseUrl, priority: 0, protocol: channel.protocol }]
  };
  const provider = new OpenAiImageGenerationProvider({
    channels: currentProtocol ? [{ ...channel, protocol: currentProtocol }] : [channel],
    healthStore: createChannelHealthStore({ provider: "memory" })
  });
  try {
    await run(provider, snapshot);
    if (downloadErrors.length) throw downloadErrors[0];
  } finally {
    globalThis.fetch = oldFetch;
    if (oldRetries === undefined) delete process.env.OPENAI_MAX_RETRIES;
    else process.env.OPENAI_MAX_RETRIES = oldRetries;
    await provider.close();
    downloads.closeAllConnections();
    await new Promise((resolve) => downloads.close(resolve));
    if (oldNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = oldNodeEnv;
  }
}

test("protocol validation rejects cross-origin paths, scripts, credentials, overlaps and incomplete async rules", () => {
  for (const invalid of [
    { version: 2 },
    { version: 1, generationPath: "//other.example/render" },
    { version: 1, editPath: "https://other.example/edits" },
    { version: 1, generationPath: "/../render" },
    { version: 1, generationPath: "/%2e%2e/render" },
    { version: 1, generationPath: "/render?api_key=secret" },
    { version: 1, extraBody: { token: "secret" } },
    { version: 1, extraBody: { nested: { authorization: "secret" } } },
    { version: 1, extraBody: { n: 99 } },
    { version: 1, extraBody: { async: true } },
    { version: 1, requestFields: { model: "prompt" } },
    { version: 1, requestFields: { prompt: "__proto__.prompt" } },
    { version: 1, script: "eval()" },
    { ...protocol, polling: { ...protocol.polling, path: "/jobs" } },
    { ...protocol, polling: { ...protocol.polling, successStatuses: ["running"] } },
    { ...protocol, result: { path: "constructor.secret", format: "url" } }
  ])
    assert.throws(() => parseImageChannelProtocol(invalid));
  assert.equal(parseImageChannelProtocol(null), undefined);
  const accepted = parseImageChannelProtocol(protocol);
  assert.deepEqual(accepted.polling.pendingStatuses, ["queued", "running"]);
  assert.equal(resolveImageProtocolUrl(baseUrl, "/jobs/{taskId}", "job/a?b"), baseUrl + "/jobs/job%2Fa%3Fb");
  assert.deepEqual(
    readImageProtocolValues({ output: { images: [{ href: "a" }, { href: "b" }] } }, "output.images[*].href"),
    ["a", "b"]
  );
  assert.deepEqual(
    buildImageProtocolBody(
      { model: "m", prompt: "p", n: 1 },
      {
        version: 1,
        requestFields: { model: "input.model", prompt: "input.text", n: null },
        extraBody: { async: false }
      }
    ),
    { async: false, input: { model: "m", text: "p" } }
  );
});

test("image editing capability requires GPT Image defaults or an explicit edit path", () => {
  assert.equal(resolveImageEditPath("gpt-image-2"), "/images/edits");
  assert.equal(resolveImageEditPath("image-2.6"), undefined);
  assert.equal(resolveImageEditPath("gpt-image-2", { version: 1 }), undefined);
  assert.equal(resolveImageEditPath("custom", { version: 1, editPath: "/edit" }), "/edit");
  assert.equal(parseImageChannelProtocol({ version: 1, editPath: "/edit" }).editPath, "/edit");
});

test("image editing sends real multipart bytes and retries without falling back to generation", async () => {
  let calls = 0;
  await fixture(
    { version: 1, editPath: "/images/edits" },
    async (url, options) => {
      calls += 1;
      assert.equal(url, baseUrl + "/images/edits");
      assert.equal(options.headers["Content-Type"], undefined);
      assert.ok(options.body instanceof globalThis.FormData);
      const image = options.body.get("image");
      assert.equal(image.name, "reference.png");
      assert.equal(image.type, "image/png");
      assert.equal(Buffer.from(await image.arrayBuffer()).toString("base64"), png);
      assert.equal(options.body.get("model"), "provider-image");
      assert.match(options.body.get("prompt"), /synthetic image/);
      return calls === 1 ? json({ error: { message: "busy" } }, 429) : json({ data: [{ b64_json: png }] });
    },
    async (provider, snapshot) => {
      const result = await provider.generateImage({
        ...input,
        modelSnapshot: snapshot,
        referenceImage: { bytes: png, mimeType: "image/png", fileName: "reference.png" }
      });
      assert.equal(result.images[0].bytes, png);
      assert.equal(calls, 2);
    }
  );
});

test("custom generation-only channels reject image editing before making any request", async () => {
  await fixture(
    { version: 1 },
    async () => {
      assert.fail("unsupported edit must not make an upstream request");
    },
    async (provider, snapshot) => {
      await assert.rejects(
        () =>
          provider.generateImage({
            ...input,
            modelSnapshot: snapshot,
            referenceImage: { bytes: png, mimeType: "image/png", fileName: "reference.png" }
          }),
        /图生图接口/
      );
    }
  );
});

test("custom paths, form mapping and response mapping are frozen in task snapshots", async () => {
  const configured = {
    version: 1,
    generationPath: "/render",
    requestEncoding: "form",
    responseFormat: "url",
    requestFields: { model: "input.model", prompt: "input.text", n: null },
    extraBody: { provider_option: "fixed" },
    result: { path: "result.asset", format: "url" }
  };
  const calls = [];
  await fixture(
    configured,
    async (url, options) => {
      calls.push({ url: String(url), options });
      if (String(url) === baseUrl + "/render") return json({ result: { asset: "https://cdn.example/image.png" } });
      assert.equal(String(url), "https://cdn.example/image.png");
      assert.equal(options.headers?.Authorization, undefined);
      return new Response(Buffer.from(png, "base64"), { headers: { "content-type": "image/png" } });
    },
    async (provider, snapshot) => {
      const result = await provider.generateImage({ ...input, modelSnapshot: snapshot });
      assert.equal(result.images[0].bytes, png);
      assert.equal(calls[0].options.headers["Content-Type"], "application/x-www-form-urlencoded");
      const body = new URLSearchParams(calls[0].options.body);
      assert.deepEqual(JSON.parse(body.get("input")), {
        model: "provider-image",
        text: "synthetic image\nAspect ratio: 1:1"
      });
      assert.equal(body.get("response_format"), "url");
      assert.equal(body.get("provider_option"), "fixed");
      assert.equal(body.has("n"), false);
    },
    { version: 1, generationPath: "/changed" }
  );
});

test("four asynchronous submissions poll independent task IDs and deliver each image once", async () => {
  const accepted = [],
    delivered = [],
    calls = [],
    states = new Map();
  await fixture(
    protocol,
    async (url, options) => {
      const path = String(url);
      calls.push({ path, method: options.method ?? "GET" });
      if (options.method === "POST") {
        const id = String(states.size + 1);
        states.set(id, 0);
        assert.equal(JSON.parse(options.body).async, true);
        return json({ job: { id, state: "queued" } });
      }
      if (path.startsWith(baseUrl + "/jobs/")) {
        const id = path.split("/").at(-1);
        states.set(id, states.get(id) + 1);
        return states.get(id) === 1
          ? json({ job: { state: "running" } })
          : json({ job: { state: "done" }, output: { images: [{ href: "https://cdn.example/" + id + ".png" }] } });
      }
      assert.equal(options.headers?.Authorization, undefined);
      return new Response(Buffer.from(png, "base64"), { headers: { "content-type": "image/png" } });
    },
    async (provider, snapshot) => {
      const result = await provider.generateImage({
        ...input,
        quantity: 4,
        modelSnapshot: snapshot,
        onUpstreamTask: (task) => {
          accepted.push(task);
        },
        onImage: (image) => {
          delivered.push(image.index);
        }
      });
      assert.equal(result.images.length, 4);
      assert.equal(new Set(accepted.map((task) => task.taskId)).size, 4);
      assert.deepEqual(delivered.sort(), [0, 1, 2, 3]);
      assert.equal(calls.filter((call) => call.method === "POST").length, 4);
      assert.equal(
        calls.slice(0, 4).every((call) => call.method === "POST"),
        true
      );
      assert.equal(calls.filter((call) => call.path.includes("/jobs/")).length, 8);
    }
  );
});

test("URL gateway with a task-only submit response queries its separate API path and result envelope", async () => {
  const root = "https://gateway.example";
  const configured = {
    version: 1,
    generationPath: "/v1/images/generations",
    modelsPath: "/v1/models",
    responseFormat: "url",
    extraBody: { async: true },
    result: { path: "items[0].results[*].url", format: "url" },
    polling: {
      path: "/api/image-tasks?ids={taskId}",
      taskIdPath: "task_id",
      statusPath: "items[0].status",
      pendingStatuses: ["queued", "running"],
      successStatuses: ["success", "partial_success"],
      failureStatuses: ["failed", "text_review", "cancelled"],
      intervalMs: 100,
      timeoutMs: 1000
    }
  };
  const calls = [];
  let polls = 0;
  await fixture(
    configured,
    async (url, options) => {
      calls.push({ url: String(url), method: options.method ?? "GET" });
      if (options.method === "POST") {
        assert.equal(String(url), root + "/v1/images/generations");
        const body = JSON.parse(options.body);
        assert.equal(body.async, true);
        assert.equal(body.response_format, "url");
        assert.equal(body.model, "image-2.6");
        return json({ task_id: "api_gen_example" }, 202);
      }
      if (String(url).includes("/api/image-tasks")) {
        assert.equal(String(url), root + "/api/image-tasks?ids=api_gen_example");
        return json({
          items: [
            {
              id: "api_gen_example",
              status: ++polls === 1 ? "running" : "success",
              results: polls === 1 ? [] : [{ url: "https://cdn.example/example.png" }]
            }
          ],
          missing_ids: []
        });
      }
      assert.equal(String(url), "https://cdn.example/example.png");
      assert.equal(options.headers?.Authorization, undefined);
      return new Response(Buffer.from(png, "base64"), { headers: { "content-type": "image/png" } });
    },
    async (provider, snapshot) => {
      snapshot.model.upstreamModel = "image-2.6";
      snapshot.model.apiFormat = "openai-images";
      const result = await provider.generateImage({ ...input, modelSnapshot: snapshot });
      assert.equal(result.images[0].bytes, png);
      assert.equal(calls.filter((call) => call.method === "POST").length, 1);
      assert.equal(polls, 2);
    },
    undefined,
    root
  );
});

test("accepted asynchronous tasks never resubmit after polling or handle persistence failures", async (t) => {
  for (const scenario of ["failed", "unknown", "poll-http", "timeout", "persist-failed"])
    await t.test(scenario, async () => {
      let submits = 0,
        queries = 0;
      await fixture(
        protocol,
        async (_url, options) => {
          if (options.method === "POST") {
            submits++;
            return json({ job: { id: "accepted-task", state: "queued" } });
          }
          queries++;
          if (scenario === "poll-http") return json({ error: { message: "synthetic upstream secret" } }, 503);
          return json({
            job: { state: scenario === "failed" ? "failed" : scenario === "unknown" ? "unexpected" : "running" }
          });
        },
        async (provider, snapshot) => {
          await assert.rejects(
            provider.generateImage({
              ...input,
              modelSnapshot: snapshot,
              onUpstreamTask() {
                if (scenario === "persist-failed") throw new Error("save handle failed");
              }
            }),
            (error) => {
              assert.equal(error.details.acceptedTask, true);
              assert.equal(error.retryable, false);
              assert.doesNotMatch(error.message, /synthetic upstream secret/);
              return true;
            }
          );
          assert.equal(submits, 1);
          assert.ok(scenario === "persist-failed" ? queries === 0 : queries > 0);
        }
      );
    });
});

test("async submission failures do not retry creation even when retries are configured", async () => {
  let submissions = 0;
  await fixture(
    protocol,
    async () => {
      submissions++;
      return json({ error: { message: "synthetic unavailable" } }, 503);
    },
    async (provider, snapshot) => {
      await assert.rejects(provider.generateImage({ ...input, modelSnapshot: snapshot }));
      assert.equal(submissions, 1);
    }
  );
});

test("worker refuses to poll an accepted job whose handle failed to persist", async () => {
  const reporter = createGenerationProgressReporter(
    {
      async updateGenerationProgress() {
        throw new Error("database unavailable");
      }
    },
    { id: "task", quantity: 1, startedAt: "2026-12-12T00:00:00Z" },
    () => {}
  );
  await assert.rejects(
    reporter.recordUpstreamTask({ imageIndex: 0, channelName: "line", taskId: "accepted" }),
    /database unavailable/
  );
  await reporter.close();
});

test(
  "PostgreSQL stores protocol JSON separately from encrypted channel credentials",
  { skip: !process.env.PRISMA_STORE_TEST_DATABASE_URL },
  async () => {
    const keys = ["DATABASE_URL", "DATA_STORE", "NODE_ENV", "IMAGE_CHANNEL_CONFIG_KEY"];
    const previous = Object.fromEntries(keys.map((name) => [name, process.env[name]]));
    process.env.DATABASE_URL = process.env.PRISMA_STORE_TEST_DATABASE_URL;
    process.env.DATA_STORE = "prisma";
    process.env.NODE_ENV = "production";
    process.env.IMAGE_CHANNEL_CONFIG_KEY = "synthetic-protocol-storage-key-32-characters";
    const { createImageChannelConfigStore } = await import("../packages/database/dist/index.js");
    const store = createImageChannelConfigStore();
    const name = "protocol-" + randomUUID();
    try {
      await store.createPersistent({
        name,
        baseUrl,
        apiKey: "synthetic-provider-key",
        enabled: false,
        priority: 100,
        protocol
      });
      assert.deepEqual((await store.read()).find((item) => item.name === name).protocol, protocol);
      const metadata = (await store.readMetadata()).find((item) => item.name === name);
      assert.deepEqual(metadata.protocol, protocol);
      assert.doesNotMatch(JSON.stringify(metadata), /synthetic-provider-key|encryptedApiKey/);
      await store.updatePersistent(name, { protocol: { version: 1, responseFormat: "url" } });
      assert.deepEqual((await store.read()).find((item) => item.name === name).protocol, {
        version: 1,
        responseFormat: "url"
      });
    } finally {
      await store.deletePersistent(name);
      await store.close();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }
);

test("upstream task handles flush to progress before polling and remain alongside later counters", async () => {
  const writes = [];
  const reporter = createGenerationProgressReporter(
    {
      async updateGenerationProgress(write) {
        writes.push(write);
      }
    },
    { id: "task", quantity: 4, startedAt: "2026-12-12T00:00:00Z" },
    assert.fail
  );
  await Promise.all([
    reporter.recordUpstreamTask({ imageIndex: 0, channelName: "line", taskId: "one" }),
    reporter.recordUpstreamTask({ imageIndex: 1, channelName: "line", taskId: "two" })
  ]);
  assert.equal(writes.at(-1).progress.upstreamTasks.length, 2);
  reporter.report({ generatedImages: 1 });
  await reporter.close();
  assert.equal(writes.at(-1).progress.upstreamTasks.length, 2);
  assert.equal(writes.at(-1).progress.generatedImages, 1);
});
