import { createContext, useContext } from "react";

export type ToastFn = (text: string, bad?: boolean) => void;

/** Filled by ToastProvider, which draws the messages. */
export const ToastContext = createContext<ToastFn>(() => {});

export function useToast(): ToastFn {
  return useContext(ToastContext);
}
