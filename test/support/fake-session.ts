import type { BrowserContext, Page } from "playwright";
import { RunOutcome, WorkflowName } from "../../src/core/constants.js";
import type { SingleRunResult, Workflow } from "../../src/core/domain.js";
import { StateSensor } from "../../src/core/state-sensor.js";
import type {
  AutomationBrowserSession,
  SessionControlContext,
} from "../../src/ui/server.js";

export interface FakeRun {
  readonly finish: (result: SingleRunResult) => void;
}

export interface FakeSessionOptions {
  readonly prepareRoom?: () => Promise<void>;
  /** Visible text of the game page. */
  readonly pageText?: () => string;
}

/** A Berkas session whose runs end only when the test says so. */
export function createFakeSessions(options: FakeSessionOptions = {}) {
  // A fresh sensor per question, so no earlier detection stays cached.
  const readPage = (): StateSensor =>
    new StateSensor({
      isClosed: () => false,
      evaluate: async () => options.pageText?.() ?? "",
    } as unknown as Page);
  const queued: FakeRun[] = [];
  const waiters: Array<(run: FakeRun) => void> = [];

  const createSession = async (
    _request: unknown,
    control: SessionControlContext,
  ): Promise<AutomationBrowserSession> => {
    const workflowOverride: Workflow = {
      name: WorkflowName.Berkas,
      prepareRoom: async () => options.prepareRoom?.(),
      executeRun: () =>
        new Promise<SingleRunResult>((resolve) => {
          const unsubscribe = control.onAbort(() =>
            resolve({ outcome: RunOutcome.Aborted, durationMs: 10 }),
          );
          const run: FakeRun = {
            finish: (result) => {
              unsubscribe();
              resolve(result);
            },
          };
          const waiter = waiters.shift();
          if (waiter) {
            waiter(run);
          } else {
            queued.push(run);
          }
        }),
    };
    return {
      context: {
        tracing: { start: async () => {}, stop: async () => {} },
      } as unknown as BrowserContext,
      page: {
        goto: async () => null,
        screenshot: async () => Buffer.from([]),
      } as unknown as Page,
      sensor: {
        syncExistingState: async () => {},
        getSnapshot: () => ({ isInMatch: false }),
        isMaintenanceOrUpdateActive: () =>
          readPage().isMaintenanceOrUpdateActive(),
        isServerUnavailable: () => readPage().isServerUnavailable(),
      } as unknown as StateSensor,
      workflowOverride,
      close: async () => {},
    };
  };

  return {
    createSession,
    nextRun: (): Promise<FakeRun> => {
      const run = queued.shift();
      return run
        ? Promise.resolve(run)
        : new Promise((resolve) => waiters.push(resolve));
    },
  };
}
