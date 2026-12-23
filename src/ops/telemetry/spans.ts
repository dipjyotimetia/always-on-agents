import {
  type Attributes,
  type Context,
  type Link,
  ROOT_CONTEXT,
  type Span,
  SpanKind,
  SpanStatusCode,
  type Tracer,
  context,
  createContextKey,
  defaultTextMapGetter,
  defaultTextMapSetter,
  trace,
} from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { errorMessage } from "../../util/errors.js";
import {
  type Attrs,
  CONTENT_KEYS,
  RESULT_KEYS,
  RUNTIME_PHRASE,
  cleanAttrs,
  placeholder,
  scrubText,
  scrubValue,
  spanName,
  withhold,
} from "./content.js";
import { type State, currentState } from "./state.js";
import { TRUST_KEY, type TrustNode, UNTRUSTED_MARKER, isTrustNode, newTrustNode, tainted } from "./trust.js";

/*
 * This folder is the runtime's only door to OpenTelemetry. Everything else calls
 * its small helpers (span, spanSync, the metric recorders) and never imports an
 * OTel package, so with telemetry off a call is one branch and a function call.
 *
 * Instrumentation is manual: Node auto-instrumentation relies on require hooks
 * that do not work reliably under Bun. Spans nest through an AsyncLocalStorage
 * context manager, so parallel sessions and subagents keep separate trees.
 *
 * Nothing here may throw into a run or hold one up: exporters run in batch
 * processors off the hot path, and every SDK call is wrapped.
 */

export interface SpanHandle {
  /** False when telemetry is off or the span was not sampled. */
  readonly recording: boolean;
  readonly traceId: string | undefined;
  set(attrs: Attrs): void;
  /** Change the span name, e.g. once the run knows which agent it is. */
  rename(name: string): void;
  /**
   * Captured content (prompts, completions, tool arguments and results). Dropped
   * unless a destination captures content. Content of an untrusted session, or
   * marked untrusted, is replaced by a placeholder unless TELEMETRY_CAPTURE_UNTRUSTED
   * is on. Otherwise secrets are redacted, personal data masked and the text cut
   * to telemetryMaxContentChars; stripped again for destinations that do not capture.
   */
  content(key: string, value: unknown, opts?: { untrusted?: boolean }): void;
  /**
   * Short runtime text that every destination receives, such as a silence reason.
   * Redacted, masked, cut to 300 characters, and withheld in an untrusted session.
   */
  note(key: string, text: string | undefined): void;
  /**
   * Tie the trust of this span and every span below it to a run's taint flag. Content
   * recorded while the flag is set counts as untrusted.
   */
  trackTaint(taint: { value: boolean }): void;
  event(name: string, attrs?: Attrs): void;
  /** Mark the span failed. The message is redacted and masked, and withheld like a note in an untrusted session. */
  fail(error: unknown, type?: string): void;
}

export type SpanOptions = {
  kind?: "internal" | "server" | "client";
  attributes?: Attrs;
  /** Trace-level attributes copied onto this span and every span below it. */
  inherit?: Attrs;
  /** W3C traceparent values of related spans, such as the ingest request or the run that deferred. */
  links?: Array<string | null | undefined>;
  /** Continue a remote trace (an incoming traceparent header). */
  parent?: string | undefined;
  /** Start a new trace even when a span is active. */
  root?: boolean;
};

const NOOP_SPAN: SpanHandle = {
  recording: false,
  traceId: undefined,
  set() {},
  rename() {},
  content() {},
  note() {},
  trackTaint() {},
  event() {},
  fail() {},
};

const INHERIT_KEY = createContextKey("nightporter.telemetry.inherit");

const propagator = new W3CTraceContextPropagator();

