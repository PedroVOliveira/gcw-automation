import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "playwright";
import {
  openGameBrowserSession,
  type PersistentGameSession,
} from "../core/browser.js";
import {
  DifficultyPreset,
  GAME_LOBBY_URL,
  GAME_ORIGIN,
  KeymapPreset,
  PROJECT_PATHS,
  StopConditionKind,
  WORKFLOW_LABELS,
  WorkflowName,
} from "../core/constants.js";
import {
  keybindingsFromPreset,
  type ExecutionPlanItem,
  type Keybindings,
  type Workflow,
} from "../core/domain.js";
import { buildSetGameAudioScript } from "../core/game-audio.js";
import type {
  SessionEndReason,
  SessionSnapshot,
} from "../core/session-snapshot.js";
import { StateSensor } from "../core/state-sensor.js";
import {
  DEFAULT_USER_SETTINGS,
  loadUserSettings,
  updateUserSettings,
  UserSettingsValidationError,
} from "../core/user-settings.js";
import {
  runExecutionPlanItem,
  type RunBoundaryAction,
  type RunnerProgressEvent,
  type RunTallies,
} from "../core/workflow-runner.js";
import { resolveCharacter } from "../characters/registry.js";
import { SessionRecorder } from "../recorder/session-recorder.js";

const UI_PORT = 4173;
const UI_HOST = "127.0.0.1";
const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_HTML_PATH = path.join(CURRENT_DIR, "dashboard.html");
const CHARACTER_ASSETS_DIR = path.join(CURRENT_DIR, "assets", "characters");
const CHARACTER_ASSET_PREFIX = "/assets/characters/";
const CHARACTER_ASSET_FILENAME_PATTERN = /^[a-z0-9-]+\.png$/;
const NO_TALLIES: RunTallies = { victories: 0, defeats: 0, failures: 0 };

export type ControllerMode =
  | "idle"
  | "running"
  | "pausing"
  | "paused"
  | "stopping"
  | "recording";

export interface SessionState {
  readonly mode: ControllerMode;
  /** Null until the first session starts. */
  readonly session: SessionSnapshot | null;
}

export interface SessionControlContext {
  readonly isAborted: () => boolean;
  readonly shouldStopAfterRun: () => boolean;
  readonly onRunBoundary: () => Promise<RunBoundaryAction>;
  readonly onAbort: (listener: () => void) => () => void;
  readonly emitProgress: (event: RunnerProgressEvent) => void;
}

export interface AutomationBrowserSession {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly sensor: StateSensor;
  readonly close: () => Promise<void>;
  readonly isEmbedded?: boolean;
  readonly workflowOverride?: Workflow;
  readonly resolveWorkflowOverride?: (workflow: WorkflowName) => Workflow;
}

export interface UiAutomationRequest {
  readonly workflow: WorkflowName;
  readonly characterId: string;
  readonly maxRuns: number;
  readonly infinite: boolean;
  readonly retries: number;
  readonly stopOnFailure: boolean;
  readonly recordTelemetry?: boolean;
  readonly difficulty: DifficultyPreset;
  readonly keymap?: KeymapPreset;
  readonly keybindings: Keybindings;
}

export interface RecordRequestBody {
  readonly workflow: string;
  readonly character: string;
}

export interface UiServerOptions {
  readonly dataDir?: string;
  readonly isPackaged?: boolean;
  readonly onStartRecording?: (body: RecordRequestBody) => Promise<void>;
  readonly openBrowserSession?: () => Promise<PersistentGameSession>;
  /** Runs before Playwright connects to the game browser. */
  readonly beforeBrowserConnect?: () => Promise<void>;
  readonly workflowOverride?: Workflow;
  readonly onSessionEnd?: (snapshot: SessionSnapshot) => void;
  /** Called on every mode or session snapshot change. */
  readonly onSessionChange?: (state: SessionState) => void;
  readonly runAutomation?: (
    request: UiAutomationRequest,
    control: SessionControlContext,
  ) => Promise<void>;
  readonly createSession?: (
    request: UiAutomationRequest,
    control: SessionControlContext,
  ) => Promise<AutomationBrowserSession>;
}

