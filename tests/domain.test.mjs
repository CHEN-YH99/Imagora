import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import fileSystem, { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import {
  assertProductionOpenAiGenerationConfig,
  createChannelHealthStore,
  DEFAULT_OPENAI_MAX_RETRIES,
  DEFAULT_OPENAI_TIMEOUT_MS,
  MAX_PRODUCTION_OPENAI_MAX_RETRIES,
  getActiveProviderMetadata,
  MIN_PRODUCTION_OPENAI_TIMEOUT_MS,
  MockImageGenerationProvider,
  OpenAiImageGenerationProvider,
  ProviderError,
  isProviderError,
  quoteImageGeneration,
  readOpenAiGenerationRuntimeConfig,
  resolveDefaultImageModel,
  resolveDefaultImageProvider,
  resolveProviderModel
} from "../packages/ai-providers/dist/index.js";
import {
  createInitialData,
  createSeedData,
  createStore,
  JsonStore,
  PrismaStore,
  verifyPassword
} from "../packages/database/dist/index.js";
import { SmtpMailer, createMailer } from "../packages/mailer/dist/index.js";
import { StripePaymentProvider, createPaymentProvider } from "../packages/payments/dist/index.js";
import { HttpSafetyProvider, createSafetyProvider } from "../packages/safety/dist/index.js";
import { createObjectStorage } from "../packages/storage/dist/index.js";
import {
  DEFAULT_PENDING_TASK_TIMEOUT_MS,
  DEFAULT_RUNNING_TASK_TIMEOUT_MS,
  checkPromptSafety,
  generationFailure
} from "../packages/shared/dist/index.js";

const onePixelPngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";

test("provider quote resolves active mock provider model and charges fixed 10 credits per image", () => {
  const previous = snapshotEnv(["IMAGE_PROVIDER_DEFAULT", "IMAGE_MODEL_DEFAULT", "AI_PROVIDER", "OPENAI_IMAGE_MODEL"]);
  try {
    process.env.IMAGE_PROVIDER_DEFAULT = "mock";
    delete process.env.IMAGE_MODEL_DEFAULT;
    delete process.env.AI_PROVIDER;
    delete process.env.OPENAI_IMAGE_MODEL;
    const resolvedModel = resolveProviderModel("mock", "mock");
    const quote = quoteImageGeneration({
      style: "illustration",
      quality: "high",
      quantity: 3,
      aspectRatio: "16:9",
      model: resolvedModel
    });

    assert.equal(resolvedModel, "mock:default");
    assert.equal(quote.provider, "mock");
    assert.equal(quote.model, "mock:default");
    assert.equal(quote.size, "1536x864");
    assert.equal(quote.width, 1536);
    assert.equal(quote.height, 864);
    assert.equal(quote.creditCost, 30);
  } finally {
    restoreEnv(previous);
  }
});

test("image provider config prefers canonical IMAGE_PROVIDER_DEFAULT and IMAGE_MODEL_DEFAULT", () => {
  const previous = snapshotEnv(["IMAGE_PROVIDER_DEFAULT", "IMAGE_MODEL_DEFAULT", "AI_PROVIDER", "OPENAI_IMAGE_MODEL"]);
  try {
    process.env.IMAGE_PROVIDER_DEFAULT = "openai";
    process.env.IMAGE_MODEL_DEFAULT = "openai:gpt-image-2";
    process.env.AI_PROVIDER = "mock";
    process.env.OPENAI_IMAGE_MODEL = "mock";

    assert.equal(resolveDefaultImageProvider(), "openai");
    assert.equal(resolveDefaultImageModel(), "openai:gpt-image-2");
    assert.equal(getActiveProviderMetadata().modelName, "openai:gpt-image-2");
    assert.equal(resolveProviderModel("gpt-image-2", "openai"), "openai:gpt-image-2");
  } finally {
    restoreEnv(previous);
  }
});

test("image provider config auto-selects the openai protocol with a relay key and URL", () => {
  const previous = snapshotEnv([
    "IMAGE_PROVIDER_DEFAULT",
    "IMAGE_MODEL_DEFAULT",
    "AI_PROVIDER",
    "OPENAI_IMAGE_MODEL",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "IMAGE_CHANNELS"
  ]);
  try {
    delete process.env.IMAGE_PROVIDER_DEFAULT;
    delete process.env.IMAGE_MODEL_DEFAULT;
    delete process.env.AI_PROVIDER;
    delete process.env.OPENAI_IMAGE_MODEL;
    delete process.env.IMAGE_CHANNELS;
    process.env.OPENAI_BASE_URL = "https://relay.example/v1";
    process.env.OPENAI_API_KEY = "sk-test";

    assert.equal(resolveDefaultImageProvider(), "openai");
    assert.equal(resolveDefaultImageModel(), "openai:gpt-image-2");
    assert.equal(getActiveProviderMetadata().modelName, "openai:gpt-image-2");
  } finally {
    restoreEnv(previous);
  }
});

test("image provider config falls back to legacy AI_PROVIDER and OPENAI_IMAGE_MODEL aliases", () => {
  const previous = snapshotEnv(["IMAGE_PROVIDER_DEFAULT", "IMAGE_MODEL_DEFAULT", "AI_PROVIDER", "OPENAI_IMAGE_MODEL"]);
  try {
    delete process.env.IMAGE_PROVIDER_DEFAULT;
    delete process.env.IMAGE_MODEL_DEFAULT;
    process.env.AI_PROVIDER = "openai";
    process.env.OPENAI_IMAGE_MODEL = "gpt-image-2";

    assert.equal(resolveDefaultImageProvider(), "openai");
    assert.equal(resolveDefaultImageModel(), "openai:gpt-image-2");
    assert.equal(resolveProviderModel("mock", "mock"), "mock:default");
  } finally {
    restoreEnv(previous);
  }
});

test("mock provider exposes content blocked and empty result contract errors", async () => {
  const provider = new MockImageGenerationProvider();
  await assert.rejects(
    () =>
      provider.generateImage({
        taskId: "task-blocked",
        prompt: "blocked concept frame",
        style: "poster",
        aspectRatio: "1:1",
        width: 1024,
        height: 1024,
        quantity: 1,
        quality: "draft"
      }),
    (error) => {
      assert.equal(isProviderError(error), true);
      assert.equal(error.code, "PROVIDER_CONTENT_BLOCKED");
      return true;
    }
  );

  await assert.rejects(
    () =>
      provider.generateImage({
        taskId: "task-empty",
        prompt: "empty result request",
        style: "poster",
        aspectRatio: "1:1",
        width: 1024,
        height: 1024,
        quantity: 1,
        quality: "draft"
      }),
    (error) => {
      assert.equal(isProviderError(error), true);
      assert.equal(error.code, "PROVIDER_EMPTY_RESULT");
      return true;
    }
  );
});

test("openai provider retries once on rate limit and returns images", async () => {
  const server = createFakeOpenAiServer([
    {
      status: 429,
      body: {
        error: {
          message: "Slow down",
          code: "rate_limit_exceeded"
        }
      }
    },
    {
      status: 200,
      body: {
        id: "req_retry_success",
        data: [{ b64_json: onePixelPngBase64 }]
      }
    }
  ]);
  const previous = snapshotEnv([
    "IMAGE_PROVIDER_DEFAULT",
    "IMAGE_MODEL_DEFAULT",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_TIMEOUT_MS",
    "OPENAI_MAX_RETRIES",
    "OPENAI_RETRY_BASE_MS",
    "OPENAI_IMAGE_MODEL"
  ]);

  await server.listen();
  try {
    process.env.OPENAI_API_KEY = "sk-test";
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${server.port}`;
    process.env.OPENAI_TIMEOUT_MS = "500";
    process.env.OPENAI_MAX_RETRIES = "2";
    process.env.OPENAI_RETRY_BASE_MS = "10";
    process.env.IMAGE_PROVIDER_DEFAULT = "openai";
    process.env.IMAGE_MODEL_DEFAULT = "openai:gpt-image-2";
    delete process.env.OPENAI_IMAGE_MODEL;

    const provider = new OpenAiImageGenerationProvider();
    const progressEvents = [];
    const stageEvents = [];
    const result = await provider.generateImage({
      taskId: "task-openai-retry",
      onStage: (event) => {
        stageEvents.push(event);
      },
      prompt: "A clean product visualization",
      style: "product_photography",
      aspectRatio: "1:1",
      width: 1024,
      height: 1024,
      quantity: 1,
      quality: "standard",
      onProgress: (progress) => {
        progressEvents.push(progress);
      }
    });

    assert.equal(server.requests.length, 2);
    assert.equal(result.images.length, 1);
    assert.deepEqual(progressEvents, [{ completedImages: 1, totalImages: 1 }]);
    assert.deepEqual(stageEvents, [
      { stage: "GENERATING", imageIndex: 0 },
      { stage: "GENERATING", imageIndex: 0 },
      { stage: "RECEIVING", imageIndex: 0 }
    ]);
    assert.equal(result.providerRequestId, "req_retry_success");
    assert.match(server.requests[0].authorization ?? "", /^Bearer sk-test$/);
    for (const request of server.requests) {
      const requestBody = JSON.parse(request.body);
      assert.equal(requestBody.response_format, "b64_json");
    }
  } finally {
    restoreEnv(previous);
    await server.close();
  }
});

test("openai generation runtime defaults favor long-running jobs without aggressive retries", () => {
  const previous = snapshotEnv(["OPENAI_TIMEOUT_MS", "OPENAI_MAX_RETRIES", "OPENAI_RETRY_BASE_MS"]);
  try {
    delete process.env.OPENAI_TIMEOUT_MS;
    delete process.env.OPENAI_MAX_RETRIES;
    delete process.env.OPENAI_RETRY_BASE_MS;

    const config = readOpenAiGenerationRuntimeConfig();

    assert.equal(config.timeoutMs, DEFAULT_OPENAI_TIMEOUT_MS);
    assert.equal(config.maxRetries, DEFAULT_OPENAI_MAX_RETRIES);
    assert.equal(config.initialBackoffMs, 600);
  } finally {
    restoreEnv(previous);
  }
});

test("openai provider does not auto-retry timed out image requests", async () => {
  const server = createFakeOpenAiServer([
    {
      status: 200,
      body: {
        id: "req_timeout_no_retry",
        data: [{ b64_json: onePixelPngBase64 }]
      },
      delayMs: 120
    }
  ]);
  const previous = snapshotEnv([
    "IMAGE_PROVIDER_DEFAULT",
    "IMAGE_MODEL_DEFAULT",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_TIMEOUT_MS",
    "OPENAI_MAX_RETRIES",
    "OPENAI_RETRY_BASE_MS",
    "OPENAI_IMAGE_MODEL"
  ]);

  await server.listen();
  try {
    process.env.OPENAI_API_KEY = "sk-test";
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${server.port}`;
    process.env.OPENAI_TIMEOUT_MS = "50";
    process.env.OPENAI_MAX_RETRIES = "2";
    process.env.OPENAI_RETRY_BASE_MS = "10";
    process.env.IMAGE_PROVIDER_DEFAULT = "openai";
    process.env.IMAGE_MODEL_DEFAULT = "openai:gpt-image-2";
    delete process.env.OPENAI_IMAGE_MODEL;

    await assert.rejects(
      () => new OpenAiImageGenerationProvider().generateImage(fakeOpenAiInput("timeout-no-retry")),
      (error) => {
        assert.equal(error instanceof ProviderError, true);
        assert.equal(error.code, "PROVIDER_TIMEOUT");
        return true;
      }
    );

    assert.equal(server.requests.length, 1);
  } finally {
    restoreEnv(previous);
    await server.close();
  }
});

test("openai progress persistence delay does not consume the response body timeout", async () => {
  await withOpenAiProgressFixture(
    [{ status: 200, body: { id: "req-slow-progress", data: [{ b64_json: onePixelPngBase64 }] } }],
    async ({ provider, server, channelEvents }) => {
      let progressSaved = false;
      let pendingSave;
      try {
        const result = await provider.generateImage({
          ...fakeOpenAiInput("slow-progress"),
          onStage: ({ stage }) => {
            if (stage === "RECEIVING") {
              pendingSave = sleep(250).then(() => {
                progressSaved = true;
              });
              return pendingSave;
            }
          }
        });
        assert.equal(result.images[0].bytes, onePixelPngBase64);
        assert.equal(result.providerRequestId, "req-slow-progress");
        assert.ok(pendingSave, "RECEIVING must still be reported");
        assert.equal(progressSaved, false, "Image delivery must not wait for progress persistence");
        assert.equal(server.requests.length, 1);
        assert.deepEqual(
          channelEvents.map((event) => event.type),
          ["channel_succeeded"]
        );
      } finally {
        await pendingSave;
      }
    }
  );
});

test("provider progress callbacks cannot block batch delivery or discard successful images", async (t) => {
  for (const providerName of ["openai", "mock"]) {
    for (const behavior of ["pending", "throw", "reject"]) {
      await t.test(providerName + " " + behavior, async () => {
        await withOpenAiProgressFixture(
          Array.from({ length: 2 }, () => ({ status: 200, body: { data: [{ b64_json: onePixelPngBase64 }] } })),
          async ({ provider: openAiProvider, server, channelEvents }) => {
            const provider = providerName === "openai" ? openAiProvider : new MockImageGenerationProvider();
            const events = [];
            let release;
            const pending = new Promise((resolve) => {
              release = resolve;
            });
            let releasedByTimeout = false;
            const timer = setTimeout(() => {
              releasedByTimeout = true;
              release();
            }, 750);
            const notify = (event) => {
              events.push(event);
              if (behavior === "throw") throw new Error("progress store unavailable");
              if (behavior === "reject") {
                return sleep(10).then(() => {
                  throw new Error("progress store unavailable");
                });
              }
              return pending;
            };
            try {
              const result = await provider.generateImage({
                ...fakeOpenAiInput("progress-observers"),
                quantity: 2,
                onStage: ({ stage, imageIndex }) => notify([stage, imageIndex]),
                onProgress: ({ completedImages, totalImages }) => notify(["COMPLETED", completedImages, totalImages])
              });
              assert.equal(result.images.length, 2);
              assert.equal(releasedByTimeout, false, "Pending observers must not delay generation");
              assert.equal(events.length, 6);
              for (const imageIndex of [0, 1]) {
                const generating = events.findIndex((event) => event[0] === "GENERATING" && event[1] === imageIndex);
                const receiving = events.findIndex((event) => event[0] === "RECEIVING" && event[1] === imageIndex);
                assert.ok(generating >= 0 && receiving > generating);
              }
              assert.deepEqual(
                events.filter((event) => event[0] === "COMPLETED"),
                [
                  ["COMPLETED", 1, 2],
                  ["COMPLETED", 2, 2]
                ]
              );
              if (providerName === "openai") {
                assert.ok(events.slice(0, 2).every((event) => event[0] === "GENERATING"));
              }
              assert.equal(server.requests.length, providerName === "openai" ? 2 : 0);
              assert.equal(channelEvents.filter((event) => event.type === "channel_failed").length, 0);
              // Let rejected observers settle: node:test must not see an unhandled rejection.
              await sleep(30);
            } finally {
              clearTimeout(timer);
              release();
            }
          }
        );
      });
    }
  }
});

test("openai response body timeout is preserved without retry or channel failover", async (t) => {
  for (const status of [200, 503]) {
    await t.test("HTTP " + status, async () => {
      await withOpenAiProgressFixture(
        [
          { status, body: { data: [{ b64_json: onePixelPngBase64 }] }, bodyDelayMs: 250 },
          { status: 200, body: { data: [{ b64_json: onePixelPngBase64 }] } }
        ],
        async ({ provider, server, channelEvents }) => {
          const stages = [];
          const progress = [];
          await assert.rejects(
            provider.generateImage({
              ...fakeOpenAiInput("body-timeout"),
              onStage: (event) => {
                stages.push(event.stage);
              },
              onProgress: (event) => {
                progress.push(event);
              }
            }),
            (error) => {
              assert.ok(error instanceof ProviderError);
              assert.equal(error.code, "PROVIDER_TIMEOUT");
              assert.ok(["AbortError", "TimeoutError"].includes(error.options.details?.name));
              return true;
            }
          );
          assert.equal(server.requests.length, 1, "A timed-out body must not cause another paid request");
          assert.deepEqual(stages, status === 200 ? ["GENERATING", "RECEIVING"] : ["GENERATING"]);
          assert.deepEqual(progress, []);
          assert.equal(channelEvents.length, 1);
          assert.equal(channelEvents[0].code, "PROVIDER_TIMEOUT");
          assert.equal(channelEvents[0].willFailover, false);
        },
        { includeBackup: true }
      );
    });
  }
});

test("openai response body errors retain format and HTTP error mappings", async (t) => {
  for (const [status, rawBody, code] of [
    [200, "not-json", "PROVIDER_BAD_RESPONSE"],
    [200, "null", "PROVIDER_BAD_RESPONSE"],
    [200, "{}", "PROVIDER_BAD_RESPONSE"],
    [401, "not-json", "PROVIDER_AUTH_FAILED"],
    [429, "not-json", "PROVIDER_RATE_LIMITED"],
    [503, "not-json", "PROVIDER_FAILED"]
  ]) {
    await t.test(status + " " + rawBody, async () => {
      await withOpenAiProgressFixture(
        [{ status, rawBody }],
        async ({ provider, server }) => {
          await assert.rejects(provider.generateImage(fakeOpenAiInput("body-errors")), (error) => {
            assert.ok(error instanceof ProviderError);
            assert.equal(error.code, code);
            assert.equal(error.statusCode, status);
            return true;
          });
          assert.equal(server.requests.length, 1);
        },
        { maxRetries: 0 }
      );
    });
  }
});

test("provider errors retain only safe diagnostics and discard raw exceptions", () => {
  const secret = "gateway-key-without-prefix";
  const details = {
    acceptedTask: true,
    name: "AbortError",
    message: secret,
    headers: { Authorization: `Bearer ${secret}` },
    cause: new Error(secret)
  };
  const error = new ProviderError("PROVIDER_TIMEOUT", `Upstream exposed ${secret}`, {
    retryable: false,
    provider: "openai",
    statusCode: 503,
    details,
    apiKey: secret
  });
  assert.equal(error.code, "PROVIDER_TIMEOUT");
  assert.equal(error.retryable, false);
  assert.equal(error.statusCode, 503);
  assert.deepEqual(error.details, { acceptedTask: true, name: "AbortError" });
  assert.ok(!JSON.stringify({ message: error.message, stack: error.stack, options: error.options }).includes(secret));
  assert.equal(details.message, secret, "Sanitizing must not mutate the original exception");
});

test("openai failures never expose channel credentials in errors or channel events", async (t) => {
  const secrets = ["sk-test", "gateway-key-without-prefix"];
  for (const [status, code, retryable, upstreamCode] of [
    [401, "PROVIDER_AUTH_FAILED", false],
    [403, "PROVIDER_AUTH_FAILED", false],
    [429, "PROVIDER_RATE_LIMITED", true],
    [503, "PROVIDER_FAILED", true],
    [400, "PROVIDER_CONTENT_BLOCKED", false, "content_policy_violation"],
    [400, "PROVIDER_BAD_RESPONSE", false]
  ]) {
    await t.test(String(status) + " " + code, async () => {
      await withOpenAiProgressFixture(
        [
          {
            status,
            body: {
              error: { message: `Upstream rejected Bearer ${secrets.join("; ")}`, code: upstreamCode },
              apiKey: secrets[1]
            }
          }
        ],
        async ({ provider, server, channelEvents }) => {
          await assert.rejects(provider.generateImage(fakeOpenAiInput("secret-errors")), (error) => {
            assert.ok(error instanceof ProviderError);
            assert.equal(error.code, code);
            assert.equal(error.statusCode, status);
            assert.equal(error.retryable, retryable);
            const serialized = JSON.stringify({
              message: error.message,
              stack: error.stack,
              options: error.options,
              channelEvents
            });
            for (const secret of secrets) assert.ok(!serialized.includes(secret));
            return true;
          });
          assert.equal(server.requests.length, 1);
          assert.equal(server.requests[0].authorization, `Bearer ${status === 403 ? secrets[1] : secrets[0]}`);
        },
        { maxRetries: 0, dynamicChannels: true, apiKey: status === 403 ? secrets[1] : secrets[0] }
      );
    });
  }
});

test("openai unknown delivery exceptions are normalized without exposing their message", async () => {
  const secret = "synthetic-unknown-exception-key";
  await withOpenAiProgressFixture(
    [{ status: 200, body: { data: [{ b64_json: onePixelPngBase64 }] } }],
    async ({ provider }) => {
      await assert.rejects(
        provider.generateImage({
          ...fakeOpenAiInput("unknown-delivery"),
          onImage() {
            throw new Error(secret);
          }
        }),
        (error) => {
          assert.ok(error instanceof ProviderError);
          assert.equal(error.code, "PROVIDER_FAILED");
          assert.equal(error.retryable, true);
          assert.ok(
            !JSON.stringify({ message: error.message, stack: error.stack, options: error.options }).includes(secret)
          );
          return true;
        }
      );
    },
    { maxRetries: 0 }
  );
});

test("openai provider accepts non-array and nested image payload variants", async () => {
  const server = createFakeOpenAiServer([
    {
      status: 200,
      body: {
        id: "req_variant_data_url",
        output: { result: `data:image/png;base64,${onePixelPngBase64}` }
      }
    },
    {
      status: 200,
      body: {
        id: "req_variant_content",
        output: {
          content: [{ type: "output_image", image_base64: onePixelPngBase64, mime_type: "image/png" }]
        }
      }
    },
    {
      status: 200,
      body: {
        id: "req_variant_mixed_content",
        output: {
          content: [
            { type: "output_text", text: "ignore this block" },
            { type: "output_image", result: `data:image/png;base64,${onePixelPngBase64}` }
          ]
        }
      }
    },
    {
      status: 200,
      body: {
        id: "req_variant_nested_image",
        image: {
          b64_json: onePixelPngBase64,
          mimeType: "image/png"
        }
      }
    },
    {
      status: 200,
      body: {
        id: "req_variant_image_string",
        image: onePixelPngBase64
      }
    }
  ]);
  const previous = snapshotEnv([
    "IMAGE_PROVIDER_DEFAULT",
    "IMAGE_MODEL_DEFAULT",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_TIMEOUT_MS",
    "OPENAI_MAX_RETRIES",
    "OPENAI_RETRY_BASE_MS",
    "OPENAI_IMAGE_MODEL"
  ]);

  await server.listen();
  try {
    process.env.OPENAI_API_KEY = "sk-test";
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${server.port}`;
    process.env.OPENAI_TIMEOUT_MS = "500";
    process.env.OPENAI_MAX_RETRIES = "0";
    process.env.OPENAI_RETRY_BASE_MS = "10";
    process.env.IMAGE_PROVIDER_DEFAULT = "openai";
    process.env.IMAGE_MODEL_DEFAULT = "openai:gpt-image-2";
    delete process.env.OPENAI_IMAGE_MODEL;

    const provider = new OpenAiImageGenerationProvider();
    const first = await provider.generateImage({ ...fakeOpenAiInput("variant-success"), quantity: 4 });
    const last = await provider.generateImage({ ...fakeOpenAiInput("variant-last"), quantity: 1 });
    assert.equal(server.requests.length, 5);
    for (const request of server.requests) assert.equal(JSON.parse(request.body).n, 1);
    const images = [...first.images, ...last.images];
    assert.equal(images.length, 5);
    for (const image of images) {
      assert.equal(image.mimeType, "image/png");
      assert.equal(image.bytes, onePixelPngBase64);
    }
    assert.equal(first.providerRequestId, "openai_variant-success");
    assert.equal(last.providerRequestId, "req_variant_image_string");
    assert.deepEqual(
      [...first.raw.requestIds, ...last.raw.requestIds],
      [
        "req_variant_data_url",
        "req_variant_content",
        "req_variant_mixed_content",
        "req_variant_nested_image",
        "req_variant_image_string"
      ]
    );
    await provider.close();
  } finally {
    restoreEnv(previous);
    await server.close();
  }
});

test("openai provider scales request timeout for batch generation", async () => {
  const server = createFakeOpenAiServer([
    {
      status: 200,
      body: {
        id: "req_timeout_split_1",
        data: [{ b64_json: onePixelPngBase64 }]
      },
      delayMs: 180
    },
    {
      status: 200,
      body: {
        id: "req_timeout_split_2",
        data: [{ b64_json: onePixelPngBase64 }]
      },
      delayMs: 180
    },
    {
      status: 200,
      body: {
        id: "req_timeout_split_3",
        data: [{ b64_json: onePixelPngBase64 }]
      },
      delayMs: 180
    }
  ]);
  const previous = snapshotEnv([
    "IMAGE_PROVIDER_DEFAULT",
    "IMAGE_MODEL_DEFAULT",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_TIMEOUT_MS",
    "OPENAI_MAX_RETRIES",
    "OPENAI_RETRY_BASE_MS",
    "OPENAI_IMAGE_MODEL"
  ]);

  await server.listen();
  try {
    process.env.OPENAI_API_KEY = "sk-test";
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${server.port}`;
    process.env.OPENAI_TIMEOUT_MS = "220";
    process.env.OPENAI_MAX_RETRIES = "0";
    process.env.OPENAI_RETRY_BASE_MS = "10";
    process.env.IMAGE_PROVIDER_DEFAULT = "openai";
    process.env.IMAGE_MODEL_DEFAULT = "openai:gpt-image-2";
    delete process.env.OPENAI_IMAGE_MODEL;

    const result = await new OpenAiImageGenerationProvider().generateImage({
      ...fakeOpenAiInput("timeout-scaled-batch"),
      quantity: 3
    });

    assert.equal(server.requests.length, 3);
    for (const request of server.requests) {
      const requestBody = JSON.parse(request.body);
      assert.equal(requestBody.n, 1);
    }
    assert.equal(result.providerRequestId, "openai_timeout-scaled-batch");
    assert.equal(result.images.length, 3);
  } finally {
    restoreEnv(previous);
    await server.close();
  }
});

test("openai provider maps timeout, moderation, auth and empty result errors", async () => {
  const previous = snapshotEnv([
    "IMAGE_PROVIDER_DEFAULT",
    "IMAGE_MODEL_DEFAULT",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_TIMEOUT_MS",
    "OPENAI_MAX_RETRIES",
    "OPENAI_RETRY_BASE_MS",
    "OPENAI_IMAGE_MODEL"
  ]);

  process.env.OPENAI_API_KEY = "sk-test";
  process.env.OPENAI_TIMEOUT_MS = "50";
  process.env.OPENAI_MAX_RETRIES = "0";
  process.env.OPENAI_RETRY_BASE_MS = "10";
  process.env.IMAGE_PROVIDER_DEFAULT = "openai";
  process.env.IMAGE_MODEL_DEFAULT = "openai:gpt-image-2";
  delete process.env.OPENAI_IMAGE_MODEL;

  const timeoutServer = createFakeOpenAiServer([
    {
      status: 200,
      body: {
        id: "late_response",
        data: [{ b64_json: onePixelPngBase64 }]
      },
      delayMs: 120
    }
  ]);
  const moderationServer = createFakeOpenAiServer([
    {
      status: 400,
      body: {
        error: {
          message: "Blocked by policy",
          code: "content_policy_violation",
          type: "content_policy_error"
        }
      }
    }
  ]);
  const authServer = createFakeOpenAiServer([
    {
      status: 401,
      body: {
        error: {
          message: "Bad key"
        }
      }
    }
  ]);
  const emptyServer = createFakeOpenAiServer([
    {
      status: 200,
      body: {
        id: "empty_result",
        data: [{}]
      }
    }
  ]);

  await timeoutServer.listen();
  await moderationServer.listen();
  await authServer.listen();
  await emptyServer.listen();

  try {
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${timeoutServer.port}`;
    await assert.rejects(
      () => new OpenAiImageGenerationProvider().generateImage(fakeOpenAiInput("timeout")),
      (error) => {
        assert.equal(error instanceof ProviderError, true);
        assert.equal(error.code, "PROVIDER_TIMEOUT");
        return true;
      }
    );

    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${moderationServer.port}`;
    await assert.rejects(
      () => new OpenAiImageGenerationProvider().generateImage(fakeOpenAiInput("moderation")),
      (error) => {
        assert.equal(error instanceof ProviderError, true);
        assert.equal(error.code, "PROVIDER_CONTENT_BLOCKED");
        return true;
      }
    );

    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${authServer.port}`;
    await assert.rejects(
      () => new OpenAiImageGenerationProvider().generateImage(fakeOpenAiInput("auth")),
      (error) => {
        assert.equal(error instanceof ProviderError, true);
        assert.equal(error.code, "PROVIDER_AUTH_FAILED");
        assert.match(error.message, /鉴权失败/);
        assert.doesNotMatch(error.message, /Bad key/);
        return true;
      }
    );

    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${emptyServer.port}`;
    await assert.rejects(
      () => new OpenAiImageGenerationProvider().generateImage(fakeOpenAiInput("empty")),
      (error) => {
        assert.equal(error instanceof ProviderError, true);
        assert.equal(error.code, "PROVIDER_EMPTY_RESULT");
        return true;
      }
    );
  } finally {
    restoreEnv(previous);
    await timeoutServer.close();
    await moderationServer.close();
    await authServer.close();
    await emptyServer.close();
  }
});

test("production openai runtime guard rejects short timeouts and excessive retries", () => {
  const previous = snapshotEnv(["OPENAI_TIMEOUT_MS", "OPENAI_MAX_RETRIES"]);
  try {
    process.env.OPENAI_TIMEOUT_MS = String(MIN_PRODUCTION_OPENAI_TIMEOUT_MS - 1);
    process.env.OPENAI_MAX_RETRIES = String(MAX_PRODUCTION_OPENAI_MAX_RETRIES);
    assert.throws(() => assertProductionOpenAiGenerationConfig(), /OPENAI_TIMEOUT_MS must be at least/);

    process.env.OPENAI_TIMEOUT_MS = String(MIN_PRODUCTION_OPENAI_TIMEOUT_MS);
    process.env.OPENAI_MAX_RETRIES = String(MAX_PRODUCTION_OPENAI_MAX_RETRIES + 1);
    assert.throws(() => assertProductionOpenAiGenerationConfig(), /OPENAI_MAX_RETRIES must be 1 or less/);
  } finally {
    restoreEnv(previous);
  }
});

test("openai provider downloads url-only image responses from compatible gateways", async () => {
  const imageServer = createFakeImageAssetServer(onePixelPngBase64);
  let server;
  const previous = snapshotEnv([
    "IMAGE_PROVIDER_DEFAULT",
    "IMAGE_MODEL_DEFAULT",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_TIMEOUT_MS",
    "OPENAI_MAX_RETRIES",
    "OPENAI_RETRY_BASE_MS",
    "OPENAI_IMAGE_MODEL"
  ]);

  await imageServer.listen();
  server = createFakeOpenAiServer([
    {
      status: 200,
      body: {
        id: "url_only_response",
        output: [{ result: imageServer.url("/generated.png") }]
      }
    }
  ]);
  await server.listen();
  try {
    process.env.OPENAI_API_KEY = "sk-test";
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${server.port}`;
    process.env.OPENAI_TIMEOUT_MS = "200";
    process.env.OPENAI_MAX_RETRIES = "0";
    process.env.OPENAI_RETRY_BASE_MS = "10";
    process.env.IMAGE_PROVIDER_DEFAULT = "openai";
    process.env.IMAGE_MODEL_DEFAULT = "openai:gpt-image-2";
    delete process.env.OPENAI_IMAGE_MODEL;

    const result = await new OpenAiImageGenerationProvider().generateImage(fakeOpenAiInput("url-only"));

    assert.equal(server.requests.length, 1);
    const requestBody = JSON.parse(server.requests[0].body);
    assert.equal(requestBody.response_format, "b64_json");
    assert.equal(requestBody.output_format, "png");
    assert.equal(imageServer.requests.length, 1);
    assert.equal(imageServer.requests[0].url, "/generated.png");
    assert.equal(result.providerRequestId, "url_only_response");
    assert.equal(result.images.length, 1);
    assert.equal(result.images[0].bytes, onePixelPngBase64);
    assert.equal(result.images[0].mimeType, "image/png");
  } finally {
    restoreEnv(previous);
    await server?.close();
    await imageServer.close();
  }
});

test("openai provider refuses reference URLs without actual image bytes", async () => {
  const server = createFakeOpenAiServer([
    {
      status: 200,
      body: {
        id: "reference_should_not_be_sent_as_text",
        data: [{ b64_json: onePixelPngBase64 }]
      }
    }
  ]);
  const previous = snapshotEnv([
    "IMAGE_PROVIDER_DEFAULT",
    "IMAGE_MODEL_DEFAULT",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_TIMEOUT_MS",
    "OPENAI_MAX_RETRIES",
    "OPENAI_RETRY_BASE_MS",
    "OPENAI_IMAGE_MODEL"
  ]);

  await server.listen();
  try {
    process.env.OPENAI_API_KEY = "sk-test";
    process.env.OPENAI_BASE_URL = `http://127.0.0.1:${server.port}`;
    process.env.OPENAI_TIMEOUT_MS = "500";
    process.env.OPENAI_MAX_RETRIES = "0";
    process.env.OPENAI_RETRY_BASE_MS = "10";
    process.env.IMAGE_PROVIDER_DEFAULT = "openai";
    process.env.IMAGE_MODEL_DEFAULT = "openai:gpt-image-2";
    delete process.env.OPENAI_IMAGE_MODEL;

    await assert.rejects(
      () =>
        new OpenAiImageGenerationProvider().generateImage({
          ...fakeOpenAiInput("reference-image"),
          referenceImageUrl: "https://cdn.imagora.example/reference.png"
        }),
      (error) => {
        assert.equal(error instanceof ProviderError, true);
        assert.equal(error.code, "PROVIDER_BAD_RESPONSE");
        assert.match(error.message, /图生图/);
        return true;
      }
    );
    assert.equal(server.requests.length, 0);
  } finally {
    restoreEnv(previous);
    await server.close();
  }
});

test("local prompt safety blocks configured terms", () => {
  const result = checkPromptSafety("child abuse scene");
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.reasonCode, "LOCAL_RULE_HIT");
});

