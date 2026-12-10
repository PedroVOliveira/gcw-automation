import { CombatEngine } from "../core/combat-engine.js";
import {
  BERKAS_CONSTANTS,
  DUNGEON_KEYS,
  EXTINCTION_CONSTANTS,
  EXTINCTION_NAME_PATTERN,
  RunOutcome,
  WorkflowName,
} from "../core/constants.js";
import type {
  SingleRunResult,
  Workflow,
  WorkflowExecutionContext,
} from "../core/domain.js";
import type { MonsterSnapshot } from "../core/state-sensor.js";
import {
  collectChestAndReturnToRoom,
  prepareAndStartMatchIfNeeded,
  prepareDungeonRoom,
} from "./dungeon-base.js";
import { nextRouteStep } from "./platform-route.js";

const LABEL = "Torre da Extincao";
const COMBAT_TICK_MS = 75;
const TAKEOFF_TOLERANCE_X = 0.06;
const JUMP_TAP_MS = 200;
const DROP_TAP_MS = 90;
// Time to rise and land on a platform one level up.
const JUMP_DURATION_MS = 800;
const DROP_COOLDOWN_MS = 450;
// The game ends the run about 9s after a death.
const DEFEAT_CONFIRM_MS = 12_000;

function isGadosen(monster: MonsterSnapshot): boolean {
  return EXTINCTION_CONSTANTS.gadosenMonsterIds.has(monster.monsterId);
}

/**
 * The Gadosen comes before anything else. Elsewhere, bosses of every variant
 * outclass the other monsters in max HP.
 */
function pickTarget(
  living: readonly MonsterSnapshot[],
): MonsterSnapshot | null {
  const gadosen = living.find(isGadosen);
  if (gadosen) {
    return gadosen;
  }
  return living
    .filter(
      (monster) =>
        !EXTINCTION_CONSTANTS.ignoredMonsterIds.has(monster.monsterId),
    )
    .reduce<MonsterSnapshot | null>(
      (best, current) => (!best || current.maxHp > best.maxHp ? current : best),
      null,
    );
}

export class ExtinctionWorkflow implements Workflow {
  public readonly name = WorkflowName.Extinction;

  public async prepareRoom(ctx: WorkflowExecutionContext): Promise<void> {
    await prepareDungeonRoom(
      ctx,
      DUNGEON_KEYS.extinction,
      LABEL,
      EXTINCTION_NAME_PATTERN,
      { throughSpecialMissions: true },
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

      const outcome = await this.clearFloors(ctx, combat);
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
      await collectChestAndReturnToRoom(ctx, combat, DUNGEON_KEYS.extinction);

      return {
        outcome: RunOutcome.Victory,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      await combat.releaseAllKeys();
    }
  }

  // The game announces a portal once the floor is cleared; pressing down on it
  // leads to the next one. The last floor ends the run without a portal.
  private async clearFloors(
    ctx: WorkflowExecutionContext,
    combat: CombatEngine,
  ): Promise<RunOutcome> {
    const { page, sensor, character, isAborted } = ctx;
    const { movement, attackRangeX } = character.combatProfile;
    const deadline = Date.now() + BERKAS_CONSTANTS.combatTimeoutMs;
    let lastLoggedStage: number | null = null;
    let lastDropAt = 0;
    let lastPortalAt = 0;
    let jumpingUntil = 0;
    let zeroHpSince: number | null = null;
    let wasPetrified = false;

    while (Date.now() < deadline) {
      if (isAborted()) {
        return RunOutcome.Aborted;
      }

      const snap = sensor.getSnapshot();
      const isPetrified =
        snap.player?.anim === EXTINCTION_CONSTANTS.petrifiedAnim;
      if (isPetrified && !wasPetrified) {
        console.log(`[${LABEL}] Personagem petrificado pelo Gadosen.`);
      }
      wasPetrified = isPetrified;

      if (snap.won) {
        return RunOutcome.Victory;
      }

      // The game also calls finish after a death, so HP is checked first. No
      // key is sent meanwhile: it could spend Lisnar's Prayer to revive.
      if (snap.player && snap.player.maxHp > 0 && snap.player.hp <= 0) {
        zeroHpSince = zeroHpSince ?? Date.now();
        await combat.releaseAllKeys();
        if (
          snap.finishedApiSeen ||
          Date.now() - zeroHpSince >= DEFEAT_CONFIRM_MS
        ) {
          return RunOutcome.Defeat;
        }
        await page.waitForTimeout(COMBAT_TICK_MS);
        continue;
      }
      zeroHpSince = null;

      if (snap.finishedApiSeen) {
        return RunOutcome.Victory;
      }

      if (snap.stage !== null && snap.stage !== lastLoggedStage) {
        lastLoggedStage = snap.stage;
        await combat.releaseMovementKeys();
        console.log(`[${LABEL}] Andar ${snap.stage + 1} ativo.`);
      }

      const { player } = snap;
      const portal = sensor.getPortalForCurrentStage();
      const target = portal
        ? null
        : pickTarget(sensor.getLivingMonstersForCurrentStage());
      const destination = portal ?? target;
      // The combat engine only drinks while fighting; against the Gadosen the
      // MP has to be there on arrival.
      if (target && isGadosen(target)) {
        await combat.usePotionsIfNeeded(snap);
      }
      // Steering during a jump would carry the character past the ledge.
      if (!player || !destination || Date.now() < jumpingUntil) {
        await combat.releaseMovementKeys();
        await page.waitForTimeout(COMBAT_TICK_MS);
        continue;
      }

      const platforms =
        EXTINCTION_CONSTANTS.platformsByStage[player.stage] ?? [];
      const step = nextRouteStep(
        platforms,
        player,
        destination,
        target ? attackRangeX : EXTINCTION_CONSTANTS.portalToleranceX,
      );
      if (step.kind === "arrived" && target) {
        // Level changes are the route's job, not the combat engine's.
        // Every boss here is fought in burst: in normal combat a skill that
        // keeps failing holds the others back.
        await combat.tickAgainstTarget(
          snap,
          { x: target.x, y: player.y },
          { isBurst: true },
        );
      } else if (step.kind === "arrived") {
        const isOnPortal =
          (await combat.moveTowardX(
            player.x,
            destination.x,
            EXTINCTION_CONSTANTS.portalToleranceX,
          )) &&
          Math.abs(player.y - destination.y) <=
            EXTINCTION_CONSTANTS.portalToleranceY;
        if (
          isOnPortal &&
          Date.now() - lastPortalAt >= EXTINCTION_CONSTANTS.portalCooldownMs
        ) {
          lastPortalAt = Date.now();
          await combat.tapKey(movement.down, EXTINCTION_CONSTANTS.portalTapMs);
        }
      } else if (
        await combat.moveTowardX(player.x, step.takeoffX, TAKEOFF_TOLERANCE_X)
      ) {
        if (step.kind === "jump") {
          jumpingUntil = Date.now() + JUMP_DURATION_MS;
          await combat.tapKey(movement.up, JUMP_TAP_MS);
        } else if (Date.now() - lastDropAt >= DROP_COOLDOWN_MS) {
          lastDropAt = Date.now();
          await combat.tapKey(movement.down, DROP_TAP_MS);
        }
      }

      await page.waitForTimeout(COMBAT_TICK_MS);
    }

    return RunOutcome.Failed;
  }
}
