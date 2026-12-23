import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

export type ConfirmOptions = {
  title: string;
  body?: string;
  confirm: string;
  tone?: "primary" | "danger" | "warn";
};

type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>;

const ConfirmContext = createContext<ConfirmFn>(async () => false);

type Pending = ConfirmOptions & { resolve(ok: boolean): void };

/**
 * A native <dialog> opened with showModal(): it traps focus, closes on Esc and
 * makes the rest of the page inert. useConfirm() returns a promise of the answer.
 */
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<Pending | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);

  const ask = useCallback<ConfirmFn>(
    (options) =>
      new Promise<boolean>((resolve) => {
        setPending({ ...options, resolve });
      }),
    [],
  );

  useEffect(() => {
    const el = dialog.current;
    if (pending && el && !el.open) {
      el.showModal();
      // Enter pressed out of habit must not delete anything.
      (pending.tone === "danger" ? cancelButton : confirmButton).current?.focus();
    }
  }, [pending]);

  const finish = (ok: boolean) => {
    pending?.resolve(ok);
    setPending(null);
    if (dialog.current?.open) dialog.current.close();
  };

  return (
    <ConfirmContext.Provider value={ask}>
      {children}
      <dialog
        ref={dialog}
        className="dialog"
        aria-labelledby="confirm-title"
        aria-describedby={pending?.body ? "confirm-body" : undefined}
        onCancel={(event) => {
          event.preventDefault();
          finish(false);
        }}
      >
        {pending ? (
          <form
            method="dialog"
            className="dialog-body"
            onSubmit={(event) => {
              event.preventDefault();
              finish(true);
            }}
          >
            <h2 id="confirm-title">{pending.title}</h2>
            {pending.body ? (
              <p id="confirm-body" className="muted">
                {pending.body}
              </p>
            ) : null}
            <div className="dialog-actions">
              <button type="button" ref={cancelButton} className="btn" onClick={() => finish(false)}>
                Cancel
              </button>
              <button type="submit" ref={confirmButton} className={`btn btn-${pending.tone ?? "primary"}`}>
                {pending.confirm}
              </button>
            </div>
          </form>
        ) : null}
      </dialog>
    </ConfirmContext.Provider>
  );
}

export function useConfirm(): ConfirmFn {
  return useContext(ConfirmContext);
}
