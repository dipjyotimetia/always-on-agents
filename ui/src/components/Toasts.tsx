import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { toastMs } from "../lib/format.js";
import { ToastContext, type ToastFn } from "../lib/toast.js";
import { IconCheck, IconClose, IconAlert } from "./icons.js";

type Toast = { id: number; text: string; bad: boolean };

/** One message. It waits while the pointer or the focus is on it, so there is time to read it to the end. */
function ToastItem({ toast, onDone }: { toast: Toast; onDone(id: number): void }) {
  const [held, setHeld] = useState(false);
  const { id, text, bad } = toast;
  useEffect(() => {
    if (held) return;
    const timer = setTimeout(() => onDone(id), toastMs(text, bad));
    return () => clearTimeout(timer);
  }, [held, id, text, bad, onDone]);
  return (
    <div
      className={bad ? "toast toast-bad" : "toast"}
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
    >
      {bad ? <IconAlert /> : <IconCheck />}
      <span>{text}</span>
      <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => onDone(id)}>
        <IconClose />
      </button>
    </div>
  );
}

/** Short confirmations after an action. role="status" so screen readers announce them politely. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const next = useRef(1);

  const dismiss = useCallback((id: number) => {
    setToasts((list) => list.filter((toast) => toast.id !== id));
  }, []);

  const push = useCallback<ToastFn>((text, bad = false) => {
    const id = next.current++;
    setToasts((list) => [...list.slice(-2), { id, text, bad }]);
  }, []);

  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((toast) => (
          <ToastItem key={toast.id} toast={toast} onDone={dismiss} />
        ))}
      </div>
    </ToastContext.Provider>
  );
}
