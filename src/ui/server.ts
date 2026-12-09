import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchPersistentGameBrowser } from "../core/browser.js";
import {
  DifficultyPreset,
  GAME_LOBBY_URL,
  KeymapPreset,
  PROJECT_PATHS,
  StopConditionKind,
  WorkflowName,
} from "../core/constants.js";
import {
  keybindingsFromPreset,
  type ExecutionPlanItem,
  type Keybindings,
} from "../core/domain.js";
import { StateSensor } from "../core/state-sensor.js";
import {
  DEFAULT_USER_SETTINGS,
  loadUserSettings,
  updateUserSettings,
  UserSettingsValidationError,
} from "../core/user-settings.js";
import {
  runExecutionPlanItem,
  type RunnerProgressEvent,
} from "../core/workflow-runner.js";
import { SessionRecorder } from "../recorder/session-recorder.js";

const UI_PORT = 4173;
const UI_HOST = "127.0.0.1";
const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_HTML_PATH = path.join(CURRENT_DIR, "dashboard.html");

type ControllerMode = "idle" | "running" | "recording";

interface StartRequestBody {
  readonly workflow: WorkflowName;
  readonly characters: readonly string[];
  readonly maxRuns: number;
  readonly infinite: boolean;
  readonly retries: number;
  readonly stopOnFailure: boolean;
  readonly recordTelemetry?: boolean;
  readonly difficulty: DifficultyPreset;
  readonly keymap?: KeymapPreset;
  readonly keybindings?: Keybindings;
}

export interface RecordRequestBody {
  readonly workflow: string;
  readonly character: string;
}

export interface UiServerOptions {
  readonly dataDir?: string;
  readonly isPackaged?: boolean;
  readonly onStartRecording?: (body: RecordRequestBody) => Promise<void>;
}

function resolveIsDevMode(options?: UiServerOptions): boolean {
  const isPackaged =
    options?.isPackaged ?? process.env.GCW_PACKAGED === "1";
  return !isPackaged;
}

const sseClients = new Set<ServerResponse>();
let mode: ControllerMode = "idle";
let aborted = false;
let stopRecordingCallback: (() => Promise<void>) | null = null;

function broadcast(payload: Record<string, unknown>): void {
  const frame = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    res.write(frame);
  }
}

function setMode(nextMode: ControllerMode): void {
  mode = nextMode;
  broadcast({ kind: "status", mode });
}

let consoleBridgeInstalled = false;

