import path from "node:path";

export const GAME_LOBBY_URL = "https://game.grandchaseweb.com.br/lobby.html";
export const GAME_ORIGIN = new URL(GAME_LOBBY_URL).origin;
export const GAME_MATCH_URL_FRAGMENT = "/game.html";
export const GAME_LOBBY_URL_FRAGMENT = "/lobby.html";

export const VIEWPORT = {
  width: 1280,
  height: 720,
} as const;

export const GCSCREEN_LOGICAL_SIZE = {
  width: 1366,
  height: 768,
} as const;

const BASE_DATA_DIR = process.env.GCW_DATA_DIR
  ? path.resolve(process.env.GCW_DATA_DIR)
  : process.cwd();

export const PROJECT_PATHS = {
  userDataDir: path.join(BASE_DATA_DIR, "user-data-dir"),
  recordingsDir: path.join(BASE_DATA_DIR, "recordings"),
  artifactsDir: path.join(BASE_DATA_DIR, "artifacts"),
} as const;

export const RECORDER_DEFAULTS = {
  screenshotIntervalMs: 3000,
  maxWsPayloadChars: 2000,
  maxDomSummaryNodes: 40,
} as const;

export const GAME_API_PATHS = {
  finish: "/api/finish",
  chestPick: "/api/chest/pick",
} as const;

export interface LogicalPoint {
  readonly x: number;
  readonly y: number;
}

/** A control with no DOM handle: viewport point plus its `.gcscreen` position. */
export interface ScreenSpot extends LogicalPoint {
  readonly gcscreenX: number;
  readonly gcscreenY: number;
}

// Taken from the recording of 2026-12-10 that created a Tower room.
export const SPECIAL_MISSION_SPOTS = {
  dungeonTab: { x: 99, y: 34, gcscreenX: 27, gcscreenY: 41 },
  specialMissions: { x: 1097, y: 97, gcscreenX: 1237, gcscreenY: 118 },
  confirmCreate: { x: 619, y: 428, gcscreenX: 658, gcscreenY: 519 },
} as const satisfies Record<string, ScreenSpot>;

export const ROOM_SLOT_CLOSE_POINTS_BY_CAPACITY: Readonly<
  Record<number, Readonly<Record<number, LogicalPoint>>>
> = {
  4: {
    1: { x: 700, y: 165 },
    2: { x: 318, y: 380 },
    3: { x: 665, y: 345 },
  },
  6: {
    1: { x: 475, y: 167 },
    2: { x: 736, y: 168 },
    3: { x: 242, y: 373 },
    4: { x: 493, y: 369 },
    5: { x: 754, y: 388 },
  },
};

export const BERKAS_CONSTANTS = {
  dungeonKey: "berkas",
  bossMonsterId: 625,
  stagePortalFallbackX: 5.82,
  portalReachToleranceX: 0.14,
  stageOneGateX: 0.95,
  stageOneGateToleranceX: 0.06,
  stageOneUpperBalconyMinY: 2.5,
  stageOneSpawnPlatformMinY: 4.9,
  stageTransitionTimeoutMs: 25_000,
  matchStartTimeoutMs: 25_000,
  combatTimeoutMs: 420_000,
  postWinLobbyTimeoutMs: 35_000,
  startMatchKey: "F9",
  confirmKey: "KeyZ",
  defaultChestKey: "Digit2",
  roomCharSwitchPoint: { x: 454, y: 128 },
  difficultyButtons: {
    normal: { x: 1004, y: 372, gcscreenX: 1071, gcscreenY: 397, dif: 0 },
    hard: { x: 1054, y: 372, gcscreenX: 1125, gcscreenY: 397, dif: 1 },
    "very-hard": { x: 1105, y: 372, gcscreenX: 1179, gcscreenY: 397, dif: 2 },
    heroic: { x: 1155, y: 372, gcscreenX: 1233, gcscreenY: 397, dif: 3 },
    master: { x: 1206, y: 372, gcscreenX: 1287, gcscreenY: 397, dif: 4 },
  },
} as const;

export enum DifficultyPreset {
  Normal = "normal",
  Hard = "hard",
  VeryHard = "very-hard",
  Heroic = "heroic",
  Master = "master",
  AutoHeroic = "auto-heroic",
  AutoMaster = "auto-master",
}

