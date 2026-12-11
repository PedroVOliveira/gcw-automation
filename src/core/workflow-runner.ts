import fs from "node:fs/promises";
import path from "node:path";
import type { BrowserContext, Page } from "playwright";
import { resolveCharacter } from "../characters/registry.js";
import {
  isMatchInProgress,
  waitIfServerUpdating,
} from "../workflows/dungeon-base.js";
import { resolveWorkflow } from "../workflows/registry.js";
import {
  DifficultyPreset,
  KeymapPreset,
  PROJECT_PATHS,
  RunOutcome,
  StopConditionKind,
} from "./constants.js";
import type {
  ExecutionPlanItem,
  Keybindings,
  RunSummary,
  SingleRunResult,
  Workflow,
  WorkflowExecutionContext,
} from "./domain.js";
import { StateSensor } from "./state-sensor.js";

function formatTimestamp(date: Date): string {
  return date.toISOString().replaceAll(":", "-").replaceAll(".", "-");
}

async function dumpFailureArtifacts(
  context: BrowserContext,
  page: Page,
  label: string,
): Promise<string> {
  const dir = path.join(
    PROJECT_PATHS.artifactsDir,
    `${label}-${formatTimestamp(new Date())}`,
  );
  await fs.mkdir(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, "failure.png") }).catch(() => {});
  await context.tracing.stop({ path: path.join(dir, "trace.zip") }).catch(() => {});
  return dir;
}

export type RunBoundaryAction = "continue" | "stop" | "reconfigure";

export type RunTallies = Pick<RunSummary, "victories" | "defeats" | "failures">;

export interface RunnerCallbacks {
  readonly onEvent?: (event: RunnerProgressEvent) => void;
  readonly disablePerRunTracing?: boolean;
  readonly disableFailureArtifacts?: boolean;
  readonly workflowOverride?: Workflow;
  readonly initialCompletedRuns?: number;
  readonly initialTallies?: RunTallies;
  readonly skipInitialPrepareRoom?: boolean;
  readonly shouldStopAfterRun?: () => boolean;
  readonly onRunBoundary?: () => Promise<RunBoundaryAction>;
  readonly isPreMatchInterrupted?: () => boolean;
  readonly onPhaseChange?: (phase: "preparing" | "in-run") => void;
}

function isSensorInMatch(sensor: StateSensor, fallback: boolean): boolean {
  if (typeof sensor.getSnapshot === "function") {
    return Boolean(sensor.getSnapshot().isInMatch);
  }
  return fallback;
}

async function shouldBreakAtRunBoundary(
  isAborted: () => boolean,
  callbacks?: RunnerCallbacks,
): Promise<boolean> {
  if (isAborted() || callbacks?.shouldStopAfterRun?.()) {
    return true;
  }
  if (callbacks?.onRunBoundary) {
    const boundaryAction = await callbacks.onRunBoundary();
    if (
      boundaryAction === "stop" ||
      boundaryAction === "reconfigure" ||
      isAborted()
    ) {
      return true;
    }
  }
  return false;
}

function isPackagedMode(): boolean {
  return process.env.GCW_PACKAGED === "1";
}

export interface RunnerProgressEvent {
  readonly type: "run-start" | "run-victory" | "run-failure" | "summary";
  readonly workflow: string;
  readonly characterId: string;
  readonly runIndex?: number;
  readonly victories: number;
  readonly defeats: number;
  readonly failures: number;
  readonly durationMs?: number;
  readonly reason?: string;
  readonly artifactDir?: string;
}

