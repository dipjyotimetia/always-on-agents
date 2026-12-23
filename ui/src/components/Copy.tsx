import { useEffect, useRef, useState, type RefObject } from "react";
import { Button } from "./primitives.js";

const SAID_MS = 2_500;

/** Copies `value`. Without clipboard access (plain http) it selects what `from` shows, or says that it could not. */
export function CopyButton({
  label,
  value,
  from,
  ghost = true,
}: {
  label: string;
  value: string;
  from?: RefObject<HTMLElement | null>;
  ghost?: boolean;
}) {
  const [said, setSaid] = useState("");
  useEffect(() => {
    if (!said) return;
    const timer = setTimeout(() => setSaid(""), SAID_MS);
    return () => clearTimeout(timer);
  }, [said]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setSaid("Copied");
    } catch {
      if (from?.current) window.getSelection()?.selectAllChildren(from.current);
      setSaid(from?.current ? "Selected" : "Not allowed");
    }
  };
  return (
    <Button
      size="small"
      variant={ghost ? "ghost" : "default"}
      className="copy-btn"
      aria-label={said || `Copy ${label}`}
      onClick={() => void copy()}
    >
      {said || "Copy"}
    </Button>
  );
}

/** A value to take elsewhere, with its button. */
export function Copy({ label, value }: { label: string; value: string }) {
  const text = useRef<HTMLElement>(null);
  return (
    <div className="copy">
      <code ref={text} className="mono wrap">
        {value}
      </code>
      <CopyButton label={label} value={value} from={text} ghost={false} />
    </div>
  );
}