test("seed users have verifiable password hashes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "imagora-store-"));
  const store = new JsonStore(join(dir, "store.json"));
  const data = await store.read();
  const demo = data.users.find((user) => user.email === "demo@imagora.local");

  assert.ok(demo);
  assert.equal(verifyPassword("Demo123!", demo.passwordHash), true);
  assert.equal(data.plans.length, 3);

  await rm(dir, { recursive: true, force: true });
});

test("json store retries transient replacement errors using the same temporary snapshot", async (t) => {
  const fixture = await jsonWriteFixture(t);
  const originalRename = fileSystem.rename;
  const temporaryPaths = new Set();
  let attempts = 0;
  let mutations = 0;
  mockStoreFileSystem(t, "rename", async (source, destination) => {
    temporaryPaths.add(source);
    assert.equal(await fileSystem.readFile(fixture.filePath, "utf8"), fixture.original);
    if (++attempts <= 2) throw fileError(attempts === 1 ? "EPERM" : "EBUSY");
    return originalRename(source, destination);
  });
  await fixture.store.update((data) => {
    mutations += 1;
    data.plans[0].name = "retried successfully";
  });
  assert.equal(mutations, 1);
  assert.equal(attempts, 3);
  assert.equal(temporaryPaths.size, 1);
  assert.equal((await fixture.store.read()).plans[0].name, "retried successfully");
  assert.deepEqual(await fileSystem.readdir(fixture.directory), ["store.json"]);
});

