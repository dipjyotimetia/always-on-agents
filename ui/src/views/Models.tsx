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
import { HelpTip } from "../components/HelpTip.js";
import { Badge, Button, Panel, ScreenSkeleton } from "../components/primitives.js";
import { call } from "../lib/api.js";
import { webUrl } from "../lib/mcp-form.js";
import { needsSignIn, wayId, wayLabel } from "../lib/models.js";
import { keys, useAction, useModelProviders } from "../lib/queries.js";

export function Models() {
  const providers = useModelProviders();
  return (
    <QueryView query={providers} skeleton={<ScreenSkeleton />}>
      {(view) => (
        <div className="grid">
          <InUse view={view} />
          {view.providers.map((provider) => (
            <ProviderPanel key={provider.id} provider={provider} engine={view.engine} />
          ))}
        </div>
      )}
    </QueryView>
  );
}

/** Which model new work goes to, before the list of all of them. */
function InUse({ view: { chosen, providers, engine } }: { view: ModelProvidersResponse }) {
  const provider = providers.find((item) => item.inUse);
  const reset = useAction({
    run: () => call(api.resetModel, {}),
    success: "Back to the settings",
    invalidates: [keys.models],
  });
  return (
    <Panel
      title="Model in use"
      actions={
        chosen ? (
          <Button size="small" disabled={reset.isPending} onClick={() => reset.mutate(undefined)}>
            Use the one in the settings
          </Button>
        ) : null
      }
    >
      {provider ? (
        <>
          <p className="headline wrap">{provider.model}</p>
          <p className="muted">
            {provider.name}
            {engine === "claude-agent-sdk" ? ", through the Claude Agent SDK" : ""}
          </p>
        </>
      ) : (
        <p className="banner banner-warn">
          None. A stand-in for tests answers with fixed text until you set up a provider and press “Use this provider”.
        </p>
      )}
    </Panel>
  );
}

const PAID_BY: Record<Exclude<ModelProviderStatus["access"], "none">, string> = {
  "api-key": "Paid by API key.",
  plan: "Paid by your Claude subscription.",
  "sign-in": "Paid by your sign-in.",
};

/** What there is to know before using a provider, in a line. */
function Facts({ provider }: { provider: ModelProviderStatus }) {
  const facts = [
    // More than one way to pay is there to choose from: which one is it?
    provider.access !== "none" && provider.ways.length > 1 ? PAID_BY[provider.access] : "",
    ...provider.keys.map(({ kind, from }) =>
      from ? `${KEY_NAMES[kind]} ${from === "here" ? "entered here" : "from the settings"}.` : "",
    ),
    provider.signIn?.account ? `Signed in as ${provider.signIn.account}.` : "",
    provider.fallback && !provider.inUse ? "Answers when the model in use cannot." : "",
  ].filter(Boolean);
  if (needsSignIn(provider)) return <Badge tone="bad">sign in needed</Badge>;
  return facts.length ? <p className="muted wrap">{facts.join(" ")}</p> : null;
}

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
  const usable = provider.access === "sign-in" ? provider.signIn?.signedIn === true : provider.access === "api-key";
  return (
    <Panel
      id={`provider-${provider.id}`}
      title={provider.name}
      actions={
        <>
          {usable ? (
            <Button size="small" disabled={check.isPending} onClick={() => check.mutate(undefined)}>
              Test connection
            </Button>
          ) : null}
          {provider.ways.length > 0 && !switching ? (
            <Button size="small" onClick={() => setSwitching(true)}>
              {provider.inUse ? "Change model" : "Use this provider"}
            </Button>
          ) : null}
        </>
      }
    >
      <div className="stack">
        <Facts provider={provider} />
        {result ? (
          <p className={result.ok ? "wrap" : "banner banner-bad wrap"} role="status">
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
  openai: "This uses your ChatGPT plan instead of an API key.",
  openrouter: "One account for models of many providers. OpenRouter bills your credits there.",
};

const SIGN_IN: Record<SignInProviderId, string> = {
  openai: "Sign in with ChatGPT",
  openrouter: "Sign in with OpenRouter",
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
      {signOut.data?.note ? <p className="wrap">{signOut.data.note}</p> : null}
      {signIn.pending ? (
        <Finish id={id} url={signIn.pending.url} />
      ) : signIn.signedIn ? (
        <div className="actions">
          <Button disabled={signOut.isPending} onClick={() => void askSignOut()}>
            Sign out
          </Button>
        </div>
      ) : (
        <div className="actions">
          <Button
            variant={provider.inUse ? "primary" : "default"}
            disabled={start.isPending}
            onClick={() => start.mutate(false)}
          >
            {SIGN_IN[id]}
          </Button>
          <HelpTip about={SIGN_IN[id]}>{INTRO[id]}</HelpTip>
          {signIn.account ? (
            <Button disabled={start.isPending} onClick={() => start.mutate(true)}>
              Use another account
            </Button>
          ) : null}
        </div>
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
          Cancel sign-in
        </Button>
      </div>
      <Field
        label={id === "openai" ? "Address of the last page" : "Code from the last page"}
        help={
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
          Finish sign-in
        </Button>
      </div>
    </form>
  );
}

const KEY_NAMES: Record<ModelKeyKind, string> = { "api-key": "API key", plan: "Subscription token" };
const KEY_HELP: Record<ModelKeyKind, string> = {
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
      <Field label={`${provider.name} ${kind === "plan" ? "subscription token" : "API key"}`} help={KEY_HELP[kind]}>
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
          {kind === "plan" ? "Save token" : "Save key"}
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
        help={models.length > 0 ? "Clear the field to see every model you can use." : "The model's id."}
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
          {provider.inUse ? "Use this model" : `Switch to ${provider.name}`}
        </Button>
        {refused ? (
          <Button disabled={use.isPending || !model.trim()} onClick={() => use.mutate(true)}>
            Switch anyway
          </Button>
        ) : null}
        <Button onClick={onDone}>Cancel</Button>
      </div>
    </form>
  );
}
