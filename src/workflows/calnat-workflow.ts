import { CombatEngine } from "../core/combat-engine.js";
import {
  BERKAS_CONSTANTS,
  CALNAT_CONSTANTS,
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
  pickNearestMonster,
  prepareDungeonRoom,
  startMatchFromRoom,
} from "./dungeon-base.js";

const LABEL = "Grande Explosao de Calnat";
const COMBAT_TICK_MS = 75;
const DEFEAT_CONFIRM_MS = 4_000;

export class CalnatWorkflow implements Workflow {
  public readonly name = WorkflowName.Calnat;

  public async prepareRoom(ctx: WorkflowExecutionContext): Promise<void> {
    await prepareDungeonRoom(
      ctx,
      DUNGEON_KEYS.calnat,
      LABEL,
      /Calnat|Cathal|Explos/i,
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
      console.log(`[${LABEL}] Iniciando partida na sala...`);
      const started = await startMatchFromRoom(ctx, LABEL);
      if (!started) {
        return {
          outcome: RunOutcome.PreMatchInterrupted,
          durationMs: Date.now() - startedAt,
          reason: "Interrompido antes do inicio da partida",
        };
      }
      const outcome = await this.runCalnatLoop(ctx, combat);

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
      await collectChestAndReturnToRoom(ctx, combat, DUNGEON_KEYS.calnat);

      return {
        outcome: RunOutcome.Victory,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      await combat.releaseAllKeys();
    }
  }

  private async runCalnatLoop(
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

      const portal = sensor.getPortalForCurrentStage();
      if (portal) {
        const nudge =
          failedPortalPresses >= 2 ? ((failedPortalPresses - 1) % 3) * 0.05 : 0;
        const farFromPortal = Math.abs(portal.x - snap.player.x) >= 0.6;
        const onPortal = await combat.moveToPoint(
          snap.player.x,
          snap.player.y,
          portal.x + nudge,
          portal.y,
          BERKAS_CONSTANTS.portalReachToleranceX,
          0.3,
          farFromPortal,
        );

        if (onPortal && Date.now() - lastPortalPressAt >= 1_100) {
          lastPortalPressAt = Date.now();
          failedPortalPresses += 1;
          await combat.tapKey(character.combatProfile.movement.down, 140);
        }
        await page.waitForTimeout(COMBAT_TICK_MS);
        continue;
      }

      if (snap.stage === 0 && snap.player.y > 0.65) {
        await combat.releaseMovementKeys();
        await combat.tapKey(character.combatProfile.movement.down, 80);
        await page.waitForTimeout(140);
        continue;
      }

      const living = sensor
        .getLivingMonstersForCurrentStage()
        .filter(
          (monster) => !CALNAT_CONSTANTS.ignoredMonsterIds.has(monster.monsterId),
        );

      const priorityBoss = living.reduce<typeof living[number] | null>(
        (best, curr) => (!best || curr.maxHp > best.maxHp ? curr : best),
        null,
      );
      const target = priorityBoss ?? pickNearestMonster(snap.player, living);

      if (target) {
        const allowSkills = snap.stage !== 0;
        await combat.tickAgainstTarget(snap, target, { allowSkills });
      } else {
        await combat.releaseMovementKeys();
      }

      await page.waitForTimeout(COMBAT_TICK_MS);
    }

    return RunOutcome.Failed;
  }
}
