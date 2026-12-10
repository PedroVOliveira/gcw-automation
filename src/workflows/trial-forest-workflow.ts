import { CombatEngine } from "../core/combat-engine.js";
import {
  BERKAS_CONSTANTS,
  DUNGEON_KEYS,
  RunOutcome,
  TRIAL_FOREST_CONSTANTS,
  WorkflowName,
} from "../core/constants.js";
import type {
  SingleRunResult,
  Workflow,
  WorkflowExecutionContext,
} from "../core/domain.js";
import {
  collectChestAndReturnToRoom,
  configureRoomBeforeStart,
  isPreMatchStopped,
  pickNearestMonster,
  prepareDungeonRoom,
  startMatchFromRoom,
} from "./dungeon-base.js";

const LABEL = "Floresta do Desafio";
const COMBAT_TICK_MS = 65;
const DEFEAT_CONFIRM_MS = 4_000;

export class TrialForestWorkflow implements Workflow {
  public readonly name = WorkflowName.TrialForest;

  public async prepareRoom(ctx: WorkflowExecutionContext): Promise<void> {
    await prepareDungeonRoom(
      ctx,
      DUNGEON_KEYS.trialForest,
      LABEL,
      /Floresta do Desafio|Trial Forest/i,
    );
  }

  public async executeRun(
    ctx: WorkflowExecutionContext,
  ): Promise<SingleRunResult> {
    const startedAt = Date.now();
    const { page, sensor, character } = ctx;
    const combat = new CombatEngine(page, character.combatProfile, sensor);

    sensor.resetMatchState();
    combat.resetCooldowns();

    try {
      await configureRoomBeforeStart(ctx, LABEL, this.name);
      if (!sensor.getSnapshot().isInMatch && isPreMatchStopped(ctx)) {
        return {
          outcome: RunOutcome.PreMatchInterrupted,
          durationMs: Date.now() - startedAt,
          reason: "Interrompido antes do inicio da partida",
        };
      }
      console.log(`[${LABEL}] Iniciando speed-farm...`);
      const started = await startMatchFromRoom(ctx, LABEL);
      if (!started) {
        return {
          outcome: RunOutcome.PreMatchInterrupted,
          durationMs: Date.now() - startedAt,
          reason: "Interrompido antes do inicio da partida",
        };
      }
      const outcome = await this.runSpeedLoop(ctx, combat);

      if (outcome !== RunOutcome.Victory) {
        return {
          outcome,
          durationMs: Date.now() - startedAt,
          reason:
            outcome === RunOutcome.Aborted
              ? "Interrompido pelo usuario"
              : "Personagem derrotado ou timeout no combate",
        };
      }

      console.log(`[${LABEL}] Boss derrotado! Coletando bau e reiniciando...`);
      await collectChestAndReturnToRoom(ctx, combat, DUNGEON_KEYS.trialForest);

      return {
        outcome: RunOutcome.Victory,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      await combat.releaseAllKeys();
    }
  }

  private async runSpeedLoop(
    ctx: WorkflowExecutionContext,
    combat: CombatEngine,
  ): Promise<RunOutcome> {
    const { page, sensor, character, isAborted } = ctx;
    const deadline = Date.now() + BERKAS_CONSTANTS.combatTimeoutMs;
    let zeroHpSince: number | null = null;
    let lastLoggedStage: number | null = null;
    let lastPortalPressAt = 0;
    let failedPortalPresses = 0;

    while (Date.now() < deadline) {
      if (isAborted()) {
        return RunOutcome.Aborted;
      }

      const snap = sensor.getSnapshot();
      if (snap.won || snap.finishedApiSeen) {
        return RunOutcome.Victory;
      }

      if (snap.stage !== null && snap.stage !== lastLoggedStage) {
        lastLoggedStage = snap.stage;
        failedPortalPresses = 0;
        await combat.releaseMovementKeys();
        console.log(`[${LABEL}] Stage ${snap.stage} ativo.`);
      }

      if (snap.player && snap.player.maxHp > 0 && snap.player.hp <= 0) {
        zeroHpSince = zeroHpSince ?? Date.now();
        if (Date.now() - zeroHpSince >= DEFEAT_CONFIRM_MS) {
          return RunOutcome.Defeat;
        }
        await page.waitForTimeout(COMBAT_TICK_MS);
        continue;
      }
      zeroHpSince = null;

      if (!snap.player) {
        await page.waitForTimeout(COMBAT_TICK_MS);
        continue;
      }

      const living = sensor.getLivingMonstersForCurrentStage();
      const portal = sensor.getPortalForCurrentStage();

      if (living.length === 0 && (portal || snap.stage === 0)) {
        const basePortalX =
          portal?.x ?? TRIAL_FOREST_CONSTANTS.portalFallbackX;
        const basePortalY = portal?.y ?? 0.25;
        const nudge =
          failedPortalPresses >= 2 ? ((failedPortalPresses - 1) % 3) * 0.05 : 0;
        const farFromPortal =
          Math.abs(basePortalX - snap.player.x) >= 0.6;

        const onPortal = await combat.moveToPoint(
          snap.player.x,
          snap.player.y,
          basePortalX + nudge,
          basePortalY,
          BERKAS_CONSTANTS.portalReachToleranceX,
          0.35,
          farFromPortal,
        );

        if (onPortal && Date.now() - lastPortalPressAt >= 1_000) {
          lastPortalPressAt = Date.now();
          failedPortalPresses += 1;
          await combat.tapKey(character.combatProfile.movement.down, 130);
        }
        await page.waitForTimeout(COMBAT_TICK_MS);
        continue;
      }

      const boss = sensor.getMonsterById(TRIAL_FOREST_CONSTANTS.bossMonsterId);
      const target =
        boss && boss.hp > 0 ? boss : pickNearestMonster(snap.player, living);

      if (target) {
        await combat.tickAgainstTarget(snap, target);
      } else {
        await combat.releaseMovementKeys();
      }

      await page.waitForTimeout(COMBAT_TICK_MS);
    }

    return RunOutcome.Failed;
  }
}
