import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../../src/http/ui/contract.js";
import type {
  ModelEngine,
  ModelKeyKind,
  ModelProvidersResponse,
  ModelProviderStatus,
  SignInProviderId,
} from "../../../src/http/ui/types.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { QueryView } from "../components/ErrorState.js";
import { Field, focusOnce, Select } from "../components/form.js";
import { Badge, Button, KeyValue, Panel, Skeleton, StatusBadge } from "../components/primitives.js";
import { call } from "../lib/api.js";
import { webUrl } from "../lib/mcp-form.js";
import { providerState, wayId, wayLabel } from "../lib/models.js";
import { keys, useAction, useModelProviders } from "../lib/queries.js";

export function Models() {
  const providers = useModelProviders();
  return (
    <QueryView query={providers} skeleton={<Skeleton lines={8} />}>
      {(view) => (
        <div className="grid">
          <Answering view={view} />
          {view.providers.map((provider) => (
            <ProviderPanel key={provider.id} provider={provider} engine={view.engine} />
          ))}
        </div>
      )}
    </QueryView>
  );
}

/** Which model new work goes to, before the list of all of them. */
function Answering({ view: { chosen, providers } }: { view: ModelProvidersResponse }) {
  const provider = providers.find((item) => item.inUse);
  const reset = useAction({
    run: () => call(api.resetModel, {}),
    success: "Back to the settings",
    invalidates: [keys.models],
  });
  return (
    <Panel
      title="Answering now"
      actions={
        chosen ? (
          <Button size="small" disabled={reset.isPending} onClick={() => reset.mutate(undefined)}>
            Use the settings
          </Button>
        ) : null
      }
    >
      <div className="stack">
        {provider ? (
          <p className="wrap">
            {provider.name} with <span className="mono">{provider.model}</span>
          </p>
        ) : (
          <p className="wrap">
            <Badge tone="warn">no provider</Badge> A stand-in for tests answers with fixed text. Set up a provider
            below, then press Use.
          </p>
        )}
        {chosen ? (
          <p className="hint wrap">The model was chosen here, in place of the one in the agent's settings.</p>
        ) : null}
      </div>
    </Panel>
  );
}

const PAID_BY: Record<Exclude<ModelProviderStatus["access"], "none">, string> = {
  "api-key": "API key",
  plan: "Claude subscription",
  "sign-in": "your sign-in",
};

function ProviderPanel({ provider, engine }: { provider: ModelProviderStatus; engine: ModelEngine }) {
  const [switching, setSwitching] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const check = useAction({
    run: () => call(api.checkModel, { params: { id: provider.id } }),
    success: (answer) => (answer.ok ? `${provider.name} works` : `${provider.name} does not work yet`),
    refused: (answer) => !answer.ok,
    invalidates: [],
    onSuccess: setResult,
  });
  const state = providerState(provider);
  const usable = provider.access === "sign-in" ? provider.signIn?.signedIn === true : provider.access === "api-key";
  return (
    <Panel
      id={`provider-${provider.id}`}
      title={
        <>
          {provider.name}
          <StatusBadge status={state.label} tone={state.tone} />
          {provider.inUse ? <Badge>in use</Badge> : provider.fallback ? <Badge>fallback</Badge> : null}
        </>
      }
      actions={
        <>
          {usable ? (
            <Button disabled={check.isPending} onClick={() => check.mutate(undefined)}>
              {check.isPending ? "Testing…" : "Test"}
            </Button>
          ) : null}
          {provider.ways.length > 0 && !switching ? (
            <Button onClick={() => setSwitching(true)}>{provider.inUse ? "Change model" : "Use"}</Button>
          ) : null}
        </>
      }
    >
      <div className="stack">
        <KeyValue
          items={[
            ...(provider.access === "none" ? [] : [{ term: "Paid by", value: PAID_BY[provider.access] }]),
            { term: "Model", value: provider.model, mono: true },
            ...(provider.inUse && engine === "claude-agent-sdk" ? [{ term: "Engine", value: "Claude Agent SDK" }] : []),
            ...provider.keys.flatMap(({ kind, from }) =>
              from ? [{ term: KEY_NAMES[kind], value: from === "here" ? "entered here" : "from the settings" }] : [],
            ),
            ...(provider.signIn?.account ? [{ term: "Account", value: provider.signIn.account }] : []),
          ]}
        />
        {result ? (
          <p className={result.ok ? "hint wrap" : "banner banner-bad wrap"} role="status">
            {result.message}
          </p>
        ) : null}
        {switching ? (
          <Switch
            provider={provider}
            engine={engine}
            onDone={() => setSwitching(false)}
            onChanged={() => setResult(null)}
          />
        ) : null}
        <Keys provider={provider} onChanged={() => setResult(null)} />
        {provider.signIn ? <SignIn id={provider.signIn.id} signIn={provider.signIn} provider={provider} /> : null}
      </div>
    </Panel>
  );
}

