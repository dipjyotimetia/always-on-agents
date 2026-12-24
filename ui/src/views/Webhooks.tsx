import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../../src/http/ui/contract.js";
import {
  WEBHOOK_ENCODINGS,
  WEBHOOK_TYPES,
  type WebhookRow,
  type WebhookSavedResponse,
  type WebhooksResponse,
} from "../../../src/http/ui/types.js";
import { Ago } from "../components/Ago.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { Copy } from "../components/Copy.js";
import { QueryView } from "../components/ErrorState.js";
import { FormProblem } from "../components/FormProblem.js";
import { Check, Field, Select, Unsaved } from "../components/form.js";
import { IconBack, IconPlus } from "../components/icons.js";
import { Badge, Button, Count, EmptyState, KeyValue, Panel, Skeleton } from "../components/primitives.js";
import { call } from "../lib/api.js";
import { forgetForm } from "../lib/drafts.js";
import type { Tone } from "../lib/format.js";
import { keys, useAction, useSchedules, useWebhooks } from "../lib/queries.js";
import { formatRoute, newRoutineHref, type ViewProps } from "../lib/route.js";
import { useListScroll } from "../lib/use-route.js";
import { useRecordDraft } from "../lib/record-draft.js";
import {
  EVENT_EXAMPLES,
  madeSecret,
  SECRET_LABELS,
  secretWays,
  SETUP_HINTS,
  TYPE_LABELS,
  usesHeader,
  webhookBody,
  webhookDraft,
  withType,
  withWebhook,
  type MadeSecret,
  type SecretWay,
  type WebhookDraft,
} from "../lib/webhook-form.js";

const NEW = "new webhook";
/** What an edited webhook is kept under. */
const webhookForm = (name: string | undefined) => (name === undefined ? NEW : `webhook:${name}`);
const GUIDE =
  "https://github.com/dipjyotimetia/nightporter/blob/main/docs/setup/webhooks.md#let-services-on-the-internet-reach-it";

function state(hook: WebhookRow): { tone: Tone; text: string } {
  if (!hook.enabled) return { tone: "neutral", text: "off" };
  if (hook.secretProblem) return { tone: "bad", text: "secret missing" };
  return hook.lastEventAt ? { tone: "ok", text: "receiving" } : { tone: "neutral", text: "no events yet" };
}

