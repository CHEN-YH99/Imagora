import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const maxBodyBytes = 32 * 1024 * 1024;
const imageTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function required(env, name) {
  const value = env[name]?.trim();
  if (!value) throw new Error(name + " is required");
  return value;
}

function moderationUrl(env) {
  const base = required(env, "SAFETY_RELAY_BASE_URL");
  if (!URL.canParse(base)) throw new Error("Invalid SAFETY_RELAY_BASE_URL");
  const url = new URL(base);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /(^|\.)openai\.com\.*$/i.test(url.hostname)
  ) {
    throw new Error("SAFETY_RELAY_BASE_URL must be an HTTPS relay URL without credentials, query or fragment");
  }
  url.pathname = url.pathname.replace(/\/+$/, "") + "/moderations";
  return url;
}

function sendJson(res, code, body) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function decision(status, reasonCode, reasonMessage, provider = "moderation-relay") {
  return { status, reasonCode, reasonMessage, provider };
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBodyBytes) throw new RangeError("REQUEST_TOO_LARGE");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function matches(text, terms) {
  const normalized = text.toLowerCase();
  return (
    Array.isArray(terms) &&
    terms.some((term) => typeof term === "string" && term.trim() && normalized.includes(term.trim().toLowerCase()))
  );
}

export function createSafetyBridge(env = process.env, request = fetch) {
  const endpoint = moderationUrl(env);
  const apiKey = required(env, "SAFETY_RELAY_API_KEY");
  const token = required(env, "SAFETY_BRIDGE_TOKEN");
  const model = env.SAFETY_RELAY_MODEL?.trim() || "omni-moderation-latest";

  async function moderate(input) {
    try {
      const response = await request(endpoint, {
        method: "POST",
        redirect: "error",
        headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
        body: JSON.stringify({ model, input: [input] }),
        signal: AbortSignal.timeout(20000)
      });
      if (!response.ok) {
        console.error("Moderation relay returned HTTP", response.status);
        const authFailed = response.status === 401 || response.status === 403;
        return decision(
          "REVIEW_REQUIRED",
          authFailed ? "UPSTREAM_AUTH_FAILED" : "UPSTREAM_UNAVAILABLE",
          "审核服务暂不可用，已转人工复核"
        );
      }
      const payload = await response.json().catch(() => null);
      const result = payload?.results?.[0];
      if (!Array.isArray(payload?.results) || payload.results.length !== 1 || typeof result?.flagged !== "boolean") {
        console.error("Moderation relay returned an invalid response");
        return decision("REVIEW_REQUIRED", "INVALID_UPSTREAM_RESPONSE", "审核返回格式异常，已转人工复核");
      }
      if (!result.flagged) return decision("PASSED", "OK", "审核通过");
      const category = Object.entries(result.categories ?? {}).find(([, flagged]) => flagged === true)?.[0];
      return decision("BLOCKED", category ?? "UPSTREAM_FLAGGED", "内容触发审核规则");
    } catch (error) {
      console.error("Moderation relay request failed", error instanceof Error ? error.name : "unknown");
      return decision("REVIEW_REQUIRED", "UPSTREAM_UNAVAILABLE", "审核服务暂不可用，已转人工复核");
    }
  }

  return createServer(async (req, res) => {
    const path = req.url?.split("?")[0];
    if (req.method === "GET" && path === "/health") return sendJson(res, 200, { ok: true });
    if (req.method !== "POST") return sendJson(res, 405, { error: "METHOD_NOT_ALLOWED" });
    if (path !== "/moderate/text" && path !== "/moderate/image") return sendJson(res, 404, { error: "NOT_FOUND" });
    if (req.headers.authorization !== "Bearer " + token) return sendJson(res, 401, { error: "UNAUTHORIZED" });

    let body;
    try {
      body = await readJson(req);
    } catch (error) {
      if (error instanceof RangeError) return sendJson(res, 413, { error: "REQUEST_TOO_LARGE" });
      return sendJson(res, 400, { error: "INVALID_JSON" });
    }
    if (!body || typeof body !== "object" || Array.isArray(body))
      return sendJson(res, 400, { error: "INVALID_REQUEST" });
    if (path === "/moderate/text") {
      if (typeof body.text !== "string") return sendJson(res, 400, { error: "TEXT_REQUIRED" });
      if (matches(body.text, body.blockedTerms)) {
        return sendJson(res, 200, decision("BLOCKED", "LOCAL_BLOCKED_TERM", "内容命中拦截词", "local-rules"));
      }
      if (matches(body.text, body.reviewTerms)) {
        return sendJson(res, 200, decision("REVIEW_REQUIRED", "LOCAL_REVIEW_TERM", "内容需要人工复核", "local-rules"));
      }
      return sendJson(res, 200, await moderate({ type: "text", text: body.text }));
    }
    if (typeof body.mimeType !== "string" || typeof body.bytes !== "string") {
      return sendJson(res, 400, { error: "IMAGE_REQUIRED" });
    }
    const mime = body.mimeType.split(";")[0].trim().toLowerCase();
    if (!imageTypes.has(mime)) {
      return sendJson(
        res,
        200,
        decision("REVIEW_REQUIRED", "UNSUPPORTED_IMAGE_TYPE", "图片格式需要人工复核", "local-rules")
      );
    }
    const base64 = body.bytes.trim().replace(/^data:[^,]*;base64,/i, "");
    if (!base64) return sendJson(res, 400, { error: "IMAGE_BYTES_REQUIRED" });
    const image = { type: "image_url", image_url: { url: "data:" + mime + ";base64," + base64 } };
    return sendJson(res, 200, await moderate(image));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 3000);
  createSafetyBridge().listen(port, "0.0.0.0", () => console.log("safety-bridge listening on " + port));
}
