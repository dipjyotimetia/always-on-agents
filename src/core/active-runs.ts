/**
 * The runs of this process that can be stopped one at a time, by conversation. The worker enters a run
 * while it works; the control API and chat adapters stop it. Unlike the STOP file this pauses nothing:
 * whatever waits in the conversation runs next. Background tasks have their own stop (src/inbox/tasks.ts).
 */
export class ActiveRuns {
  private readonly runs = new Map<string, AbortController>();

  /** Enter the run that SESSION starts now. Call `end` once it can no longer be stopped. */
  begin(sessionKey: string): { signal: AbortSignal; end: () => void } {
    const run = new AbortController();
    this.runs.set(sessionKey, run);
    return {
      signal: run.signal,
      end: () => {
        if (this.runs.get(sessionKey) === run) this.runs.delete(sessionKey);
      },
    };
  }

  /** Cut off the run of this conversation. False when there is none, or it has already finished its work. */
  stop(sessionKey: string): boolean {
    const run = this.runs.get(sessionKey);
    if (!run) return false;
    this.runs.delete(sessionKey);
    run.abort(new Error("stopped by the operator"));
    return true;
  }
}
