import { KeymapPreset } from "../core/constants.js";
import {
  MOVEMENT_KEYMAPS,
  type CombatProfile,
  type SkillBinding,
} from "../core/domain.js";

const DEFAULT_SKILLS: readonly SkillBinding[] = [
  {
    id: "skill-g",
    key: "KeyG",
    priority: 1,
    cooldownMs: 12_000,
    minMp: 3.0,
  },
  {
    id: "skill-d",
    key: "KeyD",
    priority: 2,
    cooldownMs: 10_000,
    minMp: 2.5,
  },
  {
    id: "skill-b",
    key: "KeyB",
    priority: 3,
    cooldownMs: 10_000,
    minMp: 2.0,
  },
  {
    id: "skill-s",
    key: "KeyS",
    priority: 4,
    cooldownMs: 8_000,
    minMp: 2.0,
  },
];

export function createStandardCombatProfile(
  keymapPreset: KeymapPreset,
  attackRangeX: number,
): CombatProfile {
  return {
    movement: MOVEMENT_KEYMAPS[keymapPreset],
    basicAttackKey: "KeyZ",
    petAttackKey: "ShiftLeft",
    petCooldownMs: 14_000,
    hpPotionKey: "KeyQ",
    hpPotionThreshold: 0.7,
    hpPotionCooldownMs: 2_500,
    mpPotionKey: "KeyW",
    mpPotionThreshold: 2.5,
    mpPotionCooldownMs: 3_500,
    attackRangeX,
    allowZChargeSkill: true,
    zChargeCooldownMs: 6_000,
    skills: DEFAULT_SKILLS,
  };
}

export const COMBAT_RANGES = {
  melee: 0.35,
  ranged: 1.4,
} as const;
