export type GenerationReminderPreferences = {
  inAppEnabled: boolean;
  browserEnabled: boolean;
};

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const trackedTasksKey = "imagora:generation-reminders:tasks";
const remindedTasksKey = "imagora:generation-reminders:seen";
const preferencesKey = "imagora:generation-reminders:preferences";

export const GENERATION_REMINDERS_CHANGED_EVENT = "imagora:generation-reminders-changed";

export function readTrackedGenerationTasks(storage = getStorage()): string[] {
  if (!storage) return [];
  try {
    const value: unknown = JSON.parse(storage.getItem(trackedTasksKey) ?? "[]");
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0))];
  } catch {
    return [];
  }
}

export function trackGenerationTask(task: { id: string; status: string }, storage = getStorage()): void {
  if (!storage) return;
  const tasks = readTrackedGenerationTasks(storage).filter((taskId) => taskId !== task.id);
  if (task.status === "PENDING" || task.status === "RUNNING") {
    tasks.push(task.id);
  }
  writeTrackedTasks(tasks, storage);
}

export function untrackGenerationTask(taskId: string, storage = getStorage()): void {
  if (!storage) return;
  writeTrackedTasks(
    readTrackedGenerationTasks(storage).filter((trackedTaskId) => trackedTaskId !== taskId),
    storage
  );
}

export function markGenerationTaskReminded(taskId: string, storage = getStorage()): boolean {
  if (!storage) return false;
  try {
    const value: unknown = JSON.parse(storage.getItem(remindedTasksKey) ?? "[]");
    const ids = Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
    if (ids.includes(taskId)) return false;
    storage.setItem(remindedTasksKey, JSON.stringify([...ids.slice(-99), taskId]));
    return true;
  } catch {
    return false;
  }
}

export function readGenerationReminderPreferences(storage = getStorage()): GenerationReminderPreferences {
  if (!storage) return { inAppEnabled: true, browserEnabled: false };
  try {
    const value: unknown = JSON.parse(storage.getItem(preferencesKey) ?? "null");
    if (typeof value !== "object" || value === null || Array.isArray(value))
      return { inAppEnabled: true, browserEnabled: false };
    const preferences = value as Partial<GenerationReminderPreferences>;
    return {
      inAppEnabled: preferences.inAppEnabled !== false,
      browserEnabled: preferences.browserEnabled === true
    };
  } catch {
    return { inAppEnabled: true, browserEnabled: false };
  }
}

export function writeGenerationReminderPreferences(
  preferences: GenerationReminderPreferences,
  storage = getStorage()
): void {
  if (!storage) return;
  try {
    storage.setItem(preferencesKey, JSON.stringify(preferences));
  } catch {
    // Reminder preferences are best-effort when browser storage is unavailable.
  }
}

function writeTrackedTasks(tasks: string[], storage: StorageLike): void {
  try {
    storage.setItem(trackedTasksKey, JSON.stringify(tasks));
    if (typeof window !== "undefined") window.dispatchEvent(new Event(GENERATION_REMINDERS_CHANGED_EVENT));
  } catch {
    // Task state remains available from the server when browser storage is unavailable.
  }
}

function getStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
