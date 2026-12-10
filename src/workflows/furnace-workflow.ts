import { CombatEngine } from "../core/combat-engine.js";
import {
  BERKAS_CONSTANTS,
  DUNGEON_KEYS,
  FURNACE_CONSTANTS,
  RunOutcome,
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

const LABEL = "Fornalha Infernal";
const COMBAT_TICK_MS = 80;
const DEFEAT_CONFIRM_MS = 4_000;

export class FurnaceWorkflow implements Workflow {
  public readonly name = WorkflowName.Furnace;

  public async prepareRoom(ctx: WorkflowExecutionContext): Promise<void> {
    await prepareDungeonRoom(
      ctx,
      DUNGEON_KEYS.furnace,
      LABEL,
      /Fornalha|Furnace|Crucible/i,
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
      await configureRoomBeforeStart(ctx, LABEL);
      if (!sensor.getSnapshot().isInMatch && isPreMatchStopped(ctx)) {
        return {
          outcome: RunOutcome.PreMatchInterrupted,
          durationMs: Date.now() - startedAt,
          reason: "Interrompido antes do inicio da partida",
        };
      }
      console.log(`[${LABEL}] Iniciando partida na sala...`);
      const started = await startMatchFromRoom(ctx, LABEL);
      if (!started) {
        return {
          outcome: RunOutcome.PreMatchInterrupted,
          durationMs: Date.now() - startedAt,
          reason: "Interrompido antes do inicio da partida",
        };
      }
      console.log(`[${LABEL}] Limpando stages e portais ate o boss...`);
      const outcome = await this.runDungeonLoop(ctx, combat);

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

      console.log(`[${LABEL}] Vitoria! Coletando bau e voltando para a sala...`);
      await collectChestAndReturnToRoom(ctx, combat, DUNGEON_KEYS.furnace);

      return {
        outcome: RunOutcome.Victory,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      await combat.releaseAllKeys();
    }
  }

  private async runDungeonLoop(
    ctx: WorkflowExecutionContext,
    combat: CombatEngine,
  ): Promise<RunOutcome> {
    const { page, sensor, character, isAborted } = ctx;
    const deadline = Date.now() + BERKAS_CONSTANTS.combatTimeoutMs;
    let zeroHpSince: number | null = null;
    let lastLoggedStage: number | null = null;
    let lastPortalPressAt = 0;
    let failedPortalPresses = 0;
    let lastBossHp: number | null = null;
    let lastBossHpDropAt = Date.now();
    let coreAttackUntil = 0;
    let coreCheckCooldownUntil = 0;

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
        lastBossHp = null;
        lastBossHpDropAt = Date.now();
        coreAttackUntil = 0;
        coreCheckCooldownUntil = 0;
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

      if (living.length === 0 && portal) {
        const nudge =
          failedPortalPresses >= 2 ? ((failedPortalPresses - 1) % 3) * 0.05 : 0;
        const onPortal = await combat.moveToPoint(
          snap.player.x,
          snap.player.y,
          portal.x + nudge,
          portal.y,
          BERKAS_CONSTANTS.portalReachToleranceX,
          0.28,
          false,
        );
        if (onPortal && Date.now() - lastPortalPressAt >= 1_200) {
          lastPortalPressAt = Date.now();
          failedPortalPresses += 1;
          await combat.tapKey(character.combatProfile.movement.down, 140);
        }
        await page.waitForTimeout(COMBAT_TICK_MS);
        continue;
      }

      const boss = sensor.getMonsterById(FURNACE_CONSTANTS.bossMonsterId);
      if (boss && boss.hp > 0) {
        if (
          lastBossHp === null ||
          lastBossHp - boss.hp >= FURNACE_CONSTANTS.bossMinRealDamage
        ) {
          lastBossHp = boss.hp;
          lastBossHpDropAt = Date.now();
        }
      }

      const demonicCore = sensor
        .getDestructibleObjectsForCurrentStage()
        .find((obj) => obj.type === FURNACE_CONSTANTS.demonicCoreType);

      const now = Date.now();
      const bossImmuneWithCore =
        demonicCore !== undefined &&
        boss !== null &&
        boss.hp > 0 &&
        now >= coreCheckCooldownUntil &&
        now - lastBossHpDropAt >= FURNACE_CONSTANTS.bossStallThresholdMs;

      if (bossImmuneWithCore && now >= coreAttackUntil) {
        coreAttackUntil = now + FURNACE_CONSTANTS.coreAttackBurstMs;
        coreCheckCooldownUntil =
          coreAttackUntil + FURNACE_CONSTANTS.postCoreBossGraceMs;
        lastBossHpDropAt = coreCheckCooldownUntil;
        console.log(
          `[${LABEL}] Nucleo Demoniaco ativo (boss imune / dano 1)! Subindo para quebrar em (${demonicCore.x.toFixed(2)}, ${demonicCore.y.toFixed(2)})...`,
        );
      }

      if (demonicCore && now < coreAttackUntil) {
        if (snap.player.y < 1.65) {
          const targetStepY = snap.player.y < 0.85 ? 1.1 : demonicCore.y;
          await combat.moveToPoint(
            snap.player.x,
            snap.player.y,
            FURNACE_CONSTANTS.coreClimbMidX,
            targetStepY,
            0.25,
            0.2,
            true,
          );
          await page.waitForTimeout(COMBAT_TICK_MS);
          continue;
        }
        await combat.tickAgainstTarget(snap, demonicCore);
        await page.waitForTimeout(COMBAT_TICK_MS);
        continue;
      }

      const target =
        boss && boss.hp > 0 ? boss : pickNearestMonster(snap.player, living);
      if (target) {
        if (
          target.monsterId === FURNACE_CONSTANTS.semiBossMonsterId &&
          snap.player.y < 1.1
        ) {
          await combat.moveToPoint(
            snap.player.x,
            snap.player.y,
            FURNACE_CONSTANTS.semiBossClimbX,
            FURNACE_CONSTANTS.semiBossStandY,
            0.25,
            0.2,
            true,
          );
          await page.waitForTimeout(COMBAT_TICK_MS);
          continue;
        }
        const combatTarget =
          target.monsterId === FURNACE_CONSTANTS.semiBossMonsterId
            ? {
                x: FURNACE_CONSTANTS.semiBossStandX,
                y: FURNACE_CONSTANTS.semiBossStandY,
                faceX: target.x,
              }
            : target;
        await combat.tickAgainstTarget(snap, combatTarget);
      } else {
        await combat.releaseMovementKeys();
      }

      await page.waitForTimeout(COMBAT_TICK_MS);
    }

    return RunOutcome.Failed;
  }
}
