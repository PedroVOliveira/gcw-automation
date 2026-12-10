import { DUNGEON_KEYS, RunOutcome, WorkflowName } from "../core/constants.js";
import type {
  SingleRunResult,
  Workflow,
  WorkflowExecutionContext,
} from "../core/domain.js";
import {
  prepareAndStartMatchIfNeeded,
  prepareDungeonRoom,
} from "./dungeon-base.js";

const LABEL = "Torre da Extincao";
const COMBAT_NOT_IMPLEMENTED_REASON =
  "Combate dos andares da Torre da Extincao ainda nao implementado";

export class ExtinctionWorkflow implements Workflow {
  public readonly name = WorkflowName.Extinction;

  public async prepareRoom(ctx: WorkflowExecutionContext): Promise<void> {
    await prepareDungeonRoom(
      ctx,
      DUNGEON_KEYS.extinction,
      LABEL,
      /Tower of Disappearance|Torre da Extin[cç][aã]o/i,
      { throughSpecialMissions: true },
    );
  }

  public async executeRun(
    ctx: WorkflowExecutionContext,
  ): Promise<SingleRunResult> {
    const startedAt = Date.now();
    const isInMatch = await prepareAndStartMatchIfNeeded(ctx, LABEL, this.name);
    if (!isInMatch) {
      return {
        outcome: RunOutcome.PreMatchInterrupted,
        durationMs: Date.now() - startedAt,
        reason: "Interrompido antes do inicio da partida",
      };
    }

    console.error(`[${LABEL}] ${COMBAT_NOT_IMPLEMENTED_REASON}.`);
    return {
      outcome: RunOutcome.Failed,
      durationMs: Date.now() - startedAt,
      reason: COMBAT_NOT_IMPLEMENTED_REASON,
    };
  }
}
