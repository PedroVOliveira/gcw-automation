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
const SKILL_RETRY_MS = 1_200;
// MP thresholds, in the bars of the game's gauge.
const HEAVY_SKILL_MP = 2.5;
const STANDARD_SKILL_MP = 2.0;
const FULL_Z_CHARGE_MP = 3.0;
const MID_Z_CHARGE_MP = 2.0;
const BUSY_ANIM_PATTERN = /special\d|meteo_strike|special_atk/i;
// Elesis animations of the basic attack that the sensor counts as a cast.
const BASIC_ATTACK_ANIM_PATTERN =
  /combo_[a-c]|(super_dash|dash_atk\d*|jump_atk|critical_atk|double_atk|special\d_dash)$/i;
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
  private burstRetryAt = 0;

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
    this.burstRetryAt = 0;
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

    // A transformed character's basic attack is named after the special
    // (elesis1_special4_combo_a) and must not pass for a skill in progress.
    const isCasting =
      BUSY_ANIM_PATTERN.test(player.anim) &&
      !BASIC_ATTACK_ANIM_PATTERN.test(player.anim);
    const canUseSkills = allowSkills && !isCasting;
    if (options?.isBurst) {
      if (canUseSkills && (await this.tryBurst(snapshot, player.anim, now))) {
        return;
      }
    } else if (
      canUseSkills &&
      now - this.lastAnySkillAt >= GLOBAL_SKILL_GAP_MS
    ) {
      const readyHeavyHotkey = this.pickReadySkill(now, HEAVY_SKILL_MP);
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

      const readySecondaryHotkey = this.pickReadySkill(now, STANDARD_SKILL_MP);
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

  /** Whether it took the tick; if not, the basic attack should follow. */
  private async tryBurst(
    snapshot: GameStateSnapshot,
    anim: string,
    now: number,
  ): Promise<boolean> {
    this.releaseFinishedCast(anim);
    if (this.castAnim !== null) {
      return false;
    }
    await this.tryPetAttack(now);
    if (now < this.burstRetryAt) {
      return false;
    }
    // The sensor's MP runs below the game's, so a cast is tried rather than
    // ruled out. The skill that failed longest ago goes first, or the ones
    // after it in priority would never be tried.
    const failedAt = (skill: SkillBinding): number =>
      this.skillSoftRetryAt.get(skill.id) ?? 0;
    const skill = this.readySkills(now, STANDARD_SKILL_MP).sort(
      (a, b) => failedAt(a) - failedAt(b),
    )[0];
    if (!skill) {
      return this.tryZCharge(now);
    }
    const isCast = await this.tryCastHotkeySkill(
      skill,
      snapshot.skillCastSeq,
      now,
      BASIC_ATTACK_ANIM_PATTERN,
    );
    if (!isCast) {
      this.burstRetryAt = Date.now() + SKILL_RETRY_MS;
    }
    return isCast;
  }

  // Skill animations are not all matched by BUSY_ANIM_PATTERN, and without the
  // global gap a second cast could be recorded as confirmed by the first one.
  private releaseFinishedCast(anim: string): void {
    if (anim !== this.castAnim) {
      this.castAnim = null;
    }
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
    await this.castZChargeSkill(FULL_Z_CHARGE_MP);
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
    const holdMs =
      currentMp >= FULL_Z_CHARGE_MP
        ? 1550
        : currentMp >= MID_Z_CHARGE_MP
          ? 1050
          : 550;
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
    unconfirmingAnim?: RegExp,
  ): Promise<boolean> {
    const animBefore = this.sensor?.getSnapshot().player?.anim;
    await this.tapKey(skill.key, SKILL_TAP_DURATION_MS);
    await this.page.waitForTimeout(140);

    const animAfter = this.sensor?.getSnapshot().player?.anim;
    const confirmed =
      !this.sensor ||
      (this.sensor.getSnapshot().skillCastSeq > seqBefore &&
        !unconfirmingAnim?.test(animAfter ?? ""));
    this.castAnim =
      confirmed && animAfter !== undefined && animAfter !== animBefore
        ? animAfter
        : null;

    if (confirmed) {
      this.skillLastUsedAt.set(skill.id, now);
      this.lastAnySkillAt = now;
      await this.maybeChainMpPotion(Date.now());
      return true;
    }

    this.skillSoftRetryAt.set(skill.id, Date.now() + SKILL_RETRY_MS);
    await this.maybeChainMpPotion(Date.now());
    return false;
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
      if (skill.minMp < HEAVY_SKILL_MP) {
        return false;
      }
      const lastUsed = this.skillLastUsedAt.get(skill.id) ?? 0;
      return now - lastUsed >= skill.cooldownMs;
    });
  }

  /** In priority order. */
  private readySkills(now: number, minTierMp: number): SkillBinding[] {
    return this.profile.skills
      .filter(
        (skill) =>
          skill.minMp >= minTierMp &&
          now >= (this.skillSoftRetryAt.get(skill.id) ?? 0) &&
          now - (this.skillLastUsedAt.get(skill.id) ?? 0) >= skill.cooldownMs,
      )
      .sort((a, b) => a.priority - b.priority);
  }

  private pickReadySkill(
    now: number,
    minTierMp: number,
  ): SkillBinding | null {
    return this.readySkills(now, minTierMp)[0] ?? null;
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
