import { api } from "../../../src/http/ui/contract.js";
import type { PluginStatus } from "../../../src/http/ui/types.js";
import { Ago } from "../components/Ago.js";
import { QueryView } from "../components/ErrorState.js";
import { Badge, Button, Hint, KeyValue, Panel, Skeleton, StatusBadge } from "../components/primitives.js";
import { call } from "../lib/api.js";
import { every, type Tone } from "../lib/format.js";
import { keys, useAction, usePlugins } from "../lib/queries.js";

const TONES: Record<PluginStatus["state"], Tone> = {
  running: "ok",
  waiting: "warn",
  failing: "bad",
  broken: "bad",
  off: "neutral",
};

export function Plugins() {
  const plugins = usePlugins();
  return (
    <QueryView query={plugins} skeleton={<Skeleton lines={6} />}>
      {(view) => (
        <div className="grid">
          {view.plugins.map((plugin) => (
            <PluginPanel key={plugin.name} plugin={plugin} />
          ))}
          <p className="hint wrap">
            Turn plugins on in <span className="mono">{view.configPath}</span>, then restart the agent.
          </p>
        </div>
      )}
    </QueryView>
  );
}

function PluginPanel({ plugin }: { plugin: PluginStatus }) {
  const check = useAction({
    run: () => call(api.checkPlugin, { params: { name: plugin.name } }),
    success: `Checked ${plugin.name}`,
    invalidates: [keys.plugins],
  });
  const on = plugin.state !== "off" && plugin.state !== "broken";
  return (
    <Panel
      title={
        <>
          {plugin.name}
          <StatusBadge status={plugin.state} tone={TONES[plugin.state]} />
          {plugin.builtIn ? null : <Badge>your own</Badge>}
        </>
      }
      actions={
        on && plugin.everySeconds !== null ? (
          <Button disabled={check.isPending} onClick={() => check.mutate(undefined)}>
            {check.isPending ? "Checking…" : "Check now"}
          </Button>
        ) : null
      }
    >
      <div className="stack">
        {plugin.description ? <p>{plugin.description}</p> : null}
        {plugin.error ? (
          <p className={plugin.state === "waiting" ? "banner banner-warn wrap" : "banner banner-bad wrap"}>
            {plugin.error}
          </p>
        ) : null}
        {on ? (
          <KeyValue
            items={[
              ...(plugin.everySeconds !== null
                ? [
                    { term: "Checks", value: every(plugin.everySeconds) },
                    { term: "Last check", value: plugin.lastCheckAt ? <Ago at={plugin.lastCheckAt} /> : "not yet" },
                    ...(plugin.nextCheckAt ? [{ term: "Next check", value: <Ago at={plugin.nextCheckAt} /> }] : []),
                  ]
                : []),
              // An Agent Plugin never checks and sends no events.
              ...(plugin.everySeconds !== null || plugin.lastEventAt
                ? [{ term: "Last news", value: plugin.lastEventAt ? <Ago at={plugin.lastEventAt} /> : "nothing yet" }]
                : []),
              ...plugin.facts.map((fact) => ({
                term: fact.label,
                value: fact.problem ? (
                  <span className="wrap">
                    <Badge tone="bad">problem</Badge> {fact.value}
                  </span>
                ) : (
                  fact.value
                ),
              })),
              ...(plugin.tools.length > 0 ? [{ term: "Tools", value: plugin.tools.join(", "), mono: true }] : []),
            ]}
          />
        ) : plugin.state === "off" ? (
          <Hint>Off</Hint>
        ) : null}
      </div>
    </Panel>
  );
}
