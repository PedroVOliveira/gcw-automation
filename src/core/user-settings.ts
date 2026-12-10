import fs from "node:fs/promises";
import path from "node:path";
import { listRegisteredCharacters } from "../characters/registry.js";
import { DifficultyPreset, WorkflowName } from "./constants.js";
import {
  DEFAULT_KEYBINDINGS,
  type Keybindings,
  type UserSettings,
} from "./domain.js";

export const USER_SETTINGS_FILENAME = "user-settings.json";

export const DEFAULT_USER_SETTINGS: UserSettings = {
  keybindings: DEFAULT_KEYBINDINGS,
  workflow: WorkflowName.Berkas,
  characterId: "lass",
  difficulty: DifficultyPreset.Heroic,
  maxRuns: 2,
  retries: 2,
  infinite: false,
  stopOnFailure: false,
  tutorialSeen: false,
  audioVolume: 100,
  audioMuted: false,
};

const VALID_WORKFLOWS = new Set<string>(Object.values(WorkflowName));
const VALID_DIFFICULTIES = new Set<string>(Object.values(DifficultyPreset));
const MAX_KEY_CODE_LENGTH = 32;

export class UserSettingsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserSettingsValidationError";
  }
}

export function resolveDataDir(overrideDir?: string): string {
  if (overrideDir) {
    return path.resolve(overrideDir);
  }
  if (process.env.GCW_DATA_DIR) {
    return path.resolve(process.env.GCW_DATA_DIR);
  }
  return process.cwd();
}