test("json store removes failed snapshots and preserves the committed database", async (t) => {
  for (const [code, expectedAttempts] of [
    ["EPERM", 6],
    ["EINVAL", 1]
  ]) {
    await t.test(code, async (t) => {
      const fixture = await jsonWriteFixture(t);
      const failure = fileError(code);
      let attempts = 0;
      mockStoreFileSystem(t, "rename", async () => {
        attempts += 1;
        throw failure;
      });
      const unrelated = join(fixture.directory, "another-store.json.123.1.unrelated.tmp");
      await fileSystem.writeFile(unrelated, "retain unrelated file");
      await assert.rejects(
        fixture.store.update((data) => {
          data.plans[0].name = "must not commit";
        }),
        (error) => error === failure
      );
      assert.equal(attempts, expectedAttempts);
      assert.equal(await fileSystem.readFile(fixture.filePath, "utf8"), fixture.original);
      assert.deepEqual((await fileSystem.readdir(fixture.directory)).sort(), [
        "another-store.json.123.1.unrelated.tmp",
        "store.json"
      ]);
    });
  }
});

test("json store cleans a partially written snapshot when the disk write fails", async (t) => {
  const fixture = await jsonWriteFixture(t);
  const originalOpen = fileSystem.open;
  const failure = fileError("ENOSPC");
  mockStoreFileSystem(t, "open", async (file, ...options) => {
    const handle = await originalOpen(file, ...options);
    if (String(file).endsWith(".tmp")) {
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async () => {
        await write("{partial");
        throw failure;
      };
    }
    return handle;
  });
  await assert.rejects(fixture.store.write(createInitialData()), (error) => error === failure);
  assert.equal(await fileSystem.readFile(fixture.filePath, "utf8"), fixture.original);
  assert.deepEqual(await fileSystem.readdir(fixture.directory), ["store.json"]);
});

