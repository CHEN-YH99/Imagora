import { execFileSync } from "node:child_process";
import test from "node:test";

test("DeepPrompt export errors show reviewed diagnostics without exposing upstream details", () => {
  const script = String.raw`
    import assert from "node:assert/strict";
    import { ApiRequestError, formatApiErrorMessage } from "./apps/web/lib/api/errors.ts";
    import { apiFetch } from "./apps/web/lib/api/client.ts";
    const messages = [
      "无法连接 DeepPrompt 服务，请确认其 API 已启动。",
      "DeepPrompt 返回 HTTP 500。请查看 DeepPrompt API 日志。",
      "DeepPrompt 返回 HTTP 413。请查看 DeepPrompt API 日志。"
    ];
    for (const message of messages) {
      globalThis.fetch = async () => new Response(JSON.stringify({
        error: { code: "UPSTREAM_ERROR", message }
      }), { status: 502 });
      await assert.rejects(apiFetch("/api/images/example/export-deepprompt", {
        method: "POST", body: { promptId: "example" }
      }), error => {
        assert.ok(error instanceof ApiRequestError);
        assert.equal(error.status, 502);
        assert.equal(error.message, message);
        return true;
      });
    }
    for (const message of [
      "Upstream failed: private-token",
      messages[0] + " private-token",
      messages[1] + "\nprivate-token"
    ]) {
      assert.equal(formatApiErrorMessage("UPSTREAM_ERROR", message, 502), "请求失败，请稍后重试。（502）");
    }
  `;
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
    cwd: process.cwd(),
    stdio: "pipe"
  });
});

test("captcha client requires an explicit valid mode and never downgrades failed configuration", () => {
  const script = String.raw`
    import assert from "node:assert/strict";
    import { getCaptchaConfig, login } from "./apps/web/lib/api/auth.ts";
    import { formatApiErrorMessage } from "./apps/web/lib/api/errors.ts";
    for (const data of [null, {}, { mode: "unknown", turnstile: { enabled: false } },
      { mode: "turnstile", turnstile: { enabled: false, siteKey: "public-key" } },
      { mode: "turnstile", turnstile: { enabled: true, siteKey: " " } },
      { mode: "builtin", turnstile: { enabled: true, siteKey: "public-key" } }]) {
      globalThis.fetch = async () => new Response(JSON.stringify({ data }), { status: 200 });
      await assert.rejects(getCaptchaConfig());
    }
    for (const data of [{ mode: "builtin", turnstile: { enabled: false, siteKey: "" } },
      { mode: "turnstile", turnstile: { enabled: true, siteKey: "public-key" } }]) {
      globalThis.fetch = async () => new Response(JSON.stringify({ data }), { status: 200 });
      assert.deepEqual(await getCaptchaConfig(), data);
    }
    globalThis.fetch = async () => { throw new Error("network unavailable"); };
    await assert.rejects(getCaptchaConfig());
    assert.equal(formatApiErrorMessage("CAPTCHA_UNAVAILABLE", "private service response", 503), "人机验证服务暂时不可用，请稍后重试。");
    let loginBody;
    globalThis.fetch = async (_url, options) => {
      loginBody = JSON.parse(options.body);
      return new Response(JSON.stringify({ data: { user: { id: "retry-user" } } }));
    };
    await login("retry@example.test", "SecurePass123", { turnstileToken: "" });
    assert.equal(Object.hasOwn(loginBody, "turnstileToken"), false);
    await login("retry@example.test", "SecurePass123", { turnstileToken: "fresh-token" });
    assert.equal(loginBody.turnstileToken, "fresh-token");
  `;
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
    cwd: process.cwd(),
    stdio: "pipe"
  });
});