export function getUserSettingsPath(dataDir?: string): string {
  return path.join(resolveDataDir(dataDir), USER_SETTINGS_FILENAME);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidKeyCode(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_KEY_CODE_LENGTH;
}

function sanitizeStoredKeybindings(raw: unknown): Keybindings {
  if (!isPlainObject(raw)) {
    return DEFAULT_KEYBINDINGS;
  }
  return {
    left: isValidKeyCode(raw.left)
      ? raw.left.trim()
      : DEFAULT_KEYBINDINGS.left,
    right: isValidKeyCode(raw.right)
      ? raw.right.trim()
      : DEFAULT_KEYBINDINGS.right,
    up: isValidKeyCode(raw.up) ? raw.up.trim() : DEFAULT_KEYBINDINGS.up,
    down: isValidKeyCode(raw.down)
      ? raw.down.trim()
      : DEFAULT_KEYBINDINGS.down,
    hpKey: isValidKeyCode(raw.hpKey)
      ? raw.hpKey.trim()
      : DEFAULT_KEYBINDINGS.hpKey,
    hpEnabled:
      typeof raw.hpEnabled === "boolean"
        ? raw.hpEnabled
        : DEFAULT_KEYBINDINGS.hpEnabled,
    mpKey: isValidKeyCode(raw.mpKey)
      ? raw.mpKey.trim()
      : DEFAULT_KEYBINDINGS.mpKey,
    mpEnabled:
      typeof raw.mpEnabled === "boolean"
        ? raw.mpEnabled
        : DEFAULT_KEYBINDINGS.mpEnabled,
  };
}

function sanitizeStoredSettings(raw: unknown): UserSettings {
  if (!isPlainObject(raw)) {
    return DEFAULT_USER_SETTINGS;
  }
  const validCharacters = new Set(listRegisteredCharacters());

  const workflow =
    typeof raw.workflow === "string" && VALID_WORKFLOWS.has(raw.workflow)
      ? (raw.workflow as WorkflowName)
      : DEFAULT_USER_SETTINGS.workflow;

  const characterId =
    typeof raw.characterId === "string" &&
    validCharacters.has(raw.characterId.trim().toLowerCase())
      ? raw.characterId.trim().toLowerCase()
      : DEFAULT_USER_SETTINGS.characterId;

  const difficulty =
    typeof raw.difficulty === "string" && VALID_DIFFICULTIES.has(raw.difficulty)
      ? (raw.difficulty as DifficultyPreset)
      : DEFAULT_USER_SETTINGS.difficulty;

  const maxRuns =
    typeof raw.maxRuns === "number" &&
    Number.isInteger(raw.maxRuns) &&
    raw.maxRuns >= 1 &&
    raw.maxRuns <= 9999
      ? raw.maxRuns
      : DEFAULT_USER_SETTINGS.maxRuns;

  const retries =
    typeof raw.retries === "number" &&
    Number.isInteger(raw.retries) &&
    raw.retries >= 0 &&
    raw.retries <= 100
      ? raw.retries
      : DEFAULT_USER_SETTINGS.retries;

  const audioVolume =
    typeof raw.audioVolume === "number" && Number.isFinite(raw.audioVolume)
      ? Math.min(100, Math.max(0, Math.round(raw.audioVolume)))
      : DEFAULT_USER_SETTINGS.audioVolume;

  return {
    keybindings: sanitizeStoredKeybindings(raw.keybindings),
    workflow,
    characterId,
    difficulty,
    maxRuns,
    retries,
    infinite:
      typeof raw.infinite === "boolean"
        ? raw.infinite
        : DEFAULT_USER_SETTINGS.infinite,
    stopOnFailure:
      typeof raw.stopOnFailure === "boolean"
        ? raw.stopOnFailure
        : DEFAULT_USER_SETTINGS.stopOnFailure,
    tutorialSeen:
      typeof raw.tutorialSeen === "boolean"
        ? raw.tutorialSeen
        : DEFAULT_USER_SETTINGS.tutorialSeen,
    audioVolume,
    audioMuted:
      typeof raw.audioMuted === "boolean"
        ? raw.audioMuted
        : DEFAULT_USER_SETTINGS.audioMuted,
  };
}

function validateKeybindingsPatch(
  raw: unknown,
  current: Keybindings,
): Keybindings {
  if (!isPlainObject(raw)) {
    throw new UserSettingsValidationError(
      "Campo 'keybindings' deve ser um objeto.",
    );
  }

  const keyFields = ["left", "right", "up", "down", "hpKey", "mpKey"] as const;
  const next: Record<string, string | boolean> = { ...current };

  for (const field of keyFields) {
    if (field in raw) {
      const value = raw[field];
      if (!isValidKeyCode(value)) {
        throw new UserSettingsValidationError(
          `Tecla invalida para '${field}': deve ser uma string nao vazia.`,
        );
      }
      next[field] = value.trim();
    }
  }

  const boolFields = ["hpEnabled", "mpEnabled"] as const;
  for (const field of boolFields) {
    if (field in raw) {
      const value = raw[field];
      if (typeof value !== "boolean") {
        throw new UserSettingsValidationError(
          `Campo '${field}' deve ser booleano.`,
        );
      }
      next[field] = value;
    }
  }

  return next as unknown as Keybindings;
}

export function validateUserSettingsPatch(
  raw: unknown,
  current: UserSettings,
): UserSettings {
  if (!isPlainObject(raw)) {
    throw new UserSettingsValidationError(
      "Payload de UserSettings deve ser um objeto JSON.",
    );
  }

  let keybindings = current.keybindings;
  if ("keybindings" in raw && raw.keybindings !== undefined) {
    keybindings = validateKeybindingsPatch(raw.keybindings, current.keybindings);
  }

  let workflow = current.workflow;
  if ("workflow" in raw && raw.workflow !== undefined) {
    if (typeof raw.workflow !== "string" || !VALID_WORKFLOWS.has(raw.workflow)) {
      throw new UserSettingsValidationError(
        `Workflow invalido: "${String(raw.workflow)}".`,
      );
    }
    workflow = raw.workflow as WorkflowName;
  }

  let characterId = current.characterId;
  if ("characterId" in raw && raw.characterId !== undefined) {
    const validCharacters = new Set(listRegisteredCharacters());
    const normalized =
      typeof raw.characterId === "string"
        ? raw.characterId.trim().toLowerCase()
        : "";
    if (!validCharacters.has(normalized)) {
      throw new UserSettingsValidationError(
        `Character invalido: "${String(raw.characterId)}".`,
      );
    }
    characterId = normalized;
  }

  let difficulty = current.difficulty;
  if ("difficulty" in raw && raw.difficulty !== undefined) {
    if (
      typeof raw.difficulty !== "string" ||
      !VALID_DIFFICULTIES.has(raw.difficulty)
    ) {
      throw new UserSettingsValidationError(
        `Dificuldade invalida: "${String(raw.difficulty)}".`,
      );
    }
    difficulty = raw.difficulty as DifficultyPreset;
  }

  let maxRuns = current.maxRuns;
  if ("maxRuns" in raw && raw.maxRuns !== undefined) {
    if (
      typeof raw.maxRuns !== "number" ||
      !Number.isInteger(raw.maxRuns) ||
      raw.maxRuns < 1 ||
      raw.maxRuns > 9999
    ) {
      throw new UserSettingsValidationError(
        "Campo 'maxRuns' deve ser um numero inteiro entre 1 e 9999.",
      );
    }
    maxRuns = raw.maxRuns;
  }

  let retries = current.retries;
  if ("retries" in raw && raw.retries !== undefined) {
    if (
      typeof raw.retries !== "number" ||
      !Number.isInteger(raw.retries) ||
      raw.retries < 0 ||
      raw.retries > 100
    ) {
      throw new UserSettingsValidationError(
        "Campo 'retries' deve ser um numero inteiro entre 0 e 100.",
      );
    }
    retries = raw.retries;
  }

  let infinite = current.infinite;
  if ("infinite" in raw && raw.infinite !== undefined) {
    if (typeof raw.infinite !== "boolean") {
      throw new UserSettingsValidationError("Campo 'infinite' deve ser booleano.");
    }
    infinite = raw.infinite;
  }

  let stopOnFailure = current.stopOnFailure;
  if ("stopOnFailure" in raw && raw.stopOnFailure !== undefined) {
    if (typeof raw.stopOnFailure !== "boolean") {
      throw new UserSettingsValidationError(
        "Campo 'stopOnFailure' deve ser booleano.",
      );
    }
    stopOnFailure = raw.stopOnFailure;
  }

  let tutorialSeen = current.tutorialSeen;
  if ("tutorialSeen" in raw && raw.tutorialSeen !== undefined) {
    if (typeof raw.tutorialSeen !== "boolean") {
      throw new UserSettingsValidationError(
        "Campo 'tutorialSeen' deve ser booleano.",
      );
    }
    tutorialSeen = raw.tutorialSeen;
  }

  let audioVolume = current.audioVolume;
  if ("audioVolume" in raw && raw.audioVolume !== undefined) {
    if (typeof raw.audioVolume !== "number" || !Number.isFinite(raw.audioVolume)) {
      throw new UserSettingsValidationError(
        "Campo 'audioVolume' deve ser um numero finito entre 0 e 100.",
      );
    }
    audioVolume = Math.min(100, Math.max(0, Math.round(raw.audioVolume)));
  }

  let audioMuted = current.audioMuted;
  if ("audioMuted" in raw && raw.audioMuted !== undefined) {
    if (typeof raw.audioMuted !== "boolean") {
      throw new UserSettingsValidationError(
        "Campo 'audioMuted' deve ser booleano.",
      );
    }
    audioMuted = raw.audioMuted;
  }

  return {
    keybindings,
    workflow,
    characterId,
    difficulty,
    maxRuns,
    retries,
    infinite,
    stopOnFailure,
    tutorialSeen,
    audioVolume,
    audioMuted,
  };
}

export async function loadUserSettings(
  dataDir?: string,
): Promise<UserSettings> {
  const filePath = getUserSettingsPath(dataDir);
  try {
    const content = await fs.readFile(filePath, "utf-8");
    const parsed: unknown = JSON.parse(content);
    return sanitizeStoredSettings(parsed);
  } catch {
    return DEFAULT_USER_SETTINGS;
  }
}

export async function saveUserSettings(
  settings: UserSettings,
  dataDir?: string,
): Promise<void> {
  const filePath = getUserSettingsPath(dataDir);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(
    filePath,
    `${JSON.stringify(settings, null, 2)}\n`,
    "utf-8",
  );
}

export async function updateUserSettings(
  patch: unknown,
  dataDir?: string,
): Promise<UserSettings> {
  const current = await loadUserSettings(dataDir);
  const next = validateUserSettingsPatch(patch, current);
  await saveUserSettings(next, dataDir);
  return next;
}

export async function resetKeybindings(
  dataDir?: string,
): Promise<UserSettings> {
  return updateUserSettings({ keybindings: DEFAULT_KEYBINDINGS }, dataDir);
}