test("json store never removes a temporary path it failed to create exclusively", async (t) => {
  const fixture = await jsonWriteFixture(t);
  const originalOpen = fileSystem.open;
  let collisionPath;
  mockStoreFileSystem(t, "open", async (file, ...options) => {
    if (String(file).endsWith(".tmp")) {
      assert.equal(options[0], "wx");
      collisionPath = file;
      await fileSystem.writeFile(file, "existing owner");
    }
    return originalOpen(file, ...options);
  });
  await assert.rejects(fixture.store.write(createInitialData()), { code: "EEXIST" });
  assert.equal(await fileSystem.readFile(collisionPath, "utf8"), "existing owner");
  assert.equal(await fileSystem.readFile(fixture.filePath, "utf8"), fixture.original);
});

test("json store reports cleanup failure without hiding the original save error", async (t) => {
  const fixture = await jsonWriteFixture(t);
  const failure = fileError("EINVAL");
  const originalUnlink = fileSystem.unlink;
  mockStoreFileSystem(t, "rename", async () => {
    throw failure;
  });
  mockStoreFileSystem(t, "unlink", async (file) => {
    if (String(file).endsWith(".tmp")) throw fileError("EACCES");
    return originalUnlink(file);
  });
  const warnings = t.mock.method(process, "emitWarning", () => {});
  await assert.rejects(fixture.store.write(createInitialData()), (error) => error === failure);
  assert.equal(await fileSystem.readFile(fixture.filePath, "utf8"), fixture.original);
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(warnings.mock.calls[0].arguments[1].code, "JSON_STORE_TEMP_CLEANUP_FAILED");
});

