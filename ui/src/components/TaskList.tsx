import { api } from "../../../src/http/ui/contract.js";
import type { TaskRow, TaskState } from "../../../src/http/ui/types.js";
import { call } from "../lib/api.js";
import type { Tone } from "../lib/format.js";
import { keys, useAction, useTasks } from "../lib/queries.js";
import { sessionHref } from "../lib/route.js";
import { Ago } from "./Ago.js";
import { useConfirm } from "./ConfirmDialog.js";
import { QueryView } from "./ErrorState.js";
import { Badge, Button, EmptyState, Panel } from "./primitives.js";

const STATES: Record<TaskState, { label: string; tone: Tone }> = {
  running: { label: "running", tone: "info" },
  approval: { label: "needs your approval", tone: "warn" },
  queued: { label: "queued", tone: "neutral" },
  waiting: { label: "waiting", tone: "neutral" },
  done: { label: "done", tone: "ok" },
  failed: { label: "failed", tone: "bad" },
  stopped: { label: "stopped", tone: "neutral" },
};

function TaskCard({ task }: { task: TaskRow }) {
  const confirm = useConfirm();
  const stop = useAction({
    run: () => call(api.stopTask, { params: { id: task.id } }),
    success: "Task stopped",
    invalidates: [keys.tasks, keys.approvals, keys.schedules, ["events"]],
  });
  const ask = async () => {
    const ok = await confirm({
      title: "Stop this task?",
      body: "Its queued work, follow-ups and approval requests are dropped, and so are any tasks it started. An action already under way may still finish. This cannot be undone.",
      confirm: "Stop task",
      tone: "danger",
    });
    if (ok) stop.mutate(undefined);
  };
  const { label, tone } = STATES[task.state];
  return (
    <article className="run">
      <div className="run-head">
        <a className="run-key wrap" href={sessionHref(task.sessionKey)}>
          {task.goal || task.id}
        </a>
        <Badge tone={tone}>{label}</Badge>
      </div>
      <p className="run-facts">
        <span>{task.agent}</span>
        <span>
          started <Ago at={task.createdAt} />
        </span>
        {task.dueAt ? (
          <span>
            continues <Ago at={task.dueAt} />
          </span>
        ) : (
          <span>
            last active <Ago at={task.updatedAt} />
          </span>
        )}
        {task.parentSessionKey ? (
          <span>
            from{" "}
            <a className="wrap" href={sessionHref(task.parentSessionKey)}>
              {task.parentSessionKey}
            </a>
          </span>
        ) : null}
      </p>
      {task.open ? (
        <div>
          <Button
            size="small"
            variant="danger"
            disabled={stop.isPending}
            aria-label={`Stop task: ${task.goal}`}
            onClick={() => void ask()}
          >
            Stop
          </Button>
        </div>
      ) : null}
    </article>
  );
}

/** Open background tasks with a stop button, then the last few that ended. */
function Tasks({ tasks }: { tasks: readonly TaskRow[] }) {
  if (tasks.length === 0)
    return <EmptyState>No background tasks. The agent starts one for work that should go on by itself.</EmptyState>;
  const shown = [...tasks.filter((task) => task.open), ...tasks.filter((task) => !task.open).slice(0, 5)];
  return (
    <div className="runs">
      {shown.map((task) => (
        <TaskCard key={task.id} task={task} />
      ))}
    </div>
  );
}

export function TaskList() {
  const tasks = useTasks();
  return (
    <Panel title="Background tasks" id="tasks">
      <QueryView query={tasks}>{(data) => <Tasks tasks={data.tasks} />}</QueryView>
    </Panel>
  );
}
