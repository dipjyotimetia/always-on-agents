import { useQueryClient } from "@tanstack/react-query";
import { api } from "../../../src/http/ui/contract.js";
import { MAX_MEMORY_FILE, type MemoryFileResponse, type MemoryFileRow } from "../../../src/http/ui/types.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { ErrorState, QueryView } from "../components/ErrorState.js";
import { Field, focusOnce, Unsaved } from "../components/form.js";
import { FormProblem } from "../components/FormProblem.js";
import { IconBack } from "../components/icons.js";
import { Button, EmptyState, ScreenSkeleton, Skeleton } from "../components/primitives.js";
import { SearchBox } from "../components/SearchBox.js";
import { call } from "../lib/api.js";
import { readForm } from "../lib/drafts.js";
import { keys, useAction, useMemoryFile, useMemoryFiles } from "../lib/queries.js";
import { useRecordDraft } from "../lib/record-draft.js";
import { formatRoute, type ViewProps } from "../lib/route.js";
import { useState } from "react";
import { useListScroll, useSearch } from "../lib/use-route.js";

const memoryForm = (path: string) => `memory:${path}`;

/** Files grouped by folder, root first. */
function groupByFolder(files: readonly MemoryFileRow[]): [string, MemoryFileRow[]][] {
  const groups = new Map<string, MemoryFileRow[]>();
  for (const file of files) {
    const slash = file.path.lastIndexOf("/");
    const folder = slash < 0 ? "" : file.path.slice(0, slash);
    groups.set(folder, [...(groups.get(folder) ?? []), file]);
  }
  return [...groups.entries()].sort(([a], [b]) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b)));
}

function Editor({
  file,
  version,
  focus,
  onClose,
}: {
  file: MemoryFileResponse;
  version: string;
  /** Edit was pressed, rather than the page opened on edits kept from before. */
  focus: boolean;
  onClose(): void;
}) {
  const client = useQueryClient();
  // One field: text that was edited keeps the version it was read at, so the server can refuse it when the file has changed.
  const form = useRecordDraft(memoryForm(file.path), { file: { content: file.content, version } });
  const { draft, setDraft } = form;
  const save = useAction({
    run: () => call(api.editMemory, { body: { path: file.path, ...draft.file } }),
    success: `Saved ${file.path}`,
    invalidates: [keys.memory],
    onSuccess: (saved) => {
      client.setQueryData(keys.memoryFile(file.path), saved);
      form.settle({ file: { content: saved.content, version: saved.version ?? "" } });
    },
    next: onClose,
  });
  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!save.isPending) save.mutate(undefined);
      }}
    >
      <Field label="Contents">
        <textarea
          ref={focus ? focusOnce : undefined}
          className="mono"
          rows={18}
          maxLength={MAX_MEMORY_FILE}
          spellCheck={false}
          value={draft.file.content}
          onChange={(event) => {
            const content = event.target.value;
            setDraft((current) => ({ file: { ...current.file, content } }));
          }}
        />
      </Field>
      <FormProblem action={save} />
      <div className="actions">
        <Button type="submit" variant="primary" disabled={save.isPending || !form.changed}>
          Save file
        </Button>
        {form.changed ? <Unsaved form={form} save={save} /> : <Button onClick={onClose}>Cancel</Button>}
      </div>
    </form>
  );
}

function FileView({ path, onBack }: { path: string; onBack(): void }) {
  const remove = useAction({
    run: (body: { path: string; version: string }) => call(api.removeMemory, { body }),
    success: (_, body) => `Deleted ${body.path}`,
    invalidates: [keys.memory],
    next: onBack,
  });
  const file = useMemoryFile(path, remove.isPending);
  const confirm = useConfirm();
  const [editing, setEditing] = useState(() => readForm(memoryForm(path)) !== undefined);
  const [pressed, setPressed] = useState(false);
  const version = file.data?.version ?? null;
  const askRemove = async () => {
    if (version === null) return;
    const ok = await confirm({
      title: `Delete ${path}?`,
      body: "The agent forgets what is in it. Past conversations stay, and it can still search those.",
      confirm: "Delete file",
      tone: "danger",
    });
    if (ok) remove.mutate({ path, version });
  };
  return (
    <section className="panel split-detail" aria-label={path}>
      <header className="panel-head">
        <Button variant="ghost" size="small" className="back" icon={<IconBack />} onClick={onBack}>
          Back
        </Button>
        <h2 className="mono wrap">{path}</h2>
        {version !== null && !editing ? (
          <div className="actions">
            <Button
              size="small"
              onClick={() => {
                setPressed(true);
                setEditing(true);
              }}
            >
              Edit file
            </Button>
            <Button size="small" variant="danger" disabled={remove.isPending} onClick={() => void askRemove()}>
              Delete file
            </Button>
          </div>
        ) : null}
        {path.startsWith("goals/") ? (
          <a className="small" href={formatRoute({ view: "goals", param: path.slice("goals/".length, -".md".length) })}>
            Open the goal
          </a>
        ) : file.data && version === null ? (
          <p className="meta">Too large to change here.</p>
        ) : null}
      </header>
      <div className="panel-body">
        {file.isPending ? <Skeleton lines={10} /> : null}
        {file.isError ? <ErrorState error={file.error} onRetry={() => void file.refetch()} /> : null}
        {file.data && editing && version !== null ? (
          <Editor
            file={file.data}
            version={version}
            focus={pressed}
            onClose={() => {
              setEditing(false);
              // The form had the focus; without this a keyboard would start again at the top of the page.
              document.getElementById("main")?.focus({ preventScroll: true });
            }}
          />
        ) : null}
        {file.data && !(editing && version !== null) ? <pre className="code code-tall">{file.data.content}</pre> : null}
      </div>
    </section>
  );
}

export function Memory({ route, navigate }: ViewProps) {
  const files = useMemoryFiles();
  useListScroll(route.param !== null);
  const { typed, search } = useSearch(route);
  return (
    <QueryView query={files} skeleton={<ScreenSkeleton split />}>
      {(data) => {
        const fallback = data.files.find((file) => file.path === "index.md") ?? data.files[0];
        const selected = route.param ?? fallback?.path ?? null;
        const needle = typed.trim().toLowerCase();
        const shown = needle ? data.files.filter((file) => file.path.toLowerCase().includes(needle)) : data.files;
        return (
          <div className="split" data-detail={route.param ? "true" : "false"}>
            <section className="panel split-list" aria-label="Memory files">
              <header className="panel-head">
                <SearchBox label="Search file names" value={typed} onChange={search} />
              </header>
              {shown.length === 0 ? (
                <EmptyState>{data.files.length ? "No file matches." : "No memory files yet."}</EmptyState>
              ) : null}
              {groupByFolder(shown).map(([folder, items]) => (
                <div key={folder} className="list-group">
                  {folder ? <p className="list-group-label mono">{folder}/</p> : null}
                  <ul className="list">
                    {items.map((file) => (
                      <li key={file.path}>
                        <a
                          className="list-item"
                          href={formatRoute({ view: "memory", param: file.path })}
                          aria-current={file.path === selected ? "true" : undefined}
                        >
                          <span className="list-title mono">
                            {folder ? file.path.slice(folder.length + 1) : file.path}
                          </span>
                        </a>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </section>
            {selected === null ? null : (
              <FileView key={selected} path={selected} onBack={() => navigate({ view: "memory", param: null })} />
            )}
          </div>
        );
      }}
    </QueryView>
  );
}