test("API client preserves validation details and explains prompt length failures", () => {
  const script = String.raw`
    import assert from "node:assert/strict";
    import { ApiRequestError, formatApiErrorMessage } from "./apps/web/lib/api/errors.ts";
    import { apiFetch } from "./apps/web/lib/api/client.ts";

    const details = {
      formErrors: [],
      fieldErrors: { prompt: ["String must contain at most 7000 character(s)"] }
    };
    const expectedMessage = "提示词最多支持 7000 个字符，请精简后重试。";
    assert.equal(formatApiErrorMessage("VALIDATION_ERROR", "Invalid request payload", 400, details), expectedMessage);
    assert.equal(
      formatApiErrorMessage("VALIDATION_ERROR", "Invalid request payload", 400, {
        fieldErrors: { negativePrompt: ["String must contain at most 800 character(s)"] }
      }),
      "负向提示词最多支持 800 个字符，请精简后重试。"
    );
    assert.equal(
      formatApiErrorMessage("VALIDATION_ERROR", "Invalid request payload", 400, {
        fieldErrors: { protocol: ["接口配置包含不支持的字段。"] }
      }),
      "当前服务不支持部分接口配置字段，请核对高级配置或联系管理员更新服务。"
    );
    for (const invalidDetails of [null, [], { fieldErrors: null }, { fieldErrors: { prompt: "private value" } }, {
      fieldErrors: { prompt: ["internal private value"], protocol: ["internal private value"] }
    }]) {
      assert.equal(
        formatApiErrorMessage("VALIDATION_ERROR", "Invalid request payload", 400, invalidDetails),
        "提交内容格式不正确，请检查后重试。"
      );
    }
    assert.equal(formatApiErrorMessage("INTERNAL_ERROR", "private value", 500, details), "服务暂时异常，请稍后重试。");
    assert.equal(formatApiErrorMessage("UNKNOWN", "private value", 400), "请求失败，请稍后重试。（400）");
    assert.equal(formatApiErrorMessage("GENERATION_CHANGED", "private value", 409), "生成内容或审核规则已更新，请重新提交生成。");

    globalThis.fetch = async () => new Response(JSON.stringify({
      error: { code: "VALIDATION_ERROR", message: "Invalid request payload", details }
    }), { status: 400, headers: { "Content-Type": "application/json" } });
    await assert.rejects(apiFetch("/api/generation/tasks", { method: "POST", body: {} }), error => {
      assert.ok(error instanceof ApiRequestError);
      assert.equal(error.message, expectedMessage);
      assert.deepEqual(error.details, details);
      return true;
    });
  `;
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
    cwd: process.cwd(),
    stdio: "pipe"
  });
});

test("API client propagates external cancellation before fetch, during fetch and after a late body", () => {
  const script = String.raw`
    import assert from "node:assert/strict";
    import { apiFetch } from "./apps/web/lib/api/client.ts";
    const reason = new Error("project switched");
    const cancelled = new AbortController();
    cancelled.abort(reason);
    let fetches = 0;
    globalThis.fetch = async () => { fetches++; throw new Error("must not fetch"); };
    await assert.rejects(apiFetch("/api/images", { signal: cancelled.signal }), error => error === reason);
    assert.equal(fetches, 0);

    const active = new AbortController();
    let forwardedSignal, removed = 0;
    const removeListener = active.signal.removeEventListener.bind(active.signal);
    active.signal.removeEventListener = (...args) => { removed++; return removeListener(...args); };
    globalThis.fetch = (_url, options) => new Promise((_resolve, reject) => {
      forwardedSignal = options.signal;
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
    });
    const pending = apiFetch("/api/images", { signal: active.signal });
    active.abort(reason);
    await assert.rejects(pending, error => error === reason);
    assert.equal(forwardedSignal.aborted, true);
    assert.equal(removed, 1);

    const late = new AbortController();
    let resolveBody, notifyBody;
    const bodyStarted = new Promise(resolve => { notifyBody = resolve; });
    globalThis.fetch = async () => ({
      ok: true, status: 200,
      text: () => { notifyBody(); return new Promise(resolve => { resolveBody = resolve; }); }
    });
    const response = apiFetch("/api/images", { signal: late.signal });
    await bodyStarted;
    late.abort(reason);
    resolveBody(JSON.stringify({ data: { images: ["stale image"] } }));
    await assert.rejects(response, error => error === reason);
    globalThis.fetch = async () => new Response(JSON.stringify({ data: { images: ["current image"] } }));
    assert.deepEqual(await apiFetch("/api/images"), { images: ["current image"] });
  `;
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
    cwd: process.cwd(),
    stdio: "pipe"
  });
});

