"use client";

import { memo, useEffect, useRef, useState } from "react";
import { Clock3 } from "lucide-react";
import { apiFetch, type GeneratedImage, type GenerationWaitEstimate, type Task } from "../../../lib/api";
import {
  isTerminalTaskStatus,
  isGenerationProgressStale,
  resolveGenerationElapsedSeconds,
  resolveGenerationProgress,
  resolveImageProgressLabel,
  resolveImageProgressStages
} from "../generationState";

export const GenerationTaskActivity = memo(function GenerationTaskActivity({
  task,
  images,
  quantity
}: {
  task: Task | null;
  images: GeneratedImage[];
  quantity: number;
}) {
  const [now, setNow] = useState<number | null>(null);
  const [waitEstimate, setWaitEstimate] = useState<GenerationWaitEstimate | null>(null);
  const active = Boolean(task && !isTerminalTaskStatus(task.status));
  useEffect(() => {
    const update = () => setNow(Date.now());
    update();
    if (!active) return;
    const interval = window.setInterval(update, 1000);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", update);
    };
  }, [task?.id, active]);

  useEffect(() => {
    if (!task || task.status !== "PENDING") {
      setWaitEstimate(null);
      return;
    }

    const controller = new AbortController();
    let current = true;
    let fetching = false;
    setWaitEstimate(null);
    const refresh = async () => {
      if (fetching || document.visibilityState !== "visible") return;
      fetching = true;
      try {
        const result = await apiFetch<GenerationWaitEstimate>(
          `/api/generation/tasks/${encodeURIComponent(task.id)}/wait-estimate`,
          { signal: controller.signal }
        );
        if (current) setWaitEstimate(result);
      } catch {
        // 估算不可用时保留队列状态，任务状态仍由实时任务流更新。
      } finally {
        fetching = false;
      }
    };
    void refresh();
    const interval = window.setInterval(() => void refresh(), 15_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      current = false;
      controller.abort();
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [task?.id, task?.status]);

  const progress = resolveGenerationProgress(task, images, quantity);
  const seconds = now === null ? null : resolveGenerationElapsedSeconds(task, now);
  const progressStale = now !== null && isGenerationProgressStale(task, now);
  const duration =
    seconds === null
      ? null
      : `${Math.floor(seconds / 60)
          .toString()
          .padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`;
  return (
    <section aria-label="任务进度" className="mb-4 space-y-2 border-b border-white/10 pb-4 text-xs leading-5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <p className="font-medium text-mint" role="status">
          {progress.label}
        </p>
        {duration ? (
          <span
            aria-label="任务已用时间"
            aria-live="off"
            className="inline-flex items-center gap-1.5 tabular-nums text-white/60"
          >
            <Clock3 className="size-3.5" aria-hidden="true" />
            {task?.status === "PENDING" ? "已等待" : "已用时"} {duration}
          </span>
        ) : null}
      </div>
      <p className="text-white/60">{progress.detail}</p>
      {progressStale ? (
        <p className="text-white/65" role="status">
          模型暂时没有新的进度回报，仍在处理，任务没有失败。服务端状态和结果会自动更新。
        </p>
      ) : null}
      {task?.status === "PENDING" && waitEstimate && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-white/75" aria-live="off">
          {waitEstimate.queuePosition !== null && (
            <span>
              整体队列第 {waitEstimate.queuePosition} 位
              {waitEstimate.queuePosition > 1
                ? `，前面还有 ${waitEstimate.queuePosition - 1} 个任务`
                : "，前面没有排队任务"}
            </span>
          )}
          {waitEstimate.remainingWaitMinutes ? (
            <span>
              历史剩余等待中位数约 {waitEstimate.remainingWaitMinutes.typical} 分钟，P90 约{" "}
              {waitEstimate.remainingWaitMinutes.slower} 分钟（{waitEstimate.sampleCount} 个同模型与线路样本）
            </span>
          ) : (
            <span>排队中</span>
          )}
        </div>
      )}
      {active ? (
        <p aria-live="polite" aria-atomic="true" className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums text-white/75">
          <span>
            {progress.generatedImages === null
              ? "接收数量待同步"
              : `已接收 ${progress.generatedImages} / ${progress.totalImages} 张`}
          </span>
          {progress.savedImages !== null ? (
            <span>
              已保存 {progress.savedImages} / {progress.totalImages} 张
            </span>
          ) : null}
        </p>
      ) : null}
    </section>
  );
});