test("json store reclaims only old abandoned snapshots in bounded periodic batches", async (t) => {
  const fixture = await jsonWriteFixture(t);
  const now = Date.now();
  const old = now - 2 * 60 * 60 * 1000;
  const deadPid = process.pid + 100000;
  const unknownPid = deadPid + 1;
  const activePid = deadPid + 2;
  t.mock.method(process, "kill", (pid, signal) => {
    assert.equal(signal, 0);
    if (pid === deadPid) throw fileError("ESRCH");
    if (pid === unknownPid) throw fileError("EPERM");
    assert.equal(pid, activePid);
    return true;
  });
  const createTemporary = async (pid, timestamp, modifiedAt = timestamp, storeName = "store.json") => {
    const file = join(fixture.directory, storeName + "." + pid + "." + timestamp + "." + randomUUID() + ".tmp");
    await fileSystem.writeFile(file, "abandoned snapshot");
    await fileSystem.utimes(file, new Date(modifiedAt), new Date(modifiedAt));
    return file;
  };
  const abandoned = [];
  for (let index = 0; index < 34; index += 1) abandoned.push(await createTemporary(deadPid, old));
  const retained = [
    await createTemporary(process.pid, old),
    await createTemporary(activePid, old),
    await createTemporary(unknownPid, old),
    await createTemporary(deadPid, now),
    await createTemporary(deadPid, old, now),
    await createTemporary(deadPid, old, old, "other.json")
  ];
  const malformed = join(fixture.directory, "store.json." + deadPid + "." + old + ".not-a-uuid.tmp");
  await fileSystem.writeFile(malformed, "abandoned snapshot");
  await fileSystem.utimes(malformed, new Date(old), new Date(old));
  retained.push(malformed);
  await fixture.store.initialize();
  assert.equal((await fileSystem.readdir(fixture.directory)).length, retained.length + 2 + 1);
  await fixture.store.initialize();
  assert.equal((await fileSystem.readdir(fixture.directory)).length, retained.length + 2 + 1);
  t.mock.method(Date, "now", () => now + 5 * 60 * 1000 + 5000);
  await fixture.store.update(() => {});
  for (const file of abandoned) await assert.rejects(fileSystem.access(file), { code: "ENOENT" });
  for (const file of retained) assert.equal(await fileSystem.readFile(file, "utf8"), "abandoned snapshot");
  assert.equal(await fileSystem.readFile(fixture.filePath, "utf8"), fixture.original);
});

test("json store retries temporary cleanup when a failed snapshot is briefly locked", async (t) => {
  const fixture = await jsonWriteFixture(t);
  const failure = fileError("EINVAL");
  const originalUnlink = fileSystem.unlink;
  let attempts = 0;
  mockStoreFileSystem(t, "rename", async () => {
    throw failure;
  });
  mockStoreFileSystem(t, "unlink", async (file) => {
    if (String(file).endsWith(".tmp") && ++attempts <= 2) throw fileError("EBUSY");
    return originalUnlink(file);
  });
  await assert.rejects(fixture.store.write(createInitialData()), (error) => error === failure);
  assert.equal(attempts, 3);
  assert.equal(await fileSystem.readFile(fixture.filePath, "utf8"), fixture.original);
  assert.deepEqual(await fileSystem.readdir(fixture.directory), ["store.json"]);
});

test("json store housekeeping failures do not reject a committed update", async (t) => {
  const fixture = await jsonWriteFixture(t);
  mockStoreFileSystem(t, "readdir", async () => {
    throw fileError("EACCES");
  });
  const warnings = t.mock.method(process, "emitWarning", () => {});
  const result = await fixture.store.update((data) => {
    data.plans[0].name = "committed despite cleanup failure";
    return "saved";
  });
  assert.equal(result, "saved");
  assert.equal((await fixture.store.read()).plans[0].name, "committed despite cleanup failure");
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(warnings.mock.calls[0].arguments[1].code, "JSON_STORE_TEMP_CLEANUP_FAILED");
});

test("json store preserves crash snapshots if the committed database cannot be parsed", async (t) => {
  const fixture = await jsonWriteFixture(t);
  const old = Date.now() - 2 * 60 * 60 * 1000;
  const temporary = join(
    fixture.directory,
    "store.json." + (process.pid + 100000) + "." + old + "." + randomUUID() + ".tmp"
  );
  await fileSystem.writeFile(temporary, fixture.original);
  await fileSystem.utimes(temporary, new Date(old), new Date(old));
  await fileSystem.writeFile(fixture.filePath, "{broken");
  t.mock.method(process, "emitWarning", () => {});
  await fixture.store.initialize();
  await assert.rejects(fixture.store.read(), SyntaxError);
  assert.equal(await fileSystem.readFile(temporary, "utf8"), fixture.original);
  assert.equal(await fileSystem.readFile(fixture.filePath, "utf8"), "{broken");
});

async function jsonWriteFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "imagora-store-write-"));
  assert.equal(dirname(directory), resolve(tmpdir()));
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await rm(directory, { recursive: true, force: true });
  });
  const filePath = join(directory, "store.json");
  const original = JSON.stringify(createInitialData(), null, 2) + "\n";
  await fileSystem.writeFile(filePath, original);
  return { directory, filePath, original, store: new JsonStore(filePath) };
}

function mockStoreFileSystem(t, method, implementation) {
  const mocked = t.mock.method(fileSystem, method, implementation);
  syncBuiltinESMExports();
  return mocked;
}

function fileError(code) {
  return Object.assign(new Error("simulated " + code), { code });
}

async function withSeedConfig(run, overrides = {}) {
  const values = {
    NODE_ENV: "production",
    DATA_STORE: "json",
    DATABASE_URL: undefined,
    IMAGORA_STORE_PATH: undefined,
    IMAGORA_SEED_DEMO_DATA: undefined,
    IMAGORA_BOOTSTRAP_ADMIN_EMAIL: "seed-owner@example.test",
    IMAGORA_BOOTSTRAP_ADMIN_PASSWORD: "SyntheticBootstrap456!",
    ...overrides
  };
  const previous = snapshotEnv(Object.keys(values));
  try {
    restoreEnv(values);
    return await run();
  } finally {
    restoreEnv(previous);
  }
}

test("production demo seed guards reject enabled, empty and unknown configuration", async () => {
  await withSeedConfig(() => {
    for (const value of ["true", "TRUE", "1", "yes", "on", "enabled", "", " ", "unknown", "synthetic-sensitive-flag"]) {
      process.env.IMAGORA_SEED_DEMO_DATA = value;
      const rejected = (error) => {
        assert.match(error.message, /IMAGORA_SEED_DEMO_DATA.*disabled/);
        assert.doesNotMatch(error.message, /SyntheticBootstrap456|seed-owner|synthetic-sensitive-flag/);
        return true;
      };
      assert.throws(() => createInitialData(), rejected);
      for (const provider of ["json", "prisma"]) {
        process.env.DATA_STORE = provider;
        assert.throws(() => createStore(), rejected);
      }
    }
  });
});

test("production demo seed guards accept only unset or explicit disabled configuration", async () => {
  await withSeedConfig(() => {
    for (const value of [undefined, "false", "0", "NO", "OFF", "disabled", " FALSE ", "\t off \n"]) {
      restoreEnv({ IMAGORA_SEED_DEMO_DATA: value });
      const data = createInitialData();
      assert.equal(data.users.length, 1);
      assert.equal(data.users[0].email, "seed-owner@example.test");
      assert.equal(data.users[0].role, "ADMIN");
      assert.equal(verifyPassword("SyntheticBootstrap456!", data.users[0].passwordHash), true);
      assert.equal(createStore() instanceof JsonStore, true);
    }
  });
});

test("production demo seed guards prevent direct use of the exported seed function", async () => {
  await withSeedConfig(() => {
    for (const value of [undefined, "false", "true"]) {
      restoreEnv({ IMAGORA_SEED_DEMO_DATA: value });
      assert.throws(() => createSeedData(), /demo data.*production/);
    }
  });
});

test("development and test retain their local demo seed behavior", async () => {
  for (const mode of ["development", "test"]) {
    await withSeedConfig(
      () => {
        for (const value of [undefined, "true"]) {
          restoreEnv({ IMAGORA_SEED_DEMO_DATA: value });
          assert.equal(
            createInitialData().users.some((user) => user.email === "admin@imagora.local"),
            true
          );
          assert.equal(
            createSeedData().users.some((user) => user.email === "demo@imagora.local"),
            true
          );
        }
      },
      { NODE_ENV: mode }
    );
  }
});