interface StartRequestBody {
  readonly workflow: WorkflowName;
  readonly characterId?: string;
  readonly characters?: readonly string[];
  readonly maxRuns: number;
  readonly infinite: boolean;
  readonly retries: number;
  readonly stopOnFailure: boolean;
  readonly recordTelemetry?: boolean;
  readonly difficulty: DifficultyPreset;
  readonly keymap?: KeymapPreset;
  readonly keybindings?: Keybindings;
}

function isOnGameOrigin(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).origin === GAME_ORIGIN;
  } catch {
    return false;
  }
}

function keybindingsEqual(a: Keybindings, b: Keybindings): boolean {
  return (
    a.left === b.left &&
    a.right === b.right &&
    a.up === b.up &&
    a.down === b.down &&
    a.hpKey === b.hpKey &&
    a.hpEnabled === b.hpEnabled &&
    a.mpKey === b.mpKey &&
    a.mpEnabled === b.mpEnabled
  );
}

function resolveSelectedCharacterId(body: StartRequestBody): string | null {
  const candidate = body.characterId ?? body.characters?.[0];
  const trimmed = candidate?.trim();
  return trimmed ? trimmed : null;
}

async function isServerDown(sensor: StateSensor): Promise<boolean> {
  try {
    return await sensor.isServerUnavailable();
  } catch {
    return false;
  }
}

function resolveTargetRuns(request: UiAutomationRequest): number | null {
  return request.infinite ? null : Math.max(1, request.maxRuns);
}

function describeTarget(
  request: UiAutomationRequest,
): Pick<SessionSnapshot, "characterName" | "workflowLabel" | "targetRuns"> {
  let characterName = request.characterId;
  try {
    characterName = resolveCharacter(
      request.characterId,
      request.keybindings,
    ).displayName;
  } catch {
    // An unknown Character fails the session later, with its own message.
  }
  return {
    characterName,
    workflowLabel: WORKFLOW_LABELS[request.workflow] ?? request.workflow,
    targetRuns: resolveTargetRuns(request),
  };
}

function createSessionSnapshot(
  request: UiAutomationRequest,
): SessionSnapshot {
  return {
    ...describeTarget(request),
    currentRun: null,
    ...NO_TALLIES,
    endReason: null,
  };
}

