import { api } from "../../../src/http/ui/contract.js";
import type { UpdateStatus } from "../../../src/http/ui/types.js";
import { call } from "../lib/api.js";
import { ago } from "../lib/format.js";
import { keys, useAction, useUpdates } from "../lib/queries.js";
import { Copy } from "./Copy.js";
import { QueryView } from "./ErrorState.js";
import { Markdown } from "./Markdown.js";
import { Button, Disclosure, Panel, Skeleton } from "./primitives.js";

/** Where to run the command, when that is not obvious. */
const WHERE: Record<UpdateStatus["packaging"], string> = {
  executable:
    "Run this on the agent's machine. It backs up first, and goes back by itself if the new version does not start.",
  container:
    "Run this on the Docker host, in the folder that holds compose.yaml. It backs up first, and goes back by itself if the new version does not start.",
  source: "Run this in the checkout, then restart the agent.",
};

/** The one fact this panel is for. */
function state(s: UpdateStatus): string {
  const mine = `${s.version}${s.commit ? ` (${s.commit.slice(0, 7)})` : ""}`;
  if (s.available) return `Version ${s.latest ?? ""} is available. This is ${mine}.`;
  return s.checkedAt !== null && s.latest !== null ? `${mine} is the newest version.` : `This is version ${mine}.`;
}

function Install({ s }: { s: UpdateStatus }) {
  if (!s.available) return null;
  if (s.newDatabase)
    return (
      <p className="banner banner-warn">
        A version on the way to {s.latest} uses another database format and cannot open your current data, so the update
        command refuses it. Read the notes below before you move.
      </p>
    );
  return (
    <>
      <p>{WHERE[s.packaging]}</p>
      <Copy label="the update command" value={s.command} />
    </>
  );
}

function Notes({ s }: { s: UpdateStatus }) {
  if (s.releases.length === 0) return null;
  return (
    <div className="releases">
      {s.releases.map((release) => (
        <Disclosure
          key={release.version}
          // What an update brings.
          open={release.newer}
          summary={`What changed in ${release.version}`}
        >
          <Markdown text={release.notes || "No notes."} />
          <p className="small">
            <a href={release.url} target="_blank" rel="noreferrer">
              Downloads and checksums on GitHub
            </a>
          </p>
        </Disclosure>
      ))}
    </div>
  );
}

/** The version that runs, whether there is a newer one, how to get it and what changed. */
export function Updates() {
  const updates = useUpdates();
  const check = useAction({
    run: () => call(api.checkUpdates, {}),
    success: (result) =>
      result.error ?? (result.available ? `Version ${result.latest ?? ""} is available` : "Nothing newer"),
    refused: (result) => result.error !== null,
    invalidates: [keys.updates, keys.dashboard],
  });
  return (
    <Panel
      title="Version"
      id="updates"
      actions={
        <Button size="small" disabled={check.isPending} onClick={() => check.mutate(undefined)}>
          Check for updates
        </Button>
      }
    >
      <QueryView query={updates} skeleton={<Skeleton lines={3} />}>
        {(s) => (
          <div className="stack">
            <p title={s.checkedAt ? `Checked ${ago(s.checkedAt)}` : "Not checked yet"}>{state(s)}</p>
            {s.automatic ? null : <p className="muted">Automatic checks are off (UPDATE_CHECK).</p>}
            {s.error ? <p className="cell-error">The last check failed: {s.error}</p> : null}
            <Install s={s} />
            <Notes s={s} />
          </div>
        )}
      </QueryView>
    </Panel>
  );
}
