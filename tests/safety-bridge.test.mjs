import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createSafetyBridge } from "../infra/safety-bridge/server.mjs";
import { HttpSafetyProvider } from "../packages/safety/dist/index.js";

const env = {
  SAFETY_RELAY_BASE_URL: "https://relay.example/v1/",
  SAFETY_RELAY_API_KEY: "synthetic-relay-key",
  SAFETY_BRIDGE_TOKEN: "synthetic-internal-token"
};

async function start(t, upstream) {
  const server = createSafetyBridge(env, upstream);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port;
  const client = new HttpSafetyProvider({
    textEndpoint: url + "/moderate/text",
    imageEndpoint: url + "/moderate/image",
    token: env.SAFETY_BRIDGE_TOKEN
  });
  return { client, url };
}

test("bridge requires separate relay settings and rejects direct or insecure endpoints", () => {
  for (const name of Object.keys(env)) {
    assert.throws(() => createSafetyBridge({ ...env, [name]: " ", OPENAI_API_KEY: "image-key" }), new RegExp(name));
  }
  for (const base of [
    "http://relay.example/v1",
    "https://api.openai.com/v1",
    "https://API.OpenAI.com./v1",
    "https://user@relay.example/v1"
  ]) {
    assert.throws(() => createSafetyBridge({ ...env, SAFETY_RELAY_BASE_URL: base }), /HTTPS relay/);
  }
});

test("health, bridge authentication and local rules never send a request upstream", async (t) => {
  const request = t.mock.fn();
  const { client, url } = await start(t, request);
  assert.deepEqual(await (await fetch(url + "/health")).json(), { ok: true });
  assert.equal((await fetch(url + "/moderate/text", { method: "POST" })).status, 401);
  const input = { text: "blue sky", blockedTerms: ["BLUE"], reviewTerms: ["sky"] };
  const blocked = await client.checkText(input);
  assert.equal(blocked.status, "BLOCKED");
  assert.equal(blocked.reasonCode, "LOCAL_BLOCKED_TERM");
  const review = await client.checkText({ ...input, blockedTerms: [] });
  assert.equal(review.status, "REVIEW_REQUIRED");
  assert.equal(review.reasonCode, "LOCAL_REVIEW_TERM");
  assert.equal((await client.checkImage({ mimeType: "image/svg+xml", bytes: "x" })).status, "REVIEW_REQUIRED");
  assert.equal(request.mock.callCount(), 0);
});

test("Imagora sends text and images only to the configured relay without sharing its rule lists or bridge token", async (t) => {
  const request = t.mock.fn(async () => Response.json({ results: [{ flagged: false }] }));
  const { client } = await start(t, request);
  const text = "奥斯卡奖ask放假";
  assert.equal((await client.checkText({ text, reviewTerms: ["other"] })).status, "PASSED");
  const image = "data:image/png;base64,iVBORw0KGgo=";
  assert.equal((await client.checkImage({ mimeType: "image/png", bytes: image })).status, "PASSED");
  const calls = request.mock.calls.map(({ arguments: [url, init] }) => {
    assert.equal(String(url), "https://relay.example/v1/moderations");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.authorization, "Bearer " + env.SAFETY_RELAY_API_KEY);
    return JSON.parse(init.body);
  });
  assert.deepEqual(calls, [
    { model: "omni-moderation-latest", input: [{ type: "text", text }] },
    { model: "omni-moderation-latest", input: [{ type: "image_url", image_url: { url: image } }] }
  ]);
});

test("model flags block content, whereas auth failures, timeouts and bad responses require review", async (t) => {
  const replies = [
    Response.json({ results: [{ flagged: true, categories: { violence: true } }] }),
    new Response(null, { status: 401 }),
    new Response(null, { status: 503 }),
    Response.json({ results: [{ flagged: "false" }] }),
    new Response("invalid json")
  ];
  const { client } = await start(t, async () => {
    if (!replies.length) throw new Error("timeout");
    return replies.shift();
  });
  const check = () => client.checkText({ text: "test" });
  const flagged = await check();
  assert.equal(flagged.status, "BLOCKED");
  assert.equal(flagged.reasonCode, "violence");
  for (const reason of [
    "UPSTREAM_AUTH_FAILED",
    "UPSTREAM_UNAVAILABLE",
    "INVALID_UPSTREAM_RESPONSE",
    "INVALID_UPSTREAM_RESPONSE",
    "UPSTREAM_UNAVAILABLE"
  ]) {
    const result = await check();
    assert.equal(result.status, "REVIEW_REQUIRED");
    assert.equal(result.reasonCode, reason);
  }
});