export const DUNGEON_KEYS = {
  berkas: "berkas",
  altar: "ruinaltar",
  furnace: "hellsfurnace",
  trialForest: "trialforest",
  calnat: "cathal",
  extinction: "extinction",
} as const;

export const EXTINCTION_NAME_PATTERN =
  /Tower of Disappearance|Torre da Extin[cç][aã]o/i;

export const DUNGEON_NAME_PATTERNS: ReadonlyArray<
  readonly [dungeonKey: string, pattern: RegExp]
> = [
  [DUNGEON_KEYS.berkas, /Berkas/i],
  [DUNGEON_KEYS.altar, /Altar|Ruina|Ruin/i],
  [DUNGEON_KEYS.furnace, /Fornalha|Furnace|Crucible/i],
  [DUNGEON_KEYS.trialForest, /Floresta do Desafio|Trial Forest/i],
  [DUNGEON_KEYS.calnat, /Calnat|Cathal|Explos/i],
  [DUNGEON_KEYS.extinction, EXTINCTION_NAME_PATTERN],
];

export const CALNAT_CONSTANTS = {
  ignoredMonsterIds: new Set<number>([2104, 2105]),
} as const;

export const TRIAL_FOREST_CONSTANTS = {
  bossMonsterId: 3,
  portalFallbackX: 4.3,
} as const;

/** A one-way surface: its height and horizontal span in world units. */
export type Platform = readonly [y: number, fromX: number, toX: number];

// Footholds of /maps/extinction_towerofextinction0*/map.json in the game,
// where the surface height is (row + 2) * 0.05.
const EXTINCTION_MAP_01: readonly Platform[] = [
  [0.3, 0, 4.5],
  [0.7, 0.7, 2.9], [0.7, 3.5, 4.5],
  [1.1, 0, 0.75], [1.1, 1.25, 2.5], [1.1, 3.25, 4.5],
  [1.5, 0, 1.5], [1.5, 2.25, 4],
];
const EXTINCTION_MAP_02: readonly Platform[] = [
  [0.3, 0, 4.5],
  [0.7, 0, 1], [0.7, 2.25, 4.5],
  [1.1, 0, 1.25], [1.1, 2, 3.25], [1.1, 3.75, 4.5],
  [1.5, 0.5, 2.25], [1.5, 3, 4.5],
];
const EXTINCTION_MAP_03: readonly Platform[] = [
  [0.3, 0, 4.5],
  [0.65, 0.75, 1.75], [0.7, 0, 0.75], [0.7, 2.75, 3.75], [0.75, 3.75, 4.5],
  [1.05, 1, 2.75], [1.1, 2.75, 3.75],
  [1.4, 0, 0.5], [1.45, 0.5, 1.5], [1.55, 3.25, 4.5],
];

export const EXTINCTION_CONSTANTS = {
  // The cursed stone stands on every floor and does not hold it back.
  ignoredMonsterIds: new Set<number>([865]),
  // Petrifies and then kills with any skill that lands: the fight must be short.
  gadosenMonsterIds: new Set<number>([869, 876]),
  petrifiedAnim: "common_stonecurse",
  // Down pressed off the portal drops through the platform instead.
  portalToleranceX: 0.06,
  portalToleranceY: 0.12,
  portalTapMs: 120,
  portalCooldownMs: 350,
  platformsByStage: [
    EXTINCTION_MAP_01,
    EXTINCTION_MAP_02,
    EXTINCTION_MAP_01,
    EXTINCTION_MAP_02,
    EXTINCTION_MAP_03,
  ],
} as const;

export const ALTAR_CONSTANTS = {
  portalX: 2.75,
  portalY: 1.795,
  portalToleranceX: 0.12,
  portalToleranceY: 0.22,
  bossStage: 4,
  bossMonsterId: 289,
} as const;

// Stage 0 randomly leads to stage 1, 2 or 3. Stages 2 and 3 have their own
// portal and platforms (see /maps/ruinaltar_hero_0*/map.json in the game).
export const ALTAR_BRANCH_ROUTES = {
  stage2: {
    portalX: 3.25,
    // From each height, the spot that sits under the next platform up.
    jumps: [
      { belowY: 0.8, takeoffX: 2.875 },
      { belowY: 1.15, takeoffX: 3.25 },
    ],
  },
  stage3: {
    portalX: 4.66,
    topY: 1.2,
    pitMinX: 1.9,
    pitMaxX: 4.1,
    pitTakeoffX: 3,
    // Jump while walking right when about to cross a gap.
    gapEdges: [
      { fromX: 1.67, toX: 1.75 },
      { fromX: 3.94, toX: 4.05 },
    ],
  },
  takeoffToleranceX: 0.08,
} as const;

