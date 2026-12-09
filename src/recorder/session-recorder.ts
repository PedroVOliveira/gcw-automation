import fs from "node:fs/promises";
import path from "node:path";
import type { BrowserContext, Page, Request, Response, WebSocket } from "playwright";
import {
  PROJECT_PATHS,
  RECORDER_DEFAULTS,
  RecordingEventType,
  VIEWPORT,
} from "../core/constants.js";
import type { RunRecordingMetadata } from "../core/domain.js";
import {
  buildBrowserTelemetryScript,
  TELEMETRY_BINDING_NAME,
} from "./browser-telemetry-script.js";
import {
  sanitizeHeaders,
  sanitizePayload,
  sanitizeUrl,
} from "./sanitizer.js";

export interface RecordingEvent {
  readonly timestamp: string;
  readonly elapsedMs: number;
  readonly type: RecordingEventType;
  readonly payload: Record<string, unknown>;
}

export interface SessionRecorderOptions {
  readonly workflow: string;
  readonly character: string;
  readonly startUrl: string;
  readonly screenshotIntervalMs?: number;
  readonly recordingsDir?: string;
}

interface ClientEventMessage {
  readonly type: string;
  readonly payload: Record<string, unknown>;
  readonly clientTimestamp: number;
}

const activeBindingHandlers = new WeakMap<
  BrowserContext,
  (message: ClientEventMessage) => void
>();
const contextBindingNames = new WeakMap<BrowserContext, string>();
const registeredInitScriptContexts = new WeakSet<BrowserContext>();
let nextBindingId = 0;

function getOrCreateBindingName(context: BrowserContext): {
  readonly name: string;
  readonly isNew: boolean;
} {
  const existing = contextBindingNames.get(context);
  if (existing) {
    return { name: existing, isNew: false };
  }
  nextBindingId += 1;
  const name = `${TELEMETRY_BINDING_NAME}_${nextBindingId}`;
  contextBindingNames.set(context, name);
  return { name, isNew: true };
}

function isAlreadyRegisteredBindingError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /already registered/i.test(message);
}

const IGNORED_RESOURCE_TYPES = new Set<string>([
  "image",
  "font",
  "stylesheet",
  "media",
]);

function formatTimestampForDir(date: Date): string {
  return date.toISOString().replaceAll(":", "-").replaceAll(".", "-");
}

function toRecordingEventType(rawType: string): RecordingEventType | null {
  switch (rawType) {
    case RecordingEventType.KeyDown:
      return RecordingEventType.KeyDown;
    case RecordingEventType.KeyUp:
      return RecordingEventType.KeyUp;
    case RecordingEventType.PointerDown:
      return RecordingEventType.PointerDown;
    case RecordingEventType.PointerUp:
      return RecordingEventType.PointerUp;
    default:
      return null;
  }
}

export class SessionRecorder {
  private readonly context: BrowserContext;
  private readonly page: Page;
  private readonly options: SessionRecorderOptions;
  private readonly startedAtDate: Date;
  private readonly startedAtMs: number;
  private readonly outputDir: string;
  private readonly screenshotsDir: string;
  private readonly eventsFilePath: string;
  private readonly screenshotIntervalMs: number;
  private screenshotTimer: NodeJS.Timeout | null = null;
  private screenshotInFlight = false;
  private eventCount = 0;
  private screenshotCount = 0;
  private writeChain: Promise<void> = Promise.resolve();
  private stopped = false;
  private bindingHandler: ((message: ClientEventMessage) => void) | null = null;
  private activeBindingName: string | null = null;
  private readonly listenerCleanups: Array<() => void> = [];

  constructor(
    context: BrowserContext,
    page: Page,
    options: SessionRecorderOptions,
  ) {
    this.context = context;
    this.page = page;
    this.options = options;
    this.startedAtDate = new Date();
    this.startedAtMs = this.startedAtDate.getTime();
    this.screenshotIntervalMs =
      options.screenshotIntervalMs ?? RECORDER_DEFAULTS.screenshotIntervalMs;

    const dirName = `${options.workflow}-${options.character}-${formatTimestampForDir(this.startedAtDate)}`;
    const baseRecordingsDir =
      options.recordingsDir ?? PROJECT_PATHS.recordingsDir;
    this.outputDir = path.join(baseRecordingsDir, dirName);
    this.screenshotsDir = path.join(this.outputDir, "screenshots");
    this.eventsFilePath = path.join(this.outputDir, "events.jsonl");
  }

  public getOutputDir(): string {
    return this.outputDir;
  }

