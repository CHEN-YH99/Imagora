import type { GeneratedImage, Task } from "../../lib/api";

export const CHAT_GENERATED_IMAGE_DRAG_TYPE = "application/x-imagora-generated-image";

export function mergeChatTasks(current: Task[], incoming: Task[]): Task[] {
  const tasks = new Map(current.map((task) => [task.id, task]));
  for (const task of incoming) {
    const previous = tasks.get(task.id);
    if (
      previous &&
      (Date.parse(task.updatedAt) < Date.parse(previous.updatedAt) ||
        (task.progress?.sequence ?? 0) < (previous.progress?.sequence ?? 0))
    )
      continue;
    tasks.set(task.id, task);
  }
  return [...tasks.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export function buildReferenceImageLabels(tasks: Task[]) {
  const labels = new Map<string, string>();
  for (const task of tasks) {
    if (task.referenceImageId && !labels.has(task.referenceImageId)) {
      labels.set(task.referenceImageId, `图片${labels.size + 1}`);
    }
  }
  return labels;
}

export function mergeChatImages(current: GeneratedImage[], incoming: GeneratedImage[], replacedTaskIds: string[] = []) {
  const replaced = new Set(replacedTaskIds);
  const images = new Map(current.filter((image) => !replaced.has(image.taskId)).map((image) => [image.id, image]));
  for (const image of incoming) if (!image.deletedAt && image.visibility !== "HIDDEN") images.set(image.id, image);
  return [...images.values()];
}

export function chatPath(conversationId?: string | null) {
  return conversationId ? `/chat/${encodeURIComponent(conversationId)}` : "/chat";
}

export function isActiveChatTask(task: Task) {
  return task.status === "PENDING" || task.status === "RUNNING";
}

export function readChatDraft(key: string): string {
  try {
    return sessionStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function saveChatDraft(key: string, value: string) {
  try {
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  } catch {
    /* 私密模式仍可创作。 */
  }
}

export function deepPromptTargetKey(userId: string | undefined, scope: string | null) {
  return `imagora:deepprompt-target:${userId ?? "guest"}:${scope ?? "new"}`;
}

export function readDeepPromptTarget(userId: string | undefined, scope: string | null): string {
  return readChatDraft(deepPromptTargetKey(userId, scope)).trim();
}

export function saveDeepPromptTarget(userId: string | undefined, scope: string | null, promptId: string) {
  saveChatDraft(deepPromptTargetKey(userId, scope), promptId.trim());
}