test("API validation displays reviewed channel errors without exposing upstream responses or secrets", () => {
  const script = String.raw`
    import assert from "node:assert/strict";
    import { ApiRequestError, formatApiErrorMessage } from "./apps/web/lib/api/errors.ts";
    import { apiFetch } from "./apps/web/lib/api/client.ts";

    const channelMessage = "无法发现生图模型，临时 Key 已清除。请检查 Base URL、API Key，以及 /models 返回的模型能力信息。";
    const safeMessages = [
      "当前模型或线路尚未配置图生图接口，请选择支持图生图的线路和模型。",
      "此图片暂不能作为参考图，请上传 JPG、PNG 或 WebP 图片。",
      "无法读取原图，图片可能已失效或超过上传大小限制。",
      channelMessage,
      "页面会话已变化，请重新填写 API Key。",
      "临时会话已关闭，请重新填写 API Key。",
      "Base URL 必须指向可公开访问的 HTTPS API；仅本地开发可使用 localhost。",
      "Base URL 格式无效，请填写不含账号、密码、查询参数或片段的 HTTPS API 地址。",
      "模型目录鉴权失败：API Key 已过期，请在服务商后台更换有效 Key。",
      "模型目录鉴权失败：API Key 无效，请检查后重新填写。",
      "模型目录鉴权失败：API Key 无权访问，请检查服务商权限。",
      "模型目录接口不存在，请检查 Base URL 是否包含正确的 API 路径。",
      "模型目录同步失败或超时，保留上次成功结果",
      "模型目录返回非 JSON 内容（可能处于维护中）",
      "Base URL 或线路配置无效，请填写不含账号、密码、查询参数或片段的 HTTPS API 地址。",
      "无法发现生图模型。请检查 Base URL、API Key 和模型目录接口；如果服务商不提供 /models，请填写手动模型 ID。",
      "模型目录 HTTP 429",
      "模型目录 HTTP 503"
    ];
    for (const message of safeMessages) {
      assert.equal(formatApiErrorMessage("VALIDATION_ERROR", message, 400), message);
    }
    const configMessage = "生产服务尚未配置共享凭据加密密钥，暂时无法启用。";
    assert.equal(formatApiErrorMessage("VALIDATION_ERROR", "Reference image has expired", 400), "参考图已过期，请重新上传或移除后重试。");
    assert.equal(formatApiErrorMessage("VALIDATION_ERROR", configMessage, 503), configMessage);
    assert.equal(
      formatApiErrorMessage("VALIDATION_ERROR", "Admin cannot change own status here", 400),
      "不能在此处修改当前管理员账号状态。"
    );
    assert.equal(
      formatApiErrorMessage("VALIDATION_ERROR", channelMessage, 400, {
        fieldErrors: { prompt: ["String must contain at most 7000 character(s)"] }
      }),
      "提示词最多支持 7000 个字符，请精简后重试。"
    );
    const fakeSecret = "sk-test-secret-never-display";
    const rawMessages = [
      channelMessage + " " + fakeSecret,
      JSON.stringify({ error: "API Key 无效", apiKey: fakeSecret }),
      "上游请求失败：Authorization: Bearer " + fakeSecret,
      "模型目录 HTTP 403 " + fakeSecret,
      "模型目录 HTTP 500\n" + fakeSecret,
      "模型目录 HTTP 200",
      "模型目录 HTTP 4030",
      "<html>上游服务异常</html>",
      "Unexpected provider response"
    ];
    for (const message of rawMessages) {
      assert.equal(formatApiErrorMessage("VALIDATION_ERROR", message, 400), "提交内容格式不正确，请检查后重试。");
      assert.equal(formatApiErrorMessage("INTERNAL_ERROR", message, 500), "服务暂时异常，请稍后重试。");
      assert.equal(formatApiErrorMessage(undefined, message, 503), "请求失败，请稍后重试。（503）");
    }
    assert.equal(formatApiErrorMessage("INTERNAL_ERROR", channelMessage, 500), "服务暂时异常，请稍后重试。");
    assert.equal(formatApiErrorMessage("UNKNOWN", channelMessage, 400), "请求失败，请稍后重试。（400）");

    for (const message of safeMessages) {
      globalThis.fetch = async () => new Response(JSON.stringify({
        error: { code: "VALIDATION_ERROR", message }
      }), { status: 400, headers: { "Content-Type": "application/json" } });
      await assert.rejects(apiFetch("/api/admin/generation/channel", { method: "POST", body: {} }), error => {
        assert.ok(error instanceof ApiRequestError);
        assert.equal(error.message, message);
        assert.equal(error.status, 400);
        return true;
      });
    }
  `;
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
    cwd: process.cwd(),
    stdio: "pipe"
  });
});
