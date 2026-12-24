import { api } from "../../../src/http/ui/contract.js";
import type { UpdateStatus } from "../../../src/http/ui/types.js";
import { call } from "../lib/api.js";
import { ago, type Tone } from "../lib/format.js";
import { keys, useAction, useUpdates } from "../lib/queries.js";
import { Copy } from "./Copy.js";
import { QueryView } from "./ErrorState.js";
import { Markdown } from "./Markdown.js";
import { Badge, Button, Disclosure, Hint, KeyValue, Panel, Skeleton } from "./primitives.js";

const PACKAGING: Record<UpdateStatus["packaging"], string> = {
  executable: "standalone executable",
  container: "Docker image",
  source: "source checkout",
};

/** Where to run the command, when that is not obvious. */
const WHERE: Record<UpdateStatus["packaging"], string> = {
  executable:
    "Run this on the agent's machine. It backs up first, and goes back by itself if the new version does not start.",
  container:
    "Run this on the Docker host, in the folder that holds compose.yaml. It backs up first, and goes back by itself if the new version does not start.",
  source: "Run this in the checkout, then restart the agent.",
};

function state(s: UpdateStatus): { tone: Tone; text: string } {
  if (s.available) return { tone: "info", text: `${s.latest ?? ""} available` };
  if (s.checkedAt === null) return { tone: "neutral", text: s.error ? "Could not check" : "Not checked yet" };
  return s.latest === null ? { tone: "neutral", text: "No release yet" } : { tone: "ok", text: "Up to date" };
}

function lastCheck(s: UpdateStatus): string {
  const when = s.checkedAt ? ago(s.checkedAt) : "never";
  return s.automatic ? when : `${when} · automatic checks are off (UPDATE_CHECK)`;
}

function Install({ s }: { s: UpdateStatus }) {
  if (!s.available) return null;
  if (s.newDatabase)
    return (
      <p className="hint-block">
        A version on the way to {s.latest} uses another database format and cannot open your current data, so the update
        command refuses it. Read the notes below before you move.
      </p>
    );
  return (
    <div className="update-install">
      <Copy label="the update command" value={s.command} />
      <p className="hint-block">{WHERE[s.packaging]}</p>
    </div>
  );
}

function Notes({ s }: { s: UpdateStatus }) {
  if (s.releases.length === 0) return null;
  return (
    <div className="releases">
      {s.releases.map((release, index) => (
        <Disclosure
          key={release.version}
          // What an update brings, or else what the running version brought.
          open={release.newer || (index === 0 && !s.available)}
          summary={
            <>
              <b>{release.version}</b>
              {release.publishedAt ? <span className="muted"> · {ago(release.publishedAt)}</span> : null}{" "}
              {release.newer ? <Badge tone="info">new</Badge> : null}
              {release.version === s.version ? <Badge>installed</Badge> : null}
            </>
          }
        >
          <Markdown text={release.notes || "No notes."} />
          <p className="hint-block">
            <a href={release.url} target="_blank" rel="noreferrer">
              Downloads and checksums on GitHub
            </a>
          </p>
        </Disclosure>
      ))}
    </div>
  );
}

/** The version that runs, the newest one, how to get it and what changed. */
export function Updates() {
  const updates = useUpdates();
  const check = useAction({
    run: () => call(api.checkUpdates, {}),
    success: (result) =>
      result.error ?? (result.available ? `Version ${result.latest ?? ""} is available` : "Nothing newer"),
    refused: (result) => result.error !== null,
    invalidates: [keys.updates, keys.dashboard],
  });
  const badge = updates.data ? state(updates.data) : undefined;
  return (
    <Panel
      title="Version and updates"
      id="updates"
      actions={
        <>
          {badge ? <Badge tone={badge.tone}>{badge.text}</Badge> : null}
          <Button size="small" disabled={check.isPending} onClick={() => check.mutate(undefined)}>
            {check.isPending ? "Checking" : "Check now"}
          </Button>
        </>
      }
    >
      <QueryView query={updates} skeleton={<Skeleton lines={3} />}>
        {(s) => (
          <>
            <KeyValue
              items={[
                {
                  term: "Installed",
                  value: `${s.version}${s.commit ? ` (${s.commit.slice(0, 7)})` : ""} · ${PACKAGING[s.packaging]}`,
                },
                { term: "Newest", value: s.latest ?? "unknown" },
                { term: "Last check", value: lastCheck(s) },
              ]}
            />
            {s.error ? <Hint>The last check failed: {s.error}</Hint> : null}
            <Install s={s} />
            <Notes s={s} />
          </>
        )}
      </QueryView>
    </Panel>
  );
}