const INTRO: Record<SignInProviderId, string> = {
  openai: "Sign in with ChatGPT to use your plan instead of an API key.",
  openrouter: "One account for models of many providers. OpenRouter bills your credits there.",
};

function SignIn({
  id,
  provider,
  signIn,
}: {
  id: SignInProviderId;
  provider: ModelProviderStatus;
  signIn: NonNullable<ModelProviderStatus["signIn"]>;
}) {
  const start = useAction({
    run: (newAccount: boolean) => call(api.startModelSignIn, { params: { id }, body: { newAccount } }),
    success: "Open the sign-in page to continue",
    invalidates: [keys.models],
  });
  const signOut = useAction({
    run: () => call(api.modelSignOut, { params: { id } }),
    success: "Signed out",
    invalidates: [keys.models],
  });
  const confirm = useConfirm();
  const askSignOut = async () => {
    const ok = await confirm({
      title: `Sign out of ${provider.name}?`,
      body: provider.inUse
        ? "The agent uses this sign-in. New work waits until you sign in again or choose another provider."
        : "The saved sign-in is deleted from the agent's machine. You can sign in again.",
      confirm: "Sign out",
      tone: "danger",
    });
    if (ok) signOut.mutate(undefined);
  };
  return (
    <div className="signin">
      {signIn.problem ? <p className="banner banner-bad wrap">{signIn.problem}</p> : null}
      {signOut.data?.note ? <p className="hint wrap">{signOut.data.note}</p> : null}
      {signIn.pending ? (
        <Finish id={id} url={signIn.pending.url} />
      ) : signIn.signedIn ? (
        <div className="actions">
          <Button disabled={signOut.isPending} onClick={() => void askSignOut()}>
            Sign out
          </Button>
        </div>
      ) : (
        <>
          <p>{INTRO[id]}</p>
          <div className="actions">
            <Button
              variant={provider.inUse ? "primary" : "default"}
              disabled={start.isPending}
              onClick={() => start.mutate(false)}
            >
              {id === "openai" ? "Sign in with ChatGPT" : "Sign in with OpenRouter"}
            </Button>
            {signIn.account ? (
              <Button disabled={start.isPending} onClick={() => start.mutate(true)}>
                Use another account
              </Button>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}

/** The address is a link the operator presses, so no pop-up blocker gets in the way. */
function Finish({ id, url }: { id: SignInProviderId; url: string }) {
  const [answer, setAnswer] = useState("");
  const finish = useAction({
    run: () => call(api.finishModelSignIn, { params: { id }, body: { answer } }),
    success: "Signed in",
    invalidates: [keys.models],
  });
  const cancel = useAction({
    run: () => call(api.cancelModelSignIn, { params: { id } }),
    success: "Sign-in cancelled",
    invalidates: [keys.models],
  });
  return (
    <form
      className="stack"
      onSubmit={(event) => {
        event.preventDefault();
        finish.mutate(undefined);
      }}
    >
      <div className="actions">
        <a className="btn btn-primary" href={webUrl(url)} target="_blank" rel="noreferrer">
          Open the sign-in page
        </a>
        <Button disabled={cancel.isPending} onClick={() => cancel.mutate(undefined)}>
          Cancel
        </Button>
      </div>
      <Field
        label={id === "openai" ? "Address of the last page" : "Code from the last page"}
        hint={
          id === "openai"
            ? "Only needed when this browser is on another machine than the agent. The last page then does not load: copy its address, which starts with http://127.0.0.1, and paste it here."
            : "OpenRouter shows a code at the end. It works once, for 10 minutes."
        }
      >
        <input
          value={answer}
          onChange={(event) => setAnswer(event.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
      </Field>
      <div className="actions">
        <Button type="submit" disabled={finish.isPending || !answer.trim()}>
          {finish.isPending ? "Finishing…" : "Finish"}
        </Button>
      </div>
    </form>
  );
}

const KEY_NAMES: Record<ModelKeyKind, string> = { "api-key": "API key", plan: "Subscription token" };
const KEY_HINTS: Record<ModelKeyKind, string> = {
  "api-key": "Checked with the provider, then kept on the agent's machine. It is never shown again.",
  plan: "Run claude setup-token on a computer with Claude Code, and paste the token it prints. It is kept on the agent's machine and never shown again.",
};

/** Enter, replace or remove the keys of one provider. */
function Keys({ provider, onChanged }: { provider: ModelProviderStatus; onChanged(): void }) {
  const [entering, setEntering] = useState<ModelKeyKind | null>(null);
  const remove = useAction({
    run: (kind: ModelKeyKind) => call(api.removeModelKey, { params: { id: provider.id }, body: { kind } }),
    success: "Key removed",
    invalidates: [keys.models],
    onSuccess: onChanged,
  });
  const confirm = useConfirm();
  const askRemove = async (kind: ModelKeyKind) => {
    const word = kind === "plan" ? "token" : "key";
    const ok = await confirm({
      title: `Remove the ${provider.name} ${word}?`,
      body: `It is deleted from the agent's machine and cannot be shown again, so keep a copy if you still need it. One in the agent's settings is used again.`,
      confirm: `Remove ${word}`,
      tone: "danger",
    });
    if (ok) remove.mutate(kind);
  };
  if (entering)
    return <KeyForm provider={provider} kind={entering} onDone={() => setEntering(null)} onChanged={onChanged} />;
  return (
    <div className="actions">
      {provider.keys.map(({ kind, from }) => (
        <Button key={kind} onClick={() => setEntering(kind)}>
          {`${from ? "Replace" : "Enter"} ${kind === "plan" ? "subscription token" : "API key"}`}
        </Button>
      ))}
      {provider.keys
        .filter(({ from }) => from === "here")
        .map(({ kind }) => (
          <Button key={kind} disabled={remove.isPending} onClick={() => void askRemove(kind)}>
            {`Remove ${kind === "plan" ? "token" : "key"}`}
          </Button>
        ))}
    </div>
  );
}

function KeyForm({
  provider,
  kind,
  onDone,
  onChanged,
}: {
  provider: ModelProviderStatus;
  kind: ModelKeyKind;
  onDone(): void;
  /** What a test said before is about the key that was there. */
  onChanged(): void;
}) {
  const [key, setKey] = useState("");
  const save = useAction({
    run: (unchecked: boolean) =>
      call(api.saveModelKey, { params: { id: provider.id }, body: { kind, key, unchecked } }),
    success: (answer) => (answer.ok ? answer.message : "Not saved"),
    refused: (answer) => !answer.ok,
    invalidates: [keys.models],
    onSuccess: (answer) => {
      if (!answer.ok) return;
      onChanged();
      onDone();
    },
  });
  const refused = save.data?.ok === false ? save.data.message : null;
  return (
    <form
      className="signin"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate(false);
      }}
    >
      <Field label={`${provider.name} ${kind === "plan" ? "subscription token" : "API key"}`} hint={KEY_HINTS[kind]}>
        <input
          ref={focusOnce}
          type="password"
          value={key}
          onChange={(event) => setKey(event.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
      </Field>
      {refused ? (
        <p className="banner banner-bad wrap" role="status">
          {refused}
        </p>
      ) : null}
      <div className="actions">
        <Button type="submit" variant="primary" disabled={save.isPending || !key.trim()}>
          {save.isPending ? "Checking…" : "Save"}
        </Button>
        {save.data?.ok === false && save.data.canForce ? (
          <Button disabled={save.isPending || !key.trim()} onClick={() => save.mutate(true)}>
            Save anyway
          </Button>
        ) : null}
        <Button onClick={onDone}>Cancel</Button>
      </div>
    </form>
  );
}

/** Choose the model, and with it the provider that answers from the next run on. */
function Switch({
  provider,
  engine,
  onDone,
  onChanged,
}: {
  provider: ModelProviderStatus;
  engine: ModelEngine;
  onDone(): void;
  onChanged(): void;
}) {
  const current = provider.ways.find((way) => way.access === provider.access && way.engine === engine);
  const [chosen, setChosen] = useState(() => wayId(current ?? provider.ways[0] ?? { access: "api-key", engine }));
  const way = provider.ways.find((item) => wayId(item) === chosen) ?? { access: "api-key", engine };
  const { access } = way;
  const [model, setModel] = useState(provider.model);
  const offered = useQuery({
    queryKey: keys.offeredModels(provider.id, access),
    queryFn: ({ signal }) => call(api.offeredModels, { params: { id: provider.id }, query: { access } }, signal),
    enabled: access !== "plan",
    refetchOnWindowFocus: false,
    retry: false,
  });
  const use = useAction({
    run: (unchecked: boolean) =>
      call(api.useModel, { params: { id: provider.id }, body: { ...way, model, unchecked } }),
    success: (answer) => (answer.ok ? answer.message : "Not switched"),
    refused: (answer) => !answer.ok,
    invalidates: [keys.models],
    onSuccess: (answer) => {
      if (!answer.ok) return;
      onChanged();
      onDone();
    },
  });
  const models = offered.data?.models ?? [];
  const refused = use.data?.ok === false ? use.data.message : null;
  const list = `offered-${provider.id}`;
  return (
    <form
      className="signin"
      onSubmit={(event) => {
        event.preventDefault();
        use.mutate(false);
      }}
    >
      {provider.ways.length > 1 ? (
        <Field label="Pay with">
          <Select
            value={chosen}
            options={provider.ways.map(wayId)}
            labels={Object.fromEntries(provider.ways.map((item) => [wayId(item), wayLabel(item)]))}
            onChange={(next) => {
              setChosen(next);
              use.reset();
            }}
          />
        </Field>
      ) : null}
      <Field
        label="Model"
        hint={
          offered.isLoading
            ? "Reading the models you can use…"
            : models.length > 0
              ? `${models.length} to choose from. Clear the field to see them all.`
              : "Type the model's id."
        }
      >
        <input
          ref={focusOnce}
          list={list}
          value={model}
          onChange={(event) => {
            setModel(event.target.value);
            // What was refused was the model before.
            use.reset();
          }}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
        />
        <datalist id={list}>
          {models.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </datalist>
      </Field>
      {refused ? (
        <p className="banner banner-bad wrap" role="status">
          {refused}
        </p>
      ) : null}
      <div className="actions">
        <Button type="submit" variant="primary" disabled={use.isPending || !model.trim()}>
          {use.isPending ? "Checking…" : provider.inUse ? "Use this model" : `Switch to ${provider.name}`}
        </Button>
        {refused ? (
          <Button disabled={use.isPending || !model.trim()} onClick={() => use.mutate(true)}>
            Switch anyway
          </Button>
        ) : null}
        <Button onClick={onDone}>Cancel</Button>
      </div>
      <p className="hint">New work uses it at once. A run that has started keeps its model.</p>
    </form>
  );
}
