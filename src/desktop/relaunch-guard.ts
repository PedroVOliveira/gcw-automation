const LAUNCH_REASON = "launch";
const HOLD_REASON = "hold";

interface LockRequest extends Record<string, unknown> {
  readonly reason: typeof LAUNCH_REASON | typeof HOLD_REASON;
}

/** The subset of Electron's App the relaunch guard uses. */
export interface SingleInstanceApp {
  requestSingleInstanceLock(request: LockRequest): boolean;
  releaseSingleInstanceLock(): void;
  on(
    event: "second-instance",
    listener: (
      event: unknown,
      argv: string[],
      workingDirectory: string,
      request: unknown,
    ) => void,
  ): unknown;
}

export interface RelaunchGuard {
  /** False when a hidden instance answers this launch, which must then quit. */
  claimLaunch(): boolean;
  hold(): void;
  release(): void;
}

function isLaunchRequest(request: unknown): boolean {
  return (
    typeof request === "object" &&
    request !== null &&
    "reason" in request &&
    request.reason === LAUNCH_REASON
  );
}

/**
 * The lock is held only while the panel is hidden, so that outside the Modo
 * Segundo Plano launching the app again still starts another instance.
 */
export function createRelaunchGuard(
  app: SingleInstanceApp,
  onRelaunch: () => void,
): RelaunchGuard {
  app.on("second-instance", (_event, _argv, _workingDirectory, request) => {
    if (isLaunchRequest(request)) {
      onRelaunch();
    }
  });

  return {
    claimLaunch(): boolean {
      if (!app.requestSingleInstanceLock({ reason: LAUNCH_REASON })) {
        return false;
      }
      app.releaseSingleInstanceLock();
      return true;
    },
    hold(): void {
      app.requestSingleInstanceLock({ reason: HOLD_REASON });
    },
    release(): void {
      app.releaseSingleInstanceLock();
    },
  };
}
