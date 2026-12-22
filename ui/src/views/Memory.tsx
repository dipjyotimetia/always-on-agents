import type { MemoryFileRow } from "../../../src/http/ui/types.js";
import { Ago } from "../components/Ago.js";
import { ErrorState, QueryView } from "../components/ErrorState.js";
import { IconBack, IconSearch } from "../components/icons.js";
import { Button, EmptyState, Skeleton } from "../components/primitives.js";
import { bytes } from "../lib/format.js";
import { useMemoryFile, useMemoryFiles } from "../lib/queries.js";
import { formatRoute, type ViewProps } from "../lib/route.js";
import { useState } from "react";
import { useListScroll } from "../lib/use-route.js";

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

function FileView({ path, onBack }: { path: string | null; onBack(): void }) {
  const file = useMemoryFile(path);
  return (
    <section className="panel split-detail" aria-label={path ?? "Memory"}>
      <header className="panel-head">
        <Button variant="ghost" size="small" className="back" icon={<IconBack />} onClick={onBack}>
          Back
        </Button>
        <h2 className="mono wrap">{path ?? "Memory"}</h2>
        <span className="hint hide-mobile">Read-only here; the agent edits memory with its tools.</span>
      </header>
      <div className="panel-body">
        {path === null ? <EmptyState>No memory files yet.</EmptyState> : null}
        {path !== null && file.isPending ? <Skeleton lines={10} /> : null}
        {file.isError ? <ErrorState error={file.error} onRetry={() => void file.refetch()} /> : null}
        {file.data ? <pre className="code code-tall">{file.data.content}</pre> : null}
      </div>
    </section>
  );
}

export function Memory({ route, navigate }: ViewProps) {
  const files = useMemoryFiles();
  useListScroll(route.param !== null);
  const [search, setSearch] = useState("");
  return (
    <QueryView query={files} skeleton={<Skeleton lines={8} />}>
      {(data) => {
        const fallback = data.files.find((file) => file.path === "index.md") ?? data.files[0];
        const selected = route.param ?? fallback?.path ?? null;
        const needle = search.trim().toLowerCase();
        const shown = needle ? data.files.filter((file) => file.path.toLowerCase().includes(needle)) : data.files;
        return (
          <div className="split" data-detail={route.param ? "true" : "false"}>
            <section className="panel split-list" aria-label="Memory files">
              <header className="panel-head">
                <label className="search">
                  <IconSearch />
                  <span className="sr-only">Filter files</span>
                  <input
                    type="search"
                    placeholder="Filter files"
                    value={search}
                    data-search
                    onChange={(event) => setSearch(event.target.value)}
                  />
                </label>
              </header>
              {shown.length === 0 ? (
                <EmptyState>{data.files.length ? "No file matches." : "No memory files yet."}</EmptyState>
              ) : null}
              {groupByFolder(shown).map(([folder, items]) => (
                <div key={folder} className="list-group">
                  <p className="list-group-label mono">{folder ? `${folder}/` : "/"}</p>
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
                          <span className="list-meta">
                            <span>{bytes(file.bytes)}</span>
                            <span>
                              <Ago at={file.updatedAt} />
                            </span>
                          </span>
                        </a>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </section>
            <FileView key={selected ?? ""} path={selected} onBack={() => navigate({ view: "memory", param: null })} />
          </div>
        );
      }}
    </QueryView>
  );
}
