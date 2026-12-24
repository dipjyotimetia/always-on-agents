import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../../src/http/ui/contract.js";
import {
  APPROVAL_MODES,
  AUTH_TYPES,
  JWT_ALGS,
  LOG_LEVELS,
  type DashboardSnapshot,
  type McpCapabilityConfig,
  type McpFeatures,
  type PublicElicitation,
  type PublicMcpServer,
} from "../../../src/http/ui/types.js";
import { Ago } from "../components/Ago.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { QueryView } from "../components/ErrorState.js";
import { FormProblem } from "../components/FormProblem.js";
import { Check, Field, Select, Unsaved } from "../components/form.js";
import { IconBack, IconPlus } from "../components/icons.js";
import { Badge, Button, Count, Disclosure, EmptyState, KeyValue, Panel, Skeleton } from "../components/primitives.js";
import { call } from "../lib/api.js";
import { forgetForm } from "../lib/drafts.js";
import { plural, type Tone } from "../lib/format.js";
import {
  APPROVAL_LABELS,
  AUTH_LABELS,
  draftFrom,
  elicitationAnswers,
  needsIssuer,
  saveBody,
  signsIn,
  usesClient,
  usesClientSecret,
  webUrl,
  withServer,
  type ElicitationAnswer,
  type McpDraft,
} from "../lib/mcp-form.js";
import { useRecordDraft } from "../lib/record-draft.js";
import { keys, useAction, useDashboard } from "../lib/queries.js";
import { formatRoute, sessionHref, type ViewProps } from "../lib/route.js";
import { useListScroll } from "../lib/use-route.js";

const NEW = "new";
/** What an edited server is kept under. */
const serverForm = (id: string | undefined) => (id === undefined ? "new server" : `server:${id}`);

