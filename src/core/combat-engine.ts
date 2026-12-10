import type { Page } from "playwright";
import type { CombatProfile, SkillBinding } from "./domain.js";
import type { GameStateSnapshot, StateSensor } from "./state-sensor.js";

export interface CombatTickOptions {
  readonly allowSkills?: boolean;
  // Casts as fast as the game accepts: no gap between skills, no skill held
  // back for a stronger one and the pet alongside them.
  readonly isBurst?: boolean;
}

export interface SpatialTarget {
  readonly x: number;
  readonly y: number;
  readonly faceX?: number;
}

const KEY_TAP_DURATION_MS = 55;
const SKILL_TAP_DURATION_MS = 110;
const GLOBAL_SKILL_GAP_MS = 1_100;
const BUSY_ANIM_PATTERN = /special\d|meteo_strike|special_atk/i;
const PLATFORM_DROP_THRESHOLD_Y = 1.2;
const PLATFORM_JUMP_THRESHOLD_Y = 0.3;
const CLIMB_APPROACH_RANGE_X = 0.55;
const VERTICAL_ACTION_COOLDOWN_MS = 420;
const DASH_DISTANCE_THRESHOLD_X = 0.7;
const DASH_REPEAT_INTERVAL_MS = 420;
const DASH_TAP_MS = 45;
const DASH_GAP_MS = 35;
const STUCK_CHECK_INTERVAL_MS = 450;
const STUCK_MIN_DELTA_X = 0.08;

export class CombatEngine {
  private readonly page: Page;
  private readonly profile: CombatProfile;
  private readonly sensor: StateSensor | undefined;
  private readonly heldKeys = new Set<string>();
  private readonly skillLastUsedAt = new Map<string, number>();
  private readonly skillSoftRetryAt = new Map<string, number>();
  private lastDashAt = 0;
  private lastVerticalAt = 0;
  private climbingSince: number | null = null;
  private lastMoveCheckX: number | null = null;
  private lastMoveProgressAt = 0;
  private lastPetAt = 0;
  private lastHpPotionAt = 0;
  private lastMpPotionAt = 0;
  private lastZChargeAt = 0;
  private lastAnySkillAt = 0;
  private castAnim: string | null = null;

  constructor(page: Page, profile: CombatProfile, sensor?: StateSensor) {
    this.page = page;
    this.profile = profile;
    this.sensor = sensor;
  }

  public resetCooldowns(): void {
    this.skillLastUsedAt.clear();
    this.skillSoftRetryAt.clear();
    this.lastDashAt = 0;
    this.lastVerticalAt = 0;
    this.climbingSince = null;
    this.lastMoveCheckX = null;
    this.lastMoveProgressAt = 0;
    this.lastPetAt = 0;
    this.lastHpPotionAt = 0;
    this.lastMpPotionAt = 0;
    this.lastZChargeAt = 0;
    this.lastAnySkillAt = 0;
    this.castAnim = null;
  }

  public async holdKey(code: string): Promise<void> {
    if (this.heldKeys.has(code)) {
      return;
    }
    this.heldKeys.add(code);
    await this.page.keyboard.down(code);
  }

  public async releaseKey(code: string): Promise<void> {
    if (!this.heldKeys.has(code)) {
      return;
    }
    this.heldKeys.delete(code);
    await this.page.keyboard.up(code);
  }

  public async tapKey(code: string, holdMs = KEY_TAP_DURATION_MS): Promise<void> {
    await this.page.keyboard.down(code);
    await this.page.waitForTimeout(holdMs);
    await this.page.keyboard.up(code);
  }

  public async releaseMovementKeys(): Promise<void> {
    await this.releaseKey(this.profile.movement.left);
    await this.releaseKey(this.profile.movement.right);
    await this.releaseKey(this.profile.movement.up);
    await this.releaseKey(this.profile.movement.down);
  }

  public async releaseAllKeys(): Promise<void> {
    const keys = [...this.heldKeys];
    this.heldKeys.clear();
    for (const key of keys) {
      await this.page.keyboard.up(key).catch(() => {});
    }
  }

