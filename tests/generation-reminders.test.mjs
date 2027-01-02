import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

const root = process.cwd();

test("generation reminder tracking survives updates and drops terminal tasks", () => {
  const script = String.raw`
    import assert from "node:assert/strict";
    import {
      markGenerationTaskReminded,
      readGenerationReminderPreferences,
      readTrackedGenerationTasks,
      trackGenerationTask,
      untrackGenerationTask,
      writeGenerationReminderPreferences
    } from "./apps/web/lib/generationReminders.ts";

    const values = new Map();
    const storage = {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: (key) => values.delete(key)
    };

    assert.deepEqual(readTrackedGenerationTasks(storage), []);
    const events = [];
    globalThis.window = { dispatchEvent: (event) => events.push(event.type) };
    trackGenerationTask({ id: "task-1", status: "PENDING" }, storage);
    assert.deepEqual(readTrackedGenerationTasks(storage), ["task-1"]);
    assert.deepEqual(events, ["imagora:generation-reminders-changed"]);
    trackGenerationTask({ id: "task-1", status: "RUNNING" }, storage);
    assert.deepEqual(readTrackedGenerationTasks(storage), ["task-1"]);
    trackGenerationTask({ id: "task-1", status: "SUCCEEDED" }, storage);
    assert.deepEqual(readTrackedGenerationTasks(storage), []);
    trackGenerationTask({ id: "task-2", status: "RUNNING" }, storage);
    untrackGenerationTask("task-2", storage);
    assert.deepEqual(readTrackedGenerationTasks(storage), []);
    trackGenerationTask({ id: "history-task", status: "SUCCEEDED" }, storage);
    assert.deepEqual(readTrackedGenerationTasks(storage), []);
    assert.equal(markGenerationTaskReminded("task-1", storage), true);
    assert.equal(markGenerationTaskReminded("task-1", storage), false);

    assert.deepEqual(readGenerationReminderPreferences(storage), { inAppEnabled: true, browserEnabled: false });
    writeGenerationReminderPreferences({ inAppEnabled: false, browserEnabled: true }, storage);
    assert.deepEqual(readGenerationReminderPreferences(storage), { inAppEnabled: false, browserEnabled: true });
    values.set("imagora:generation-reminders:tasks", "not-json");
    assert.deepEqual(readTrackedGenerationTasks(storage), []);
  `;

  execFileSync("node", ["node_modules/tsx/dist/cli.mjs", "-e", script], { cwd: root, stdio: "pipe" });
  assert.ok(true);
});

test("newly accepted chat tasks seed root tracking without restoring task history into it", () => {
  const composer = execFileSync(
    "node",
    ["-e", "process.stdout.write(require('node:fs').readFileSync('apps/web/app/chat/useChatComposer.ts', 'utf8'))"],
    {
      cwd: root,
      encoding: "utf8"
    }
  );
  const session = execFileSync(
    "node",
    ["-e", "process.stdout.write(require('node:fs').readFileSync('apps/web/app/chat/useChatSession.ts', 'utf8'))"],
    {
      cwd: root,
      encoding: "utf8"
    }
  );

  assert.match(composer, /import \{ trackGenerationTask \} from "\.\.\/\.\.\/lib\/generationReminders"/);
  assert.match(
    composer,
    /const result = await apiFetch<\{ task: Task; balanceAfter: number \}>\(path,[\s\S]*?trackGenerationTask\(result\.task\)/
  );
  assert.doesNotMatch(session, /trackGenerationTask|generation-reminders/);

  const center = execFileSync(
    "node",
    [
      "-e",
      "process.stdout.write(require('node:fs').readFileSync('apps/web/components/GenerationReminderCenter.tsx', 'utf8'))"
    ],
    {
      cwd: root,
      encoding: "utf8"
    }
  );
  const settings = execFileSync(
    "node",
    [
      "-e",
      "process.stdout.write(require('node:fs').readFileSync('apps/web/components/GenerationReminderSettings.tsx', 'utf8'))"
    ],
    {
      cwd: root,
      encoding: "utf8"
    }
  );
  assert.match(center, /window\.addEventListener\(GENERATION_REMINDERS_CHANGED_EVENT, syncMonitors\)/);
  assert.match(center, /untrackGenerationTask\(taskId\)/);
  assert.match(settings, /onClick=\{\(\) => \{[\s\S]*enableBrowserNotifications\(\)/);
  assert.equal((settings.match(/Notification\.requestPermission\(\)/g) ?? []).length, 1);
});
