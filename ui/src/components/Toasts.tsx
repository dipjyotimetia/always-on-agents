import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { IconCheck, IconClose, IconAlert } from "./icons.js";

type Toast = { id: number; text: string; bad: boolean };
type ToastFn = (text: string, bad?: boolean) => void;

const ToastContext = createContext<ToastFn>(() => {});

const TOAST_MS = 4_000;

/** Short confirmations after an action. role="status" so screen readers announce them politely. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const next = useRef(1);

  const dismiss = useCallback((id: number) => {
    setToasts((list) => list.filter((toast) => toast.id !== id));
  }, []);

  const push = useCallback<ToastFn>(
    (text, bad = false) => {
      const id = next.current++;
      setToasts((list) => [...list.slice(-2), { id, text, bad }]);
      setTimeout(() => dismiss(id), TOAST_MS);
    },
    [dismiss],
  );

  const value = useMemo(() => push, [push]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((toast) => (
          <div key={toast.id} className={toast.bad ? "toast toast-bad" : "toast"}>
            {toast.bad ? <IconAlert /> : <IconCheck />}
            <span>{toast.text}</span>
            <button type="button" className="icon-btn" aria-label="Dismiss" onClick={() => dismiss(toast.id)}>
              <IconClose />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastFn {
  return useContext(ToastContext);
}
