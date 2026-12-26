import { api } from "../../../src/http/ui/contract.js";
import type { TaskRow } from "../../../src/http/ui/types.js";
import { call } from "../lib/api.js";
import { keys, useAction, useTasks } from "../lib/queries.js";
import { sessionHref } from "../lib/route.js";
import { Ago } from "./Ago.js";
import { useConfirm } from "./ConfirmDialog.js";
import { ErrorState } from "./ErrorState.js";
import { Badge, Button, Panel } from "./primitives.js";

/** Only what needs a look is a badge. */
function State({ task }: { task: TaskRow }) {
  if (task.state === "approval") return <Badge tone="warn">needs your approval</Badge>;
  if (task.state === "failed") return <Badge tone="bad">failed</Badge>;
  if (task.dueAt)
    return (
      <span className="nowrap">
        continues <Ago at={task.dueAt} />
      </span>
    );
  return task.state;
}

function Task({ task }: { task: TaskRow }) {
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
  return (
    <li>
      <div className="row">
        <h3 className="row-title">
          <a className="row-cover" href={sessionHref(task.sessionKey)}>
            {task.goal || task.id}
          </a>
        </h3>
        <p className="row-side">
          <State task={task} />
          {task.open ? (
            <Button
              size="small"
              disabled={stop.isPending}
              aria-label={`Stop task: ${task.goal}`}
              onClick={() => void ask()}
            >
              Stop
            </Button>
          ) : null}
        </p>
        <span className="chevron" aria-hidden="true" />
      </div>
    </li>
  );
}

/** Open background tasks with a stop button, then the last few that ended. Nothing when there are none. */
export function TaskList() {
  const query = useTasks();
  if (query.isError && !query.data) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  const tasks = query.data?.tasks ?? [];
  if (tasks.length === 0) return null;
  const shown = [...tasks.filter((task) => task.open), ...tasks.filter((task) => !task.open).slice(0, 5)];
  return (
    <Panel title="Background tasks" id="tasks" flush>
      <ul className="rows">
        {shown.map((task) => (
          <Task key={task.id} task={task} />
        ))}
      </ul>
    </Panel>
  );
}