export async function runExecutionPlanItem(
  context: BrowserContext,
  page: Page,
  sensor: StateSensor,
  item: ExecutionPlanItem,
  keymapOrBindings: KeymapPreset | Keybindings,
  isAborted: () => boolean,
  callbacks?: RunnerCallbacks,
): Promise<RunSummary> {
  const startedAt = Date.now();
  const character = resolveCharacter(item.characterId, keymapOrBindings);
  const workflow = callbacks?.workflowOverride ?? resolveWorkflow(item.workflow);

  const isPreMatchStopped = (): boolean =>
    isAborted() || Boolean(callbacks?.isPreMatchInterrupted?.());

  const ctx: WorkflowExecutionContext = {
    page,
    sensor,
    character,
    difficulty: item.difficulty ?? DifficultyPreset.Heroic,
    isAborted,
    ...(callbacks?.isPreMatchInterrupted !== undefined
      ? { isPreMatchInterrupted: callbacks.isPreMatchInterrupted }
      : {}),
  };

  const keymapLabel =
    typeof keymapOrBindings === "string"
      ? keymapOrBindings
      : `${keymapOrBindings.left}/${keymapOrBindings.right}/${keymapOrBindings.up}/${keymapOrBindings.down}`;

  console.log(
    `\n=== Iniciando Workflow "${workflow.name}" com "${character.displayName}" (keymap: ${keymapLabel}) ===`,
  );

  let completedRuns = Math.max(0, callbacks?.initialCompletedRuns ?? 0);
  let victories = callbacks?.initialTallies?.victories ?? 0;
  let defeats = callbacks?.initialTallies?.defeats ?? 0;
  let failures = callbacks?.initialTallies?.failures ?? 0;
  let consecutiveFailures = 0;
  await sensor.syncExistingState();
  let needsPrepareRoom =
    !callbacks?.skipInitialPrepareRoom &&
    !isMatchInProgress(sensor.getSnapshot());

  const targetRuns =
    item.stopCondition.kind === StopConditionKind.MaxRuns
      ? item.stopCondition.maxRuns
      : Number.POSITIVE_INFINITY;

  callbacks?.onPhaseChange?.("preparing");

  if (needsPrepareRoom) {
    if (isPreMatchStopped() && !isSensorInMatch(sensor, false)) {
      if (await shouldBreakAtRunBoundary(isAborted, callbacks)) {
        return {
          workflow: workflow.name,
          characterId: character.id,
          completedRuns,
          victories,
          defeats,
          failures,
          totalDurationMs: Date.now() - startedAt,
          aborted: isAborted(),
        };
      }
    } else {
      await workflow.prepareRoom(ctx);
      needsPrepareRoom = false;
      if (isPreMatchStopped() && !isSensorInMatch(sensor, false)) {
        if (await shouldBreakAtRunBoundary(isAborted, callbacks)) {
          return {
            workflow: workflow.name,
            characterId: character.id,
            completedRuns,
            victories,
            defeats,
            failures,
            totalDurationMs: Date.now() - startedAt,
            aborted: isAborted(),
          };
        }
        needsPrepareRoom = true;
      }
    }
  }

  while (completedRuns < targetRuns && !isAborted()) {
    callbacks?.onPhaseChange?.("preparing");

    if (needsPrepareRoom) {
      await workflow.prepareRoom(ctx);
      needsPrepareRoom = false;
      if (isPreMatchStopped() && !isSensorInMatch(sensor, false)) {
        if (await shouldBreakAtRunBoundary(isAborted, callbacks)) {
          break;
        }
        needsPrepareRoom = true;
        continue;
      }
    }

    const waitedForUpdate = await waitIfServerUpdating(ctx, workflow.name);
    if (isPreMatchStopped() && !isSensorInMatch(sensor, false)) {
      if (await shouldBreakAtRunBoundary(isAborted, callbacks)) {
        break;
      }
      needsPrepareRoom = true;
      continue;
    }
    if (waitedForUpdate && !isAborted()) {
      needsPrepareRoom = true;
      continue;
    }

    if (isPreMatchStopped() && !isSensorInMatch(sensor, false)) {
      if (await shouldBreakAtRunBoundary(isAborted, callbacks)) {
        break;
      }
      needsPrepareRoom = true;
      continue;
    }

    const runIndex = completedRuns + 1;
    const totalLabel = Number.isFinite(targetRuns) ? `/${targetRuns}` : "";
    console.log(`\n[Run ${runIndex}${totalLabel}] Iniciando tentativa...`);
    callbacks?.onEvent?.({
      type: "run-start",
      workflow: workflow.name,
      characterId: character.id,
      runIndex,
      victories,
      defeats,
      failures,
    });

    const isPackaged = isPackagedMode();
    const disableFailureArtifacts =
      isPackaged || (callbacks?.disableFailureArtifacts ?? false);
    const usePerRunTracing =
      !isPackaged && !(callbacks?.disablePerRunTracing ?? false);
    if (usePerRunTracing) {
      await context.tracing.start({
        screenshots: true,
        snapshots: true,
        sources: false,
      });
    }

    let result: SingleRunResult;
    callbacks?.onPhaseChange?.("in-run");
    try {
      result = await workflow.executeRun(ctx);
    } catch (error: unknown) {
      if (isAborted()) {
        if (usePerRunTracing) {
          await context.tracing.stop().catch(() => {});
        }
        console.log(`[Run ${runIndex}${totalLabel}] Interrompido pelo usuario.`);
        break;
      }
      if (!isSensorInMatch(sensor, true) && isPreMatchStopped()) {
        if (usePerRunTracing) {
          await context.tracing.stop().catch(() => {});
        }
        result = {
          outcome: RunOutcome.PreMatchInterrupted,
          durationMs: 0,
          reason: "Interrompido antes do inicio da partida",
        };
      } else if (await sensor.isMaintenanceOrUpdateActive()) {
        if (usePerRunTracing) {
          await context.tracing.stop().catch(() => {});
        }
        await waitIfServerUpdating(ctx, workflow.name);
        if (!isAborted()) {
          needsPrepareRoom = true;
        }
        continue;
      } else {
        const message = error instanceof Error ? error.message : String(error);
        result = {
          outcome: RunOutcome.Failed,
          durationMs: 0,
          reason: message,
        };
      }
    } finally {
      callbacks?.onPhaseChange?.("preparing");
    }

    if (result.outcome === RunOutcome.PreMatchInterrupted) {
      if (usePerRunTracing) {
        await context.tracing.stop().catch(() => {});
      }
      console.log(
        `[Run ${runIndex}${totalLabel}] Preparo interrompido antes do inicio da partida.`,
      );
      if (await shouldBreakAtRunBoundary(isAborted, callbacks)) {
        break;
      }
      needsPrepareRoom = true;
      continue;
    }

    if (result.outcome === RunOutcome.Victory) {
      if (usePerRunTracing) {
        await context.tracing.stop().catch(() => {});
      }
      victories += 1;
      completedRuns += 1;
      consecutiveFailures = 0;
      console.log(
        `[Run ${runIndex}${totalLabel}] VITORIA em ${(result.durationMs / 1000).toFixed(1)}s`,
      );
      callbacks?.onEvent?.({
        type: "run-victory",
        workflow: workflow.name,
        characterId: character.id,
        runIndex,
        victories,
        defeats,
        failures,
        durationMs: result.durationMs,
      });
      if (await shouldBreakAtRunBoundary(isAborted, callbacks)) {
        break;
      }
      if (completedRuns >= targetRuns) {
        break;
      }
      continue;
    }

    if (result.outcome === RunOutcome.Aborted) {
      if (usePerRunTracing) {
        await context.tracing.stop().catch(() => {});
      }
      console.log(`[Run ${runIndex}${totalLabel}] Abortado pelo usuario.`);
      break;
    }

    let artifactDir: string | undefined;
    if (disableFailureArtifacts) {
      if (usePerRunTracing) {
        await context.tracing.stop().catch(() => {});
      }
    } else {
      artifactDir = await dumpFailureArtifacts(
        context,
        page,
        `${workflow.name}-${character.id}-run${runIndex}`,
      );
    }
    consecutiveFailures += 1;

    if (result.outcome === RunOutcome.Defeat) {
      defeats += 1;
    } else {
      failures += 1;
    }

    console.warn(
      artifactDir
        ? `[Run ${runIndex}${totalLabel}] ${result.outcome.toUpperCase()} (${result.reason ?? "sem detalhe"}). Evidencias em: ${artifactDir}`
        : `[Run ${runIndex}${totalLabel}] ${result.outcome.toUpperCase()} (${result.reason ?? "sem detalhe"}).`,
    );
    callbacks?.onEvent?.({
      type: "run-failure",
      workflow: workflow.name,
      characterId: character.id,
      runIndex,
      victories,
      defeats,
      failures,
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
      ...(artifactDir !== undefined ? { artifactDir } : {}),
    });

    if (item.stopOnFailure) {
      console.error(
        "Flag stopOnFailure ativa: encerrando execucao imediatamente apos falha.",
      );
      break;
    }

    if (consecutiveFailures > item.maxRetries) {
      console.error(
        `Limite de ${item.maxRetries} retries consecutivos atingido. Encerrando item.`,
      );
      break;
    }

    if (await shouldBreakAtRunBoundary(isAborted, callbacks)) {
      break;
    }

    console.log(
      `Tentando recuperacao (${consecutiveFailures}/${item.maxRetries})...`,
    );
    needsPrepareRoom = true;
  }

  return {
    workflow: workflow.name,
    characterId: character.id,
    completedRuns,
    victories,
    defeats,
    failures,
    totalDurationMs: Date.now() - startedAt,
    aborted: isAborted(),
  };
}