function makeHandle(target: Span, current: State, trust: TrustNode): SpanHandle {
  const traceId = target.spanContext().traceId;
  const withheld = (reason: "untrusted_session" | "untrusted_source") => {
    target.setAttribute("nightporter.content.withheld", reason);
  };
  /** Text every destination sees: redacted, masked, cut, and withheld in an untrusted context. */
  const shortText = (raw: string, max: number): string => {
    const text = scrubText(current, raw, max);
    if (current.captureUntrusted || !tainted(trust) || RUNTIME_PHRASE.test(text)) return text;
    withheld("untrusted_session");
    return placeholder(raw.length);
  };
  return {
    recording: target.isRecording(),
    traceId,
    set(attrs) {
      try {
        target.setAttributes(cleanAttrs(attrs, current));
      } catch {
        // never let telemetry break a run
      }
    },
    rename(name) {
      try {
        target.updateName(spanName(current, name));
      } catch {
        // ignored
      }
    },
    content(key, value, opts) {
      if (!current.captureContent || !target.isRecording() || value === undefined) return;
      try {
        CONTENT_KEYS.add(key);
        let out: unknown;
        if (!current.captureUntrusted && tainted(trust)) {
          withheld("untrusted_session");
          out = withhold(value);
        } else if (
          !current.captureUntrusted &&
          (opts?.untrusted === true ||
            (RESULT_KEYS.has(key) && typeof value === "string" && value.includes(UNTRUSTED_MARKER)))
        ) {
          withheld("untrusted_source");
          out = withhold(value);
        } else {
          out = scrubValue(value, current, () => withheld("untrusted_source"));
        }
        target.setAttribute(key, typeof out === "string" ? out : JSON.stringify(out));
      } catch {
        // ignored
      }
    },
    note(key, text) {
      if (text === undefined || !target.isRecording()) return;
      try {
        target.setAttribute(key, shortText(text, 300));
      } catch {
        // ignored
      }
    },
    trackTaint(taint) {
      trust.taint = taint;
    },
    event(name, attrs) {
      try {
        target.addEvent(spanName(current, name), cleanAttrs(attrs, current));
      } catch {
        // ignored
      }
    },
    fail(error, type) {
      try {
        const message = shortText(typeof error === "string" ? error : errorMessage(error), 1_000);
        target.setStatus({ code: SpanStatusCode.ERROR, message });
        target.setAttribute("error.type", type ?? (error instanceof Error ? error.name : "error"));
        target.setAttribute("langfuse.observation.level", "ERROR");
        target.setAttribute("langfuse.observation.status_message", message);
      } catch {
        // ignored
      }
    },
  };
}

function linkFrom(traceparent: string | null | undefined): Link | undefined {
  if (!traceparent) return undefined;
  const extracted = propagator.extract(ROOT_CONTEXT, { traceparent }, defaultTextMapGetter);
  const spanContext = trace.getSpanContext(extracted);
  return spanContext && trace.isSpanContextValid(spanContext) ? { context: spanContext } : undefined;
}

function startSpan(
  current: State,
  tracer: Tracer,
  name: string,
  opts: SpanOptions,
  extra: { startTime?: number; parentCtx?: Context } = {},
): { span: Span; ctx: Context; trust: TrustNode } {
  let parentCtx = extra.parentCtx ?? (opts.root ? ROOT_CONTEXT : context.active());
  if (opts.parent) parentCtx = propagator.extract(ROOT_CONTEXT, { traceparent: opts.parent }, defaultTextMapGetter);
  const detached = opts.root === true || opts.parent !== undefined;
  const inheritedValue: unknown = detached ? undefined : parentCtx.getValue(INHERIT_KEY);
  const parentTrust: unknown = detached ? undefined : parentCtx.getValue(TRUST_KEY);
  const trust = newTrustNode(isTrustNode(parentTrust) ? parentTrust : undefined);
  const inherited: Attributes = {
    ...current.base,
    ...(isAttributes(inheritedValue) ? inheritedValue : {}),
    ...cleanAttrs(opts.inherit, current),
  };
  const links = (opts.links ?? []).map(linkFrom).filter((link): link is Link => link !== undefined);
  const started = tracer.startSpan(
    spanName(current, name),
    {
      kind: opts.kind === "server" ? SpanKind.SERVER : opts.kind === "client" ? SpanKind.CLIENT : SpanKind.INTERNAL,
      attributes: { ...inherited, ...cleanAttrs(opts.attributes, current) },
      ...(links.length ? { links } : {}),
      ...(extra.startTime !== undefined ? { startTime: extra.startTime } : {}),
    },
    parentCtx,
  );
  const ctx = trace.setSpan(parentCtx, started).setValue(INHERIT_KEY, inherited).setValue(TRUST_KEY, trust);
  return { span: started, ctx, trust };
}

