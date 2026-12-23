import { useEffect, type RefObject } from "react";

/**
 * Lets the keyboard reach a box that scrolls, and only while it does: a box that fits
 * would be a stop with nothing to do. Measured again when it is resized or `content` changes.
 */
export function useScrollFocus(box: RefObject<HTMLElement | null>, content: unknown): void {
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => {
      if (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1)
        el.setAttribute("tabindex", "0");
      else el.removeAttribute("tabindex");
    };
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, [box, content]);
}
