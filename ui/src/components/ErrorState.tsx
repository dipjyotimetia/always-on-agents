import { Component, type ErrorInfo, type ReactNode } from "react";
import { errorText } from "../lib/api.js";
import { IconAlert } from "./icons.js";
import { Button, Skeleton } from "./primitives.js";

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="error-state" role="alert">
      <IconAlert />
      <div>
        <p className="error-title">Could not load this</p>
        <p className="muted">{errorText(error)}</p>
      </div>
      {onRetry ? <Button onClick={onRetry}>Retry</Button> : null}
    </div>
  );
}

type BoundaryProps = { children: ReactNode; resetKey: string };
type BoundaryState = { error: unknown; failed: boolean };

/** Catches a view that throws while rendering, so the shell stays up. */
export class ErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { error: null, failed: false };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { error, failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.warn("view failed", error, info.componentStack);
  }

  override componentDidUpdate(previous: BoundaryProps): void {
    if (previous.resetKey !== this.props.resetKey && this.state.failed) this.setState({ error: null, failed: false });
  }

  override render(): ReactNode {
    if (this.state.failed) {
      return <ErrorState error={this.state.error} onRetry={() => this.setState({ error: null, failed: false })} />;
    }
    return this.props.children;
  }
}

/**
 * Loading skeleton, error with Retry, or the data. Keeps showing data already
 * loaded while a background refetch fails.
 */
/** What QueryView reads; plain and infinite queries both fit. */
type ViewableQuery<T> = { data: T | undefined; isError: boolean; error: unknown; refetch(): unknown };

export function QueryView<T>({
  query,
  children,
  skeleton,
}: {
  query: ViewableQuery<T>;
  children(data: T): ReactNode;
  skeleton?: ReactNode;
}) {
  if (query.data !== undefined) return <>{children(query.data)}</>;
  if (query.isError) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  return <>{skeleton === undefined ? <Skeleton lines={4} /> : skeleton}</>;
}

/** "Load more" under a paged list; nothing once the last page is in. */
export function LoadMore({
  query,
}: {
  query: { hasNextPage: boolean; isFetchingNextPage: boolean; isFetchNextPageError: boolean; fetchNextPage(): unknown };
}) {
  if (!query.hasNextPage) return null;
  return (
    <div className="actions actions-center">
      <Button
        size="small"
        variant="ghost"
        disabled={query.isFetchingNextPage}
        onClick={() => void query.fetchNextPage()}
      >
        {query.isFetchingNextPage
          ? "Loading…"
          : query.isFetchNextPageError
            ? "Could not load more. Try again"
            : "Load more"}
      </Button>
    </div>
  );
}
