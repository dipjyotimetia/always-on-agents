import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../../src/http/ui/contract.js";
import type { ModelProviderStatus, SignInProviderId } from "../../../src/http/ui/types.js";
import { Copy } from "../components/Copy.js";
import { QueryView } from "../components/ErrorState.js";
import { Field } from "../components/form.js";
import { Badge, Button, KeyValue, Panel, Skeleton, StatusBadge } from "../components/primitives.js";
import { call } from "../lib/api.js";
import { webUrl } from "../lib/mcp-form.js";
import { providerState, switchCommand } from "../lib/models.js";
import { keys, useAction, useModelProviders } from "../lib/queries.js";

export function Models() {
  const providers = useModelProviders();
  return (
    <QueryView query={providers} skeleton={<Skeleton lines={8} />}>
      {(view) => (
        <div className="grid">
          {view.providers.map((provider) => (
            <ProviderPanel key={provider.id} provider={provider} />
          ))}
          <p className="hint wrap">
            API keys are set in the terminal, with <span className="mono">always-on config set</span>, and are never
            shown here.
          </p>
        </div>
      )}
    </QueryView>
  );
}

const PAID_BY: Record<Exclude<ModelProviderStatus["access"], "none">, string> = {
  "api-key": "API key",
  plan: "Claude subscription",
  "sign-in": "your sign-in",
};

function ProviderPanel({ provider }: { provider: ModelProviderStatus }) {
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const check = useAction({
    run: () => call(api.checkModel, { params: { id: provider.id } }),
    success: (answer) => (answer.ok ? `${provider.name} works` : `${provider.name} does not work yet`),
    invalidates: [],
    onSuccess: setResult,
  });
  const state = providerState(provider);
  const usable = provider.access === "sign-in" ? provider.signIn?.signedIn === true : provider.access === "api-key";
  return (
    <Panel
      title={
        <>
          {provider.name}
          <StatusBadge status={state.label} tone={state.tone} />
          {provider.inUse ? <Badge>in use</Badge> : provider.fallback ? <Badge>fallback</Badge> : null}
        </>
      }
      actions={
        usable ? (
          <Button disabled={check.isPending} onClick={() => check.mutate(undefined)}>
            {check.isPending ? "Testing…" : "Test"}
          </Button>
        ) : null
      }
    >
      <div className="stack">
        <KeyValue
          items={[
            ...(provider.access === "none" ? [] : [{ term: "Paid by", value: PAID_BY[provider.access] }]),
            { term: "Model", value: provider.model, mono: true },
            ...(provider.signIn?.account ? [{ term: "Account", value: provider.signIn.account }] : []),
          ]}
        />
        {result ? (
          <p className={result.ok ? "hint wrap" : "banner banner-bad wrap"} role="status">
            {result.message}
          </p>
        ) : null}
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
  return (
    <div className="signin">
      {signIn.problem ? <p className="banner banner-bad wrap">{signIn.problem}</p> : null}
      {signOut.data?.note ? <p className="hint wrap">{signOut.data.note}</p> : null}
      {signIn.pending ? (
        <Finish id={id} url={signIn.pending.url} />
      ) : signIn.signedIn ? (
        <>
          {(provider.inUse || provider.fallback) && provider.access === "sign-in" ? null : (
            <UseIt id={id} provider={provider} signIn={signIn} />
          )}
          <div className="actions">
            <Button disabled={signOut.isPending} onClick={() => signOut.mutate(undefined)}>
              Sign out
            </Button>
          </div>
        </>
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

/** Settings are read at the start and live on the agent's machine, so this gives the command. */
function UseIt({
  id,
  provider,
  signIn,
}: {
  id: SignInProviderId;
  provider: ModelProviderStatus;
  signIn: NonNullable<ModelProviderStatus["signIn"]>;
}) {
  const offered = useQuery({
    queryKey: keys.offeredModels(id),
    queryFn: ({ signal }) => call(api.offeredModels, { params: { id } }, signal),
    refetchOnWindowFocus: false,
    retry: false,
  });
  const [chosen, setChosen] = useState("");
  const models = offered.data?.models ?? [];
  const listed = models.some((model) => model.id === provider.model);
  const model = chosen.trim() || (listed ? provider.model : (models[0]?.id ?? provider.model));
  return (
    <>
      <p>Signed in. The agent does not use it yet.</p>
      <Field label="Model" hint={models.length > 0 ? `${models.length} to choose from` : undefined}>
        <input
          list={`offered-${id}`}
          placeholder={model}
          value={chosen}
          onChange={(event) => setChosen(event.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
        <datalist id={`offered-${id}`}>
          {models.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </datalist>
      </Field>
      <p className="hint">Run this on the agent's machine, then restart the agent:</p>
      <Copy label="the command" value={switchCommand(signIn, model)} />
    </>
  );
}