function WebhookList({
  webhooks,
  selected,
  onNew,
}: {
  webhooks: readonly WebhookRow[];
  selected: string | null;
  onNew(): void;
}) {
  return (
    <section className="panel split-list" aria-label="Webhooks">
      <header className="panel-head">
        <h2>Services</h2>
        <Button size="small" icon={<IconPlus />} onClick={onNew}>
          Add
        </Button>
      </header>
      {webhooks.length === 0 ? (
        <EmptyState>
          No webhooks yet. Add one to let GitHub, Stripe or another service start work when something happens there.
        </EmptyState>
      ) : (
        <ul className="list">
          {webhooks.map((hook) => {
            const { tone, text } = state(hook);
            return (
              <li key={hook.name}>
                <a
                  className="list-item"
                  href={formatRoute({ view: "webhooks", param: hook.name })}
                  aria-current={hook.name === selected ? "true" : undefined}
                >
                  <span className="list-title">{hook.name}</span>
                  <span className="list-summary wrap">
                    {hook.events.length ? hook.events.join(", ") : "every event"}
                  </span>
                  <span className="list-meta">
                    <Badge tone={tone}>{text}</Badge>
                    {hook.lastEventAt ? (
                      <span>
                        last <Ago at={hook.lastEventAt} />
                      </span>
                    ) : null}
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

function WebhookForm({
  hook,
  onSaved,
  onOpen,
}: {
  hook: WebhookRow | undefined;
  onSaved(result: WebhookSavedResponse, way: SecretWay): void;
  onOpen?(name: string): void;
}) {
  const client = useQueryClient();
  const form = useRecordDraft<WebhookDraft>(webhookForm(hook?.name), webhookDraft(hook), ["secret"]);
  const { draft, setDraft } = form;
  const change = (patch: Partial<WebhookDraft>) => setDraft((current) => ({ ...current, ...patch }));
  const save = useAction({
    run: (_way: SecretWay) => call(api.saveWebhook, { body: webhookBody(draft, hook === undefined) }),
    success: (result) => `Saved ${result.webhook.name}`,
    invalidates: [keys.webhooks, keys.schedules, keys.secrets],
    onSuccess: (result, way) => {
      client.setQueryData<WebhooksResponse>(
        keys.webhooks,
        (data) => data && { ...data, webhooks: withWebhook(data.webhooks, result.webhook) },
      );
      form.settle(hook ? webhookDraft(result.webhook) : undefined);
      onSaved(result, way);
    },
    next: (result) => onOpen?.(result.webhook.name),
  });
  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!save.isPending) save.mutate(draft.way);
      }}
    >
      {hook ? null : (
        <div className="form-row">
          <Field label="Service">
            <Select
              value={draft.type}
              options={WEBHOOK_TYPES}
              labels={TYPE_LABELS}
              onChange={(type) => setDraft((current) => withType(current, type))}
            />
          </Field>
          <Field label="Name" hint="Lowercase letters, digits and hyphens. Routines start on this name.">
            <input
              required
              maxLength={30}
              pattern="[a-z][a-z0-9\-]*"
              title="Lowercase letters, digits and hyphens, starting with a letter."
              autoComplete="off"
              spellCheck={false}
              value={draft.name}
              onChange={(event) => change({ name: event.target.value })}
            />
          </Field>
        </div>
      )}
      <Field
        label="Events"
        hint={`Separate them with commas, such as ${EVENT_EXAMPLES[draft.type]}. Each event the agent takes starts a model run; empty takes all of them.`}
      >
        <textarea
          rows={2}
          className="mono"
          spellCheck={false}
          value={draft.events}
          onChange={(event) => change({ events: event.target.value })}
        />
      </Field>
      {usesHeader(draft.type) ? (
        <div className="form-row">
          <Field
            label="Header"
            hint={draft.type === "hmac" ? "The one that holds the signature." : "The one that holds the token."}
          >
            <input
              required
              maxLength={64}
              pattern="[A-Za-z0-9\-]+"
              title="A header name: letters, digits and hyphens."
              placeholder={draft.type === "hmac" ? "X-Signature" : "Authorization"}
              autoComplete="off"
              spellCheck={false}
              value={draft.header}
              onChange={(event) => change({ header: event.target.value })}
            />
          </Field>
          {draft.type === "hmac" ? (
            <>
              <Field label="Text before the signature" hint="Such as sha256=. Often none.">
                <input
                  maxLength={20}
                  autoComplete="off"
                  spellCheck={false}
                  value={draft.prefix}
                  onChange={(event) => change({ prefix: event.target.value })}
                />
              </Field>
              <Field label="Written as">
                <Select
                  value={draft.encoding}
                  options={WEBHOOK_ENCODINGS}
                  onChange={(encoding) => change({ encoding })}
                />
              </Field>
            </>
          ) : null}
        </div>
      ) : null}
      <div className="form-row">
        <Field
          label="Signing secret"
          hint={draft.way === "make" ? "You see it once after saving, to give to the service." : undefined}
        >
          <Select
            value={draft.way}
            options={secretWays(draft.type, hook !== undefined)}
            labels={SECRET_LABELS}
            onChange={(way) => change({ way })}
          />
        </Field>
        {draft.way === "paste" ? (
          <Field label="Secret" hint="Copy it from the service. It is sealed in the vault and not shown again.">
            <input
              required
              type="password"
              autoComplete="off"
              maxLength={8000}
              value={draft.secret}
              onChange={(event) => change({ secret: event.target.value })}
            />
          </Field>
        ) : null}
        {draft.way === "reference" ? (
          <Field label="Where it is" hint="op://vault/item/field, vault:name or env:NAME.">
            <input
              required
              className="mono"
              maxLength={500}
              autoComplete="off"
              spellCheck={false}
              value={draft.secretRef}
              onChange={(event) => change({ secretRef: event.target.value })}
            />
          </Field>
        ) : null}
      </div>
      <Check
        label="Accept events"
        hint="Off keeps these settings and refuses requests."
        checked={draft.enabled}
        onChange={(enabled) => change({ enabled })}
      />
      <FormProblem action={save} />
      <div className="actions">
        <Button type="submit" variant="primary" disabled={save.isPending}>
          {hook ? "Save changes" : "Add webhook"}
        </Button>
        <Unsaved form={form} save={save} />
      </div>
    </form>
  );
}

function useStartedBy(hook: WebhookRow) {
  return useSchedules().data?.routines.filter((routine) => routine.trigger?.source === hook.name) ?? [];
}

function Routines({ hook }: { hook: WebhookRow }) {
  const routines = useStartedBy(hook);
  return (
    <div className="stack">
      {routines.length ? (
        <p>
          Starts{" "}
          {routines.map((routine, index) => (
            <span key={routine.name}>
              {index ? ", " : ""}
              <a href={formatRoute({ view: "schedules", param: routine.name })}>{routine.name}</a>
              {routine.status === "active" ? "" : " (paused)"}
            </span>
          ))}
          .
        </p>
      ) : (
        <p>No routine starts on these events yet, so the agent decides by itself what to do with each one.</p>
      )}
      <div className="actions">
        <a className="btn btn-small" href={newRoutineHref(hook.name)}>
          New routine for these events
        </a>
      </div>
    </div>
  );
}

function WebhookDetail({
  hook,
  funnel,
  secret,
  onSaved,
  onBack,
}: {
  hook: WebhookRow;
  funnel: boolean;
  secret: string | null;
  onSaved(result: WebhookSavedResponse, way: SecretWay): void;
  onBack(): void;
}) {
  const confirm = useConfirm();
  const remove = useAction({
    run: () => call(api.removeWebhook, { params: { name: hook.name } }),
    success: `Removed ${hook.name}`,
    invalidates: [keys.webhooks, keys.secrets],
    onSuccess: () => forgetForm(webhookForm(hook.name)),
    next: onBack,
  });
  const started = useStartedBy(hook).map((routine) => routine.name);
  const { tone, text } = state(hook);
  const setup = SETUP_HINTS[hook.type];
  return (
    <section className="panel split-detail" aria-label={`Webhook ${hook.name}`}>
      <header className="panel-head">
        <Button variant="ghost" size="small" className="back" icon={<IconBack />} onClick={onBack}>
          Back
        </Button>
        <div className="chat-title">
          <h2 className="wrap">{hook.name}</h2>
          <p className="list-meta">
            <Badge tone={tone}>{text}</Badge>
            <span>{TYPE_LABELS[hook.type]}</span>
          </p>
        </div>
        <Button
          size="small"
          variant="danger"
          disabled={remove.isPending}
          onClick={async () => {
            const ok = await confirm({
              title: `Remove ${hook.name}?`,
              body: `Its address stops working, and a secret kept here for it is retired. Events already received stay.${started.length ? ` Nothing starts ${started.join(", ")} any more.` : ""}`,
              confirm: "Remove webhook",
              tone: "danger",
            });
            if (ok) remove.mutate(undefined);
          }}
        >
          Remove
        </Button>
      </header>
      <div className="panel-body stack-large">
        {hook.secretProblem ? (
          <p className="banner banner-bad wrap" role="alert">
            {hook.secretProblem}. Every request is refused until this is fixed.
          </p>
        ) : null}
        {secret ? (
          <div className="secret-once" role="status">
            <p>
              <b>Give the service this secret now.</b> It is sealed in the vault and not shown again.
            </p>
            <Copy label="the secret" value={secret} />
          </div>
        ) : null}
        <div className="stack">
          <p>
            {setup ?? "Give the service this address."} {setup ? "The address is:" : ""}
          </p>
          <Copy label="the address" value={hook.url} />
          {funnel ? null : (
            <p className="hint">
              This address works from this machine and your private network. For a service on the internet,{" "}
              <a href={GUIDE} target="_blank" rel="noreferrer">
                publish it with Tailscale Funnel
              </a>{" "}
              or your own proxy.
            </p>
          )}
        </div>
        <KeyValue
          items={[
            {
              term: "Last event",
              value: hook.lastEventAt ? (
                <>
                  <Ago at={hook.lastEventAt} />, <a href={formatRoute({ view: "logs", param: null })}>see the logs</a>
                </>
              ) : (
                "none yet"
              ),
            },
            { term: "Secret", value: hook.secretRef, mono: true },
          ]}
        />
        <Routines hook={hook} />
        <WebhookForm hook={hook} onSaved={onSaved} />
        <p className="hint-block">
          Events from a webhook stay untrusted, whatever their signature: it proves which service sent them, not that
          the author means well. Risky steps in those runs still ask you.
        </p>
      </div>
    </section>
  );
}

/** Entries of the file that have a mistake. They have no settings to show, but can be taken out. */
function Problems({ data }: { data: WebhooksResponse }) {
  const confirm = useConfirm();
  const remove = useAction({
    run: (name: string) => call(api.removeWebhook, { params: { name } }),
    success: (_result, name) => `Removed ${name}`,
    invalidates: [keys.webhooks],
  });
  return (
    <Panel title="Not in use" actions={<Count>{data.problems.length}</Count>}>
      <ul className="problems">
        {data.problems.map((problem) => {
          const name = /^([a-z0-9-]+): /.exec(problem)?.[1];
          return (
            <li key={problem}>
              <span className="wrap">{problem}</span>
              {name ? (
                <Button
                  size="small"
                  disabled={remove.isPending}
                  onClick={async () => {
                    if (
                      await confirm({
                        title: `Remove ${name}?`,
                        body: "Its entry is taken out of the file. You can add it again here.",
                        confirm: "Remove",
                        tone: "danger",
                      })
                    )
                      remove.mutate(name);
                  }}
                >
                  Remove
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      <p className="hint wrap">
        These are in <span className="mono">{data.configPath}</span>. Correct them there, or remove them and add them
        again.
      </p>
    </Panel>
  );
}

export function Webhooks({ route, navigate }: ViewProps) {
  const webhooks = useWebhooks();
  const [made, setMade] = useState<MadeSecret | null>(null);
  useListScroll(route.param !== null);
  const go = (param: string | null) => navigate({ view: "webhooks", param });
  const saved = (result: WebhookSavedResponse, way: SecretWay) =>
    setMade((current) => madeSecret(current, result, way));
  return (
    <QueryView query={webhooks} skeleton={<Skeleton lines={8} block />}>
      {(data) => {
        const adding = route.param === NEW;
        const shown = adding
          ? undefined
          : (data.webhooks.find((hook) => hook.name === route.param) ?? (route.param ? undefined : data.webhooks[0]));
        const missing = route.param !== null && !adding;
        return (
          <div className="grid">
            <div className="split" data-detail={route.param ? "true" : "false"}>
              <WebhookList webhooks={data.webhooks} selected={shown?.name ?? null} onNew={() => go(NEW)} />
              {shown ? (
                <WebhookDetail
                  key={shown.name}
                  hook={shown}
                  funnel={data.funnel}
                  secret={made?.name === shown.name ? made.secret : null}
                  onSaved={saved}
                  onBack={() => go(null)}
                />
              ) : (
                <section className="panel split-detail" aria-label="New webhook">
                  <header className="panel-head">
                    <Button variant="ghost" size="small" className="back" icon={<IconBack />} onClick={() => go(null)}>
                      Back
                    </Button>
                    <div className="chat-title">
                      <h2>{missing ? "Webhook not found" : "Add a webhook"}</h2>
                    </div>
                  </header>
                  <div className="panel-body">
                    {missing ? (
                      <EmptyState>There is no webhook named {route.param}.</EmptyState>
                    ) : (
                      <WebhookForm hook={undefined} onSaved={saved} onOpen={go} />
                    )}
                  </div>
                </section>
              )}
            </div>
            {data.problems.length ? <Problems data={data} /> : null}
          </div>
        );
      }}
    </QueryView>
  );
}
