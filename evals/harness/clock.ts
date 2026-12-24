/*
 * A clock for trials that play a whole day in a minute. The runtime asks JavaScript for the time, so that is
 * what moves. SQLite's own default timestamps keep the real time: never compare one with the other.
 */

export type Clock = {
  /** Moves on to this time. A trial that has run past it already stays where it is. */
  moveTo: (time: number) => void;
  restore: () => void;
};

export function startClock(at: number): Clock {
  const RealDate = Date;
  let ahead = at - RealDate.now();
  const now = () => RealDate.now() + ahead;
  globalThis.Date = new Proxy(RealDate, {
    construct: (target, args: unknown[]) => {
      const made: unknown = Reflect.construct(target, args.length === 0 ? [now()] : args);
      if (made instanceof target) return made;
      throw new Error("not a date");
    },
    get: (target, key): unknown => (key === "now" ? now : Reflect.get(target, key)),
  });
  return {
    moveTo: (time) => {
      ahead += Math.max(0, time - now());
    },
    restore: () => {
      globalThis.Date = RealDate;
    },
  };
}