function serverState(server: PublicMcpServer): { tone: Tone; text: string } {
  if (!server.enabled) return { tone: "neutral", text: "off" };
  if (signsIn(server.authType) && !server.hasToken) return { tone: "warn", text: "sign in needed" };
  if (server.lastError) return { tone: "bad", text: "problem" };
  if (server.discovered) return { tone: "ok", text: "connected" };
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
      <header className="panel-head">
        <h2>Servers</h2>
        <Button size="small" icon={<IconPlus />} onClick={onNew}>
          Add
        </Button>
      </header>
      {servers.length === 0 ? (
        <EmptyState
          action={
            <Button variant="primary" onClick={onNew}>
              Add a server
            </Button>
          }
        >
          No MCP servers yet. Add one to give the agent tools from another service, such as an issue tracker or a
          calendar.
        </EmptyState>
      ) : (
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
                  <span className="list-summary wrap">{server.url}</span>
                  <span className="list-meta">
                    <Badge tone={state.tone}>{state.text}</Badge>
                    {server.discovered?.toolCount === undefined ? null : (
                      <span>{plural(server.discovered.toolCount, "tool")}</span>
                    )}
                  </span>
                </a>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

const FEATURES: readonly { key: keyof McpFeatures; label: string }[] = [
  { key: "tools", label: "Tools" },
  { key: "resources", label: "Resources" },
  { key: "prompts", label: "Prompts" },
  { key: "skills", label: "Skills" },
];

const CAPABILITIES: readonly { key: keyof McpCapabilityConfig; label: string; hint: string }[] = [
  { key: "elicitationForm", label: "May ask me questions", hint: "You answer them on this page." },
  { key: "elicitationUrl", label: "May ask me to open a link", hint: "For example to confirm a payment." },
  { key: "sampling", label: "May ask for written text", hint: "You write the reply yourself." },
  { key: "roots", label: "May see the folder list below", hint: "Names only; it gets no access to them." },
];

type SetField = <K extends keyof McpDraft>(key: K, value: McpDraft[K]) => void;

const kept = (stored: boolean | undefined) => (stored ? "Saved. Leave empty to keep it." : undefined);

/** The company's own sign-in service, which decides which servers this app may use. */
function CompanyFields({ server, draft, set }: { server: PublicMcpServer | null; draft: McpDraft; set: SetField }) {
  return (
    <>
      <Field label="Company sign-in address" hint="The issuer of your identity provider.">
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
        <Field
          label="Client secret there"
          hint={kept(server?.secrets.idpClientSecret) ?? "Only if the provider gave you one."}
        >
          <input
            type="password"
            autoComplete="off"
            value={draft.idpClientSecret}
            onChange={(event) => set("idpClientSecret", event.target.value)}
          />
        </Field>
      </div>
      <p className="hint">The fields below are for the MCP server's own sign-in service.</p>
    </>
  );
}

/** What the chosen way to sign in needs. */
function SignInFields({ server, draft, set }: { server: PublicMcpServer | null; draft: McpDraft; set: SetField }) {
  const { authType } = draft;
  return (
    <>
      {authType === "bearer" ? (
        <Field label="Token" hint={kept(server?.secrets.bearer)}>
          <input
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
          <Field label="Header" hint="For example X-API-Key.">
            <input
              required
              maxLength={100}
              autoComplete="off"
              spellCheck={false}
              value={draft.headerName}
              onChange={(event) => set("headerName", event.target.value)}
            />
          </Field>
          <Field label="Value" hint={kept(server?.secrets.bearer)}>
            <input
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
              label="Client ID"
              hint={
                authType === "oauth"
                  ? "Optional. Leave empty to register automatically, or enter the https address of a client metadata document."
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
                label="Client secret"
                hint={
                  kept(server?.secrets.clientSecret) ??
                  (authType === "oauth" ? "Only if the provider gave you one." : undefined)
                }
              >
                <input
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
            <Field label="Private key (PEM)" hint={kept(server?.secrets.privateKey)}>
              <textarea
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
              label="Issuer"
              hint={
                needsIssuer(authType)
                  ? "The address of the sign-in service."
                  : "Optional. Found from the server when empty."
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
            <Field label="Scopes" hint="Optional, separated by spaces.">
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
        <legend>What the server may ask of you</legend>
        {CAPABILITIES.map(({ key, label, hint }) => (
          <Check
            key={key}
            label={label}
            hint={hint}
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
      <Field label="Folders" hint="One per line: a file:// address, then an optional name.">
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
        <Field label="Name" hint="Letters, digits and hyphens. Tools appear as mcp_name__tool.">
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
        <Button type="submit" variant="primary" disabled={save.isPending}>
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
      <p>
        {server.hasToken
          ? "Signed in. Sign in again to change the account or its permissions."
          : "The agent cannot use this server until you sign in."}
      </p>
      <div className="actions">
        <Button
          variant={server.hasToken ? "default" : "primary"}
          disabled={start.isPending}
          onClick={() => start.mutate(undefined)}
        >
          {server.hasToken ? "Sign in again" : "Start sign-in"}
        </Button>
        {url ? (
          <a className="btn btn-primary" href={url} target="_blank" rel="noreferrer">
            Open the sign-in page
          </a>
        ) : null}
      </div>
      {start.data ? (
        <p className="hint wrap">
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
        <div className="chat-title">
          <h2 className="wrap">{server.name}</h2>
          <p className="list-meta">
            <Badge tone={state.tone}>{state.text}</Badge>
            {server.lastCheckedAt ? (
              <span>
                checked <Ago at={server.lastCheckedAt} />
              </span>
            ) : null}
          </p>
        </div>
        <div className="panel-actions">
          <Button size="small" disabled={test.isPending} onClick={() => test.mutate(undefined)}>
            {test.isPending ? "Testing…" : "Test connection"}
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
            Remove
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
        {info ? (
          <KeyValue
            items={[
              {
                term: "Server",
                value: [info.server?.name, info.server?.version].filter(Boolean).join(" ") || "not named",
              },
              { term: "Tools", value: info.toolCount ?? "unknown" },
              { term: "Offers", value: info.capabilities.join(", ") || "nothing listed" },
              { term: "Protocol", value: info.protocolVersion, mono: true },
              ...(info.instructions ? [{ term: "It says", value: info.instructions }] : []),
            ]}
          />
        ) : null}
        <ServerForm server={server} onSaved={() => {}} />
      </div>
    </section>
  );
}

function Elicitation({ item }: { item: PublicElicitation }) {
  const [values, setValues] = useState<Record<string, ElicitationAnswer>>({});
  const set = (request: string, field: string, value: string | boolean | string[]) =>
    setValues((current) => ({ ...current, [request]: { ...current[request], [field]: value } }));
  const answer = useAction({
    run: (action: "accept" | "decline") =>
      call(api.answerMcpElicitation, {
        body: { id: item.id, answers: elicitationAnswers(item.requests, values, action) },
      }),
    success: (_result, action) => (action === "accept" ? `Answered ${item.serverName}` : `Declined ${item.serverName}`),
    invalidates: [],
  });
  const canDecline = item.requests.every((request) => request.prompt === undefined);
  const busy = answer.isPending || answer.isSuccess;
  return (
    <form
      className="approval approval-pending"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy) answer.mutate("accept");
      }}
    >
      <div className="approval-head">
        <h3>{item.serverName} asks</h3>
      </div>
      <p className="approval-meta">
        <a className="wrap" href={sessionHref(item.sessionKey)}>
          {item.sessionKey}
        </a>
        <span>
          asked <Ago at={item.createdAt} />
        </span>
      </p>
      <p className="hint">
        These words come from the server. Do not enter a password or key here unless you expected this question.
      </p>
      {item.error ? (
        <p className="banner banner-bad wrap" role="alert">
          {item.error}
        </p>
      ) : null}
      {item.requests.map((request) => {
        const url = webUrl(request.url);
        return (
          <div key={request.key} className="stack">
            {request.message ? <p className="prose">{request.message}</p> : null}
            {url ? (
              <a className="wrap" href={url} target="_blank" rel="noreferrer">
                {url}
              </a>
            ) : null}
            {request.prompt === undefined ? null : (
              <>
                <pre className="code code-short code-prose">{request.prompt}</pre>
                <Field label="Your reply">
                  <textarea rows={4} required onChange={(event) => set(request.key, "text", event.target.value)} />
                </Field>
              </>
            )}
            {(request.fields ?? []).map((field) => {
              const label = field.title ?? field.name;
              if (field.type === "boolean") {
                return (
                  <Check
                    key={field.name}
                    label={label}
                    checked={values[request.key]?.[field.name] === true}
                    onChange={(value) => set(request.key, field.name, value)}
                  />
                );
              }
              if (field.multiple && field.enumValues) {
                const now = values[request.key]?.[field.name];
                const chosen = Array.isArray(now) ? now : [];
                return (
                  <fieldset key={field.name} className="checks">
                    <legend>{field.required ? label : `${label} (optional)`}</legend>
                    {field.enumValues.map((value, at) => (
                      <Check
                        key={value}
                        label={field.enumTitles?.[at] ?? value}
                        checked={chosen.includes(value)}
                        onChange={(on) =>
                          set(
                            request.key,
                            field.name,
                            on ? [...chosen, value] : chosen.filter((other) => other !== value),
                          )
                        }
                      />
                    ))}
                  </fieldset>
                );
              }
              const change = (event: { target: { value: string } }) => set(request.key, field.name, event.target.value);
              return (
                <Field key={field.name} label={field.required ? label : `${label} (optional)`}>
                  {field.enumValues ? (
                    <select required={field.required} defaultValue="" onChange={change}>
                      <option value="">Choose…</option>
                      {field.enumValues.map((value, at) => (
                        <option key={value} value={value}>
                          {field.enumTitles?.[at] ?? value}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      type={field.type === "number" || field.type === "integer" ? "number" : "text"}
                      step={field.type === "integer" ? 1 : "any"}
                      required={field.required}
                      onChange={change}
                    />
                  )}
                </Field>
              );
            })}
          </div>
        );
      })}
      <FormProblem action={answer} />
      <div className="actions">
        <Button type="submit" variant="primary" size="large" disabled={busy}>
          {item.requests.some((request) => request.mode === "url") ? "Done, continue" : "Send answer"}
        </Button>
        {canDecline ? (
          <Button size="large" disabled={busy} onClick={() => answer.mutate("decline")}>
            Decline
          </Button>
        ) : null}
      </div>
    </form>
  );
}

export function McpServers({ route, navigate }: ViewProps) {
  const dashboard = useDashboard();
  useListScroll(route.param !== null);
  const go = (param: string | null) => navigate({ view: "mcp", param });
  return (
    <QueryView query={dashboard} skeleton={<Skeleton lines={8} block />}>
      {({ mcp }) => {
        const adding = route.param === NEW;
        const shown = adding
          ? undefined
          : (mcp.servers.find((server) => server.id === route.param) ?? (route.param ? undefined : mcp.servers[0]));
        return (
          <div className="grid">
            {mcp.elicitations.length && !adding ? (
              <Panel title="Questions for you" actions={<Count>{mcp.elicitations.length}</Count>} plain>
                <div className="cards cards-wide">
                  {mcp.elicitations.map((item) => (
                    <Elicitation key={item.id} item={item} />
                  ))}
                </div>
              </Panel>
            ) : null}
            <div className="split" data-detail={route.param ? "true" : "false"}>
              <ServerList servers={mcp.servers} selected={shown?.id ?? null} onNew={() => go(NEW)} />
              {shown ? (
                <ServerDetail key={shown.id} server={shown} onBack={() => go(null)} onDeleted={() => go(null)} />
              ) : (
                <section className="panel split-detail" aria-label="New MCP server">
                  <header className="panel-head">
                    <Button variant="ghost" size="small" className="back" icon={<IconBack />} onClick={() => go(null)}>
                      Back
                    </Button>
                    <div className="chat-title">
                      <h2>{route.param && !adding ? "Server not found" : "Add a server"}</h2>
                    </div>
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
          </div>
        );
      }}
    </QueryView>
  );
}
