import { useRef, useState } from "react";
import { Button } from "./primitives.js";

/** A value to take elsewhere. Without clipboard access (plain http), Copy selects it instead. */
export function Copy({ label, value }: { label: string; value: string }) {
  const text = useRef<HTMLElement>(null);
  const [done, setDone] = useState("");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setDone("Copied");
    } catch {
      if (text.current) window.getSelection()?.selectAllChildren(text.current);
      setDone("Selected");
    }
  };
  return (
    <div className="copy">
      <code ref={text} className="mono wrap">
        {value}
      </code>
      <Button size="small" aria-label={`Copy ${label}`} onClick={() => void copy()}>
        {done || "Copy"}
      </Button>
    </div>
  );
}
