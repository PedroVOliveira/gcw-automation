import { CombatEngine } from "../core/combat-engine.js";
import {
  BERKAS_CONSTANTS,
  DUNGEON_KEYS,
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
  prepareDungeonRoom,
  startMatchFromRoom,
} from "./dungeon-base.js";

const LABEL = "Berkas";
const COMBAT_TICK_MS = 80;
const DEFEAT_CONFIRM_MS = 4_000;

export class BerkasWorkflow implements Workflow {
  public readonly name = WorkflowName.Berkas;

  public async prepareRoom(ctx: WorkflowExecutionContext): Promise<void> {
    await prepareDungeonRoom(ctx, DUNGEON_KEYS.berkas, LABEL, /Berkas/i);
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
      console.log("[Berkas] Iniciando partida na sala...");
      const started = await startMatchFromRoom(ctx, LABEL);
      if (!started) {
        return {
          outcome: RunOutcome.PreMatchInterrupted,
          durationMs: Date.now() - startedAt,
          reason: "Interrompido antes do inicio da partida",
        };
      }
      console.log("[Berkas] Stage 0: correndo para o portal...");
      await this.crossStageZeroPortal(ctx, combat);
      console.log("[Berkas] Stage 1: descendo pelo segundo portal...");
      await this.descendToBerkasArena(ctx, combat);
      console.log("[Berkas] Na arena! Iniciando combate contra o Berkas...");
      const fightOutcome = await this.fightBerkas(ctx, combat);

      if (fightOutcome !== RunOutcome.Victory) {
        return {
          outcome: fightOutcome,
          durationMs: Date.now() - startedAt,
          reason:
            fightOutcome === RunOutcome.Aborted
              ? "Interrompido pelo usuario"
              : "Personagem derrotado ou timeout no combate",
        };
      }

      console.log("[Berkas] Boss derrotado! Coletando bau e voltando para a sala...");
      await collectChestAndReturnToRoom(ctx, combat, DUNGEON_KEYS.berkas);

      return {
        outcome: RunOutcome.Victory,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      await combat.releaseAllKeys();
    }
  }

  private async crossStageZeroPortal(
    ctx: WorkflowExecutionContext,
    combat: CombatEngine,
  ): Promise<void> {
    const { page, sensor, character, isAborted } = ctx;
    const deadline = Date.now() + BERKAS_CONSTANTS.stageTransitionTimeoutMs;
    let lastPortalPressAt = 0;

    while (Date.now() < deadline) {
      if (isAborted()) {
        return;
      }

      const snap = sensor.getSnapshot();
      if (snap.stage !== null && snap.stage >= 1) {
        await combat.releaseMovementKeys();
        return;
      }

      const targetX =
        snap.portal?.x ?? BERKAS_CONSTANTS.stagePortalFallbackX;
      const currentX = snap.player?.x ?? 0;

      const onPortal = await combat.moveTowardX(
        currentX,
        targetX,
        BERKAS_CONSTANTS.portalReachToleranceX,
        true,
      );

      if (onPortal && Date.now() - lastPortalPressAt >= 350) {
        lastPortalPressAt = Date.now();
        await combat.tapKey(character.combatProfile.movement.down, 120);
      }

      await page.waitForTimeout(COMBAT_TICK_MS);
    }

    await combat.releaseMovementKeys();
    throw new Error("Timeout ao atravessar o portal do Stage 0 para o Berkas.");
  }

  private async descendToBerkasArena(
    ctx: WorkflowExecutionContext,
    combat: CombatEngine,
  ): Promise<void> {
    const { page, sensor, character, isAborted } = ctx;
    const deadline = Date.now() + BERKAS_CONSTANTS.stageTransitionTimeoutMs;
    let lastDownPressAt = 0;
    let failedGatePresses = 0;

    while (Date.now() < deadline) {
      if (isAborted()) {
        return;
      }

      const snap = sensor.getSnapshot();
      const player = snap.player;
      if (!player || player.stage < 1) {
        await page.waitForTimeout(COMBAT_TICK_MS);
        continue;
      }

      if (player.y <= BERKAS_CONSTANTS.stageOneUpperBalconyMinY) {
        await combat.releaseMovementKeys();
        return;
      }

      if (player.y >= BERKAS_CONSTANTS.stageOneSpawnPlatformMinY) {
        await combat.releaseMovementKeys();
        if (Date.now() - lastDownPressAt >= 350) {
          lastDownPressAt = Date.now();
          await combat.tapKey(character.combatProfile.movement.down, 90);
        }
        await page.waitForTimeout(COMBAT_TICK_MS);
        continue;
      }

      const gateOffset = (failedGatePresses % 3) * 0.05;
      const targetGateX = BERKAS_CONSTANTS.stageOneGateX + gateOffset;
      const onGate = await combat.moveTowardX(
        player.x,
        targetGateX,
        BERKAS_CONSTANTS.stageOneGateToleranceX,
        false,
      );

      if (onGate && Date.now() - lastDownPressAt >= 350) {
        lastDownPressAt = Date.now();
        failedGatePresses += 1;
        await combat.tapKey(character.combatProfile.movement.down, 120);
      }

      await page.waitForTimeout(COMBAT_TICK_MS);
    }

    await combat.releaseMovementKeys();
    throw new Error("Timeout ao usar o segundo portal para descer a arena do Berkas.");
  }

  private async fightBerkas(
    ctx: WorkflowExecutionContext,
    combat: CombatEngine,
  ): Promise<RunOutcome> {
    const { page, sensor, isAborted } = ctx;
    const deadline = Date.now() + BERKAS_CONSTANTS.combatTimeoutMs;
    let zeroHpSince: number | null = null;

    while (Date.now() < deadline) {
      if (isAborted()) {
        return RunOutcome.Aborted;
      }

      const snap = sensor.getSnapshot();
      if (snap.won || snap.finishedApiSeen) {
        return RunOutcome.Victory;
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

      const berkas = sensor.getMonsterById(BERKAS_CONSTANTS.bossMonsterId);
      if (
        snap.player &&
        snap.player.stage >= 1 &&
        snap.player.y > BERKAS_CONSTANTS.stageOneUpperBalconyMinY
      ) {
        console.log("[Berkas] Personagem no andar superior! Descendo pelo segundo portal...");
        await this.descendToBerkasArena(ctx, combat);
        continue;
      }

      if (berkas && berkas.hp > 0) {
        await combat.tickAgainstTarget(snap, berkas);
      }

      await page.waitForTimeout(COMBAT_TICK_MS);
    }

    return RunOutcome.Failed;
  }
}