  public async moveTowardX(
    currentX: number,
    targetX: number,
    toleranceX: number,
    allowDash = true,
  ): Promise<boolean> {
    const delta = targetX - currentX;
    if (Math.abs(delta) <= toleranceX) {
      await this.releaseKey(this.profile.movement.left);
      await this.releaseKey(this.profile.movement.right);
      this.lastMoveCheckX = null;
      return true;
    }

    const dirKey =
      delta > 0 ? this.profile.movement.right : this.profile.movement.left;
    const oppositeKey =
      delta > 0 ? this.profile.movement.left : this.profile.movement.right;

    await this.releaseKey(oppositeKey);

    const now = Date.now();
    if (
      allowDash &&
      Math.abs(delta) >= 0.4 &&
      (await this.maybeJumpOverBlocker(currentX, dirKey, now))
    ) {
      return false;
    }
    const shouldTriggerDash =
      allowDash &&
      Math.abs(delta) >= DASH_DISTANCE_THRESHOLD_X &&
      (!this.heldKeys.has(dirKey) ||
        now - this.lastDashAt >= DASH_REPEAT_INTERVAL_MS);

    if (shouldTriggerDash) {
      await this.releaseKey(dirKey);
      await this.page.waitForTimeout(30);
      await this.tapKey(dirKey, DASH_TAP_MS);
      await this.page.waitForTimeout(DASH_GAP_MS);
      this.lastDashAt = Date.now();
    }

    await this.holdKey(dirKey);
    return false;
  }

  public async moveToPoint(
    currentX: number,
    currentY: number,
    targetX: number,
    targetY: number,
    toleranceX: number,
    toleranceY = 0.3,
    allowDash = true,
  ): Promise<boolean> {
    const xReached = await this.moveTowardX(
      currentX,
      targetX,
      toleranceX,
      allowDash,
    );

    const deltaY = targetY - currentY;
    const now = Date.now();
    if (Math.abs(deltaY) <= toleranceY) {
      return xReached;
    }

    if (now - this.lastVerticalAt >= VERTICAL_ACTION_COOLDOWN_MS) {
      this.lastVerticalAt = now;
      if (deltaY > 0) {
        await this.tapKey(this.profile.movement.up, 180);
      } else {
        await this.tapKey(this.profile.movement.down, 90);
      }
    }

    return false;
  }

  public async tickAgainstTarget(
    snapshot: GameStateSnapshot,
    target: SpatialTarget,
    options?: CombatTickOptions,
  ): Promise<void> {
    const allowSkills = options?.allowSkills ?? true;
    const player = snapshot.player;
    if (!player) {
      return;
    }

    const now = Date.now();
    await this.maybeUsePotions(snapshot, now);
    const climbingToTarget = await this.adjustVerticalForCombat(
      player.y,
      target.y,
      now,
    );

    const targetRangeX = climbingToTarget
      ? Math.min(this.profile.attackRangeX, CLIMB_APPROACH_RANGE_X)
      : this.profile.attackRangeX;

    const inRange = await this.moveTowardX(
      player.x,
      target.x,
      targetRangeX,
      true,
    );
    if (!inRange) {
      return;
    }

    await this.alignFacing(
      player.x,
      player.facingRight,
      target.faceX ?? target.x,
    );

    if (climbingToTarget) {
      this.climbingSince = this.climbingSince ?? now;
      if (now - this.climbingSince >= 2_000) {
        await this.tapKey(this.profile.basicAttackKey, KEY_TAP_DURATION_MS);
      }
      return;
    }
    this.climbingSince = null;

    const isBusy = BUSY_ANIM_PATTERN.test(player.anim);
    if (options?.isBurst) {
      if (allowSkills && !isBusy && !this.isStillCasting(player.anim)) {
        if (await this.tryBurst(snapshot, now)) {
          return;
        }
      }
    } else if (
      allowSkills &&
      !isBusy &&
      now - this.lastAnySkillAt >= GLOBAL_SKILL_GAP_MS
    ) {
      const readyHeavyHotkey = this.pickReadySkill(now, 2.5);
      if (readyHeavyHotkey) {
        await this.tryCastHotkeySkill(readyHeavyHotkey, snapshot.skillCastSeq, now);
        return;
      }

      if (
        !this.hasHeavySkillOffCooldown(now) &&
        (await this.tryZCharge(now))
      ) {
        return;
      }

      const readySecondaryHotkey = this.pickReadySkill(now, 2.0);
      if (readySecondaryHotkey && !this.hasHeavySkillOffCooldown(now)) {
        await this.tryCastHotkeySkill(
          readySecondaryHotkey,
          snapshot.skillCastSeq,
          now,
        );
        return;
      }

      if (await this.tryPetAttack(now)) {
        return;
      }
    }

    await this.tapKey(this.profile.basicAttackKey, KEY_TAP_DURATION_MS);
  }