  public async start(): Promise<void> {
    await fs.mkdir(this.screenshotsDir, { recursive: true });

    await this.context.tracing.start({
      screenshots: true,
      snapshots: true,
      sources: false,
    });

    this.bindingHandler = (message: ClientEventMessage) => {
      const mappedType = toRecordingEventType(message.type);
      if (!mappedType) {
        return;
      }
      this.recordEvent(mappedType, message.payload);
    };
    activeBindingHandlers.set(this.context, this.bindingHandler);

    const { name: bindingName, isNew } = getOrCreateBindingName(this.context);
    this.activeBindingName = bindingName;

    if (isNew) {
      try {
        await this.context.exposeBinding(
          bindingName,
          (_source, message: ClientEventMessage) => {
            activeBindingHandlers.get(this.context)?.(message);
          },
        );
      } catch (error: unknown) {
        if (!isAlreadyRegisteredBindingError(error)) {
          throw error;
        }
      }
    }

    const telemetryScript = buildBrowserTelemetryScript(bindingName);
    if (!registeredInitScriptContexts.has(this.context)) {
      await this.context.addInitScript(telemetryScript);
      registeredInitScriptContexts.add(this.context);
    }

    if (!this.page.isClosed()) {
      await this.page.evaluate(telemetryScript).catch(() => {});
    }

    this.attachPageListeners();

    this.screenshotTimer = setInterval(() => {
      void this.captureSnapshot("interval");
    }, this.screenshotIntervalMs);
  }

  public async captureDomSnapshot(reason: string): Promise<void> {
    if (this.stopped || this.page.isClosed()) {
      return;
    }

    try {
      const snapshot = await this.page.evaluate((maxNodes: number) => {
        const canvases = Array.from(document.querySelectorAll("canvas")).map(
          (canvas) => {
            const rect = canvas.getBoundingClientRect();
            return {
              id: canvas.id || undefined,
              width: canvas.width,
              height: canvas.height,
              rect: {
                x: Math.round(rect.x),
                y: Math.round(rect.y),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
              },
            };
          },
        );

        const interactive = Array.from(
          document.querySelectorAll("button, a, input, select, [role='button']"),
        )
          .filter((el) => {
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          })
          .slice(0, maxNodes)
          .map((el) => ({
            tag: el.tagName.toLowerCase(),
            id: el.id || undefined,
            className:
              typeof el.className === "string"
                ? el.className.slice(0, 80)
                : undefined,
            text: (el.textContent ?? "").trim().slice(0, 60) || undefined,
          }));

        return {
          url: window.location.href,
          title: document.title,
          canvases,
          interactiveCount: interactive.length,
          interactive,
        };
      }, RECORDER_DEFAULTS.maxDomSummaryNodes);

      this.recordEvent(RecordingEventType.DomSnapshot, {
        reason,
        ...snapshot,
      });
    } catch {
      return;
    }
  }

  public async captureSnapshot(reason: string): Promise<void> {
    if (this.stopped || this.screenshotInFlight || this.page.isClosed()) {
      return;
    }

    this.screenshotInFlight = true;
    try {
      const index = String(this.screenshotCount + 1).padStart(4, "0");
      const filename = `${index}-${reason}.png`;
      const targetPath = path.join(this.screenshotsDir, filename);

      await this.page.screenshot({ path: targetPath });
      this.screenshotCount += 1;

      this.recordEvent(RecordingEventType.Screenshot, {
        reason,
        file: `screenshots/${filename}`,
        url: sanitizeUrl(this.page.url()),
      });
    } catch {
      return;
    } finally {
      this.screenshotInFlight = false;
    }
  }

  public async stop(): Promise<RunRecordingMetadata> {
    if (this.stopped) {
      return this.buildMetadata(new Date());
    }

    if (this.screenshotTimer) {
      clearInterval(this.screenshotTimer);
      this.screenshotTimer = null;
    }

    await this.captureDomSnapshot("final");
    await this.captureSnapshot("final");

    this.stopped = true;
    this.detachPageListeners();
    if (
      this.bindingHandler &&
      activeBindingHandlers.get(this.context) === this.bindingHandler
    ) {
      activeBindingHandlers.delete(this.context);
    }
    this.bindingHandler = null;
    if (this.activeBindingName && !this.page.isClosed()) {
      const expectedName = this.activeBindingName;
      await this.page
        .evaluate((name: string) => {
          const w = window as unknown as Record<string, unknown>;
          if (w.__gcwActiveRecordBinding === name) {
            w.__gcwActiveRecordBinding = null;
          }
        }, expectedName)
        .catch(() => {});
    }
    this.activeBindingName = null;

    const tracePath = path.join(this.outputDir, "trace.zip");
    await this.context.tracing.stop({ path: tracePath }).catch(() => {});

    await this.writeChain;

    const metadata = this.buildMetadata(new Date());
    await fs.writeFile(
      path.join(this.outputDir, "metadata.json"),
      JSON.stringify(metadata, null, 2),
      "utf-8",
    );

    return metadata;
  }

