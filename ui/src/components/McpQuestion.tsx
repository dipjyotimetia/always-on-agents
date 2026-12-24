import { useState } from "react";
import { api } from "../../../src/http/ui/contract.js";
import type { ElicitationField, PublicElicitation } from "../../../src/http/ui/types.js";
import { call } from "../lib/api.js";
import {
  elicitationAnswers,
  fromLocalTime,
  inputLimits,
  limitsText,
  startingAnswers,
  toLocalTime,
  webUrl,
  type ElicitationAnswer,
} from "../lib/mcp-form.js";
import { useAction } from "../lib/queries.js";
import { sessionHref } from "../lib/route.js";
import { Ago } from "./Ago.js";
import { FormProblem } from "./FormProblem.js";
import { Check, Field } from "./form.js";
import { Button } from "./primitives.js";

type Given = ElicitationAnswer[string];

const INPUT_TYPES = { email: "email", uri: "url", date: "date", "date-time": "datetime-local" } as const;

function QuestionField({
  field,
  value,
  onChange,
}: {
  field: ElicitationField;
  value: Given | undefined;
  onChange(value: Given): void;
}) {
  const name = field.title ?? field.name.slice(0, 120);
  const label = field.required ? name : `${name} (optional)`;
  const { description } = field;
  if (field.type === "boolean")
    return (
      <Check
        label={name}
        {...(description ? { hint: description } : {})}
        checked={value === true}
        onChange={onChange}
      />
    );
  const limits = limitsText(field);
  if (field.multiple && field.enumValues) {
    const chosen = Array.isArray(value) ? value : [];
    return (
      <fieldset className="checks">
        <legend>{label}</legend>
        {description ? <p className="hint wrap">{description}</p> : null}
        {limits ? <p className="hint">{limits}</p> : null}
        {field.enumValues.map((choice, at) => (
          <Check
            key={choice}
            label={field.enumTitles?.[at] ?? choice}
            checked={chosen.includes(choice)}
            onChange={(on) => onChange(on ? [...chosen, choice] : chosen.filter((other) => other !== choice))}
          />
        ))}
      </fieldset>
    );
  }
  const numeric = field.type === "number" || field.type === "integer";
  const moment = field.format === "date-time";
  const start = typeof field.default === "string" || typeof field.default === "number" ? String(field.default) : "";
  return (
    <Field
      label={label}
      hint={
        description || limits ? (
          <>
            {description ? <span className="wrap">{description}</span> : null}
            {limits ? <span>{limits}</span> : null}
          </>
        ) : undefined
      }
    >
      {field.enumValues ? (
        <select required={field.required} defaultValue={start} onChange={(event) => onChange(event.target.value)}>
          <option value="">Choose…</option>
          {field.enumValues.map((choice, at) => (
            <option key={choice} value={choice}>
              {field.enumTitles?.[at] ?? choice}
            </option>
          ))}
        </select>
      ) : (
        <input
          type={numeric ? "number" : field.format ? INPUT_TYPES[field.format] : "text"}
          required={field.required}
          defaultValue={moment ? toLocalTime(start) : start}
          onChange={(event) => onChange(moment ? fromLocalTime(event.target.value) : event.target.value)}
          {...inputLimits(field)}
        />
      )}
    </Field>
  );
}

/** What an MCP server asks in the middle of a call. Its words are untrusted: they are shown as text, never as markup. */
export function McpQuestion({ item }: { item: PublicElicitation }) {
  const [values, setValues] = useState(() => startingAnswers(item.requests));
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
            {(request.fields ?? []).map((field) => (
              <QuestionField
                key={field.name}
                field={field}
                value={values[request.key]?.[field.name]}
                onChange={(value) => set(request.key, field.name, value)}
              />
            ))}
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
