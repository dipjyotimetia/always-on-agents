import { useQueryClient } from "@tanstack/react-query";
import { api } from "../../../src/http/ui/contract.js";
import {
  APPROVAL_MODES,
  AUTH_TYPES,
  JWT_ALGS,
  LOG_LEVELS,
  type DashboardSnapshot,
  type LocalMcpServer,
  type LocalMcpServers,
  type McpCapabilityConfig,
  type McpFeatures,
  type PublicMcpServer,
} from "../../../src/http/ui/types.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { QueryView } from "../components/ErrorState.js";
import { FormProblem } from "../components/FormProblem.js";
import { Check, Field, Select, Unsaved } from "../components/form.js";
import { IconBack, IconPlus } from "../components/icons.js";
import { McpQuestion } from "../components/McpQuestion.js";
import { Button, Disclosure, EmptyState, KeyValue, Panel, ScreenSkeleton, State } from "../components/primitives.js";
import { call } from "../lib/api.js";
import { forgetForm } from "../lib/drafts.js";
import { plural, type Tone } from "../lib/format.js";
import {
  APPROVAL_LABELS,
  AUTH_LABELS,
  draftFrom,
  needsIssuer,
  saveBody,
  signsIn,
  usesClient,
  usesClientSecret,
  webUrl,
  withServer,
  type McpDraft,
} from "../lib/mcp-form.js";
import { useRecordDraft } from "../lib/record-draft.js";
import { keys, useAction, useDashboard } from "../lib/queries.js";
import { formatRoute, type ViewProps } from "../lib/route.js";
import { useListScroll } from "../lib/use-route.js";

const NEW = "new";
/** What an edited server is kept under. */
const serverForm = (id: string | undefined) => (id === undefined ? "new server" : `server:${id}`);

function serverState(server: PublicMcpServer): { tone: Tone; text: string } {
  if (!server.enabled) return { tone: "neutral", text: "off" };
  if (signsIn(server.authType) && !server.hasToken) return { tone: "warn", text: "sign in needed" };
  if (server.lastError) return { tone: "bad", text: "problem" };
  if (server.discovered) return { tone: "neutral", text: "connected" };
  return { tone: "neutral", text: "not tested" };
}

