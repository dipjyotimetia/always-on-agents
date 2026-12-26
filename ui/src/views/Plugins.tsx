import { api } from "../../../src/http/ui/contract.js";
import type { PluginStatus } from "../../../src/http/ui/types.js";
import { Ago } from "../components/Ago.js";
import { QueryView } from "../components/ErrorState.js";
import { Badge, Button, KeyValue, Panel, ScreenSkeleton } from "../components/primitives.js";
import { call } from "../lib/api.js";
import { label, type Tone } from "../lib/format.js";
import { keys, useAction, usePlugins } from "../lib/queries.js";

/** A plugin that runs needs no word for it. */
const PROBLEMS: Partial<Record<PluginStatus["state"], Tone>> = { waiting: "warn", failing: "bad", broken: "bad" };

export function Plugins() {
  const plugins = usePlugins();
  return (
    <QueryView query={plugins} skeleton={<ScreenSkeleton />}>
      {(view) => {
        const off = view.plugins.filter((plugin) => plugin.state === "off");
        return (
          <div className="grid">
            {view.plugins
              .filter((plugin) => plugin.state !== "off")
              .map((plugin) => (
                <PluginPanel key={plugin.name} plugin={plugin} />
              ))}
            {off.length ? (
              <Panel title="Turned off" flush help={`Turn one on in ${view.configPath}, then restart the agent.`}>
                <ul className="rows">
                  {off.map((plugin) => (
                    <li key={plugin.name}>
                      <div className="row">
                        <h3 className="row-title">{plugin.name}</h3>
                        <p className="row-note row-note-full">{plugin.description}</p>
                      </div>
                    </li>
                  ))}
                </ul>
              </Panel>
            ) : null}
          </div>
        );
      }}
    </QueryView>
  );
}

function PluginPanel({ plugin }: { plugin: PluginStatus }) {
  const check = useAction({
    run: () => call(api.checkPlugin, { params: { name: plugin.name } }),
    success: `Checked ${plugin.name}`,
    invalidates: [keys.plugins],
  });
  const checks = plugin.state !== "broken" && plugin.everySeconds !== null;
  const facts = [
    ...(checks
      ? [{ term: "Last check", value: plugin.lastCheckAt ? <Ago at={plugin.lastCheckAt} /> : "not yet" }]
      : []),
    ...(plugin.lastEventAt ? [{ term: "Last news", value: <Ago at={plugin.lastEventAt} /> }] : []),
    ...plugin.facts.map((fact) => ({
      term: fact.label,
      value: fact.problem ? <Badge tone="bad">{fact.value}</Badge> : fact.value,
    })),
    ...(plugin.tools.length > 0 ? [{ term: "Tools", value: plugin.tools.join(", "), mono: true }] : []),
  ];
  const tone = PROBLEMS[plugin.state];
  return (
    <Panel
      title={plugin.name}
      help={plugin.description}
      actions={
        checks ? (
          <Button size="small" disabled={check.isPending} onClick={() => check.mutate(undefined)}>
            Check for news
          </Button>
        ) : null
      }
    >
      <div className="stack">
        {tone ? (
          <p className={`banner banner-${tone} wrap`}>
            {label(plugin.state)}
            {plugin.error ? `: ${plugin.error}` : ""}
          </p>
        ) : null}
        {facts.length ? <KeyValue items={facts} /> : null}
      </div>
    </Panel>
  );
}
