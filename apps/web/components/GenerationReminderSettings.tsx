"use client";

import { useEffect, useRef, useState } from "react";
import { Bell, BellOff } from "lucide-react";
import {
  readGenerationReminderPreferences,
  writeGenerationReminderPreferences,
  type GenerationReminderPreferences
} from "../lib/generationReminders";

export function GenerationReminderSettings() {
  const [preferences, setPreferences] = useState<GenerationReminderPreferences>({
    inAppEnabled: true,
    browserEnabled: false
  });
  const preferencesRef = useRef(preferences);
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">("default");
  const [message, setMessage] = useState("");

  useEffect(() => {
    const stored = readGenerationReminderPreferences();
    preferencesRef.current = stored;
    setPreferences(stored);
    setPermission(typeof Notification === "undefined" ? "unsupported" : Notification.permission);
  }, []);

  function updatePreferences(patch: Partial<GenerationReminderPreferences>) {
    const next = { ...preferencesRef.current, ...patch };
    preferencesRef.current = next;
    setPreferences(next);
    writeGenerationReminderPreferences(next);
    setMessage("");
  }

  async function enableBrowserNotifications() {
    if (typeof Notification === "undefined") {
      setMessage("当前浏览器不支持通知。");
      return;
    }
    if (Notification.permission === "denied") {
      setPermission("denied");
      setMessage("浏览器已拒绝通知权限，请在站点设置中修改。");
      return;
    }
    try {
      const nextPermission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
      setPermission(nextPermission);
      if (nextPermission === "granted") {
        updatePreferences({ browserEnabled: true });
        setMessage("浏览器完成提醒已开启。");
      } else {
        setMessage("未开启浏览器通知，站内提醒设置不受影响。");
      }
    } catch {
      setMessage("浏览器暂时无法开启通知，请检查站点权限设置。");
    }
  }

  const browserUnavailable = permission === "unsupported";
  const browserDenied = permission === "denied";
  const browserNotificationsOn = preferences.browserEnabled && permission === "granted";

  return (
    <details className="relative">
      <summary
        aria-label="完成提醒设置"
        className="focus-ring flex size-10 cursor-pointer list-none items-center justify-center rounded-full border border-white/10 text-white/72 transition-colors hover:bg-white/10 hover:text-white [&::-webkit-details-marker]:hidden"
        title="完成提醒设置"
      >
        {preferences.inAppEnabled || browserNotificationsOn ? (
          <Bell className="size-4" aria-hidden="true" />
        ) : (
          <BellOff className="size-4" aria-hidden="true" />
        )}
      </summary>
      <div className="absolute right-0 top-12 z-50 w-72 border border-white/12 bg-ink p-4 shadow-2xl">
        <h2 className="text-sm font-semibold text-white">完成提醒</h2>
        <label className="mt-4 flex cursor-pointer items-center justify-between gap-4 text-sm text-white/80">
          <span>站内完成提醒</span>
          <input
            aria-label="站内完成提醒"
            checked={preferences.inAppEnabled}
            className="size-4 accent-mint"
            onChange={(event) => updatePreferences({ inAppEnabled: event.target.checked })}
            role="switch"
            type="checkbox"
          />
        </label>
        <div className="mt-4 border-t border-white/10 pt-4">
          <p className="text-sm text-white/80">浏览器通知</p>
          <button
            className="focus-ring mt-2 w-full border border-white/12 px-3 py-2 text-left text-sm text-white/80 transition-colors hover:bg-white/8 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={browserUnavailable || browserDenied}
            onClick={() => {
              if (browserNotificationsOn) updatePreferences({ browserEnabled: false });
              else void enableBrowserNotifications();
            }}
            type="button"
          >
            {browserUnavailable
              ? "当前浏览器不支持"
              : browserDenied
                ? "权限已关闭，请在站点设置中修改"
                : browserNotificationsOn
                  ? "关闭浏览器通知"
                  : "开启浏览器通知"}
          </button>
          <p className="mt-2 text-xs leading-5 text-white/52">
            只有点击“开启浏览器通知”后才会请求系统权限。当前页面打开时使用站内提醒。
          </p>
        </div>
        {message && (
          <p className="mt-3 text-xs leading-5 text-white/70" role="status">
            {message}
          </p>
        )}
      </div>
    </details>
  );
}