function ServerList({
  servers,
  selected,
  onNew,
}: {
  servers: readonly PublicMcpServer[];
  selected: string | null;
  onNew(): void;
}) {
  return (
    <section className="panel split-list" aria-label="MCP servers">
      <Button variant="ghost" className="list-new" icon={<IconPlus />} onClick={onNew}>
        Add server
      </Button>
      <ul className="list">
        {servers.map((server) => {
          const state = serverState(server);
          return (
            <li key={server.id}>
              <a
                className="list-item"
                href={formatRoute({ view: "mcp", param: server.id })}
                aria-current={server.id === selected ? "true" : undefined}
              >
                <span className="list-title">{server.name}</span>
                <span className="list-meta">
                  <State tone={state.tone}>{state.text}</State>
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

const FEATURES: readonly { key: keyof McpFeatures; label: string }[] = [
  { key: "tools", label: "Tools" },
  { key: "resources", label: "Resources" },
  { key: "prompts", label: "Prompts" },
  { key: "skills", label: "Skills" },
];

const CAPABILITIES: readonly { key: keyof McpCapabilityConfig; label: string; help: string }[] = [
  { key: "elicitationForm", label: "Questions", help: "You answer them on this page." },
  { key: "elicitationUrl", label: "To open a link", help: "For example to confirm a payment." },
  { key: "sampling", label: "To write text for it", help: "You write the reply yourself." },
  { key: "roots", label: "The folder list below", help: "Names only: it gets no access to them." },
];

type SetField = <K extends keyof McpDraft>(key: K, value: McpDraft[K]) => void;

const kept = (stored: boolean | undefined) => (stored ? "Saved. Leave empty to keep it." : undefined);

/** The company's own sign-in service, which decides which servers this app may use. */
function CompanyFields({ server, draft, set }: { server: PublicMcpServer | null; draft: McpDraft; set: SetField }) {
  return (
    <>
      <Field label="Company sign-in address" help="The issuer of your identity provider.">
        <input
          type="url"
          required
          spellCheck={false}
          value={draft.idpIssuer}
          onChange={(event) => set("idpIssuer", event.target.value)}
        />
      </Field>
      <div className="form-row">
        <Field label="Client ID there">
          <input
            required
            autoComplete="off"
            spellCheck={false}
            value={draft.idpClientId}
            onChange={(event) => set("idpClientId", event.target.value)}
          />
        </Field>
        <Field label="Client secret there" help="Only if the provider gave you one.">
          <input
            placeholder={kept(server?.secrets.idpClientSecret)}
            type="password"
            autoComplete="off"
            value={draft.idpClientSecret}
            onChange={(event) => set("idpClientSecret", event.target.value)}
          />
        </Field>
      </div>
    </>
  );
}

/** What the chosen way to sign in needs. */
function SignInFields({ server, draft, set }: { server: PublicMcpServer | null; draft: McpDraft; set: SetField }) {
  const { authType } = draft;
  return (
    <>
      {authType === "bearer" ? (
        <Field label="Token">
          <input
            placeholder={kept(server?.secrets.bearer)}
            type="password"
            autoComplete="off"
            required={!server?.secrets.bearer}
            value={draft.token}
            onChange={(event) => set("token", event.target.value)}
          />
        </Field>
      ) : null}
      {authType === "header" ? (
        <div className="form-row">
          <Field label="Header">
            <input
              placeholder="X-API-Key"
              required
              maxLength={100}
              autoComplete="off"
              spellCheck={false}
              value={draft.headerName}
              onChange={(event) => set("headerName", event.target.value)}
            />
          </Field>
          <Field label="Value">
            <input
              placeholder={kept(server?.secrets.bearer)}
              type="password"
              autoComplete="off"
              required={!server?.secrets.bearer}
              value={draft.token}
              onChange={(event) => set("token", event.target.value)}
            />
          </Field>
        </div>
      ) : null}
      {authType === "enterprise" ? <CompanyFields server={server} draft={draft} set={set} /> : null}
      {usesClient(authType) ? (
        <>
          <div className="form-row">
            <Field
              label={authType === "oauth" ? "Client ID (optional)" : "Client ID"}
              help={
                authType === "oauth"
                  ? "Leave empty to register automatically, or enter the https address of a client metadata document."
                  : undefined
              }
            >
              <input
                required={authType !== "oauth"}
                autoComplete="off"
                spellCheck={false}
                value={draft.clientId}
                onChange={(event) => set("clientId", event.target.value)}
              />
            </Field>
            {usesClientSecret(authType) ? (
              <Field
                label={authType === "oauth" ? "Client secret (optional)" : "Client secret"}
                help={authType === "oauth" ? "Only if the provider gave you one." : undefined}
              >
                <input
                  placeholder={kept(server?.secrets.clientSecret)}
                  type="password"
                  autoComplete="off"
                  required={authType !== "oauth" && !server?.secrets.clientSecret}
                  value={draft.clientSecret}
                  onChange={(event) => set("clientSecret", event.target.value)}
                />
              </Field>
            ) : (
              <Field label="Algorithm">
                <Select value={draft.algorithm} options={JWT_ALGS} onChange={(value) => set("algorithm", value)} />
              </Field>
            )}
          </div>
          {authType === "private_key_jwt" ? (
            <Field label="Private key (PEM)">
              <textarea
                placeholder={kept(server?.secrets.privateKey)}
                rows={4}
                className="mono"
                spellCheck={false}
                required={!server?.secrets.privateKey}
                value={draft.privateKeyPem}
                onChange={(event) => set("privateKeyPem", event.target.value)}
              />
            </Field>
          ) : null}
          <div className="form-row">
            <Field
              label={needsIssuer(authType) ? "Issuer" : "Issuer (optional)"}
              help={
                needsIssuer(authType)
                  ? "The address of the sign-in service of the MCP server."
                  : "The address of the sign-in service. Found from the server when empty."
              }
            >
              <input
                type="url"
                required={needsIssuer(authType)}
                spellCheck={false}
                value={draft.issuer}
                onChange={(event) => set("issuer", event.target.value)}
              />
            </Field>
            <Field label="Scopes (optional)" help="Separated by spaces.">
              <input spellCheck={false} value={draft.scopes} onChange={(event) => set("scopes", event.target.value)} />
            </Field>
          </div>
        </>
      ) : null}
    </>
  );
}

function MoreOptions({ draft, set }: { draft: McpDraft; set: SetField }) {
  return (
    <Disclosure summary="More options">
      <fieldset className="checks">
        <legend>What the agent can use</legend>
        {FEATURES.map(({ key, label }) => (
          <Check
            key={key}
            label={label}
            checked={draft.features[key]}
            onChange={(value) => set("features", { ...draft.features, [key]: value })}
          />
        ))}
      </fieldset>
      <fieldset className="checks">
        <legend>What the server may ask for</legend>
        {CAPABILITIES.map(({ key, label, help }) => (
          <Check
            key={key}
            label={label}
            help={help}
            checked={draft.capabilities[key]}
            onChange={(value) =>
              set("capabilities", {
                ...draft.capabilities,
                [key]: value,
                ...(key === "sampling" && !value ? { samplingTools: false } : {}),
              })
            }
          />
        ))}
      </fieldset>
      <Field label="Folders" help="One per line: a file:// address, then an optional name.">
        <textarea
          rows={2}
          className="mono"
          spellCheck={false}
          value={draft.roots}
          onChange={(event) => set("roots", event.target.value)}
        />
      </Field>
      <Field label="Server log level">
        <Select
          value={draft.logLevel}
          options={["", ...LOG_LEVELS]}
          labels={{ "": "Server default" }}
          onChange={(value) => set("logLevel", value)}
        />
      </Field>
    </Disclosure>
  );
}

function ServerForm({ server, onSaved }: { server: PublicMcpServer | null; onSaved(server: PublicMcpServer): void }) {
  const form = useRecordDraft<McpDraft>(serverForm(server?.id), draftFrom(server), [
    "token",
    "clientSecret",
    "privateKeyPem",
    "idpClientSecret",
  ]);
  const { draft, setDraft } = form;
  const set: SetField = (key, value) => setDraft((current) => ({ ...current, [key]: value }));
  const client = useQueryClient();
  const save = useAction({
    run: () => call(api.saveMcpServer, { body: saveBody(draft) }),
    success: (result) => `Saved ${result.server.name}`,
    invalidates: [],
    onSuccess: (result) => {
      client.setQueryData<DashboardSnapshot>(
        keys.dashboard,
        (data) => data && { ...data, mcp: { ...data.mcp, servers: withServer(data.mcp.servers, result.server) } },
      );
      form.settle(server ? draftFrom(result.server) : undefined);
    },
    next: (result) => onSaved(result.server),
  });
  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!save.isPending) save.mutate(undefined);
      }}
    >
      <div className="form-row">
        <Field label="Name" help="Tools appear as mcp_name__tool.">
          <input
            required
            maxLength={32}
            pattern="[A-Za-z][A-Za-z0-9\-]*"
            title="Letters, digits and hyphens, starting with a letter."
            autoComplete="off"
            spellCheck={false}
            value={draft.name}
            onChange={(event) => set("name", event.target.value)}
          />
        </Field>
        <Field label="Address">
          <input
            required
            type="url"
            maxLength={2000}
            placeholder="https://example.com/mcp"
            spellCheck={false}
            value={draft.url}
            onChange={(event) => set("url", event.target.value)}
          />
        </Field>
      </div>
      <div className="form-row">
        <Field label="Sign-in">
          <Select
            value={draft.authType}
            options={AUTH_TYPES}
            labels={AUTH_LABELS}
            onChange={(value) => set("authType", value)}
          />
        </Field>
        <Field label="Approval">
          <Select
            value={draft.approval}
            options={APPROVAL_MODES}
            labels={APPROVAL_LABELS}
            onChange={(value) => set("approval", value)}
          />
        </Field>
      </div>
      {draft.approval === "never" ? (
        <p className="banner banner-warn">
          Every tool of this server then runs without asking you, even after the agent has read untrusted content.
        </p>
      ) : null}
      <SignInFields server={server} draft={draft} set={set} />
      <Check
        label="The agent may use this server"
        checked={draft.enabled}
        onChange={(value) => set("enabled", value)}
      />
      <MoreOptions draft={draft} set={set} />
      <FormProblem action={save} />
      <div className="actions">
        <Button
          type="submit"
          // Until it is signed in to, that is the one thing to do.
          variant={server && signsIn(server.authType) && !server.hasToken ? "default" : "primary"}
          disabled={save.isPending || (server !== null && !form.changed)}
        >
          {server ? "Save changes" : "Add server"}
        </Button>
        <Unsaved form={form} save={save} />
      </div>
    </form>
  );
}

/** OAuth: the server gives a sign-in address; the person opens it, so no pop-up blocker gets in the way. */
function OauthSignIn({ server }: { server: PublicMcpServer }) {
  const start = useAction({
    run: () => call(api.startMcpOauth, { body: { id: server.id } }),
    success: "Open the sign-in page to continue",
    invalidates: [],
  });
  const url = webUrl(start.data?.url);
  return (
    <div className="signin">
      {server.hasToken ? null : <p>The agent cannot use this server until you sign in.</p>}
      <div className="actions">
        <Button
          variant={server.hasToken || url ? "default" : "primary"}
          disabled={start.isPending}
          onClick={() => start.mutate(undefined)}
        >
          {server.hasToken ? "Sign in again" : "Sign in"}
        </Button>
        {url ? (
          <a className="btn btn-primary" href={url} target="_blank" rel="noreferrer">
            Open the sign-in page
          </a>
        ) : null}
      </div>
      {start.data ? (
        <p className="wrap">
          If the provider asks for a redirect address, give it <span className="mono">{start.data.redirectUri}</span>
        </p>
      ) : null}
    </div>
  );
}

function ServerDetail({ server, onBack, onDeleted }: { server: PublicMcpServer; onBack(): void; onDeleted(): void }) {
  const confirm = useConfirm();
  const test = useAction({
    run: () => call(api.testMcpServer, { body: { id: server.id } }),
    success: (result) =>
      `${server.name} answered${result.discovered.toolCount === undefined ? "" : ` with ${plural(result.discovered.toolCount, "tool")}`}`,
    invalidates: [],
  });
  const remove = useAction({
    run: () => call(api.deleteMcpServer, { body: { id: server.id } }),
    success: `Removed ${server.name}`,
    invalidates: [],
    onSuccess: () => forgetForm(serverForm(server.id)),
    next: onDeleted,
  });
  const state = serverState(server);
  const info = server.discovered;
  return (
    <section className="panel split-detail" aria-label={`MCP server ${server.name}`}>
      <header className="panel-head">
        <Button variant="ghost" size="small" className="back" icon={<IconBack />} onClick={onBack}>
          Back
        </Button>
        <h2 className="wrap">{server.name}</h2>
        <p className="meta">
          <State tone={state.tone}>{state.text}</State>
        </p>
        <div className="panel-actions">
          <Button size="small" disabled={test.isPending} onClick={() => test.mutate(undefined)}>
            Test connection
          </Button>
          <Button
            size="small"
            variant="danger"
            disabled={remove.isPending}
            onClick={async () => {
              const ok = await confirm({
                title: `Remove ${server.name}?`,
                body: "The agent loses its tools, and the saved sign-in is deleted. This cannot be undone.",
                confirm: "Remove server",
                tone: "danger",
              });
              if (ok) remove.mutate(undefined);
            }}
          >
            Remove server
          </Button>
        </div>
      </header>
      <div className="panel-body stack-large">
        {server.lastError ? (
          <p className="banner banner-bad wrap" role="alert">
            {server.lastError}
          </p>
        ) : null}
        {signsIn(server.authType) ? <OauthSignIn server={server} /> : null}
        <ServerForm server={server} onSaved={() => {}} />
        {info ? (
          <Disclosure summary="What the server says about itself">
            <KeyValue
              items={[
                {
                  term: "Name",
                  value: [info.server?.name, info.server?.version].filter(Boolean).join(" ") || "not given",
                },
                ...(info.toolCount === undefined ? [] : [{ term: "Tools", value: info.toolCount }]),
                ...(info.instructions ? [{ term: "Instructions", value: info.instructions }] : []),
                { term: "Protocol", value: info.protocolVersion, mono: true },
              ]}
            />
          </Disclosure>
        ) : null}
      </div>
    </section>
  );
}

const LOCAL_STATES: Record<LocalMcpServer["state"], { tone: Tone; text: string }> = {
  running: { tone: "neutral", text: "running" },
  starting: { tone: "neutral", text: "starting" },
  failed: { tone: "bad", text: "not running" },
  idle: { tone: "neutral", text: "not started" },
};

/** The servers of mcp.json. That file is the operator's to edit, so here they are only shown and tried again. */
function LocalServers({ local, ownStart }: { local: LocalMcpServers; ownStart: boolean }) {
  const start = useAction({
    run: (name: string) => call(api.startLocalMcpServer, { params: { name } }),
    success: ({ server }) =>
      server.state === "running"
        ? `${server.name} runs with ${plural(server.toolCount ?? 0, "tool")}`
        : `${server.name} did not start`,
    refused: ({ server }) => server.state !== "running",
    invalidates: [],
  });
  return (
    <Panel
      id="local-mcp"
      title="On this machine"
      help={`These come from ${local.configPath}. To change one, edit that file and restart the agent.${
        ownStart
          ? ""
          : " The Claude Agent SDK starts them for each run, so whether they run is not known here: nightporter doctor tries each of them."
      }`}
    >
      <ul className="problems">
        {local.servers.map((server) => {
          const state = LOCAL_STATES[server.state];
          const word = server.state === "failed" ? "Try again" : "Start";
          return (
            <li key={server.name}>
              <div>
                <p className="list-title">{server.name}</p>
                {ownStart ? (
                  <p className="meta">
                    <State tone={state.tone}>{state.text}</State>
                  </p>
                ) : null}
                {server.problem ? (
                  <>
                    <p className="wrap">{server.problem}</p>
                    <p className="meta mono wrap">{server.command}</p>
                  </>
                ) : null}
              </div>
              {ownStart && (server.state === "failed" || server.state === "idle") ? (
                <Button
                  size="small"
                  disabled={start.isPending}
                  aria-label={`${word}: ${server.name}`}
                  onClick={() => start.mutate(server.name)}
                >
                  {word}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

export function McpServers({ route, navigate }: ViewProps) {
  const dashboard = useDashboard();
  useListScroll(route.param !== null);
  const go = (param: string | null) => navigate({ view: "mcp", param });
  return (
    <QueryView query={dashboard} skeleton={<ScreenSkeleton split />}>
      {({ mcp, engine }) => {
        const adding = route.param === NEW;
        // With none yet, the form to add one is all there is to show.
        const none = mcp.servers.length === 0;
        const shown = adding
          ? undefined
          : (mcp.servers.find((server) => server.id === route.param) ?? (route.param ? undefined : mcp.servers[0]));
        return (
          <div className="grid">
            {mcp.elicitations.length && !adding ? (
              <Panel label="Questions for you" plain>
                <div className="cards cards-wide">
                  {mcp.elicitations.map((item) => (
                    <McpQuestion key={item.id} item={item} />
                  ))}
                </div>
              </Panel>
            ) : null}
            <div className={none ? undefined : "split"} data-detail={route.param ? "true" : "false"}>
              {none ? null : <ServerList servers={mcp.servers} selected={shown?.id ?? null} onNew={() => go(NEW)} />}
              {shown ? (
                <ServerDetail key={shown.id} server={shown} onBack={() => go(null)} onDeleted={() => go(null)} />
              ) : (
                <section className="panel split-detail" aria-label="New MCP server">
                  <header className="panel-head">
                    {none ? null : (
                      <Button
                        variant="ghost"
                        size="small"
                        className="back"
                        icon={<IconBack />}
                        onClick={() => go(null)}
                      >
                        Back
                      </Button>
                    )}
                    <h2>{route.param && !adding ? "Server not found" : "Add a server"}</h2>
                  </header>
                  <div className="panel-body">
                    {route.param && !adding ? (
                      <EmptyState>This server was removed.</EmptyState>
                    ) : (
                      <ServerForm server={null} onSaved={(server) => go(server.id)} />
                    )}
                  </div>
                </section>
              )}
            </div>
            {mcp.local.servers.length && !adding ? (
              <LocalServers local={mcp.local} ownStart={engine === "native"} />
            ) : null}
          </div>
        );
      }}
    </QueryView>
  );
}
