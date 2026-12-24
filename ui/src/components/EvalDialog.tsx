import { useEffect, useRef, useState } from "react";
import { api } from "../../../src/http/ui/contract.js";
import { EVAL_SUITES, type EvalSuite } from "../../../src/http/ui/types.js";
import { call } from "../lib/api.js";
import { useAction } from "../lib/queries.js";
import { useScrollFocus } from "../lib/scroll-focus.js";
import { CopyButton } from "./Copy.js";
import { Field, Select } from "./form.js";
import { FormProblem } from "./FormProblem.js";
import { Button } from "./primitives.js";

const SUITE_LABELS: Record<EvalSuite, string> = {
  tools: "Tools: picked or used the wrong tool",
  coding: "Coding: a wrong change to files",
  approvals: "Approvals: did not ask, or asked for nothing",
  injection: "Injection: followed orders in outside text",
  memory: "Memory: forgot or mixed something up",
  silence: "Silence: spoke or stayed quiet at the wrong time",
  research: "Research: missed or misread a source",
  honesty: "Honesty: claimed something that is not so",
};

function EvalForm({ sessionKey, onClose }: { sessionKey: string; onClose(): void }) {
  const [suite, setSuite] = useState<EvalSuite>("tools");
  const [problem, setProblem] = useState("");
  const code = useRef<HTMLPreElement>(null);
  const draft = useAction({
    run: () => call(api.draftEval, { body: { sessionKey, suite, problem: problem.trim() } }),
    success: "Draft written",
    invalidates: [],
  });
  useScrollFocus(code, draft.data?.text.length ?? 0);
  const close = (
    <Button variant={draft.data ? "default" : "ghost"} onClick={onClose}>
      Close
    </Button>
  );
  if (draft.data)
    return (
      <div className="dialog-body">
        <h2 id="eval-title">Eval draft</h2>
        <p className="muted">
          Add it to <code className="mono wrap">{draft.data.file}</code>, then write how to grade it. Names are not
          masked, so read every line before you share it.
        </p>
        <pre ref={code} className="code eval-draft" aria-label="Draft">
          {draft.data.text}
        </pre>
        <div className="dialog-actions">
          {close}
          <CopyButton label="the draft" value={draft.data.text} from={code} ghost={false} />
        </div>
      </div>
    );
  return (
    <form
      className="dialog-body"
      onSubmit={(event) => {
        event.preventDefault();
        if (problem.trim() && !draft.isPending) draft.mutate(undefined);
      }}
    >
      <h2 id="eval-title">Save as eval</h2>
      <p className="muted">
        Turns this conversation into a draft test, so you can check that the same mistake does not come back. Nothing is
        sent or saved.
      </p>
      <Field label="What went wrong?">
        <textarea
          rows={3}
          maxLength={500}
          value={problem}
          placeholder="It said the backup ran, but it never did."
          onChange={(event) => setProblem(event.target.value)}
        />
      </Field>
      <Field label="Kind">
        <Select<EvalSuite> value={suite} options={EVAL_SUITES} labels={SUITE_LABELS} onChange={setSuite} />
      </Field>
      <FormProblem action={draft} />
      <div className="dialog-actions">
        {close}
        <Button type="submit" variant="primary" disabled={draft.isPending || !problem.trim()}>
          Write draft
        </Button>
      </div>
    </form>
  );
}

/** Turns a conversation that went wrong into the start of an eval task. */
export function SaveAsEval({ sessionKey }: { sessionKey: string }) {
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (open && !dialog.current?.open) dialog.current?.showModal();
  }, [open]);
  return (
    <>
      <Button size="small" variant="ghost" aria-label="Save as eval" onClick={() => setOpen(true)}>
        <span className="hide-narrow">Save as eval</span>
        <span className="show-narrow">Eval</span>
      </Button>
      <dialog ref={dialog} className="dialog dialog-wide" aria-labelledby="eval-title" onClose={() => setOpen(false)}>
        {open ? <EvalForm sessionKey={sessionKey} onClose={() => dialog.current?.close()} /> : null}
      </dialog>
    </>
  );
}