export const FURNACE_CONSTANTS = {
  semiBossMonsterId: 299,
  semiBossClimbX: 2.35,
  semiBossStandX: 2.9,
  semiBossStandY: 1.35,
  bossMonsterId: 300,
  demonicCoreType: 9,
  bossMinRealDamage: 100,
  bossStallThresholdMs: 2_000,
  coreAttackBurstMs: 8_000,
  postCoreBossGraceMs: 4_000,
  coreClimbMidX: 3.85,
} as const;

export enum WorkflowName {
  Berkas = "berkas",
  Altar = "altar",
  Furnace = "furnace",
  TrialForest = "trial-forest",
  Calnat = "calnat",
  Extinction = "extinction",
  Awakening = "awakening",
  ClassQuest = "class-quest",
}

/** Route of the Mini Janela page on the UI server. */
export const MINI_PAGE_PATH = "/mini";

export const WORKFLOW_LABELS: Record<WorkflowName, string> = {
  [WorkflowName.Berkas]: "Covil de Berkas",
  [WorkflowName.Altar]: "Altar da Ruína",
  [WorkflowName.Furnace]: "Fornalha Infernal",
  [WorkflowName.TrialForest]: "Floresta do Desafio",
  [WorkflowName.Calnat]: "Grande Explosão de Calnat",
  [WorkflowName.Extinction]: "Torre da Extinção",
  [WorkflowName.Awakening]: "Missão do Despertar",
  [WorkflowName.ClassQuest]: "Missão de Classe",
};

export const WORKFLOW_SUPPORTS_MASTER: Record<WorkflowName, boolean> = {
  [WorkflowName.Berkas]: true,
  [WorkflowName.Altar]: true,
  [WorkflowName.Furnace]: true,
  [WorkflowName.TrialForest]: false,
  [WorkflowName.Calnat]: true,
  [WorkflowName.Extinction]: false,
  [WorkflowName.Awakening]: false,
  [WorkflowName.ClassQuest]: false,
};

export enum KeymapPreset {
  CustomPL = "custom-pl",
  Arrows = "arrows",
}

export enum StopConditionKind {
  MaxRuns = "max-runs",
  UntilDepleted = "until-depleted",
}

export enum RunOutcome {
  Victory = "victory",
  Defeat = "defeat",
  Failed = "failed",
  Aborted = "aborted",
  PreMatchInterrupted = "pre-match-interrupted",
}

export enum RecordingEventType {
  Navigation = "navigation",
  DomSnapshot = "dom-snapshot",
  KeyDown = "keydown",
  KeyUp = "keyup",
  PointerDown = "pointerdown",
  PointerUp = "pointerup",
  HttpRequest = "http-request",
  HttpResponse = "http-response",
  WebSocketOpen = "ws-open",
  WebSocketFrameSent = "ws-frame-sent",
  WebSocketFrameReceived = "ws-frame-received",
  WebSocketClose = "ws-close",
  Screenshot = "screenshot",
  ConsoleError = "console-error",
  PageError = "page-error",
}

export const SENSITIVE_FIELD_PATTERNS: readonly RegExp[] = [
  /authorization/i,
  /cookie/i,
  /token/i,
  /password/i,
  /secret/i,
  /session/i,
  /jwt/i,
  /apikey/i,
  /api-key/i,
];

export const MAINTENANCE_CONSTANTS = {
  textPattern:
    /server restarts in|server update|about to restart|temporarily unavailable|atualiza[cç][aã]o|manuten[cç][aã]o|maintenance|restarting|reiniciando|nova vers[aã]o|new version/i,
  // Narrower than textPattern: matches an outage, not a notice that one is coming.
  outagePattern:
    /temporarily unavailable|under maintenance|server is (in maintenance|restarting)|em manuten[cç][aã]o|servidor (est[aá] )?reiniciando/i,
  countdownPattern: /restarts?\s+in\s+(\d{1,2}):(\d{2})/i,
  pollIntervalMs: 10_000,
  postCountdownBufferMs: 15_000,
  reloadEveryMs: 25_000,
  maxWaitMs: 30 * 60 * 1_000,
} as const;

export const REDACTED_VALUE = "[REDACTED]";
