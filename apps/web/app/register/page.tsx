"use client";

import { type ClipboardEvent, type FormEvent, Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { UserPlus } from "lucide-react";
import { getCaptchaConfig, register, type CaptchaConfig } from "../../lib/api";
import { PasswordInput } from "../../components/PasswordInput";
import { TurnstileWidget } from "../../components/TurnstileWidget";

export default function RegisterPage() {
  return (
    <Suspense
      fallback={
        <main className="flex min-h-screen items-center justify-center bg-ink px-4 text-white">
          <p className="text-sm text-white/60">加载中...</p>
        </main>
      }
    >
      <RegisterForm />
    </Suspense>
  );
}

function RegisterForm() {
  const searchParams = useSearchParams();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(false);
  const [registered, setRegistered] = useState(false);
  const [emailDelivered, setEmailDelivered] = useState(true);
  const [captchaConfig, setCaptchaConfig] = useState<CaptchaConfig | null>(null);
  const [captchaConfigLoading, setCaptchaConfigLoading] = useState(true);
  const [captchaConfigReloadKey, setCaptchaConfigReloadKey] = useState(0);
  const [turnstileToken, setTurnstileToken] = useState("");
  const [turnstileResetKey, setTurnstileResetKey] = useState(0);

  const fromDemo = searchParams.get("from") === "demo";
  const nextPath = safeLocalNextPath(searchParams.get("next"));
  const turnstileEnabled = captchaConfig?.turnstile.enabled ?? false;

  useEffect(() => {
    let cancelled = false;
    getCaptchaConfig()
      .then((config) => {
        if (!cancelled) {
          setCaptchaConfig(config);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCaptchaConfig(null);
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
    setTurnstileToken("");
    setMessage("");
    setCaptchaConfigReloadKey((key) => key + 1);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!captchaConfig || captchaConfigLoading) {
      setMessage("请先加载人机验证配置。");
      return;
    }
    const validationMessage = validateRegisterForm(email, password, confirmPassword);
    if (validationMessage) {
      setMessage(validationMessage);
      return;
    }
    if (!inviteCode.trim()) {
      setMessage("请输入管理员分发的邀请码。");
      return;
    }
    if (turnstileEnabled && !turnstileToken) {
      setMessage("请先完成人机验证。");
      return;
    }

    setLoading(true);
    setMessage("");
    try {
      const result = await register(email.trim().toLowerCase(), password, inviteCode, {
        ...(turnstileEnabled ? { turnstileToken } : {}),
        ...(nextPath ? { next: nextPath } : {})
      });
      setEmailDelivered(result.emailDelivered);
      setRegistered(true);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "注册失败，请检查信息后重试。");
      if (turnstileEnabled) {
        setTurnstileToken("");
        setTurnstileResetKey((key) => key + 1);
      }
    } finally {
      setLoading(false);
    }
  }

  function handleConfirmPasswordPaste(event: ClipboardEvent<HTMLInputElement>) {
    event.preventDefault();
    setMessage("请手动输入确认密码，避免复制错误。");
  }

  if (registered) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-ink px-4 text-white">
        <section className="w-full max-w-md rounded-[1.5rem] border border-white/12 bg-white/7 p-6 text-center">
          <div className="mx-auto flex size-12 items-center justify-center rounded-full bg-mint/20 text-2xl text-mint">
            ✓
          </div>
          <h1 className="mt-4 text-2xl font-semibold">账号创建成功</h1>
          {emailDelivered ? (
            <p className="mt-3 text-sm leading-6 text-white/70">
              我们已向 <span className="font-medium text-white">{email.trim().toLowerCase()}</span>{" "}
              发送了验证邮件。请点击邮件中的链接验证邮箱，再用邮箱和密码登录。
            </p>
          ) : (
            <p className="mt-3 rounded-2xl border border-ember/40 bg-ember/10 p-3 text-sm leading-6 text-ember">
              账号已创建，但验证邮件发送失败。请登录后在个人中心重新发送验证邮件。
            </p>
          )}
          <div className="mt-6 flex flex-col gap-3">
            <Link
              className="focus-ring inline-flex w-full items-center justify-center rounded-full bg-mint px-5 py-3 font-semibold text-ink hover:bg-volt"
              href={nextPath ? `/login?next=${encodeURIComponent(nextPath)}` : "/login"}
            >
              前往登录
            </Link>
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-ink px-4 text-white">
      <section className="w-full max-w-md rounded-[1.5rem] border border-white/12 bg-white/7 p-6">
        <Link className="focus-ring text-sm text-white/70 hover:text-white" href="/">
          返回 Imagora
        </Link>
        <h1 className="mt-6 text-3xl font-semibold">创建账号</h1>
        {fromDemo ? (
          <div className="mt-3 rounded-2xl border border-mint/30 bg-mint/8 px-4 py-3">
            <p className="text-sm text-white/80">请使用管理员发放的邀请码注册。你的当前预设会在本标签页内保留。</p>
          </div>
        ) : (
          <p className="mt-2 text-sm leading-6 text-white/62">请向管理员领取邀请码，注册成功后可获得 120 积分。</p>
        )}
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
              autoComplete="new-password"
              maxLength={128}
              minLength={12}
              required
            />
          </label>
          <label className="block text-sm text-white/70">
            确认密码
            <PasswordInput
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              onPaste={handleConfirmPasswordPaste}
              autoComplete="new-password"
              maxLength={128}
              minLength={12}
              required
            />
          </label>
          <label className="block text-sm text-white/70">
            邀请码
            <input
              className="focus-ring mt-2 w-full rounded-2xl border border-white/12 bg-black/28 px-4 py-3 font-mono text-white placeholder:font-sans"
              value={inviteCode}
              onChange={(event) => setInviteCode(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              maxLength={64}
              placeholder="输入管理员发放的邀请码"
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
            <div className="flex flex-col gap-2">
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
                  setTurnstileToken("");
                  setMessage("");
                  setTurnstileResetKey((key) => key + 1);
                }}
                type="button"
              >
                重新验证
              </button>
            </div>
          ) : null}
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
              !confirmPassword ||
              !inviteCode.trim() ||
              (turnstileEnabled && !turnstileToken)
            }
          >
            <UserPlus className="size-4" aria-hidden="true" />
            {loading ? "创建中..." : "创建账号"}
          </button>
          <p className="text-center text-sm text-white/56">
            已有账号？{" "}
            <Link
              className="text-mint hover:text-volt"
              href={nextPath ? `/login?next=${encodeURIComponent(nextPath)}` : "/login"}
            >
              登录
            </Link>
          </p>
        </form>
      </section>
    </main>
  );
}

