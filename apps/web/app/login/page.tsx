"use client";

import { type FormEvent, type MouseEvent, Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { LogIn, RefreshCw, UserRound } from "lucide-react";
import {
  ApiRequestError,
  getCaptchaConfig,
  getCurrentUser,
  getLoginCaptcha,
  login,
  verifyLoginCaptcha,
  type CaptchaChallenge,
  type CaptchaConfig,
  type CaptchaSelection
} from "../../lib/api";
import { PasswordInput } from "../../components/PasswordInput";
import { TurnstileWidget } from "../../components/TurnstileWidget";

const requiredCaptchaRounds = 2;

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <main className="flex min-h-screen items-center justify-center bg-ink px-4 text-white">
          <p className="text-sm text-white/60">加载中...</p>
        </main>
      }
    >
      <LoginForm />
    </Suspense>
  );
}

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const requestedNextPath = safeNextPath(searchParams.get("next"));
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [captcha, setCaptcha] = useState<CaptchaChallenge | null>(null);
  const [captchaSelections, setCaptchaSelections] = useState<CaptchaSelection[]>([]);
  const [captchaVerificationIds, setCaptchaVerificationIds] = useState<string[]>([]);
  const [acceptLoginRules, setAcceptLoginRules] = useState(false);
  const [captchaPanelOpen, setCaptchaPanelOpen] = useState(false);
  const [captchaVerifying, setCaptchaVerifying] = useState(false);
  const [message, setMessage] = useState("");
  const [captchaLoading, setCaptchaLoading] = useState(true);
  const [loading, setLoading] = useState(false);
  const [captchaConfig, setCaptchaConfig] = useState<CaptchaConfig | null>(null);
  const [captchaConfigLoading, setCaptchaConfigLoading] = useState(true);
  const [captchaConfigReloadKey, setCaptchaConfigReloadKey] = useState(0);
  const [turnstileToken, setTurnstileToken] = useState("");
  const [turnstileResetKey, setTurnstileResetKey] = useState(0);
  const [loginRetryAvailable, setLoginRetryAvailable] = useState(false);

  const turnstileEnabled = captchaConfig?.turnstile.enabled ?? false;

  useEffect(() => {
    let active = true;
    getCurrentUser()
      .then((user) => {
        if (active && user) {
          if (requestedNextPath?.startsWith("/sso/continue?")) {
            window.location.replace(requestedNextPath);
            return;
          }
          router.replace(resolveLoginDestination(user.role, requestedNextPath));
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [requestedNextPath, router]);

  useEffect(() => {
    let cancelled = false;
    getCaptchaConfig()
      .then((config) => {
        if (cancelled) {
          return;
        }
        setCaptchaConfig(config);
        // Turnstile 模式无需拉取内置图片验证码，直接结束 loading。
        if (config.turnstile.enabled) {
          setCaptchaLoading(false);
        } else {
          void refreshCaptcha();
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCaptchaConfig(null);
          setCaptchaLoading(false);
          setMessage("人机验证配置加载失败，请重试。");
        }
      })
      .finally(() => {
        if (!cancelled) {
          setCaptchaConfigLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [captchaConfigReloadKey]);

  function reloadCaptchaConfig() {
    setCaptchaConfig(null);
    setCaptchaConfigLoading(true);
    setCaptchaPanelOpen(false);
    setCaptchaVerificationIds([]);
    setLoginRetryAvailable(false);
    setTurnstileToken("");
    setMessage("");
    setCaptchaConfigReloadKey((key) => key + 1);
  }

  async function refreshCaptcha() {
    setLoginRetryAvailable(false);
    setCaptchaLoading(true);
    setCaptchaSelections([]);
    try {
      setCaptcha(await getLoginCaptcha());
    } catch (error) {
      setCaptcha(null);
      setMessage(error instanceof Error ? error.message : "图片验证加载失败，请刷新后重试。");
    } finally {
      setCaptchaLoading(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!captchaConfig || captchaConfigLoading) {
      setMessage("请先加载人机验证配置。");
      return;
    }
    const validationMessage = validateLoginForm(email, password, {
      turnstileEnabled,
      turnstileToken,
      captchaVerificationIds,
      loginRetryAvailable,
      acceptLoginRules
    });
    if (validationMessage) {
      setMessage(validationMessage);
      return;
    }

    setLoading(true);
    setMessage("");
    try {
      const result = await login(
        email.trim().toLowerCase(),
        password,
        turnstileEnabled ? { turnstileToken } : { captchaVerificationIds }
      );
      if (requestedNextPath?.startsWith("/sso/continue?")) {
        window.location.assign(requestedNextPath);
        return;
      }
      router.push(resolveLoginDestination(result.user.role, requestedNextPath));
    } catch (error) {
      if (error instanceof ApiRequestError && error.code === "INVALID_CREDENTIALS") {
        setCaptchaVerificationIds([]);
        setTurnstileToken("");
        setLoginRetryAvailable(true);
        setMessage(error.message);
      } else if (
        error instanceof ApiRequestError &&
        (error.code === "CAPTCHA_REQUIRED" || error.code === "CAPTCHA_INVALID" || error.code === "CAPTCHA_UNAVAILABLE")
      ) {
        setLoginRetryAvailable(false);
        setCaptchaVerificationIds([]);
        setTurnstileToken("");
        setMessage(error.message);
        if (turnstileEnabled) {
          setTurnstileResetKey((key) => key + 1);
        } else {
          await refreshCaptcha();
        }
      } else {
        setMessage(error instanceof Error ? error.message : "登录失败，请检查账号信息后重试。");
      }
    } finally {
      setLoading(false);
    }
  }

  function handleCaptchaClick(event: MouseEvent<HTMLButtonElement>) {
    if (!captcha || captchaLoading || loading) {
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const x = clamp((event.clientX - rect.left) / rect.width, 0, 1);
    const y = clamp((event.clientY - rect.top) / rect.height, 0, 1);
    setCaptchaSelections((current) => {
      const next = [...current, { x, y }];
      return next.slice(0, Math.max(captcha.requiredSelections, 1));
    });
    setMessage("");
  }

  function openCaptchaPanel() {
    if (!acceptLoginRules) {
      setMessage("请先阅读并勾选登录安全准则。");
      return;
    }
    setCaptchaPanelOpen(true);
    setMessage("");
  }

  async function checkCaptchaRound() {
    if (!captcha || captchaSelections.length < captcha.requiredSelections) {
      setMessage("请先按提示点完所有目标。");
      return;
    }
    setCaptchaVerifying(true);
    setMessage("");
    try {
      const verification = await verifyLoginCaptcha(captcha.captchaId, captchaSelections);
      setLoginRetryAvailable(false);
      const nextVerificationIds = [...captchaVerificationIds, verification.verificationId].slice(
        0,
        requiredCaptchaRounds
      );
      setCaptchaVerificationIds(nextVerificationIds);
      if (nextVerificationIds.length >= requiredCaptchaRounds) {
        setCaptcha(null);
        setCaptchaSelections([]);
        setCaptchaPanelOpen(false);
      } else {
        await refreshCaptcha();
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "图片验证失败，请重新尝试。");
      await refreshCaptcha();
    } finally {
      setCaptchaVerifying(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-ink px-4 text-white">
      <section className="w-full max-w-md rounded-[1.5rem] border border-white/12 bg-white/7 p-6">
        <Link
          className="focus-ring inline-flex items-center gap-2 rounded-full text-white/70 hover:text-white"
          href="/"
        >
          <UserRound className="size-5" aria-hidden="true" />
          Imagora
        </Link>
        <h1 className="mt-6 text-3xl font-semibold">登录</h1>
        <p className="mt-2 text-sm leading-6 text-white/62">登录后可保存生成历史、下载图片、管理收藏并使用账户积分。</p>
        <form className="mt-6 space-y-4" noValidate onSubmit={submit}>
          <label className="block text-sm text-white/70">
            邮箱
            <input
              className="focus-ring mt-2 w-full rounded-2xl border border-white/12 bg-black/28 px-4 py-3 text-white"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              autoComplete="email"
              maxLength={254}
              required
              type="email"
            />
          </label>
          <label className="block text-sm text-white/70">
            密码
            <PasswordInput
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              maxLength={128}
              required
            />
          </label>
          {!captchaConfig ? (
            <div aria-live="polite" className="space-y-2 text-sm text-white/70">
              <p>{captchaConfigLoading ? "正在加载人机验证..." : "人机验证配置加载失败。"}</p>
              {!captchaConfigLoading ? (
                <button className="focus-ring text-mint" onClick={reloadCaptchaConfig} type="button">
                  重新加载验证配置
                </button>
              ) : null}
            </div>
          ) : turnstileEnabled ? (
            <div className="flex flex-col gap-2 rounded-2xl border border-white/12 bg-black/18 p-4">
              <span className="text-sm text-white/70">人机验证</span>
              <TurnstileWidget
                key={turnstileResetKey}
                siteKey={captchaConfig.turnstile.siteKey}
                onToken={(token) => setTurnstileToken(token ?? "")}
                onError={() => {
                  setTurnstileToken("");
                  setMessage("人机验证加载失败，请点击重新验证。");
                }}
              />
              <button
                className="focus-ring self-start text-sm text-mint"
                disabled={loading}
                onClick={() => {
                  setLoginRetryAvailable(false);
                  setTurnstileToken("");
                  setMessage("");
                  setTurnstileResetKey((key) => key + 1);
                }}
                type="button"
              >
                重新验证
              </button>
            </div>
          ) : (
            <div className="space-y-3 rounded-2xl border border-white/12 bg-black/18 p-4 text-sm text-white/70">
              <label className="flex items-start gap-3">
                <input
                  checked={acceptLoginRules}
                  className="mt-1 size-4 accent-mint"
                  onChange={(event) => setAcceptLoginRules(event.target.checked)}
                  type="checkbox"
                />
                <span>我已阅读并同意登录安全准则，确认本次登录由本人操作。</span>
              </label>
              <button
                className="focus-ring w-full rounded-2xl border border-mint/60 bg-mint/12 px-4 py-3 text-left font-semibold text-mint transition-colors duration-200 hover:bg-mint/18 disabled:cursor-not-allowed disabled:border-white/12 disabled:bg-white/5 disabled:text-white/38"
                disabled={!acceptLoginRules || loading}
                onClick={openCaptchaPanel}
                type="button"
              >
                {captchaVerificationIds.length >= requiredCaptchaRounds
                  ? "图片验证已完成"
                  : captchaVerificationIds.length > 0
                    ? "继续完成图片验证"
                    : "点击文字进行图片验证"}
              </button>
              <p className="text-xs leading-5 text-white/48">
                必须先勾选安全准则，并连续通过 {requiredCaptchaRounds} 次随机图片验证，系统才会放行登录。
              </p>
            </div>
          )}
          {!turnstileEnabled && captchaPanelOpen ? (
            <div
              aria-modal="true"
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 px-4 py-6"
              role="dialog"
            >
              <div className="w-full max-w-xl rounded-2xl border border-white/12 bg-ink p-5 shadow-2xl">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <h2 className="text-lg font-semibold text-white">图片验证</h2>
                    <p className="mt-1 text-sm text-white/56">
                      第 {Math.min(captchaVerificationIds.length + 1, requiredCaptchaRounds)}/{requiredCaptchaRounds}{" "}
                      次：
                      {captcha?.instruction ?? "请先加载图片验证。"}
                    </p>
                  </div>
                  {captcha ? (
                    <span className="text-xs text-white/48">
                      已选择 {captchaSelections.length}/{captcha.requiredSelections}
                    </span>
                  ) : null}
                </div>
                <div className="mt-4 grid grid-cols-[1fr_auto] gap-2">
                  <button
                    aria-label={captcha?.instruction ?? "图片验证"}
                    className="focus-ring relative flex aspect-[18/13] cursor-pointer select-none items-center justify-center overflow-hidden rounded-2xl border border-white/12 bg-white disabled:cursor-not-allowed disabled:opacity-70"
                    disabled={!captcha || captchaLoading || loading || captchaVerifying}
                    onClick={handleCaptchaClick}
                    type="button"
                  >
                    {captcha?.imageSvg ? (
                      <>
                        <img
                          alt={captcha.instruction}
                          className="h-full w-full object-contain"
                          draggable={false}
                          src={`data:image/svg+xml;utf8,${encodeURIComponent(captcha.imageSvg)}`}
                        />
                        {captchaSelections.map((selection, index) => (
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute size-6 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-mint text-xs font-bold leading-5 text-ink shadow-lg"
                            key={`${selection.x}-${selection.y}-${index}`}
                            style={{ left: `${selection.x * 100}%`, top: `${selection.y * 100}%` }}
                          >
                            {index + 1}
                          </span>
                        ))}
                      </>
                    ) : (
                      <span className="text-sm text-ink/60">{captchaLoading ? "加载中..." : "加载失败"}</span>
                    )}
                  </button>
                  <button
                    aria-label="刷新图片验证"
                    className="focus-ring inline-flex size-[72px] items-center justify-center rounded-2xl border border-white/12 bg-black/28 text-white/70 hover:text-mint disabled:opacity-60"
                    disabled={captchaLoading || loading || captchaVerifying}
                    onClick={() => void refreshCaptcha()}
                    type="button"
                  >
                    <RefreshCw className="size-5" aria-hidden="true" />
                  </button>
                </div>
                <div className="mt-4 flex flex-wrap items-center justify-between gap-3 text-sm">
                  <button
                    className="focus-ring rounded-full border border-white/12 px-4 py-2 text-white/70 hover:bg-white/10 hover:text-white disabled:opacity-60"
                    disabled={loading || captchaVerifying || captchaSelections.length === 0}
                    onClick={() => setCaptchaSelections([])}
                    type="button"
                  >
                    清空
                  </button>
                  <div className="flex gap-2">
                    <button
                      className="focus-ring rounded-full border border-white/12 px-4 py-2 text-white/70 hover:bg-white/10 hover:text-white"
                      onClick={() => setCaptchaPanelOpen(false)}
                      type="button"
                    >
                      关闭
                    </button>
                    <button
                      className="focus-ring rounded-full bg-mint px-4 py-2 font-semibold text-ink hover:bg-volt disabled:opacity-60"
                      disabled={!captcha || captchaSelections.length < captcha.requiredSelections || captchaVerifying}
                      onClick={() => void checkCaptchaRound()}
                      type="button"
                    >
                      {captchaVerifying ? "检查中..." : "检查"}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          ) : null}
          <div className="flex justify-end">
            <Link className="text-sm text-white/56 hover:text-mint" href="/forgot-password">
              忘记密码？
            </Link>
          </div>
          {message ? (
            <p
              aria-live="polite"
              className="rounded-2xl border border-ember/40 bg-ember/10 p-3 text-sm text-ember"
              role="alert"
            >
              {message}
            </p>
          ) : null}
          <button
            className="focus-ring inline-flex w-full items-center justify-center gap-2 rounded-full bg-mint px-5 py-3 font-semibold text-ink transition-colors duration-200 hover:bg-volt disabled:opacity-60"
            type="submit"
            disabled={
              loading ||
              captchaConfigLoading ||
              !captchaConfig ||
              !email.trim() ||
              !password ||
              (turnstileEnabled
                ? !turnstileToken && !loginRetryAvailable
                : captchaLoading ||
                  !acceptLoginRules ||
                  (!loginRetryAvailable && captchaVerificationIds.length < requiredCaptchaRounds))
            }
          >
            <LogIn className="size-4" aria-hidden="true" />
            {loading ? "登录中..." : "登录"}
          </button>
          <p className="text-center text-sm text-white/56">
            还没有账号？{" "}
            <Link
              className="text-mint hover:text-volt"
              href={requestedNextPath ? `/register?next=${encodeURIComponent(requestedNextPath)}` : "/register"}
            >
              注册
            </Link>
          </p>
        </form>
      </section>
    </main>
  );
}

function validateLoginForm(
  email: string,
  password: string,
  options: {
    turnstileEnabled: boolean;
    turnstileToken: string;
    captchaVerificationIds: string[];
    loginRetryAvailable: boolean;
    acceptLoginRules: boolean;
  }
): string | null {
  const normalizedEmail = email.trim();
  if (!normalizedEmail) {
    return "请输入邮箱。";
  }
  if (normalizedEmail.length > 254 || !isEmailLike(normalizedEmail)) {
    return "请输入有效的邮箱地址。";
  }
  if (!password) {
    return "请输入密码。";
  }
  if (password.length > 128) {
    return "密码长度不能超过 128 位。";
  }
  if (options.turnstileEnabled) {
    if (!options.turnstileToken && !options.loginRetryAvailable) {
      return "请先完成人机验证。";
    }
    return null;
  }
  if (!options.acceptLoginRules) {
    return "请先阅读并勾选登录安全准则。";
  }
  if (!options.loginRetryAvailable && options.captchaVerificationIds.length < requiredCaptchaRounds) {
    return `请先完成 ${requiredCaptchaRounds} 次图片验证。`;
  }
  return null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isEmailLike(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function safeNextPath(value: string | null): string | null {
  if (
    !value ||
    value.length > 2048 ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\") ||
    [...value].some((char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127)
  ) {
    return null;
  }
  return value;
}

function resolveLoginDestination(role: "USER" | "ADMIN", requestedPath: string | null): string {
  const nextPath = safeNextPath(requestedPath);
  if (nextPath && !(role === "USER" && isAdminPath(nextPath))) {
    return nextPath;
  }
  return role === "ADMIN" ? "/admin" : "/chat";
}

function isAdminPath(path: string): boolean {
  const pathname = path.split(/[?#]/, 1)[0] ?? "";
  try {
    const decodedPathname = decodeURIComponent(pathname);
    return decodedPathname === "/admin" || decodedPathname.startsWith("/admin/");
  } catch {
    return false;
  }
}