  private async tryBurst(
    snapshot: GameStateSnapshot,
    now: number,
  ): Promise<boolean> {
    await this.tryPetAttack(now);
    const skill = this.pickReadySkill(now, 2.0);
    if (!skill) {
      return this.tryZCharge(now);
    }
    await this.tryCastHotkeySkill(skill, snapshot.skillCastSeq, now);
    return true;
  }

  // Skill animations are not all matched by BUSY_ANIM_PATTERN, and without the
  // global gap a second cast could be recorded as confirmed by the first one.
  private isStillCasting(anim: string): boolean {
    if (anim !== this.castAnim) {
      this.castAnim = null;
    }
    return this.castAnim !== null;
  }

  private async tryPetAttack(now: number): Promise<boolean> {
    if (
      !this.profile.petAttackKey ||
      now - this.lastPetAt < this.profile.petCooldownMs
    ) {
      return false;
    }
    this.lastPetAt = now;
    await this.tapKey(this.profile.petAttackKey, KEY_TAP_DURATION_MS);
    return true;
  }

  private async tryZCharge(now: number): Promise<boolean> {
    if (
      !this.profile.allowZChargeSkill ||
      now - this.lastZChargeAt < this.profile.zChargeCooldownMs
    ) {
      return false;
    }
    this.lastZChargeAt = now;
    this.lastAnySkillAt = now;
    await this.castZChargeSkill(3.0);
    await this.maybeChainMpPotion(Date.now());
    return true;
  }

  private async maybeJumpOverBlocker(
    currentX: number,
    dirKey: string,
    now: number,
  ): Promise<boolean> {
    if (
      this.lastMoveCheckX === null ||
      Math.abs(currentX - this.lastMoveCheckX) >= STUCK_MIN_DELTA_X
    ) {
      this.lastMoveCheckX = currentX;
      this.lastMoveProgressAt = now;
      return false;
    }

    if (
      now - this.lastMoveProgressAt < STUCK_CHECK_INTERVAL_MS ||
      now - this.lastVerticalAt < VERTICAL_ACTION_COOLDOWN_MS
    ) {
      return false;
    }

    this.lastMoveProgressAt = now;
    this.lastVerticalAt = now;
    await this.holdKey(dirKey);
    await this.tapKey(this.profile.movement.up, 190);
    return true;
  }

  private async adjustVerticalForCombat(
    playerY: number,
    targetY: number,
    now: number,
  ): Promise<boolean> {
    const needsJumpUp = playerY < targetY - PLATFORM_JUMP_THRESHOLD_Y;
    const needsDropDown = playerY > targetY + PLATFORM_DROP_THRESHOLD_Y;

    if (!needsJumpUp && !needsDropDown) {
      return false;
    }

    if (now - this.lastVerticalAt >= VERTICAL_ACTION_COOLDOWN_MS) {
      this.lastVerticalAt = now;
      if (needsDropDown) {
        await this.tapKey(this.profile.movement.down, 80);
      } else {
        await this.tapKey(this.profile.movement.up, 210);
      }
    }

    return needsJumpUp;
  }