function resolveIsDevMode(options?: UiServerOptions): boolean {
  const isPackaged =
    options?.isPackaged ?? process.env.GCW_PACKAGED === "1";
  return !isPackaged;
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

export interface UiApp {
  readonly handleRequest: (
    req: IncomingMessage,
    res: ServerResponse,
  ) => Promise<void>;
  readonly close: () => Promise<void>;
}

export interface UiServerInstance {
  readonly server: http.Server;
  readonly request: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  readonly close: () => Promise<void>;
}

let consoleBridgeInstalled = false;
const consoleBroadcasters = new Set<(payload: Record<string, unknown>) => void>();

function installConsoleBridge(): void {
  if (consoleBridgeInstalled) {
    return;
  }
  consoleBridgeInstalled = true;

  const originalLog = console.log.bind(console);
  const originalWarn = console.warn.bind(console);
  const originalError = console.error.bind(console);

  const emitLog = (level: string, args: readonly unknown[]): void => {
    const payload = {
      kind: "log",
      level,
      message: args.map(String).join(" "),
    };
    for (const broadcast of consoleBroadcasters) {
      broadcast(payload);
    }
  };

  console.log = (...args: unknown[]): void => {
    originalLog(...args);
    emitLog("info", args);
  };
  console.warn = (...args: unknown[]): void => {
    originalWarn(...args);
    emitLog("warn", args);
  };
  console.error = (...args: unknown[]): void => {
    originalError(...args);
    emitLog("error", args);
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

function hasAudioPatch(body: unknown): boolean {
  return (
    body !== null &&
    typeof body === "object" &&
    ("audioVolume" in body || "audioMuted" in body)
  );
}

export function createUiApp(options: UiServerOptions = {}): UiApp {
  const sseClients = new Set<ServerResponse>();
  let mode: ControllerMode = "idle";
  let aborted = false;
  let stopAfterRunRequested = false;
  let pauseRequested = false;
  let pauseWaiter: ((action: RunBoundaryAction) => void) | null = null;
  let activeConfig: UiAutomationRequest | null = null;
  let pendingConfig: UiAutomationRequest | null = null;
  let activeSessionIsEmbedded = false;
  let activeSensor: StateSensor | null = null;
  let externalGamePage: Page | null = null;
  let executionPhase: "idle" | "preparing" | "in-run" = "idle";
  const abortListeners = new Set<() => void>();
  let stopRecordingCallback: (() => Promise<void>) | null = null;
  let sessionSnapshot: SessionSnapshot | null = null;
  let goalReached = false;
  let maintenanceDetected = false;

  const isCurrentlyInMatch = (): boolean => {
    if (activeSensor && typeof activeSensor.getSnapshot === "function") {
      return Boolean(activeSensor.getSnapshot().isInMatch);
    }
    return executionPhase === "in-run";
  };

  const broadcast = (payload: Record<string, unknown>): void => {
    const frame = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      res.write(frame);
    }
  };
  consoleBroadcasters.add(broadcast);

  const buildStatusPayload = (
    targetMode: ControllerMode = mode,
  ): Record<string, unknown> => ({
    kind: "status",
    mode: targetMode,
    activeConfig: activeConfig
      ? {
          workflow: activeConfig.workflow,
          characterId: activeConfig.characterId,
        }
      : null,
  });

  const setMode = (nextMode: ControllerMode): void => {
    mode = nextMode;
    broadcast(buildStatusPayload(mode));
    options.onSessionChange?.({ mode, session: sessionSnapshot });
  };

  const publishSession = (snapshot: SessionSnapshot): void => {
    sessionSnapshot = snapshot;
    broadcast({ kind: "session", session: snapshot });
    options.onSessionChange?.({ mode, session: snapshot });
  };

  const resolvePauseWaiter = (action: RunBoundaryAction): void => {
    if (!pauseWaiter) {
      return;
    }
    const resolve = pauseWaiter;
    pauseWaiter = null;
    resolve(action);
  };

  const notifyAbortListeners = (): void => {
    for (const listener of Array.from(abortListeners)) {
      listener();
    }
  };

  const handleRunBoundary = async (): Promise<RunBoundaryAction> => {
    if (aborted || stopAfterRunRequested) {
      return "stop";
    }
    if (pauseRequested) {
      setMode("paused");
      console.log("Sessao pausada no lobby. Aguardando Retomar ou Parar...");
      return new Promise<RunBoundaryAction>((resolve) => {
        pauseWaiter = resolve;
      });
    }
    if (pendingConfig !== null) {
      return "reconfigure";
    }
    return "continue";
  };

  const control: SessionControlContext = {
    isAborted: () => aborted,
    shouldStopAfterRun: () => stopAfterRunRequested || aborted,
    onRunBoundary: handleRunBoundary,
    onAbort: (listener: () => void) => {
      abortListeners.add(listener);
      return () => {
        abortListeners.delete(listener);
      };
    },
    emitProgress: (event: RunnerProgressEvent) => {
      broadcast({ kind: "progress", ...event });
      if (sessionSnapshot) {
        publishSession({
          ...sessionSnapshot,
          currentRun: event.runIndex ?? sessionSnapshot.currentRun,
          victories: event.victories,
          defeats: event.defeats,
          failures: event.failures,
        });
      }
    },
  };

  const openBrowserSession = async (): Promise<PersistentGameSession> => {
    await options.beforeBrowserConnect?.();
    return options.openBrowserSession
      ? options.openBrowserSession()
      : openGameBrowserSession();
  };

  const resolveRecordingsDir = (): { readonly recordingsDir?: string } =>
    options.dataDir !== undefined
      ? { recordingsDir: path.join(options.dataDir, "recordings") }
      : {};

  // The embedded view gets its audio from the Electron main process; only the
  // external browser needs it applied through Playwright.
  const applyAudioToExternalGame = async (): Promise<void> => {
    const page = externalGamePage;
    if (!page) {
      return;
    }
    try {
      const { audioVolume, audioMuted } = await loadUserSettings(options.dataDir);
      const script = buildSetGameAudioScript(audioVolume, audioMuted);
      // Init scripts run in order on each load, so the latest values win.
      await page.addInitScript(script);
      await page.evaluate(script);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`Nao foi possivel aplicar o audio do jogo: ${message}`);
    }
  };

  async function openDefaultSession(): Promise<AutomationBrowserSession> {
    const session = await openBrowserSession();
    const sensor = new StateSensor(session.page);
    sensor.attach();
    return {
      context: session.context,
      page: session.page,
      sensor,
      close: () => session.close(),
      isEmbedded: Boolean(session.isEmbedded),
      ...(options.workflowOverride !== undefined
        ? { workflowOverride: options.workflowOverride }
        : {}),
    };
  }

  async function runDefaultAutomation(
    request: UiAutomationRequest,
    isDevMode: boolean,
  ): Promise<void> {
    const session = options.createSession
      ? await options.createSession(request, control)
      : await openDefaultSession();
    activeSessionIsEmbedded = Boolean(session.isEmbedded);
    activeSensor = session.sensor;
    externalGamePage = session.isEmbedded ? null : session.page;
    await applyAudioToExternalGame();

    let autoRecorder: SessionRecorder | null = null;
    if (isDevMode && request.recordTelemetry) {
      autoRecorder = new SessionRecorder(session.context, session.page, {
        workflow: `${request.workflow}-auto`,
        character: request.characterId,
        startUrl: GAME_LOBBY_URL,
        ...resolveRecordingsDir(),
      });
      await autoRecorder.start();
      console.log(
        `Telemetria da automacao sendo gravada em: ${autoRecorder.getOutputDir()}`,
      );
    }

    try {
      let currentRequest = request;
      let completedRunsForTarget = 0;
      let talliesForTarget = NO_TALLIES;
      let skipInitialPrepareRoom = false;

      while (!aborted && !stopAfterRunRequested) {
        activeConfig = currentRequest;
        const targetRuns = resolveTargetRuns(currentRequest);
        const item: ExecutionPlanItem = {
          characterId: currentRequest.characterId,
          workflow: currentRequest.workflow,
          stopCondition:
            targetRuns === null
              ? { kind: StopConditionKind.UntilDepleted }
              : { kind: StopConditionKind.MaxRuns, maxRuns: targetRuns },
          maxRetries: currentRequest.stopOnFailure
            ? 0
            : Math.max(0, currentRequest.retries),
          stopOnFailure: currentRequest.stopOnFailure,
          difficulty: currentRequest.difficulty,
        };
        const workflowOverride =
          session.resolveWorkflowOverride?.(currentRequest.workflow) ??
          session.workflowOverride;

        const summary = await runExecutionPlanItem(
          session.context,
          session.page,
          session.sensor,
          item,
          currentRequest.keybindings,
          control.isAborted,
          {
            disablePerRunTracing: !isDevMode || Boolean(autoRecorder),
            disableFailureArtifacts: !isDevMode,
            ...(workflowOverride !== undefined ? { workflowOverride } : {}),
            initialCompletedRuns: completedRunsForTarget,
            initialTallies: talliesForTarget,
            skipInitialPrepareRoom,
            shouldStopAfterRun: control.shouldStopAfterRun,
            onRunBoundary: control.onRunBoundary,
            onEvent: control.emitProgress,
            isPreMatchInterrupted: () =>
              aborted ||
              stopAfterRunRequested ||
              pauseRequested ||
              pendingConfig !== null,
            onPhaseChange: (phase) => {
              executionPhase = phase;
            },
          },
        );

        const previousCompletedRunsForTarget = completedRunsForTarget;
        completedRunsForTarget = summary.completedRuns;
        const previousTallies = talliesForTarget;
        talliesForTarget = {
          victories: summary.victories,
          defeats: summary.defeats,
          failures: summary.failures,
        };

        if (aborted || stopAfterRunRequested) {
          break;
        }

        if (pendingConfig === null) {
          goalReached =
            targetRuns !== null && completedRunsForTarget >= targetRuns;
          break;
        }

        if (pauseRequested) {
          const action = await handleRunBoundary();
          if (action === "stop" || aborted || stopAfterRunRequested) {
            break;
          }
        }

        const nextRequest = pendingConfig;
        pendingConfig = null;
        if (!nextRequest) {
          break;
        }

        const targetChanged =
          nextRequest.workflow !== currentRequest.workflow ||
          nextRequest.characterId !== currentRequest.characterId;
        const roomConfigChanged =
          targetChanged ||
          nextRequest.difficulty !== currentRequest.difficulty ||
          !keybindingsEqual(nextRequest.keybindings, currentRequest.keybindings);

        if (targetChanged) {
          completedRunsForTarget = 0;
          talliesForTarget = NO_TALLIES;
        }

        activeConfig = nextRequest;
        if (sessionSnapshot) {
          publishSession(
            targetChanged
              ? createSessionSnapshot(nextRequest)
              : { ...sessionSnapshot, ...describeTarget(nextRequest) },
          );
        }
        broadcast({
          kind: "config",
          pending: false,
          applied: true,
          mode,
          config: nextRequest,
        });

        const nextTargetRuns = resolveTargetRuns(nextRequest);
        if (
          nextTargetRuns !== null &&
          completedRunsForTarget >= nextTargetRuns
        ) {
          console.log(
            `Meta de ${nextRequest.maxRuns} runs ja atingida para o alvo atual. Encerrando sessao.`,
          );
          goalReached = true;
          break;
        }

        if (roomConfigChanged) {
          console.log(
            `Aplicando nova configuracao (${nextRequest.workflow} · ${nextRequest.characterId} · ${nextRequest.difficulty}): retornando ao lobby...`,
          );
          await session.page.goto(GAME_LOBBY_URL, {
            waitUntil: "domcontentloaded",
          });
          skipInitialPrepareRoom = false;
        } else {
          console.log(
            `Aplicando ajustes de execucao (${nextRequest.workflow} · ${nextRequest.characterId}) sem retornar ao lobby...`,
          );
          const ranCompletedRun =
            summary.completedRuns > previousCompletedRunsForTarget;
          const lostRun =
            summary.defeats > previousTallies.defeats ||
            summary.failures > previousTallies.failures;
          skipInitialPrepareRoom = ranCompletedRun && !lostRun;
        }

        currentRequest = nextRequest;
      }
    } finally {
      maintenanceDetected = await isServerDown(session.sensor);
      if (autoRecorder) {
        const meta = await autoRecorder.stop();
        console.log(
          `Telemetria salva (${meta.eventCount} eventos, ${meta.screenshotCount} screenshots) em: ${autoRecorder.getOutputDir()}`,
        );
      }
      activeSensor = null;
      executionPhase = "idle";
      activeSessionIsEmbedded = false;
      externalGamePage = null;
      await session.close().catch(() => {});
    }
  }

  const endSession = (): void => {
    if (!sessionSnapshot) {
      return;
    }
    let endReason: SessionEndReason = "stopped-on-its-own";
    if (aborted || stopAfterRunRequested) {
      endReason = "stopped-by-user";
    } else if (goalReached) {
      endReason = "goal-reached";
    } else if (maintenanceDetected) {
      endReason = "server-maintenance";
    }
    publishSession({ ...sessionSnapshot, endReason });
    options.onSessionEnd?.(sessionSnapshot);
  };

  async function startAutomation(
    request: UiAutomationRequest,
    runner: (
      request: UiAutomationRequest,
      control: SessionControlContext,
    ) => Promise<void>,
  ): Promise<void> {
    aborted = false;
    stopAfterRunRequested = false;
    pauseRequested = false;
    pauseWaiter = null;
    activeConfig = request;
    pendingConfig = null;
    executionPhase = "preparing";
    goalReached = false;
    maintenanceDetected = false;
    publishSession(createSessionSnapshot(request));
    setMode("running");
    broadcast({
      kind: "config",
      pending: false,
      applied: true,
      mode,
      config: request,
    });

    try {
      await runner(request, control);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Erro na execucao: ${message}`);
    } finally {
      endSession();
      aborted = false;
      stopAfterRunRequested = false;
      pauseRequested = false;
      activeConfig = null;
      pendingConfig = null;
      activeSensor = null;
      executionPhase = "idle";
      resolvePauseWaiter("stop");
      setMode("idle");
    }
  }

  async function startRecording(body: RecordRequestBody): Promise<void> {
    aborted = false;
    setMode("recording");

    let session: PersistentGameSession | null = null;
    let recorder: SessionRecorder | null = null;

    try {
      session = await openBrowserSession();
      activeSessionIsEmbedded = Boolean(session.isEmbedded);

      const currentUrl = session.page.url();
      const alreadyOnGame =
        Boolean(session.isEmbedded) && isOnGameOrigin(currentUrl);

      recorder = new SessionRecorder(session.context, session.page, {
        workflow: body.workflow,
        character: body.character,
        startUrl: alreadyOnGame ? currentUrl : GAME_LOBBY_URL,
        ...resolveRecordingsDir(),
      });

      await recorder.start();
      console.log(`Gravando RunRecording em: ${recorder.getOutputDir()}`);

      if (!alreadyOnGame) {
        await session.page.goto(GAME_LOBBY_URL, {
          waitUntil: "domcontentloaded",
        });
      }
      await recorder.captureDomSnapshot("initial");
      await recorder.captureSnapshot("initial");
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Erro ao iniciar RunRecording: ${message}`);
      stopRecordingCallback = null;
      if (recorder) {
        await recorder.stop().catch(() => {});
      }
      activeSessionIsEmbedded = false;
      if (session) {
        await session.close().catch(() => {});
      }
      setMode("idle");
      return;
    }

    const activeSession = session;
    const activeRecorder = recorder;
    let finished = false;
    const onPageClose = (): void => {
      void finish();
    };
    const finish = async (): Promise<void> => {
      if (finished) {
        return;
      }
      finished = true;
      stopRecordingCallback = null;
      if (typeof activeSession.page.off === "function") {
        activeSession.page.off("close", onPageClose);
      }
      const metadata = await activeRecorder.stop();
      activeSessionIsEmbedded = false;
      await activeSession.close().catch(() => {});
      console.log(
        `RunRecording salva (${metadata.eventCount} eventos, ${metadata.screenshotCount} screenshots).`,
      );
      setMode("idle");
    };

    stopRecordingCallback = finish;
    activeSession.page.once("close", onPageClose);

    if (aborted) {
      await finish();
    }
  }

  async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${UI_HOST}:${UI_PORT}`);
    const isDevMode = resolveIsDevMode(options);

    if (req.method === "GET" && url.pathname === "/") {
      const html = await fs.readFile(DASHBOARD_HTML_PATH, "utf-8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (
      req.method === "GET" &&
      url.pathname.startsWith(CHARACTER_ASSET_PREFIX)
    ) {
      const filename = url.pathname.slice(CHARACTER_ASSET_PREFIX.length);
      if (!CHARACTER_ASSET_FILENAME_PATTERN.test(filename)) {
        sendJson(res, 404, { error: "Asset nao encontrado" });
        return;
      }
      const assetPath = path.join(CHARACTER_ASSETS_DIR, filename);
      try {
        const data = await fs.readFile(assetPath);
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=86400",
        });
        res.end(data);
      } catch {
        sendJson(res, 404, { error: "Asset nao encontrado" });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/settings") {
      const settings = await loadUserSettings(options.dataDir);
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
        const settings = await updateUserSettings(body, options.dataDir);
        if (hasAudioPatch(body)) {
          await applyAudioToExternalGame();
        }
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

    if (req.method === "GET" && url.pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      sseClients.add(res);
      res.write(`data: ${JSON.stringify(buildStatusPayload(mode))}\n\n`);
      if (sessionSnapshot) {
        res.write(
          `data: ${JSON.stringify({ kind: "session", session: sessionSnapshot })}\n\n`,
        );
      }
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
      const characterId = resolveSelectedCharacterId(body);
      if (!characterId) {
        sendJson(res, 400, { error: "Selecione um Character valido." });
        return;
      }
      const keybindings = await resolveRunKeybindings(body, options.dataDir);
      const request: UiAutomationRequest = {
        workflow: body.workflow,
        characterId,
        maxRuns: body.maxRuns,
        infinite: body.infinite,
        retries: body.retries,
        stopOnFailure: body.stopOnFailure,
        ...(isDevMode && body.recordTelemetry !== undefined
          ? { recordTelemetry: body.recordTelemetry }
          : {}),
        difficulty: body.difficulty,
        ...(body.keymap !== undefined ? { keymap: body.keymap } : {}),
        keybindings,
      };
      const runner =
        options.runAutomation ??
        ((reqPayload: UiAutomationRequest) =>
          runDefaultAutomation(reqPayload, isDevMode));
      void startAutomation(request, runner);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (isDevMode && req.method === "POST" && url.pathname === "/api/record") {
      if (mode !== "idle") {
        sendJson(res, 409, { error: "Ja existe uma execucao ativa." });
        return;
      }
      const body = await readJsonBody<RecordRequestBody>(req);
      const recordHandler = options.onStartRecording ?? startRecording;
      void recordHandler(body);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/pause") {
      if (mode === "pausing" || mode === "paused") {
        sendJson(res, 200, { ok: true, mode });
        return;
      }
      if (mode !== "running") {
        sendJson(res, 409, { error: "Nao e possivel pausar no estado atual." });
        return;
      }
      pauseRequested = true;
      setMode("pausing");
      console.log(
        isCurrentlyInMatch()
          ? "Pausa agendada para o fim da run atual..."
          : "Pausa solicitada fora de partida. Pausando imediatamente...",
      );
      sendJson(res, 200, { ok: true, mode });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/resume") {
      if (mode === "paused") {
        pauseRequested = false;
        setMode("running");
        console.log("Retomando automacao a partir do lobby...");
        resolvePauseWaiter(pendingConfig !== null ? "reconfigure" : "continue");
        sendJson(res, 200, { ok: true, mode });
        return;
      }
      sendJson(res, 409, { error: "Sessao nao esta pausada." });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/apply-config") {
      if (mode !== "running" && mode !== "pausing" && mode !== "paused") {
        sendJson(res, 409, {
          error: "Nenhuma sessao ativa para aplicar alteracoes.",
        });
        return;
      }

      let rawBody: unknown;
      try {
        rawBody = await readJsonBody<unknown>(req);
      } catch {
        sendJson(res, 400, { error: "JSON invalido no corpo da requisicao." });
        return;
      }

      if (
        typeof rawBody !== "object" ||
        rawBody === null ||
        Array.isArray(rawBody)
      ) {
        sendJson(res, 400, {
          error: "Payload de configuracao deve ser um objeto JSON.",
        });
        return;
      }

      const bodyObj = rawBody as Record<string, unknown>;
      const settingsPatch: Record<string, unknown> = {};
      for (const field of [
        "workflow",
        "difficulty",
        "maxRuns",
        "retries",
        "infinite",
        "stopOnFailure",
        "keybindings",
      ] as const) {
        if (field in bodyObj && bodyObj[field] !== undefined) {
          settingsPatch[field] = bodyObj[field];
        }
      }
      if ("characterId" in bodyObj && bodyObj.characterId !== undefined) {
        settingsPatch.characterId = bodyObj.characterId;
      } else if (
        Array.isArray(bodyObj.characters) &&
        bodyObj.characters.length > 0
      ) {
        settingsPatch.characterId = bodyObj.characters[0];
      }

      let persistedSettings;
      try {
        persistedSettings = await updateUserSettings(
          settingsPatch,
          options.dataDir,
        );
      } catch (error: unknown) {
        if (error instanceof UserSettingsValidationError) {
          sendJson(res, 400, { error: error.message });
          return;
        }
        throw error;
      }

      const base = pendingConfig ?? activeConfig;
      pendingConfig = {
        workflow:
          "workflow" in settingsPatch
            ? persistedSettings.workflow
            : (base?.workflow ?? persistedSettings.workflow),
        characterId:
          "characterId" in settingsPatch
            ? persistedSettings.characterId
            : (base?.characterId ?? persistedSettings.characterId),
        difficulty:
          "difficulty" in settingsPatch
            ? persistedSettings.difficulty
            : (base?.difficulty ?? persistedSettings.difficulty),
        maxRuns:
          "maxRuns" in settingsPatch
            ? persistedSettings.maxRuns
            : (base?.maxRuns ?? persistedSettings.maxRuns),
        retries:
          "retries" in settingsPatch
            ? persistedSettings.retries
            : (base?.retries ?? persistedSettings.retries),
        infinite:
          "infinite" in settingsPatch
            ? persistedSettings.infinite
            : (base?.infinite ?? persistedSettings.infinite),
        stopOnFailure:
          "stopOnFailure" in settingsPatch
            ? persistedSettings.stopOnFailure
            : (base?.stopOnFailure ?? persistedSettings.stopOnFailure),
        keybindings:
          "keybindings" in settingsPatch
            ? persistedSettings.keybindings
            : (base?.keybindings ?? persistedSettings.keybindings),
        ...(base?.recordTelemetry !== undefined
          ? { recordTelemetry: base.recordTelemetry }
          : {}),
      };

      broadcast({
        kind: "config",
        pending: true,
        applied: false,
        mode,
        config: pendingConfig,
      });

      if (mode === "paused") {
        console.log(
          "Alteracoes de configuracao salvas. Clique em Retomar para aplicar.",
        );
      } else if (!isCurrentlyInMatch()) {
        console.log(
          "Alteracoes de configuracao aplicadas imediatamente (fora de partida)...",
        );
      } else {
        console.log(
          "Alteracoes de configuracao agendadas para a proxima run...",
        );
      }

      sendJson(res, 200, {
        ok: true,
        mode,
        pending: true,
        settings: persistedSettings,
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/stop") {
      if (mode === "recording") {
        aborted = true;
        console.log("Solicitacao de parada da gravacao enviada pelo painel...");
        if (stopRecordingCallback) {
          void stopRecordingCallback();
        }
        sendJson(res, 200, { ok: true, mode });
        return;
      }
      if (mode === "paused") {
        stopAfterRunRequested = true;
        pauseRequested = false;
        setMode("stopping");
        console.log(
          activeSessionIsEmbedded
            ? "Encerrando sessao pausada e desconectando automacao..."
            : "Encerrando sessao pausada e fechando navegador...",
        );
        resolvePauseWaiter("stop");
        sendJson(res, 200, { ok: true, mode });
        return;
      }
      if (mode === "running" || mode === "pausing") {
        stopAfterRunRequested = true;
        pauseRequested = false;
        setMode("stopping");
        console.log(
          isCurrentlyInMatch()
            ? "Parada graciosa agendada para o fim da run atual..."
            : "Parada graciosa solicitada fora de partida. Encerrando imediatamente...",
        );
        sendJson(res, 200, { ok: true, mode });
        return;
      }
      sendJson(res, 200, { ok: true, mode });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/force-stop") {
      aborted = true;
      stopAfterRunRequested = true;
      pauseRequested = false;
      console.log("Forcando parada imediata pelo painel...");
      if (mode !== "idle" && mode !== "stopping") {
        setMode("stopping");
      }
      resolvePauseWaiter("stop");
      notifyAbortListeners();
      if (stopRecordingCallback) {
        void stopRecordingCallback();
      }
      sendJson(res, 200, { ok: true, mode });
      return;
    }

    sendJson(res, 404, { error: "Rota nao encontrada" });
  }

  const close = async (): Promise<void> => {
    aborted = true;
    stopAfterRunRequested = true;
    pauseRequested = false;
    resolvePauseWaiter("stop");
    notifyAbortListeners();
    consoleBroadcasters.delete(broadcast);
    if (stopRecordingCallback) {
      await stopRecordingCallback().catch(() => {});
    }
    for (const client of sseClients) {
      client.end();
    }
    sseClients.clear();
  };

  return { handleRequest, close };
}

export interface RunningUiServer {
  readonly url: string;
  readonly port: number;
  readonly close: () => Promise<void>;
}

export function createUiServer(options: UiServerOptions = {}): UiServerInstance {
  const app = createUiApp(options);

  const request = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    try {
      await app.handleRequest(req, res);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(res, 500, { error: message });
    }
  };

  const server = http.createServer((req, res) => {
    void request(req, res);
  });

  const close = async (): Promise<void> => {
    await app.close();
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
  options: UiServerOptions = {},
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