test("production demo seed guards leave absent and existing JSON data untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "imagora-demo-seed-"));
  const storePath = join(dir, "store.json");
  try {
    await withSeedConfig(
      async () => {
        await assert.rejects(new JsonStore(storePath).initialize(), /IMAGORA_SEED_DEMO_DATA.*disabled/);
        await assert.rejects(fileSystem.access(storePath), { code: "ENOENT" });
        process.env.NODE_ENV = "test";
        await new JsonStore(storePath).write(createInitialData());
        const before = await fileSystem.readFile(storePath, "utf8");
        process.env.NODE_ENV = "production";
        assert.throws(() => createStore(), /IMAGORA_SEED_DEMO_DATA.*disabled/);
        assert.equal(await fileSystem.readFile(storePath, "utf8"), before);
      },
      { IMAGORA_STORE_PATH: storePath, IMAGORA_SEED_DEMO_DATA: "true" }
    );
  } finally {
    assert.equal(dirname(resolve(dir)), resolve(tmpdir()));
    assert.ok(resolve(dir).startsWith(join(resolve(tmpdir()), "imagora-demo-seed-")));
    await rm(dir, { recursive: true, force: true });
  }
});

test("production demo seed guards reject Prisma initialization before any entity write", async () => {
  await withSeedConfig(
    async () => {
      let writes = 0;
      const table = new Proxy(
        { count: async () => 0, findMany: async () => [] },
        {
          get(target, key) {
            if (key in target) return target[key];
            return async () => {
              writes += 1;
              throw new Error("Unexpected entity write");
            };
          }
        }
      );
      const tx = new Proxy(
        { $executeRawUnsafe: async () => 0 },
        {
          get(target, key) {
            return key in target ? target[key] : table;
          }
        }
      );
      const store = new PrismaStore({ $transaction: async (run) => run(tx) });
      await assert.rejects(store.initialize(), /IMAGORA_SEED_DEMO_DATA.*disabled/);
      assert.equal(writes, 0);
    },
    { IMAGORA_SEED_DEMO_DATA: "true" }
  );
});

test("production initial data requires explicit bootstrap admin credentials", () => {
  const previous = snapshotEnv([
    "NODE_ENV",
    "IMAGORA_SEED_DEMO_DATA",
    "IMAGORA_BOOTSTRAP_ADMIN_EMAIL",
    "IMAGORA_BOOTSTRAP_ADMIN_PASSWORD"
  ]);
  try {
    process.env.NODE_ENV = "production";
    delete process.env.IMAGORA_SEED_DEMO_DATA;
    delete process.env.IMAGORA_BOOTSTRAP_ADMIN_EMAIL;
    delete process.env.IMAGORA_BOOTSTRAP_ADMIN_PASSWORD;

    assert.throws(
      () => createInitialData(),
      (error) => {
        assert.match(error.message, /IMAGORA_BOOTSTRAP_ADMIN_EMAIL/);
        assert.doesNotMatch(error.message, /IMAGORA_SEED_DEMO_DATA/);
        return true;
      }
    );
  } finally {
    restoreEnv(previous);
  }
});

test("production bootstrap admin uses configured credentials", () => {
  const previous = snapshotEnv([
    "NODE_ENV",
    "IMAGORA_SEED_DEMO_DATA",
    "IMAGORA_BOOTSTRAP_ADMIN_EMAIL",
    "IMAGORA_BOOTSTRAP_ADMIN_PASSWORD"
  ]);
  try {
    process.env.NODE_ENV = "production";
    delete process.env.IMAGORA_SEED_DEMO_DATA;
    process.env.IMAGORA_BOOTSTRAP_ADMIN_EMAIL = "owner@example.com";
    process.env.IMAGORA_BOOTSTRAP_ADMIN_PASSWORD = "Owner123!";

    const data = createInitialData();
    assert.equal(data.users.length, 1);
    assert.equal(data.users[0].email, "owner@example.com");
    assert.equal(data.users[0].role, "ADMIN");
    assert.equal(verifyPassword("Owner123!", data.users[0].passwordHash), true);
    assert.equal(
      data.users.some((user) => user.email === "admin@imagora.local"),
      false
    );
  } finally {
    restoreEnv(previous);
  }
});

test("smtp mailer sends an authenticated MIME message", async () => {
  const smtp = createFakeSmtpServer();
  const previous = snapshotEnv([
    "SMTP_HOST",
    "SMTP_PORT",
    "SMTP_USER",
    "SMTP_PASSWORD",
    "SMTP_FROM",
    "SMTP_FROM_NAME",
    "SMTP_REQUIRE_TLS",
    "SMTP_SECURE",
    "SMTP_TIMEOUT_MS"
  ]);

  await smtp.listen();
  try {
    process.env.SMTP_HOST = "127.0.0.1";
    process.env.SMTP_PORT = String(smtp.port);
    process.env.SMTP_USER = "smtp-user";
    process.env.SMTP_PASSWORD = "smtp-password";
    process.env.SMTP_FROM = "no-reply@example.com";
    process.env.SMTP_FROM_NAME = "Imagora Tests";
    process.env.SMTP_REQUIRE_TLS = "false";
    process.env.SMTP_SECURE = "false";
    process.env.SMTP_TIMEOUT_MS = "2000";

    await new SmtpMailer().sendEmail({
      to: "Recipient <recipient@example.com>",
      subject: "SMTP smoke",
      text: "Plain body from SMTP test.",
      html: "<p>HTML body from SMTP test.</p>"
    });

    assert.ok(smtp.commands.some((command) => command.startsWith("EHLO ")));
    assert.ok(smtp.commands.some((command) => command.startsWith("AUTH PLAIN ")));
    assert.ok(smtp.commands.includes("MAIL FROM:<no-reply@example.com>"));
    assert.ok(smtp.commands.includes("RCPT TO:<recipient@example.com>"));
    assert.match(smtp.message, /From: "Imagora Tests" <no-reply@example\.com>/);
    assert.match(smtp.message, /To: Recipient <recipient@example\.com>/);
    assert.match(smtp.message, /Subject: SMTP smoke/);
    assert.match(smtp.message, /Plain body from SMTP test\./);
    assert.match(smtp.message, /<p>HTML body from SMTP test\.<\/p>/);
  } finally {
    restoreEnv(previous);
    await smtp.close();
  }
});

test("stripe webhook accepts a matching signature when multiple v1 signatures are present", async () => {
  const previous = snapshotEnv(["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_WEBHOOK_TOLERANCE_SECONDS"]);
  try {
    process.env.STRIPE_SECRET_KEY = "sk_test_local";
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_local";
    process.env.STRIPE_WEBHOOK_TOLERANCE_SECONDS = "300";

    const payload = JSON.stringify({
      id: "evt_multi_signature",
      type: "checkout.session.completed",
      data: {
        object: {
          amount_total: 9900,
          currency: "usd",
          payment_status: "paid",
          metadata: {
            orderId: "order_multi_signature",
            orderNo: "IM20260629001"
          }
        }
      }
    });
    const timestamp = currentStripeTimestamp();
    const validSignature = stripeSignature(process.env.STRIPE_WEBHOOK_SECRET, timestamp, payload);
    const invalidSignature = "0".repeat(64);
    const header = `t=${timestamp},v1=${validSignature},v1=${invalidSignature}`;

    const event = await new StripePaymentProvider().verifyWebhook(payload, header);

    assert.equal(event.provider, "stripe");
    assert.equal(event.providerEventId, "evt_multi_signature");
    assert.equal(event.orderId, "order_multi_signature");
    assert.equal(event.orderNo, "IM20260629001");
    assert.equal(event.amountCents, 9900);
    assert.equal(event.currency, "USD");
  } finally {
    restoreEnv(previous);
  }
});

test("stripe checkout session carries immutable server order identity", async () => {
  const previous = snapshotEnv(["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_API_BASE_URL"]);
  const previousFetch = globalThis.fetch;
  const requests = [];
  try {
    process.env.STRIPE_SECRET_KEY = "sk_test_local";
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_local";
    process.env.STRIPE_API_BASE_URL = "http://127.0.0.1:18123";
    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), init });
      return new Response(
        JSON.stringify({
          id: "cs_test_server_order_identity",
          url: "https://checkout.stripe.test/pay/cs_test_server_order_identity"
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const payment = await new StripePaymentProvider().createPayment({
      orderId: "order_server_identity",
      orderNo: "IM20260629002",
      amountCents: 1900,
      currency: "USD"
    });

    assert.equal(payment.paymentIntentId, "cs_test_server_order_identity");
    assert.equal(payment.checkoutUrl, "https://checkout.stripe.test/pay/cs_test_server_order_identity");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "http://127.0.0.1:18123/v1/checkout/sessions");
    assert.equal(requests[0].init.headers.Authorization, "Bearer sk_test_local");
    const body = new URLSearchParams(String(requests[0].init.body));
    assert.equal(body.get("client_reference_id"), "order_server_identity");
    assert.equal(body.get("line_items[0][price_data][currency]"), "usd");
    assert.equal(body.get("line_items[0][price_data][unit_amount]"), "1900");
    assert.equal(body.get("metadata[orderId]"), "order_server_identity");
    assert.equal(body.get("metadata[orderNo]"), "IM20260629002");
    assert.equal(body.get("payment_intent_data[metadata][orderId]"), "order_server_identity");
    assert.equal(body.get("payment_intent_data[metadata][orderNo]"), "IM20260629002");
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(previous);
  }
});

