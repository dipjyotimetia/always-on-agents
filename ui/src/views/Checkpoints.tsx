import { useMemo, useState, type ReactNode } from "react";
import { api } from "../../../src/http/ui/contract.js";
import type {
  CheckpointDetail,
  CheckpointFile,
  CheckpointRow,
  CheckpointsResponse,
} from "../../../src/http/ui/types.js";
import { Ago } from "../components/Ago.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { QueryView } from "../components/ErrorState.js";
import { IconBack } from "../components/icons.js";
import { HelpTip } from "../components/HelpTip.js";
import { Button, Disclosure, EmptyState, Panel, ScreenSkeleton, Skeleton } from "../components/primitives.js";
import { call } from "../lib/api.js";
import { dateTime, plural } from "../lib/format.js";
import { selectRunning, useLiveState } from "../lib/live.js";
import { splitPatch, type PatchLine } from "../lib/patch.js";
import { keys, useAction, useCheckpoint, useCheckpoints } from "../lib/queries.js";
import { formatRoute, type ViewProps } from "../lib/route.js";
import { useListScroll } from "../lib/use-route.js";

/** What happened to a file since; that it changed is what the list is about. */
const CHANGES: Record<CheckpointFile["change"], string> = { added: "new", changed: "", deleted: "deleted" };