  private attachPageListeners(): void {
    const onFrameNavigated = (frame: ReturnType<Page["mainFrame"]>): void => {
      if (frame !== this.page.mainFrame()) {
        return;
      }
      this.recordEvent(RecordingEventType.Navigation, {
        url: sanitizeUrl(frame.url()),
      });
      void this.captureDomSnapshot("navigation");
      void this.captureSnapshot("navigation");
    };
    this.page.on("framenavigated", onFrameNavigated);
    this.listenerCleanups.push(() => {
      this.page.off("framenavigated", onFrameNavigated);
    });

    const onRequest = (request: Request): void => {
      if (IGNORED_RESOURCE_TYPES.has(request.resourceType())) {
        return;
      }
      this.recordEvent(RecordingEventType.HttpRequest, {
        method: request.method(),
        resourceType: request.resourceType(),
        url: sanitizeUrl(request.url()),
        headers: sanitizeHeaders(request.headers()),
      });
    };
    this.page.on("request", onRequest);
    this.listenerCleanups.push(() => {
      this.page.off("request", onRequest);
    });

    const onResponse = (response: Response): void => {
      if (IGNORED_RESOURCE_TYPES.has(response.request().resourceType())) {
        return;
      }
      this.recordEvent(RecordingEventType.HttpResponse, {
        status: response.status(),
        url: sanitizeUrl(response.url()),
        resourceType: response.request().resourceType(),
      });
    };
    this.page.on("response", onResponse);
    this.listenerCleanups.push(() => {
      this.page.off("response", onResponse);
    });

    const onWebSocket = (ws: WebSocket): void => {
      const wsUrl = sanitizeUrl(ws.url());
      this.recordEvent(RecordingEventType.WebSocketOpen, { url: wsUrl });

      const onFrameSent = (frame: { payload: string | Buffer }): void => {
        this.recordEvent(RecordingEventType.WebSocketFrameSent, {
          url: wsUrl,
          payload: sanitizePayload(frame.payload),
        });
      };
      const onFrameReceived = (frame: { payload: string | Buffer }): void => {
        this.recordEvent(RecordingEventType.WebSocketFrameReceived, {
          url: wsUrl,
          payload: sanitizePayload(frame.payload),
        });
      };
      const onClose = (): void => {
        this.recordEvent(RecordingEventType.WebSocketClose, { url: wsUrl });
      };

      ws.on("framesent", onFrameSent);
      ws.on("framereceived", onFrameReceived);
      ws.on("close", onClose);
      this.listenerCleanups.push(() => {
        ws.off("framesent", onFrameSent);
        ws.off("framereceived", onFrameReceived);
        ws.off("close", onClose);
      });
    };
    this.page.on("websocket", onWebSocket);
    this.listenerCleanups.push(() => {
      this.page.off("websocket", onWebSocket);
    });

    const onConsole = (msg: { type: () => string; text: () => string }): void => {
      if (msg.type() !== "error") {
        return;
      }
      this.recordEvent(RecordingEventType.ConsoleError, {
        text: msg.text(),
      });
    };
    this.page.on("console", onConsole);
    this.listenerCleanups.push(() => {
      this.page.off("console", onConsole);
    });

    const onPageError = (error: Error): void => {
      this.recordEvent(RecordingEventType.PageError, {
        message: error.message,
      });
    };
    this.page.on("pageerror", onPageError);
    this.listenerCleanups.push(() => {
      this.page.off("pageerror", onPageError);
    });
  }

  private detachPageListeners(): void {
    while (this.listenerCleanups.length > 0) {
      const cleanup = this.listenerCleanups.pop();
      try {
        cleanup?.();
      } catch {
        // Ignore cleanup errors on already-closed targets
      }
    }
  }

  private recordEvent(
    type: RecordingEventType,
    payload: Record<string, unknown>,
  ): void {
    if (this.stopped) {
      return;
    }

    const now = new Date();
    const event: RecordingEvent = {
      timestamp: now.toISOString(),
      elapsedMs: now.getTime() - this.startedAtMs,
      type,
      payload,
    };

    this.eventCount += 1;
    const line = `${JSON.stringify(event)}\n`;
    this.writeChain = this.writeChain
      .then(() => fs.appendFile(this.eventsFilePath, line, "utf-8"))
      .catch(() => {});
  }

  private buildMetadata(finishedAtDate: Date): RunRecordingMetadata {
    return {
      workflow: this.options.workflow,
      character: this.options.character,
      startedAt: this.startedAtDate.toISOString(),
      finishedAt: finishedAtDate.toISOString(),
      durationMs: finishedAtDate.getTime() - this.startedAtMs,
      startUrl: this.options.startUrl,
      viewport: {
        width: VIEWPORT.width,
        height: VIEWPORT.height,
      },
      eventCount: this.eventCount,
      screenshotCount: this.screenshotCount,
    };
  }
}