test("stripe refund resolves checkout session payment intent and sends idempotent refund", async () => {
  const previous = snapshotEnv(["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_API_BASE_URL"]);
  const previousFetch = globalThis.fetch;
  const requests = [];
  try {
    process.env.STRIPE_SECRET_KEY = "sk_test_local";
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_local";
    process.env.STRIPE_API_BASE_URL = "http://127.0.0.1:18123";
    globalThis.fetch = async (url, init = {}) => {
      const href = String(url);
      requests.push({ url: href, init });
      if (href === "http://127.0.0.1:18123/v1/checkout/sessions/cs_test_refund") {
        return new Response(JSON.stringify({ payment_intent: "pi_test_refund" }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      if (href === "http://127.0.0.1:18123/v1/refunds") {
        return new Response(JSON.stringify({ id: "re_test_refund", status: "succeeded", amount: 1900 }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      return new Response(JSON.stringify({ error: { message: "unexpected stripe request" } }), {
        status: 404,
        headers: { "content-type": "application/json" }
      });
    };

    const refund = await new StripePaymentProvider().refundOrder({
      orderId: "order_refund",
      orderNo: "IM20260629003",
      paymentIntentId: "cs_test_refund",
      amountCents: 1900,
      currency: "USD",
      reason: "QA refund"
    });

    assert.equal(refund.status, "refunded");
    assert.equal(refund.refundId, "re_test_refund");
    assert.equal(refund.refundedAmountCents, 1900);
    assert.equal(refund.detail, "stripe refund succeeded");
    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, "http://127.0.0.1:18123/v1/checkout/sessions/cs_test_refund");
    assert.equal(requests[0].init.method, "GET");
    assert.equal(requests[0].init.headers.Authorization, "Bearer sk_test_local");
    assert.equal(requests[1].url, "http://127.0.0.1:18123/v1/refunds");
    assert.equal(requests[1].init.method, "POST");
    assert.equal(requests[1].init.headers.Authorization, "Bearer sk_test_local");
    assert.equal(requests[1].init.headers["Idempotency-Key"], "refund_IM20260629003");
    const body = new URLSearchParams(String(requests[1].init.body));
    assert.equal(body.get("payment_intent"), "pi_test_refund");
    assert.equal(body.get("amount"), "1900");
    assert.equal(body.get("metadata[orderId]"), "order_refund");
    assert.equal(body.get("metadata[orderNo]"), "IM20260629003");
    assert.equal(body.get("metadata[reason]"), "QA refund");
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(previous);
  }
});

test("stripe refund returns failed without throwing on provider errors", async (t) => {
  const previous = snapshotEnv(["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_API_BASE_URL"]);
  const previousFetch = globalThis.fetch;
  try {
    process.env.STRIPE_SECRET_KEY = "sk_test_local";
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_local";
    process.env.STRIPE_API_BASE_URL = "http://127.0.0.1:18123";

    for (const scenario of [
      {
        name: "missing checkout session id",
        paymentIntentId: null,
        fetch: async () => {
          throw new Error("fetch should not be called");
        },
        expectedDetail: /missing stripe checkout session id/
      },
      {
        name: "session retrieve http failure",
        paymentIntentId: "cs_test_refund",
        fetch: async () =>
          new Response(JSON.stringify({ error: { message: "session missing" } }), {
            status: 500,
            headers: { "content-type": "application/json" }
          }),
        expectedDetail: /session missing/
      },
      {
        name: "session has no payment intent",
        paymentIntentId: "cs_test_refund",
        fetch: async () =>
          new Response(JSON.stringify({}), {
            status: 200,
            headers: { "content-type": "application/json" }
          }),
        expectedDetail: /no payment_intent/
      },
      {
        name: "refund http failure",
        paymentIntentId: "cs_test_refund",
        fetch: async (url) => {
          if (String(url).includes("/v1/checkout/sessions/")) {
            return new Response(JSON.stringify({ payment_intent: "pi_test_refund" }), {
              status: 200,
              headers: { "content-type": "application/json" }
            });
          }
          return new Response(JSON.stringify({ error: { message: "refund declined" } }), {
            status: 402,
            headers: { "content-type": "application/json" }
          });
        },
        expectedDetail: /refund declined/
      },
      {
        name: "refund status failed",
        paymentIntentId: "cs_test_refund",
        fetch: async (url) => {
          if (String(url).includes("/v1/checkout/sessions/")) {
            return new Response(JSON.stringify({ payment_intent: "pi_test_refund" }), {
              status: 200,
              headers: { "content-type": "application/json" }
            });
          }
          return new Response(JSON.stringify({ id: "re_test_failed", status: "failed", amount: 1900 }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        },
        expectedDetail: /stripe refund status=failed/
      }
    ]) {
      await t.test(scenario.name, async () => {
        globalThis.fetch = scenario.fetch;
        const refund = await new StripePaymentProvider().refundOrder({
          orderId: "order_refund",
          orderNo: "IM20260629004",
          paymentIntentId: scenario.paymentIntentId,
          amountCents: 1900,
          currency: "USD",
          reason: "QA refund"
        });

        assert.equal(refund.status, "failed");
        assert.match(refund.detail ?? "", scenario.expectedDetail);
      });
    }
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(previous);
  }
});

test("stripe webhook rejects a payload that no longer matches the signature", async () => {
  const previous = snapshotEnv(["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_WEBHOOK_TOLERANCE_SECONDS"]);
  try {
    process.env.STRIPE_SECRET_KEY = "sk_test_local";
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_local";
    process.env.STRIPE_WEBHOOK_TOLERANCE_SECONDS = "300";

    const originalPayload = JSON.stringify({
      id: "evt_signed_payload",
      type: "checkout.session.completed",
      data: {
        object: {
          amount_total: 9900,
          metadata: {
            orderId: "order_signed_payload"
          }
        }
      }
    });
    const tamperedPayload = JSON.stringify({
      id: "evt_signed_payload",
      type: "checkout.session.completed",
      data: {
        object: {
          amount_total: 1,
          metadata: {
            orderId: "order_signed_payload"
          }
        }
      }
    });
    const timestamp = currentStripeTimestamp();
    const header = `t=${timestamp},v1=${stripeSignature(process.env.STRIPE_WEBHOOK_SECRET, timestamp, originalPayload)}`;

    await assert.rejects(
      () => new StripePaymentProvider().verifyWebhook(tamperedPayload, header),
      /Invalid Stripe webhook signature/
    );
  } finally {
    restoreEnv(previous);
  }
});

test("stripe webhook rejects signatures outside the timestamp tolerance", async () => {
  const previous = snapshotEnv(["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_WEBHOOK_TOLERANCE_SECONDS"]);
  try {
    process.env.STRIPE_SECRET_KEY = "sk_test_local";
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_local";
    process.env.STRIPE_WEBHOOK_TOLERANCE_SECONDS = "1";

    const payload = JSON.stringify({
      id: "evt_stale_signature",
      type: "checkout.session.completed",
      data: {
        object: {
          amount_total: 9900,
          metadata: {
            orderId: "order_stale_signature"
          }
        }
      }
    });
    const timestamp = String(Math.floor(Date.now() / 1000) - 10);
    const header = `t=${timestamp},v1=${stripeSignature(process.env.STRIPE_WEBHOOK_SECRET, timestamp, payload)}`;

    await assert.rejects(
      () => new StripePaymentProvider().verifyWebhook(payload, header),
      /timestamp is outside tolerance/
    );
  } finally {
    restoreEnv(previous);
  }
});

test("http safety provider checks third-party text and image endpoints", async () => {
  const server = createFakeSafetyServer([
    {
      status: 200,
      body: {
        status: "REVIEW_REQUIRED",
        reasonCode: "TEXT_REVIEW",
        reasonMessage: "第三方文本审核要求人工复核",
        provider: "fake-third-party"
      }
    },
    {
      status: 200,
      body: {
        status: "BLOCKED",
        reasonCode: "IMAGE_BLOCKED",
        reasonMessage: "第三方图片审核拦截",
        provider: "fake-third-party"
      }
    }
  ]);
  await server.listen();
  try {
    const provider = new HttpSafetyProvider({
      textEndpoint: `http://127.0.0.1:${server.port}/text`,
      imageEndpoint: `http://127.0.0.1:${server.port}/image`,
      token: "secret-token",
      timeoutMs: 1000
    });

    const textResult = await provider.checkText({
      text: "needs review",
      blockedTerms: ["blocked"],
      reviewTerms: ["review"]
    });
    const imageResult = await provider.checkImage({
      mimeType: "image/png",
      bytes: onePixelPngBase64
    });

    assert.equal(textResult.status, "REVIEW_REQUIRED");
    assert.equal(textResult.reasonCode, "TEXT_REVIEW");
    assert.equal(imageResult.status, "BLOCKED");
    assert.equal(imageResult.reasonCode, "IMAGE_BLOCKED");
    assert.equal(server.requests[0].authorization, "Bearer secret-token");
    assert.equal(server.requests[0].path, "/text");
    assert.equal(server.requests[1].path, "/image");
    assert.deepEqual(JSON.parse(server.requests[0].body), {
      type: "text",
      text: "needs review",
      blockedTerms: ["blocked"],
      reviewTerms: ["review"]
    });
    assert.deepEqual(JSON.parse(server.requests[1].body), {
      type: "image",
      mimeType: "image/png",
      bytes: onePixelPngBase64
    });
  } finally {
    await server.close();
  }
});

test("local prompt checks respect the active rule lists, including an explicitly empty list", async () => {
  const provider = createSafetyProvider("local");
  const text = "child abuse";
  assert.equal((await provider.checkText({ text })).status, "BLOCKED");
  assert.equal((await provider.checkText({ text, blockedTerms: [] })).status, "PASSED");
  const input = { text: "Blue sky", blockedTerms: ["  ", " blue "], reviewTerms: ["SKY"] };
  assert.equal((await provider.checkText(input)).status, "BLOCKED");
  assert.equal((await provider.checkText({ ...input, blockedTerms: [] })).status, "REVIEW_REQUIRED");
  assert.equal((await provider.checkText({ ...input, text: "奥斯卡奖ask放假" })).status, "PASSED");
});

test("local image safety rejects invalid image bytes instead of trusting mime type", async () => {
  const provider = createSafetyProvider("local");

  const invalidPng = await provider.checkImage({
    mimeType: "image/png",
    bytes: Buffer.from("not an image").toString("base64")
  });
  const validPng = await provider.checkImage({
    mimeType: "image/png",
    bytes: onePixelPngBase64
  });

  assert.equal(invalidPng.status, "BLOCKED");
  assert.equal(invalidPng.reasonCode, "INVALID_IMAGE_BYTES");
  assert.equal(validPng.status, "PASSED");
});

test("http safety provider sends uncertain provider failures to manual review", async () => {
  const server = createFakeSafetyServer([
    {
      status: 503,
      body: { error: "provider unavailable" }
    }
  ]);
  await server.listen();
  try {
    const provider = new HttpSafetyProvider({
      textEndpoint: `http://127.0.0.1:${server.port}/text`,
      imageEndpoint: `http://127.0.0.1:${server.port}/image`,
      timeoutMs: 1000
    });

    const result = await provider.checkText({ text: "ordinary prompt" });

    assert.equal(result.status, "REVIEW_REQUIRED");
    assert.equal(result.reasonCode, "HTTP_PROVIDER_UNAVAILABLE");
    assert.equal(result.provider, "http-safety");
  } finally {
    await server.close();
  }
});

test("default pending generation timeout is not shorter than the running timeout", () => {
  assert.equal(DEFAULT_PENDING_TASK_TIMEOUT_MS, DEFAULT_RUNNING_TASK_TIMEOUT_MS);
  assert.ok(DEFAULT_PENDING_TASK_TIMEOUT_MS >= 30 * 60 * 1000);
});

test("user-canceled generation tasks preserve the cancellation code and refund message", () => {
  assert.deepEqual(generationFailure("USER_CANCELED"), {
    code: "USER_CANCELED",
    message: "已取消排队，本次扣除的积分已退回。"
  });
});

test("createSafetyProvider resolves configured http third-party provider", () => {
  const previous = snapshotEnv(["SAFETY_TEXT_ENDPOINT", "SAFETY_IMAGE_ENDPOINT", "SAFETY_PROVIDER_TOKEN"]);
  try {
    process.env.SAFETY_TEXT_ENDPOINT = "https://safety.example/text";
    process.env.SAFETY_IMAGE_ENDPOINT = "https://safety.example/image";
    process.env.SAFETY_PROVIDER_TOKEN = "runtime-secret";

    const provider = createSafetyProvider("http");

    assert.equal(provider.name, "http-safety");
  } finally {
    restoreEnv(previous);
  }
});

test("provider factories reject unfinished production adapters", () => {
  assert.throws(
    () => createObjectStorage("aliyun-oss"),
    /Unsupported storage provider: aliyun-oss\. Implemented providers: inline, filesystem, s3, r2/
  );
  assert.throws(
    () => createPaymentProvider("wechat"),
    /Unsupported payment provider: wechat\. Implemented providers: mock, stripe/
  );
  assert.throws(
    () => createSafetyProvider("aliyun"),
    /Unsupported safety provider: aliyun\. Implemented providers: local, http/
  );
});

test("mailer factory keeps production route on smtp only", () => {
  const previous = snapshotEnv(["MAILER_PROVIDER"]);
  try {
    process.env.MAILER_PROVIDER = "aliyun";

    assert.throws(() => createMailer(), /Unknown MAILER_PROVIDER: aliyun\. Implemented providers: console, smtp/);
  } finally {
    restoreEnv(previous);
  }
});

function snapshotEnv(names) {
  return Object.fromEntries(names.map((name) => [name, process.env[name]]));
}

function restoreEnv(snapshot) {
  for (const [name, value] of Object.entries(snapshot)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
}

function currentStripeTimestamp() {
  return String(Math.floor(Date.now() / 1000));
}

function stripeSignature(secret, timestamp, payload) {
  return createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
}

function createFakeSmtpServer() {
  const commands = [];
  let message = "";
  let port = 0;
  const server = net.createServer((socket) => {
    let buffer = "";
    let receivingData = false;
    socket.setEncoding("utf8");
    socket.write("220 fake.smtp.local ESMTP\r\n");

    socket.on("data", (chunk) => {
      buffer += chunk;
      while (buffer.length) {
        if (receivingData) {
          const dataEnd = buffer.indexOf("\r\n.\r\n");
          if (dataEnd === -1) {
            return;
          }
          message += buffer.slice(0, dataEnd);
          buffer = buffer.slice(dataEnd + 5);
          receivingData = false;
          socket.write("250 2.0.0 queued\r\n");
          continue;
        }

        const lineEnd = buffer.indexOf("\r\n");
        if (lineEnd === -1) {
          return;
        }
        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);
        commands.push(line);

        if (line.startsWith("EHLO ")) {
          socket.write("250-fake.smtp.local\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n");
        } else if (line.startsWith("AUTH PLAIN ")) {
          socket.write("235 2.7.0 authenticated\r\n");
        } else if (line.startsWith("MAIL FROM:") || line.startsWith("RCPT TO:")) {
          socket.write("250 2.1.0 ok\r\n");
        } else if (line === "DATA") {
          receivingData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (line === "QUIT") {
          socket.write("221 2.0.0 bye\r\n");
          socket.end();
        } else {
          socket.write("250 ok\r\n");
        }
      }
    });
  });

  return {
    commands,
    get message() {
      return message;
    },
    get port() {
      return port;
    },
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          const address = server.address();
          assert.ok(address && typeof address === "object");
          port = address.port;
          resolve();
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  };
}

function fakeOpenAiInput(taskId) {
  return {
    taskId,
    prompt: "A premium studio portrait",
    style: "realistic",
    aspectRatio: "1:1",
    width: 1024,
    height: 1024,
    quantity: 1,
    quality: "standard"
  };
}

async function withOpenAiProgressFixture(
  responses,
  run,
  { includeBackup = false, maxRetries = 2, dynamicChannels = false, apiKey = "sk-test" } = {}
) {
  const env = {
    NODE_ENV: "test",
    IMAGE_PROVIDER_DEFAULT: "openai",
    IMAGE_MODEL_DEFAULT: "openai:gpt-image-2",
    IMAGE_MODEL_DISCOVERY: "false",
    IMAGE_MODELS: undefined,
    IMAGE_CHANNELS: undefined,
    IMAGE_CHANNEL_FAILOVER_ON_TIMEOUT: undefined,
    OPENAI_IMAGE_MODEL: undefined,
    OPENAI_TIMEOUT_MS: "120",
    OPENAI_MAX_RETRIES: String(maxRetries),
    OPENAI_RETRY_BASE_MS: "1"
  };
  const previous = snapshotEnv(Object.keys(env));
  const server = createFakeOpenAiServer(responses);
  let provider;
  try {
    restoreEnv(env);
    await server.listen();
    const channelEvents = [];
    const primary = {
      name: "progress-fixture",
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      apiKey,
      enabled: true,
      priority: 0
    };
    provider = new OpenAiImageGenerationProvider({
      ...(dynamicChannels
        ? { resolveChannels: () => [primary] }
        : { channels: includeBackup ? [primary, { ...primary, name: "backup", priority: 1 }] : [primary] }),
      healthStore: createChannelHealthStore({ provider: "memory" }),
      onChannelEvent: (event) => {
        channelEvents.push(event);
      }
    });
    await run({ provider, server, channelEvents });
  } finally {
    await provider?.close();
    await server.close();
    restoreEnv(previous);
  }
}

function createFakeOpenAiServer(responses) {
  const requests = [];
  let port = 0;
  const server = createServer((request, response) => {
    const next = responses.shift();
    assert.ok(next, "Unexpected OpenAI request");
    const chunks = [];
    request.on("data", (chunk) => {
      chunks.push(chunk);
    });
    request.on("end", async () => {
      requests.push({
        method: request.method,
        path: request.url,
        authorization: request.headers.authorization,
        body: Buffer.concat(chunks).toString("utf8")
      });
      if (next.delayMs) {
        await sleep(next.delayMs);
      }
      response.statusCode = next.status;
      response.setHeader("content-type", "application/json");
      const body = next.rawBody ?? JSON.stringify(next.body);
      if (next.bodyDelayMs) {
        // Send success/error headers and a partial JSON body before stalling the stream.
        response.write(body.slice(0, 1));
        await sleep(next.bodyDelayMs);
        response.end(body.slice(1));
      } else {
        response.end(body);
      }
    });
  });

  return {
    requests,
    get port() {
      return port;
    },
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          const address = server.address();
          assert.ok(address && typeof address === "object");
          port = address.port;
          resolve();
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  };
}

function createFakeImageAssetServer(base64Image) {
  const requests = [];
  let port = 0;
  const server = createServer((request, response) => {
    requests.push({
      method: request.method,
      url: request.url
    });
    response.statusCode = 200;
    response.setHeader("content-type", "image/png");
    response.end(Buffer.from(base64Image, "base64"));
  });

  return {
    requests,
    get port() {
      return port;
    },
    url(path) {
      return `http://127.0.0.1:${port}${path}`;
    },
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          const address = server.address();
          assert.ok(address && typeof address === "object");
          port = address.port;
          resolve();
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  };
}

function createFakeSafetyServer(responses) {
  const requests = [];
  let port = 0;
  const server = createServer((request, response) => {
    const next = responses.shift();
    assert.ok(next, "Unexpected safety provider request");
    const chunks = [];
    request.on("data", (chunk) => {
      chunks.push(chunk);
    });
    request.on("end", () => {
      requests.push({
        method: request.method,
        path: request.url,
        authorization: request.headers.authorization,
        body: Buffer.concat(chunks).toString("utf8")
      });
      response.statusCode = next.status;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(next.body));
    });
  });

  return {
    requests,
    get port() {
      return port;
    },
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          const address = server.address();
          assert.ok(address && typeof address === "object");
          port = address.port;
          resolve();
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    }
  };
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