function CheckpointList({ data, selected }: { data: CheckpointsResponse; selected: string | null }) {
  return (
    <section className="panel split-list" aria-label="Checkpoints">
      <ul className="list">
        {data.checkpoints.map((row) => (
          <li key={row.id}>
            <a
              className="list-item"
              href={formatRoute({ view: "checkpoints", param: row.id })}
              aria-current={row.id === selected ? "true" : undefined}
            >
              <span className="list-title wrap">{title(row.label)}</span>
              <span className="list-meta">
                <Ago at={row.at} />
              </span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** "before write_file notes/a.md" reads as a title. */
function title(label: string): string {
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function Patch({ lines }: { lines: readonly PatchLine[] }) {
  return (
    <pre className="code patch">
      {lines.map((line) => (
        <span key={line.key} className={`patch-${line.kind}`}>
          {line.text}
          {"\n"}
        </span>
      ))}
    </pre>
  );
}

function FileChange({
  file,
  lines,
  open,
  onRestore,
  busy,
}: {
  file: CheckpointFile;
  lines: readonly PatchLine[] | undefined;
  open: boolean;
  onRestore(): void;
  busy: boolean;
}) {
  return (
    <li className="file-change">
      <Disclosure
        open={open}
        summary={
          <>
            <span className="mono wrap">{file.path}</span>
            {CHANGES[file.change] ? <span className="muted">{CHANGES[file.change]}</span> : null}
            {file.added === null ? null : (
              <span className="muted small nowrap">
                +{file.added} −{file.removed}
              </span>
            )}
          </>
        }
      >
        {lines?.length ? (
          <Patch lines={lines} />
        ) : (
          <p className="muted small">{file.added === null ? "Not a text file." : "The text is not shown here."}</p>
        )}
      </Disclosure>
      {/* A file the checkpoint does not have cannot be taken from it. */}
      {file.change === "added" ? null : (
        <Button size="small" disabled={busy} aria-label={`Restore ${file.path}`} onClick={onRestore}>
          Restore file
        </Button>
      )}
    </li>
  );
}

/** A few changes are shown at once; a long list opens closed. */
const OPEN_FILES = 4;

function Changes({ detail, children }: { detail: CheckpointDetail; children: ReactNode }) {
  const confirm = useConfirm();
  const running = useLiveState(selectRunning);
  const patches = useMemo(() => splitPatch(detail.patch ?? ""), [detail.patch]);
  const restore = useAction({
    run: (file: string | undefined) =>
      call(api.restoreCheckpoint, { params: { id: detail.id }, body: file === undefined ? {} : { file } }),
    success: (result, file) =>
      `Restored ${file ?? "the workspace"}${result.savedAs ? ". What was there before is the newest checkpoint now" : ""}`,
    invalidates: [keys.checkpoints],
  });
  const restorable = detail.files.filter((file) => file.change !== "added").length;
  const ask = async (file?: string) => {
    const ok = await confirm({
      title: file === undefined ? "Restore the whole workspace?" : `Restore ${file}?`,
      body: [
        file === undefined
          ? `Changed and deleted files go back to how they were on ${dateTime(detail.at)}. Files created since then stay.`
          : `It goes back to how it was on ${dateTime(detail.at)}.`,
        "The workspace as it is now is saved as a new checkpoint first, so you can undo this.",
        ...(running ? ["The agent is working right now and may change files again. Pause it first to be sure."] : []),
      ].join(" "),
      confirm: file === undefined ? "Restore workspace" : "Restore file",
    });
    if (ok) restore.mutate(file);
  };
  if (detail.files.length === 0)
    return <EmptyState action={children}>Nothing has changed since this checkpoint.</EmptyState>;
  return (
    <div className="stack-large">
      <div className="actions">
        <Button disabled={restore.isPending || restorable === 0} onClick={() => void ask()}>
          Restore the whole workspace
        </Button>
        {children}
      </div>
      {detail.patch === null ? <p className="muted">The changes are too large to show as text here.</p> : null}
      <ul className="file-changes">
        {detail.files.map((file) => (
          <FileChange
            key={file.path}
            file={file}
            open={detail.files.length <= OPEN_FILES}
            lines={patches.get(file.path)}
            busy={restore.isPending}
            onRestore={() => void ask(file.path)}
          />
        ))}
      </ul>
      {detail.moreFiles ? <p className="muted">{plural(detail.moreFiles, "more file")} not listed.</p> : null}
    </div>
  );
}

function Detail({
  row,
  id,
  workspace,
  onBack,
}: {
  row: CheckpointRow | undefined;
  id: string;
  workspace: string;
  onBack(): void;
}) {
  const detail = useCheckpoint(id);
  const known = detail.data ?? row;
  return (
    <section className="panel split-detail" aria-label={`Checkpoint ${id}`}>
      <header className="panel-head">
        <Button variant="ghost" size="small" className="back" icon={<IconBack />} onClick={onBack}>
          Back
        </Button>
        <h2 className="wrap" title={id}>
          {known ? title(known.label) : id}
        </h2>
        {known ? <p className="meta">{dateTime(known.at)}</p> : null}
      </header>
      <div className="panel-body">
        <QueryView query={detail} skeleton={<Skeleton lines={6} />}>
          {(data) => (
            <Changes detail={data}>
              <Button variant="ghost" disabled={detail.isFetching} onClick={() => void detail.refetch()}>
                Compare again
              </Button>
              <HelpTip about="Restoring">
                It brings files back. It does not undo commands, messages or anything outside {workspace}.
              </HelpTip>
            </Changes>
          )}
        </QueryView>
      </div>
    </section>
  );
}

export function Checkpoints({ route, navigate }: ViewProps) {
  const checkpoints = useCheckpoints();
  useListScroll(route.param !== null);
  // The newest one on arrival, and that one from then on: a restore adds a checkpoint, and
  // showing it instead would put a Restore that undoes the last one under the same finger.
  const [opened, setOpened] = useState<string | null>(null);
  const rows = checkpoints.data?.checkpoints;
  if (rows?.[0] && !rows.some((row) => row.id === opened)) setOpened(rows[0].id);
  return (
    <QueryView query={checkpoints} skeleton={<ScreenSkeleton split />}>
      {(data) => {
        const id = route.param ?? opened;
        return (
          <div className="grid">
            {data.problem ? (
              <p className="banner banner-bad wrap" role="alert">
                {data.problem}
              </p>
            ) : null}
            {data.enabled ? null : (
              <p className="banner banner-warn">
                Checkpoints are turned off (CHECKPOINTS=false), so no new ones are made.
              </p>
            )}
            {id ? (
              <div className="split" data-detail={route.param ? "true" : "false"}>
                <CheckpointList data={data} selected={id} />
                <Detail
                  key={id}
                  id={id}
                  row={data.checkpoints.find((row) => row.id === id)}
                  workspace={data.workspace}
                  onBack={() => navigate({ view: "checkpoints", param: null })}
                />
              </div>
            ) : (
              <Panel label="Checkpoints">
                <EmptyState>
                  No checkpoints yet. The agent saves the workspace before it writes a file or runs a command that may
                  change one.
                </EmptyState>
              </Panel>
            )}
          </div>
        );
      }}
    </QueryView>
  );
}
