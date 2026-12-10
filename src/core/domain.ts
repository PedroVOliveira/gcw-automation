import type { Page } from "playwright";
import {
  DifficultyPreset,
  KeymapPreset,
  RunOutcome,
  StopConditionKind,
  WorkflowName,
} from "./constants.js";
import type { StateSensor } from "./state-sensor.js";

export interface MovementKeymap {
  readonly left: string;
  readonly right: string;
  readonly up: string;
  readonly down: string;
}

export const MOVEMENT_KEYMAPS: Record<KeymapPreset, MovementKeymap> = {
  [KeymapPreset.CustomPL]: {
    left: "KeyL",
    right: "Quote",
    up: "KeyP",
    down: "Semicolon",
  },
  [KeymapPreset.Arrows]: {
    left: "ArrowLeft",
    right: "ArrowRight",
    up: "ArrowUp",
    down: "ArrowDown",
  },
};

export interface Keybindings extends MovementKeymap {
  readonly hpKey: string;
  readonly hpEnabled: boolean;
  readonly mpKey: string;
  readonly mpEnabled: boolean;
}

export const DEFAULT_KEYBINDINGS: Keybindings = {
  left: "ArrowLeft",
  right: "ArrowRight",
  up: "ArrowUp",
  down: "ArrowDown",
  hpKey: "KeyQ",
  hpEnabled: true,
  mpKey: "KeyW",
  mpEnabled: true,
};

export function keybindingsFromPreset(preset: KeymapPreset): Keybindings {
  const movement = MOVEMENT_KEYMAPS[preset];
  return {
    ...DEFAULT_KEYBINDINGS,
    left: movement.left,
    right: movement.right,
    up: movement.up,
    down: movement.down,
  };
}

export interface UserSettings {
  readonly keybindings: Keybindings;
  readonly workflow: WorkflowName;
  readonly characterId: string;
  readonly difficulty: DifficultyPreset;
  readonly maxRuns: number;
  readonly retries: number;
  readonly infinite: boolean;
  readonly stopOnFailure: boolean;
  readonly tutorialSeen: boolean;
  readonly audioVolume: number;
  readonly audioMuted: boolean;
}

export interface SkillBinding {
  readonly id: string;
  readonly key: string;
  readonly priority: number;
  readonly cooldownMs: number;
  readonly minMp: number;
}

export interface CombatProfile {
  readonly movement: MovementKeymap;
  readonly basicAttackKey: string;
  readonly petAttackKey?: string;
  readonly petCooldownMs: number;
  readonly hpPotionKey?: string;
  readonly hpPotionThreshold: number;
  readonly hpPotionCooldownMs: number;
  readonly mpPotionKey?: string;
  readonly mpPotionThreshold: number;
  readonly mpPotionCooldownMs: number;
  readonly attackRangeX: number;
  readonly allowZChargeSkill: boolean;
  readonly zChargeCooldownMs: number;
  readonly skills: readonly SkillBinding[];
}

export interface Character {
  readonly id: string;
  readonly displayName: string;
  readonly className: string;
  readonly combatProfile: CombatProfile;
}

export type StopCondition =
  | { readonly kind: StopConditionKind.MaxRuns; readonly maxRuns: number }
  | { readonly kind: StopConditionKind.UntilDepleted };

export interface ExecutionPlanItem {
  readonly characterId: string;
  readonly workflow: WorkflowName;
  readonly stopCondition: StopCondition;
  readonly maxRetries: number;
  readonly stopOnFailure?: boolean;
  readonly difficulty?: DifficultyPreset;
}

export interface ExecutionPlan {
  readonly name: string;
  readonly items: readonly ExecutionPlanItem[];
}

export interface WorkflowExecutionContext {
  readonly page: Page;
  readonly sensor: StateSensor;
  readonly character: Character;
  readonly difficulty: DifficultyPreset;
  readonly isAborted: () => boolean;
  readonly isPreMatchInterrupted?: () => boolean;
}

export interface SingleRunResult {
  readonly outcome: RunOutcome;
  readonly durationMs: number;
  readonly reason?: string;
}

export interface Workflow {
  readonly name: WorkflowName;
  prepareRoom(ctx: WorkflowExecutionContext): Promise<void>;
  executeRun(ctx: WorkflowExecutionContext): Promise<SingleRunResult>;
}

export interface RunSummary {
  readonly workflow: WorkflowName;
  readonly characterId: string;
  readonly completedRuns: number;
  readonly victories: number;
  readonly defeats: number;
  readonly failures: number;
  readonly totalDurationMs: number;
  readonly aborted: boolean;
}

export interface RunRecordingMetadata {
  readonly workflow: string;
  readonly character: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
  readonly startUrl: string;
  readonly viewport: {
    readonly width: number;
    readonly height: number;
  };
  readonly eventCount: number;
  readonly screenshotCount: number;
}