  private async castZChargeSkill(currentMp: number): Promise<void> {
    const holdMs = currentMp >= 3.0 ? 1550 : currentMp >= 2.0 ? 1050 : 550;
    await this.tapKey(this.profile.basicAttackKey, holdMs);
  }

  private async alignFacing(
    playerX: number,
    facingRight: boolean,
    targetX: number,
  ): Promise<void> {
    const shouldFaceRight = targetX >= playerX;
    if (facingRight === shouldFaceRight) {
      return;
    }
    const turnKey = shouldFaceRight
      ? this.profile.movement.right
      : this.profile.movement.left;
    await this.tapKey(turnKey, 35);
  }

  private async tryCastHotkeySkill(
    skill: SkillBinding,
    seqBefore: number,
    now: number,
  ): Promise<void> {
    const animBefore = this.sensor?.getSnapshot().player?.anim;
    await this.tapKey(skill.key, SKILL_TAP_DURATION_MS);
    await this.page.waitForTimeout(140);

    const animAfter = this.sensor?.getSnapshot().player?.anim;
    this.castAnim =
      animAfter !== undefined && animAfter !== animBefore ? animAfter : null;
    const confirmed =
      !this.sensor || this.sensor.getSnapshot().skillCastSeq > seqBefore;

    if (confirmed) {
      this.skillLastUsedAt.set(skill.id, now);
      this.lastAnySkillAt = now;
      await this.maybeChainMpPotion(Date.now());
      return;
    }

    this.skillSoftRetryAt.set(skill.id, Date.now() + 1_200);
    await this.maybeChainMpPotion(Date.now());
  }

  private async maybeChainMpPotion(now: number): Promise<void> {
    if (!this.profile.mpPotionKey) {
      return;
    }
    if (now - this.lastMpPotionAt < this.profile.mpPotionCooldownMs) {
      return;
    }
    this.lastMpPotionAt = now;
    await this.tapKey(this.profile.mpPotionKey, KEY_TAP_DURATION_MS);
  }

  private hasHeavySkillOffCooldown(now: number): boolean {
    return this.profile.skills.some((skill) => {
      if (skill.minMp < 2.5) {
        return false;
      }
      const lastUsed = this.skillLastUsedAt.get(skill.id) ?? 0;
      return now - lastUsed >= skill.cooldownMs;
    });
  }

  private pickReadySkill(
    now: number,
    minTierMp: number,
  ): SkillBinding | null {
    const sorted = [...this.profile.skills].sort(
      (a, b) => a.priority - b.priority,
    );

    for (const skill of sorted) {
      if (skill.minMp < minTierMp) {
        continue;
      }
      const softRetryUntil = this.skillSoftRetryAt.get(skill.id) ?? 0;
      if (now < softRetryUntil) {
        continue;
      }
      const lastUsed = this.skillLastUsedAt.get(skill.id) ?? 0;
      if (now - lastUsed < skill.cooldownMs) {
        continue;
      }
      return skill;
    }

    return null;
  }

  public async usePotionsIfNeeded(snapshot: GameStateSnapshot): Promise<void> {
    await this.maybeUsePotions(snapshot, Date.now());
  }

  private async maybeUsePotions(
    snapshot: GameStateSnapshot,
    now: number,
  ): Promise<void> {
    const player = snapshot.player;
    if (!player) {
      return;
    }

    const hpRatio = player.maxHp > 0 ? player.hp / player.maxHp : 1;
    if (
      this.profile.hpPotionKey &&
      hpRatio <= this.profile.hpPotionThreshold &&
      now - this.lastHpPotionAt >= this.profile.hpPotionCooldownMs
    ) {
      this.lastHpPotionAt = now;
      await this.tapKey(this.profile.hpPotionKey, KEY_TAP_DURATION_MS);
      return;
    }

    if (
      this.profile.mpPotionKey &&
      snapshot.mp <= this.profile.mpPotionThreshold &&
      now - this.lastMpPotionAt >= this.profile.mpPotionCooldownMs
    ) {
      this.lastMpPotionAt = now;
      await this.tapKey(this.profile.mpPotionKey, KEY_TAP_DURATION_MS);
    }
  }
}