function safeLocalNextPath(value: string | null): string | null {
  if (
    !value ||
    value.length > 2048 ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\") ||
    [...value].some((char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127)
  )
    return null;
  return value;
}

function validateRegisterForm(email: string, password: string, confirmPassword: string): string | null {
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
  if (password.length < 12) {
    return "密码至少需要 12 位。";
  }
  if (password.length > 128) {
    return "密码长度不能超过 128 位。";
  }
  if (password.trim() !== password) {
    return "密码开头和结尾不能包含空格。";
  }
  if (hasControlCharacter(password)) {
    return "密码包含不支持的字符。";
  }
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    return "密码需要同时包含字母和数字。";
  }
  if (commonPasswordBlocklist.has(normalizePasswordForBlocklist(password))) {
    return "密码过于常见，请更换更安全的密码。";
  }
  const emailName = normalizedEmail.split("@")[0]?.toLowerCase() ?? "";
  if (emailName.length >= 4 && password.toLowerCase().includes(emailName)) {
    return "密码不能包含邮箱名称。";
  }
  if (!confirmPassword) {
    return "请再次输入密码。";
  }
  if (password !== confirmPassword) {
    return "两次输入的密码不一致。";
  }
  return null;
}

function isEmailLike(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

const commonPasswordBlocklist = new Set([
  "123456",
  "12345678",
  "123456789",
  "imagora",
  "imagora123",
  "password",
  "password123",
  "qwerty123"
]);

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

function normalizePasswordForBlocklist(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}
