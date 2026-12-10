import { CombatEngine } from "../core/combat-engine.js";
import {
  ALTAR_BRANCH_ROUTES,
  ALTAR_CONSTANTS,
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
import type { PlayerSnapshot } from "../core/state-sensor.js";
import {
  collectChestAndReturnToRoom,
  prepareAndStartMatchIfNeeded,
  pickNearestMonster,
  prepareDungeonRoom,
} from "./dungeon-base.js";

const LABEL = "Altar da Ruina";
const COMBAT_TICK_MS = 80;
const DEFEAT_CONFIRM_MS = 4_000;
const PORTAL_STALL_TICKS_BEFORE_HOP = 10;
const PORTAL_STALL_MIN_DELTA_X = 0.04;
const AIRBORNE_ANIM_PATTERN = /jump|fall/i;
const JUMP_KEY_MS = 200;
const JUMP_SETTLE_MS = 450;

interface PortalClimbState {
  anchorX: number | null;
  stalledTicks: number;
  jumpAttempts: number;
}

export class AltarWorkflow implements Workflow {
  public readonly name = WorkflowName.Altar;

  public async prepareRoom(ctx: WorkflowExecutionContext): Promise<void> {
    await prepareDungeonRoom(
      ctx,
      DUNGEON_KEYS.altar,
      LABEL,
      /Altar|Ruina|Ruin/i,
    );
  }

  public async executeRun(
    ctx: WorkflowExecutionContext,
  ): Promise<SingleRunResult> {
    const startedAt = Date.now();
    const { page, sensor, character } = ctx;
    const combat = new CombatEngine(page, character.combatProfile, sensor);

    combat.resetCooldowns();

    try {
      const isInMatch = await prepareAndStartMatchIfNeeded(
        ctx,
        LABEL,
        this.name,
      );
      if (!isInMatch) {
        return {
          outcome: RunOutcome.PreMatchInterrupted,
          durationMs: Date.now() - startedAt,
          reason: "Interrompido antes do inicio da partida",
        };
      }
      console.log(`[${LABEL}] Limpando stages ate o boss...`);
      const outcome = await this.clearAllStages(ctx, combat);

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
      await collectChestAndReturnToRoom(ctx, combat, DUNGEON_KEYS.altar);

      return {
        outcome: RunOutcome.Victory,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      await combat.releaseAllKeys();
    }
  }

  private async clearAllStages(
    ctx: WorkflowExecutionContext,
    combat: CombatEngine,
  ): Promise<RunOutcome> {
    const { page, sensor, isAborted } = ctx;
    const deadline = Date.now() + BERKAS_CONSTANTS.combatTimeoutMs;
    let zeroHpSince: number | null = null;
    let lastLoggedStage: number | null = null;
    const climbState: PortalClimbState = {
      anchorX: null,
      stalledTicks: 0,
      jumpAttempts: 0,
    };

    const resetClimbState = (): void => {
      climbState.anchorX = null;
      climbState.stalledTicks = 0;
      climbState.jumpAttempts = 0;
    };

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
        resetClimbState();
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

      if (snap.player) {
        const living = sensor.getLivingMonstersForCurrentStage();
        const bossTarget =
          snap.stage === ALTAR_CONSTANTS.bossStage
            ? living.find(
                (monster) => monster.monsterId === ALTAR_CONSTANTS.bossMonsterId,
              ) ??
              living.reduce<typeof living[number] | null>(
                (best, curr) =>
                  !best || curr.maxHp > best.maxHp ? curr : best,
                null,
              )
            : null;
        const target = bossTarget ?? pickNearestMonster(snap.player, living);
        if (target) {
          resetClimbState();
          await combat.tickAgainstTarget(snap, target);
          await page.waitForTimeout(COMBAT_TICK_MS);
          continue;
        }
        if (snap.stage === 2) {
          await this.climbStageTwo(ctx, combat, snap.player);
          await page.waitForTimeout(COMBAT_TICK_MS);
          continue;
        }
        if (snap.stage === 3) {
          await this.crossStageThree(ctx, combat, snap.player);
          await page.waitForTimeout(COMBAT_TICK_MS);
          continue;
        }
        if (snap.stage !== null && snap.stage < ALTAR_CONSTANTS.bossStage) {
          const portal = sensor.getPortalForCurrentStage();
          const portalX = portal?.x ?? ALTAR_CONSTANTS.portalX;
          const portalY = portal?.y ?? ALTAR_CONSTANTS.portalY;
          await this.climbToAltarPortal(
            ctx,
            combat,
            snap.player.x,
            snap.player.y,
            portalX,
            portalY,
            climbState,
          );
          await page.waitForTimeout(COMBAT_TICK_MS);
          continue;
        }
        await combat.releaseMovementKeys();
      }

      await page.waitForTimeout(COMBAT_TICK_MS);
    }

    return RunOutcome.Failed;
  }

  private async climbStageTwo(
    ctx: WorkflowExecutionContext,
    combat: CombatEngine,
    player: PlayerSnapshot,
  ): Promise<void> {
    const { portalX, jumps } = ALTAR_BRANCH_ROUTES.stage2;
    const jump = jumps.find(({ belowY }) => player.y < belowY);
    // On the top floor, standing on the portal is enough to move on.
    const isInPlace = await combat.moveTowardX(
      player.x,
      jump?.takeoffX ?? portalX,
      ALTAR_BRANCH_ROUTES.takeoffToleranceX,
      false,
    );
    if (isInPlace && jump) {
      await this.jumpIfGrounded(ctx, combat, player);
    }
  }

  private async crossStageThree(
    ctx: WorkflowExecutionContext,
    combat: CombatEngine,
    player: PlayerSnapshot,
  ): Promise<void> {
    const route = ALTAR_BRANCH_ROUTES.stage3;
    const isInPit =
      player.y < route.topY &&
      player.x >= route.pitMinX &&
      player.x <= route.pitMaxX;
    if (isInPit) {
      const isUnderPlatforms = await combat.moveTowardX(
        player.x,
        route.pitTakeoffX,
        ALTAR_BRANCH_ROUTES.takeoffToleranceX,
        false,
      );
      if (isUnderPlatforms) {
        await this.jumpIfGrounded(ctx, combat, player);
      }
      return;
    }

    await combat.moveTowardX(
      player.x,
      route.portalX,
      ALTAR_BRANCH_ROUTES.takeoffToleranceX,
      false,
    );
    const isAtGap = route.gapEdges.some(
      ({ fromX, toX }) => player.x >= fromX && player.x <= toX,
    );
    if (isAtGap) {
      await this.jumpIfGrounded(ctx, combat, player);
    }
  }

  private async jumpIfGrounded(
    ctx: WorkflowExecutionContext,
    combat: CombatEngine,
    player: PlayerSnapshot,
  ): Promise<void> {
    if (AIRBORNE_ANIM_PATTERN.test(player.anim)) {
      return;
    }
    await combat.tapKey(ctx.character.combatProfile.movement.up, JUMP_KEY_MS);
    await ctx.page.waitForTimeout(JUMP_SETTLE_MS);
  }

  private async climbToAltarPortal(
    ctx: WorkflowExecutionContext,
    combat: CombatEngine,
    playerX: number,
    playerY: number,
    portalX: number,
    portalY: number,
    climbState: PortalClimbState,
  ): Promise<void> {
    const { page, character } = ctx;

    if (playerY >= portalY - 0.12) {
      const deltaX = portalX - playerX;
      if (Math.abs(deltaX) > ALTAR_CONSTANTS.portalToleranceX) {
        if (
          climbState.anchorX === null ||
          Math.abs(playerX - climbState.anchorX) >= PORTAL_STALL_MIN_DELTA_X
        ) {
          climbState.anchorX = playerX;
          climbState.stalledTicks = 0;
        } else {
          climbState.stalledTicks += 1;
        }

        if (climbState.stalledTicks >= PORTAL_STALL_TICKS_BEFORE_HOP) {
          climbState.stalledTicks = 0;
          climbState.anchorX = playerX;
          const dirKey =
            deltaX > 0
              ? character.combatProfile.movement.right
              : character.combatProfile.movement.left;
          await combat.holdKey(dirKey);
          await combat.tapKey(character.combatProfile.movement.up, 200);
          await page.waitForTimeout(260);
          await combat.releaseKey(dirKey);
          return;
        }
      } else {
        climbState.anchorX = null;
        climbState.stalledTicks = 0;
      }

      await combat.moveTowardX(
        playerX,
        portalX,
        ALTAR_CONSTANTS.portalToleranceX,
        false,
      );
      return;
    }

    climbState.anchorX = null;
    climbState.stalledTicks = 0;

    if (playerY < portalY - 0.45) {
      await combat.moveToPoint(
        playerX,
        playerY,
        portalX - 1.15,
        portalY - 0.32,
        0.2,
        0.15,
        true,
      );
      return;
    }

    const useWideTakeoff = climbState.jumpAttempts % 2 === 1;
    const takeoffX = portalX - (useWideTakeoff ? 0.52 : 0.35);
    if (playerX < takeoffX - 0.14 || playerX > takeoffX + 0.14) {
      await combat.moveTowardX(playerX, takeoffX, 0.12, false);
      return;
    }

    climbState.jumpAttempts += 1;
    await combat.holdKey(character.combatProfile.movement.right);
    await combat.tapKey(character.combatProfile.movement.up, 200);
    if (useWideTakeoff) {
      await page.waitForTimeout(140);
      await combat.tapKey(character.combatProfile.movement.up, 180);
    }
    await page.waitForTimeout(320);
    await combat.releaseKey(character.combatProfile.movement.right);
  }
}