function installConsoleBridge(): void {
  if (consoleBridgeInstalled) {
    return;
  }
  consoleBridgeInstalled = true;

  const originalLog = console.log.bind(console);
  const originalWarn = console.warn.bind(console);
  const originalError = console.error.bind(console);

  console.log = (...args: unknown[]): void => {
    originalLog(...args);
    broadcast({ kind: "log", level: "info", message: args.map(String).join(" ") });
  };
  console.warn = (...args: unknown[]): void => {
    originalWarn(...args);
    broadcast({ kind: "log", level: "warn", message: args.map(String).join(" ") });
  };
  console.error = (...args: unknown[]): void => {
    originalError(...args);
    broadcast({ kind: "log", level: "error", message: args.map(String).join(" ") });
  };
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf-8")) as T;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function listArtifacts(): Promise<
  readonly { readonly name: string; readonly hasScreenshot: boolean }[]
> {
  try {
    const entries = await fs.readdir(PROJECT_PATHS.artifactsDir, {
      withFileTypes: true,
    });
    const dirs = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse();

    const results: { readonly name: string; readonly hasScreenshot: boolean }[] = [];
    for (const name of dirs) {
      const shotPath = path.join(PROJECT_PATHS.artifactsDir, name, "failure.png");
      const hasScreenshot = await fs
        .access(shotPath)
        .then(() => true)
        .catch(() => false);
      results.push({ name, hasScreenshot });
    }
    return results;
  } catch {
    return [];
  }
}

async function resolveRunKeybindings(
  body: StartRequestBody,
  dataDir?: string,
): Promise<Keybindings> {
  if (body.keybindings) {
    return body.keybindings;
  }
  if (body.keymap) {
    return keybindingsFromPreset(body.keymap);
  }
  const settings = await loadUserSettings(dataDir);
  return settings.keybindings;
}

async function startAutomation(
  body: StartRequestBody,
  isDevMode: boolean,
  dataDir?: string,
): Promise<void> {
  aborted = false;
  setMode("running");

  const resolvedKeybindings = await resolveRunKeybindings(body, dataDir);
  const session = await launchPersistentGameBrowser();
  const sensor = new StateSensor(session.page);
  sensor.attach();

  let autoRecorder: SessionRecorder | null = null;
  if (isDevMode && body.recordTelemetry) {
    autoRecorder = new SessionRecorder(session.context, session.page, {
      workflow: `${body.workflow}-auto`,
      character: body.characters[0] ?? "roster",
      startUrl: GAME_LOBBY_URL,
    });
    await autoRecorder.start();
    console.log(
      `Telemetria da automacao sendo gravada em: ${autoRecorder.getOutputDir()}`,
    );
  }

  try {
    for (const characterId of body.characters) {
      if (aborted) {
        break;
      }
      const item: ExecutionPlanItem = {
        characterId,
        workflow: body.workflow,
        stopCondition: body.infinite
          ? { kind: StopConditionKind.UntilDepleted }
          : {
              kind: StopConditionKind.MaxRuns,
              maxRuns: Math.max(1, body.maxRuns),
            },
        maxRetries: body.stopOnFailure ? 0 : Math.max(0, body.retries),
        stopOnFailure: body.stopOnFailure,
        difficulty: body.difficulty,
      };
      const summary = await runExecutionPlanItem(
        session.context,
        session.page,
        sensor,
        item,
        resolvedKeybindings,
        () => aborted,
        {
          disablePerRunTracing: !isDevMode || Boolean(autoRecorder),
          disableFailureArtifacts: !isDevMode,
          onEvent: (event: RunnerProgressEvent) => {
            broadcast({ kind: "progress", ...event });
          },
        },
      );
      if (body.stopOnFailure && (summary.defeats > 0 || summary.failures > 0)) {
        break;
      }
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Erro na execucao: ${message}`);
  } finally {
    if (autoRecorder) {
      const meta = await autoRecorder.stop();
      console.log(
        `Telemetria salva (${meta.eventCount} eventos, ${meta.screenshotCount} screenshots) em: ${autoRecorder.getOutputDir()}`,
      );
    }
    await session.close();
    setMode("idle");
  }
}

async function startRecording(body: RecordRequestBody): Promise<void> {
  aborted = false;
  setMode("recording");

  const session = await launchPersistentGameBrowser();
  const recorder = new SessionRecorder(session.context, session.page, {
    workflow: body.workflow,
    character: body.character,
    startUrl: GAME_LOBBY_URL,
  });

  await recorder.start();
  console.log(`Gravando RunRecording em: ${recorder.getOutputDir()}`);

  await session.page.goto(GAME_LOBBY_URL, { waitUntil: "domcontentloaded" });
  await recorder.captureDomSnapshot("initial");
  await recorder.captureSnapshot("initial");

  let finished = false;
  const finish = async (): Promise<void> => {
    if (finished) {
      return;
    }
    finished = true;
    stopRecordingCallback = null;
    const metadata = await recorder.stop();
    await session.close();
    console.log(
      `RunRecording salva (${metadata.eventCount} eventos, ${metadata.screenshotCount} screenshots).`,
    );
    setMode("idle");
  };

  stopRecordingCallback = finish;
  session.page.once("close", () => {
    void finish();
  });
}

export interface UiServerInstance {
  readonly server: http.Server;
  readonly request: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  readonly close: () => Promise<void>;
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options?: UiServerOptions,
): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${UI_HOST}:${UI_PORT}`);
  const isDevMode = resolveIsDevMode(options);

  if (req.method === "GET" && url.pathname === "/") {
    const html = await fs.readFile(DASHBOARD_HTML_PATH, "utf-8");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/settings") {
    const settings = await loadUserSettings(options?.dataDir);
    sendJson(res, 200, {
      settings,
      defaults: DEFAULT_USER_SETTINGS,
      isDevMode,
    });
    return;
  }

  if (req.method === "PUT" && url.pathname === "/api/settings") {
    let body: unknown;
    try {
      body = await readJsonBody<unknown>(req);
    } catch {
      sendJson(res, 400, { error: "JSON invalido no corpo da requisicao." });
      return;
    }

    try {
      const settings = await updateUserSettings(body, options?.dataDir);
      sendJson(res, 200, { settings });
    } catch (error: unknown) {
      if (error instanceof UserSettingsValidationError) {
        sendJson(res, 400, { error: error.message });
        return;
      }
      throw error;
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/config") {
    sendJson(res, 200, { isDevMode });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    sseClients.add(res);
    res.write(`data: ${JSON.stringify({ kind: "status", mode })}\n\n`);
    req.on("close", () => {
      sseClients.delete(res);
    });
    return;
  }

  if (isDevMode && req.method === "GET" && url.pathname === "/api/diagnostics") {
    const artifacts = await listArtifacts();
    sendJson(res, 200, { artifacts });
    return;
  }

  if (isDevMode && req.method === "GET" && url.pathname === "/api/artifact-image") {
    const dirName = path.basename(url.searchParams.get("dir") ?? "");
    const imagePath = path.join(
      PROJECT_PATHS.artifactsDir,
      dirName,
      "failure.png",
    );
    try {
      const data = await fs.readFile(imagePath);
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(data);
    } catch {
      sendJson(res, 404, { error: "Screenshot nao encontrado" });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/start") {
    if (mode !== "idle") {
      sendJson(res, 409, { error: "Ja existe uma execucao ativa." });
      return;
    }
    const body = await readJsonBody<StartRequestBody>(req);
    void startAutomation(body, isDevMode, options?.dataDir);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (isDevMode && req.method === "POST" && url.pathname === "/api/record") {
    if (mode !== "idle") {
      sendJson(res, 409, { error: "Ja existe uma execucao ativa." });
      return;
    }
    const body = await readJsonBody<RecordRequestBody>(req);
    const recordHandler = options?.onStartRecording ?? startRecording;
    void recordHandler(body);
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/stop") {
    aborted = true;
    console.log("Solicitacao de parada enviada pelo painel...");
    if (stopRecordingCallback) {
      void stopRecordingCallback();
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  sendJson(res, 404, { error: "Rota nao encontrada" });
}

export interface RunningUiServer {
  readonly url: string;
  readonly port: number;
  readonly close: () => Promise<void>;
}

export function createUiServer(options?: UiServerOptions): UiServerInstance {
  const request = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    try {
      await handleRequest(req, res, options);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(res, 500, { error: message });
    }
  };

  const server = http.createServer((req, res) => {
    void request(req, res);
  });

  const close = async (): Promise<void> => {
    aborted = true;
    if (stopRecordingCallback) {
      await stopRecordingCallback().catch(() => {});
    }
    for (const client of sseClients) {
      client.end();
    }
    sseClients.clear();
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  };

  return { server, request, close };
}

export async function startUiServer(
  port: number = UI_PORT,
  options?: UiServerOptions,
): Promise<RunningUiServer> {
  installConsoleBridge();

  const { server, close } = createUiServer(options);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, UI_HOST, () => resolve());
  });

  const address = server.address();
  const actualPort =
    address !== null && typeof address === "object" ? address.port : port;
  const url = `http://${UI_HOST}:${actualPort}`;

  console.log(`Painel GCW Automation disponivel em: ${url}`);
  return { url, port: actualPort, close };
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const currentFilePath = path.resolve(fileURLToPath(import.meta.url));
if (invokedPath === currentFilePath) {
  void startUiServer(UI_PORT);
}