function isAttributes(value: unknown): value is Attributes {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Run fn inside a span. With telemetry off, fn runs with a no-op handle. */
export async function span<T>(name: string, opts: SpanOptions, fn: (span: SpanHandle) => Promise<T>): Promise<T> {
  const current = currentState();
  const tracer = current?.tracer;
  if (!current || !tracer) return fn(NOOP_SPAN);
  let started: { span: Span; ctx: Context; trust: TrustNode };
  try {
    started = startSpan(current, tracer, name, opts);
  } catch {
    return fn(NOOP_SPAN);
  }
  const handle = makeHandle(started.span, current, started.trust);
  try {
    return await context.with(started.ctx, () => fn(handle));
  } catch (error) {
    handle.fail(error);
    throw error;
  } finally {
    endQuietly(started.span);
  }
}

/** A span whose start and end the caller controls, for work reported after the fact (an SDK message stream). */
export interface OpenSpan extends SpanHandle {
  end(endTime?: number): void;
}

const NOOP_OPEN: OpenSpan = { ...NOOP_SPAN, end() {} };

const openContexts = new WeakMap<OpenSpan, Context>();

/** Start a span now (or at startTime, epoch ms) under the active span or under `parentSpan`. */
export function openSpan(name: string, opts: SpanOptions & { startTime?: number; parentSpan?: OpenSpan }): OpenSpan {
  const current = currentState();
  const tracer = current?.tracer;
  if (!current || !tracer) return NOOP_OPEN;
  try {
    const parentCtx = opts.parentSpan ? openContexts.get(opts.parentSpan) : undefined;
    const started = startSpan(current, tracer, name, opts, {
      ...(opts.startTime !== undefined ? { startTime: opts.startTime } : {}),
      ...(parentCtx ? { parentCtx } : {}),
    });
    const handle: OpenSpan = {
      ...makeHandle(started.span, current, started.trust),
      end(endTime) {
        try {
          started.span.end(endTime);
        } catch {
          // ignored
        }
      },
    };
    openContexts.set(handle, started.ctx);
    return handle;
  } catch {
    return NOOP_OPEN;
  }
}

/** spanSync for synchronous work such as a database transaction. */
export function spanSync<T>(name: string, opts: SpanOptions, fn: (span: SpanHandle) => T): T {
  const current = currentState();
  const tracer = current?.tracer;
  if (!current || !tracer) return fn(NOOP_SPAN);
  let started: { span: Span; ctx: Context; trust: TrustNode };
  try {
    started = startSpan(current, tracer, name, opts);
  } catch {
    return fn(NOOP_SPAN);
  }
  const handle = makeHandle(started.span, current, started.trust);
  try {
    return context.with(started.ctx, () => fn(handle));
  } catch (error) {
    handle.fail(error);
    throw error;
  } finally {
    endQuietly(started.span);
  }
}

function endQuietly(target: Span): void {
  try {
    target.end();
  } catch {
    // ignored
  }
}

/** Add an event to the active span, if any. */
export function spanEvent(name: string, attrs?: Attrs): void {
  const current = currentState();
  if (!current?.tracer) return;
  try {
    trace.getSpan(context.active())?.addEvent(name, cleanAttrs(attrs, current));
  } catch {
    // ignored
  }
}

/** Set attributes on the active span, if any. */
export function setActiveAttributes(attrs: Attrs): void {
  const current = currentState();
  if (!current?.tracer) return;
  try {
    trace.getSpan(context.active())?.setAttributes(cleanAttrs(attrs, current));
  } catch {
    // ignored
  }
}

/** The active span's trace id, for the run log. */
export function currentTraceId(): string | undefined {
  const current = currentState();
  if (!current?.tracer) return undefined;
  try {
    const spanContext = trace.getSpan(context.active())?.spanContext();
    // An unsampled trace is never exported, so it is not worth a link.
    return spanContext && trace.isSpanContextValid(spanContext) && (spanContext.traceFlags & 1) === 1
      ? spanContext.traceId
      : undefined;
  } catch {
    return undefined;
  }
}

/** The active span's W3C traceparent, to store beside work that resumes later. */
export function currentTraceParent(): string | undefined {
  const current = currentState();
  if (!current?.tracer) return undefined;
  try {
    const active = trace.getSpan(context.active());
    if (!active || !trace.isSpanContextValid(active.spanContext())) return undefined;
    const carrier: Record<string, string> = {};
    propagator.inject(context.active(), carrier, defaultTextMapSetter);
    const { traceparent } = carrier;
    return traceparent;
  } catch {
    return undefined;
  }
}

/** Validate an incoming traceparent header value; malformed values are dropped. */
export function parseTraceParent(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value || value.length > 100) return undefined;
  return /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test(value.trim()) ? value.trim() : undefined;
}

/** A trace link for the UI, or undefined when TRACE_URL_TEMPLATE is unset. */
export function traceUrl(template: string | undefined, traceId: string | null | undefined): string | null {
  if (!template || !traceId || !/^[0-9a-f]{32}$/.test(traceId)) return null;
  return template.replaceAll("{traceId}", traceId);
}
