import { parseArgs } from "node:util";
import {
  DifficultyPreset,
  GAME_LOBBY_URL,
  KeymapPreset,
  RECORDER_DEFAULTS,
  WorkflowName,
} from "../core/constants.js";

export interface RecordCliArgs {
  readonly workflow: string;
  readonly character: string;
  readonly url: string;
  readonly screenshotIntervalMs: number;
}

export interface RunWorkflowCliArgs {
  readonly workflow: string;
  readonly character: string;
  readonly maxRuns: number;
  readonly retries: number;
  readonly untilDepleted: boolean;
  readonly stopOnFailure: boolean;
  readonly keymap: KeymapPreset;
  readonly difficulty: DifficultyPreset;
  readonly planPath?: string;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function parseNonNegativeInt(
  raw: string | undefined,
  fallback: number,
): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed) || parsed < 0) {
    return fallback;
  }
  return parsed;
}

function parseKeymapPreset(raw: string | undefined): KeymapPreset {
  if (raw === KeymapPreset.Arrows) {
    return KeymapPreset.Arrows;
  }
  return KeymapPreset.CustomPL;
}

function parseDifficultyPreset(raw: string | undefined): DifficultyPreset {
  switch (raw) {
    case DifficultyPreset.Normal:
      return DifficultyPreset.Normal;
    case DifficultyPreset.Hard:
      return DifficultyPreset.Hard;
    case DifficultyPreset.VeryHard:
      return DifficultyPreset.VeryHard;
    case DifficultyPreset.Master:
      return DifficultyPreset.Master;
    case DifficultyPreset.AutoHeroic:
      return DifficultyPreset.AutoHeroic;
    case DifficultyPreset.AutoMaster:
      return DifficultyPreset.AutoMaster;
    default:
      return DifficultyPreset.Heroic;
  }
}

export function parseRecordCliArgs(argv: readonly string[]): RecordCliArgs {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      workflow: { type: "string", short: "w" },
      character: { type: "string", short: "c" },
      url: { type: "string" },
      interval: { type: "string" },
    },
    strict: true,
  });

  return {
    workflow: values.workflow ?? WorkflowName.Berkas,
    character: values.character ?? "lass",
    url: values.url ?? GAME_LOBBY_URL,
    screenshotIntervalMs: parsePositiveInt(
      values.interval,
      RECORDER_DEFAULTS.screenshotIntervalMs,
    ),
  };
}

export function parseRunWorkflowCliArgs(
  argv: readonly string[],
): RunWorkflowCliArgs {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      workflow: { type: "string", short: "w" },
      character: { type: "string", short: "c" },
      "max-runs": { type: "string" },
      retries: { type: "string" },
      "until-depleted": { type: "boolean" },
      "stop-on-failure": { type: "boolean" },
      keymap: { type: "string" },
      difficulty: { type: "string" },
      plan: { type: "string" },
    },
    strict: true,
  });

  return {
    workflow: values.workflow ?? WorkflowName.Berkas,
    character: values.character ?? "lass",
    maxRuns: parsePositiveInt(values["max-runs"], 1),
    retries: parseNonNegativeInt(values.retries, 2),
    untilDepleted: values["until-depleted"] ?? false,
    stopOnFailure: values["stop-on-failure"] ?? false,
    keymap: parseKeymapPreset(values.keymap),
    difficulty: parseDifficultyPreset(values.difficulty),
    ...(values.plan !== undefined ? { planPath: values.plan } : {}),
  };
}