export const GenerationProcessingPlaceholder = memo(function GenerationProcessingPlaceholder({
  index,
  processingAspectRatio,
  task
}: {
  index: number;
  processingAspectRatio: string;
  task: Task | null;
}) {
  const label = resolveImageProgressLabel(task, index);
  const stages = resolveImageProgressStages(task, index);
  const processing = stages.some((stage) => stage.state === "active");

  return (
    <div
      aria-label={`第 ${index + 1} 张图片正在生成`}
      className="generation-processing-card relative flex w-full items-center justify-center overflow-hidden rounded-lg"
      data-processing={processing ? "active" : "idle"}
      role="status"
      style={{ aspectRatio: processingAspectRatio }}
    >
      <span aria-hidden="true" className="generation-processing-atmosphere" />
      <span aria-hidden="true" className="generation-processing-ripples" />
      <span aria-hidden="true" className="generation-processing-orbits" />
      <span aria-hidden="true" className="generation-processing-core-glow" />
      <p className="absolute inset-x-3 top-2.5 z-10 flex items-center gap-2 text-xs text-white/80">
        <span className="shrink-0 text-white/55">第 {index + 1} 张</span>
        <span>{label}</span>
      </p>
      <FluidCore active={processing} />
    </div>
  );
});

function FluidCore({ active }: { active: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    drawFluidCore(ctx, 0);
    if (!active) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let visible = false;
    let frame = 0;
    let last = 0;
    const animate = (time: number) => {
      if (time - last >= 1000 / 30 - 1) {
        drawFluidCore(ctx, time);
        last = time;
      }
      frame = requestAnimationFrame(animate);
    };
    const sync = () => {
      cancelAnimationFrame(frame);
      if (visible && !reducedMotion.matches) frame = requestAnimationFrame(animate);
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      sync();
    });
    observer.observe(canvas);
    reducedMotion.addEventListener("change", sync);
    return () => {
      observer.disconnect();
      reducedMotion.removeEventListener("change", sync);
      cancelAnimationFrame(frame);
    };
  }, [active]);

  return <canvas ref={ref} width={152} height={152} aria-hidden="true" />;
}

function drawFluidCore(ctx: CanvasRenderingContext2D, time: number) {
  const { sin, cos, PI } = Math;
  const phase = ((time % 6400) / 6400) * 2 * PI;
  const radius = 17 + 1.1 * sin(2 * phase);
  const x = cos(2 * phase - 0.8);
  const y = sin(2 * phase - 0.8);

  ctx.save();
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.translate(ctx.canvas.width / 2, ctx.canvas.height / 2);
  ctx.scale(2, 2);
  ctx.lineJoin = "round";
  const glow = (cx: number, cy: number, width: number, height: number, color: string, opacity: number) => {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(width, height);
    const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    gradient.addColorStop(0, color);
    gradient.addColorStop(0.45, `${color}82`);
    gradient.addColorStop(1, `${color}00`);
    ctx.fillStyle = gradient;
    ctx.globalAlpha = opacity;
    ctx.fillRect(-1, -1, 2, 2);
    ctx.restore();
  };
  glow(0, 0, 37, 35, "#3a96ed", 0.15);
  glow(-4, -5, 25, 23, "#68fbcf", 0.17);

  ctx.globalCompositeOperation = "lighter";
  const ink = ctx.createLinearGradient(-22 * x, -22 * y, 22 * x, 22 * y);
  ink.addColorStop(0, "#8c85ff");
  ink.addColorStop(0.36, "#388aff");
  ink.addColorStop(0.68, "#27d8c3");
  ink.addColorStop(1, "#a8ffda");
  ctx.strokeStyle = ctx.fillStyle = ink;

  // 各层轮廓错相起伏，叠加处自然变亮，首尾两层勾出边缘。
  for (let layer = 0; layer <= 25; layer++) {
    const depth = layer / 25;
    ctx.beginPath();
    for (let i = 0; i < 80; i++) {
      const angle = (2 * PI * i) / 80;
      const r =
        radius +
        2.3 * sin(3 * angle - 2 * phase + 3.4 * depth) +
        2.6 * cos(2 * angle + phase + 3.6 * depth) +
        2.6 * sin(2 * PI * depth + angle + phase) -
        2 * depth;
      ctx.lineTo(r * cos(angle), r * sin(angle));
    }
    ctx.closePath();
    const edge = layer === 0 || layer === 25;
    ctx.lineWidth = edge ? 1.12 : 0.92;
    ctx.globalAlpha = edge ? 0.72 : 0.145;
    ctx.stroke();
    ctx.globalAlpha = 0.008;
    ctx.fill();
  }
  glow(15 * x, 15 * y, 9, 9, "#71ffd4", 0.39);
  ctx.restore();
}
