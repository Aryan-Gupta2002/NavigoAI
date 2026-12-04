export type RaceOutcome<T> =
  | { status: "done"; value: T }
  | { status: "aborted" }
  | { status: "timeout" };

/**
 * Wait for `ms`, resolving early if the signal aborts. Used for explicit waits
 * and retry backoff; it never issues LLM requests while running.
 */
export function sleep(
  ms: number,
  signal: AbortSignal,
): Promise<"completed" | "aborted"> {
  if (signal.aborted) {
    return Promise.resolve("aborted");
  }

  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;

    const onAbort = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      signal.removeEventListener("abort", onAbort);
      resolve("aborted");
    };

    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve("completed");
    }, Math.max(0, ms));

    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Bound an operation that cannot consume an AbortSignal itself. When the
 * timeout/abort wins we stop awaiting the operation but do NOT claim it has
 * stopped; its eventual rejection is swallowed to avoid unhandled rejections.
 * Callers must still close the underlying browser/session to settle it.
 */
export function raceWithTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<RaceOutcome<T>> {
  if (signal.aborted) {
    operation.catch(() => {});
    return Promise.resolve({ status: "aborted" });
  }

  return new Promise<RaceOutcome<T>>((resolve, reject) => {
    let settled = false;

    const timer = setTimeout(() => {
      finish();
      resolve({ status: "timeout" });
    }, Math.max(0, timeoutMs));

    const onAbort = (): void => {
      finish();
      resolve({ status: "aborted" });
    };

    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };

    signal.addEventListener("abort", onAbort, { once: true });

    operation.then(
      (value) => {
        if (settled) {
          return;
        }
        finish();
        resolve({ status: "done", value });
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        finish();
        reject(error);
      },
    );
  });
}
