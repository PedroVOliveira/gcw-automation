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
}

interface ClientEventMessage {
  readonly type: string;
  readonly payload: Record<string, unknown>;
  readonly clientTimestamp: number;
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
    this.outputDir = path.join(PROJECT_PATHS.recordingsDir, dirName);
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

    await this.context.exposeBinding(
      TELEMETRY_BINDING_NAME,
      (_source, message: ClientEventMessage) => {
        const mappedType = toRecordingEventType(message.type);
        if (!mappedType) {
          return;
        }
        this.recordEvent(mappedType, message.payload);
      },
    );

    await this.context.addInitScript(
      buildBrowserTelemetryScript(TELEMETRY_BINDING_NAME),
    );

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
    this.page.on("framenavigated", (frame) => {
      if (frame !== this.page.mainFrame()) {
        return;
      }
      this.recordEvent(RecordingEventType.Navigation, {
        url: sanitizeUrl(frame.url()),
      });
      void this.captureDomSnapshot("navigation");
      void this.captureSnapshot("navigation");
    });

    this.page.on("request", (request: Request) => {
      if (IGNORED_RESOURCE_TYPES.has(request.resourceType())) {
        return;
      }
      this.recordEvent(RecordingEventType.HttpRequest, {
        method: request.method(),
        resourceType: request.resourceType(),
        url: sanitizeUrl(request.url()),
        headers: sanitizeHeaders(request.headers()),
      });
    });

    this.page.on("response", (response: Response) => {
      if (IGNORED_RESOURCE_TYPES.has(response.request().resourceType())) {
        return;
      }
      this.recordEvent(RecordingEventType.HttpResponse, {
        status: response.status(),
        url: sanitizeUrl(response.url()),
        resourceType: response.request().resourceType(),
      });
    });

    this.page.on("websocket", (ws: WebSocket) => {
      const wsUrl = sanitizeUrl(ws.url());
      this.recordEvent(RecordingEventType.WebSocketOpen, { url: wsUrl });

      ws.on("framesent", (frame) => {
        this.recordEvent(RecordingEventType.WebSocketFrameSent, {
          url: wsUrl,
          payload: sanitizePayload(frame.payload),
        });
      });

      ws.on("framereceived", (frame) => {
        this.recordEvent(RecordingEventType.WebSocketFrameReceived, {
          url: wsUrl,
          payload: sanitizePayload(frame.payload),
        });
      });

      ws.on("close", () => {
        this.recordEvent(RecordingEventType.WebSocketClose, { url: wsUrl });
      });
    });

    this.page.on("console", (msg) => {
      if (msg.type() !== "error") {
        return;
      }
      this.recordEvent(RecordingEventType.ConsoleError, {
        text: msg.text(),
      });
    });

    this.page.on("pageerror", (error) => {
      this.recordEvent(RecordingEventType.PageError, {
        message: error.message,
      });
    });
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
