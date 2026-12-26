import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";

/** From the edge of the window. */
const EDGE = 12;
const WIDTH = 280;
/** With less than this under the button, the text goes above it. */
const ROOM = 180;

/**
 * What only some people need to know about a control, behind a small "?" beside its name. It opens on hover, focus and
 * tap, and closes on Escape. Never put an error, a warning or a required step in one: those are always on the page.
 */
export function HelpTip({ about, children }: { about: string; children: ReactNode }) {
  const [at, setAt] = useState<CSSProperties | null>(null);
  /** A finger that lands on the "?" of an open tip closes it; a mouse has opened it before it can press. */
  const tappedOpen = useRef(false);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  const open = () => {
    const box = button.current?.getBoundingClientRect();
    if (!box) return;
    const room = document.documentElement.clientWidth;
    const width = Math.min(WIDTH, room - 2 * EDGE);
    // Over the page, beside the button: inside a panel it would be cut off, or push what is under it.
    setAt({
      width,
      left: Math.min(Math.max(EDGE, box.left + box.width / 2 - width / 2), room - width - EDGE),
      ...(window.innerHeight - box.bottom < ROOM && box.top > ROOM
        ? { bottom: window.innerHeight - box.top + 6 }
        : { top: box.bottom + 6 }),
    });
  };
  const shown = at !== null;
  useEffect(() => {
    if (!shown) return;
    const close = () => setAt(null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    // Safari does not focus a button that is tapped, so there is no blur to close on.
    const onPointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !button.current?.contains(event.target)) close();
    };
    document.addEventListener("pointerdown", onPointer);
    window.addEventListener("scroll", close, { capture: true, passive: true });
    document.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("scroll", close, { capture: true });
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [shown]);
  return (
    <span className="help">
      <button
        ref={button}
        type="button"
        className="help-btn"
        aria-label={`About ${about}`}
        aria-describedby={id}
        onPointerDown={(event) => {
          tappedOpen.current = shown && event.pointerType !== "mouse";
        }}
        onClick={() => {
          if (tappedOpen.current) setAt(null);
          else open();
          tappedOpen.current = false;
        }}
        onFocus={open}
        onBlur={() => setAt(null)}
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse") open();
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === "mouse" && document.activeElement !== button.current) setAt(null);
        }}
      >
        ?
      </button>
      <span id={id} role="tooltip" className="help-text" hidden={!shown} style={at ?? undefined}>
        {children}
      </span>
    </span>
  );
}
