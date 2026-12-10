import type { Locator, Page } from "playwright";
import { CombatEngine } from "../core/combat-engine.js";
import {
  BERKAS_CONSTANTS,
  DifficultyPreset,
  GAME_LOBBY_URL,
  GCSCREEN_LOGICAL_SIZE,
  MAINTENANCE_CONSTANTS,
  ROOM_SLOT_CLOSE_POINTS_BY_CAPACITY,
  VIEWPORT,
  WORKFLOW_SUPPORTS_MASTER,
  type LogicalPoint,
  type WorkflowName,
} from "../core/constants.js";
import type { WorkflowExecutionContext } from "../core/domain.js";
import type {
  GameStateSnapshot,
  MonsterSnapshot,
  PlayerSnapshot,
  RoomSnapshot,
} from "../core/state-sensor.js";

const ROOM_WAIT_TIMEOUT_MS = 90_000;
const SLOT_CLOSE_MAX_PASSES = 3;
const SLOT_CLOSE_CONFIRM_TIMEOUT_MS = 1_200;
const SLOT_CLOSE_POLL_INTERVAL_MS = 80;
const SLOT_CLOSE_RETRY_DELAY_MS = 150;
const DIFFICULTY_CHANGE_TIMEOUT_MS = 1_200;
const DIFFICULTY_CHANGE_POLL_INTERVAL_MS = 60;
const DIFFICULTY_MAX_ATTEMPTS = 3;
const UNLOCK_NOTICE_PATTERN =
  /unlock the next difficulty|desbloque\w*[^\n]{0,60}dificuldade/i;
const ROOM_EXIT_TIMEOUT_MS = 5_000;
const MATCH_FOCUS_POINT = { x: 640, y: 360 } as const;

export async function clickLogicalPoint(
  page: Page,
  x: number,
  y: number,
  logicalViewport: { readonly width: number; readonly height: number } = VIEWPORT,
): Promise<void> {
  const metrics = await page
    .evaluate(() => {
      const scale = window.visualViewport?.scale ?? 1;
      const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
      return {
        width: window.innerWidth / safeScale,
        height: window.innerHeight / safeScale,
      };
    })
    .catch(() => null);

  const scaleX =
    metrics && metrics.width > 0 ? metrics.width / logicalViewport.width : 1;
  const scaleY =
    metrics && metrics.height > 0 ? metrics.height / logicalViewport.height : 1;

  await page.mouse.click(x * scaleX, y * scaleY);
}

export async function waitIfServerUpdating(
  ctx: WorkflowExecutionContext,
  label: string,
): Promise<boolean> {
  const { page, sensor, isAborted } = ctx;
  if (!(await sensor.isMaintenanceOrUpdateActive())) {
    return false;
  }

  const countdownMs = await sensor.getServerRestartCountdownMs();
  if (countdownMs !== null && countdownMs > 0) {
    const totalWaitSec = Math.ceil(
      (countdownMs + MAINTENANCE_CONSTANTS.postCountdownBufferMs) / 1_000,
    );
    console.log(
      `[${label}] Atualizacao detectada (timer do servidor: ${Math.ceil(countdownMs / 1_000)}s). Aguardando ${totalWaitSec}s e dando F5...`,
    );
    const waitUntil =
      Date.now() + countdownMs + MAINTENANCE_CONSTANTS.postCountdownBufferMs;
    while (Date.now() < waitUntil && !isAborted()) {
      await page.waitForTimeout(2_000);
    }
  } else {
    console.log(
      `[${label}] Atualizacao/manutencao do servidor detectada! Pausando e aguardando finalizar...`,
    );
  }

  const deadline = Date.now() + MAINTENANCE_CONSTANTS.maxWaitMs;

  while (Date.now() < deadline && !isAborted()) {
    sensor.clearServerUpdateFlag();
    console.log(`[${label}] Recarregando aba (F5) para verificar retorno do servidor...`);
    await page.reload({ waitUntil: "domcontentloaded" }).catch(async () => {
      await page
        .goto(GAME_LOBBY_URL, { waitUntil: "domcontentloaded" })
        .catch(() => {});
    });
    await page.waitForTimeout(3_000);

    const stillUpdating = await sensor.isMaintenanceOrUpdateActive();
    if (!stillUpdating) {
      sensor.clearServerUpdateFlag();
      console.log(`[${label}] Servidor normalizado apos F5! Retomando automacao...`);
      return true;
    }

    const nextCountdownMs = await sensor.getServerRestartCountdownMs();
    const sleepMs =
      nextCountdownMs !== null && nextCountdownMs > 0
        ? Math.min(
            nextCountdownMs + MAINTENANCE_CONSTANTS.postCountdownBufferMs,
            MAINTENANCE_CONSTANTS.reloadEveryMs,
          )
        : MAINTENANCE_CONSTANTS.reloadEveryMs;
    await page.waitForTimeout(sleepMs);
  }

  return true;
}

export function pickNearestMonster(
  player: PlayerSnapshot,
  monsters: readonly MonsterSnapshot[],
): MonsterSnapshot | null {
  let best: MonsterSnapshot | null = null;
  let bestDist = Number.POSITIVE_INFINITY;

  for (const monster of monsters) {
    const dist =
      Math.abs(monster.x - player.x) + Math.abs(monster.y - player.y) * 1.5;
    if (dist < bestDist) {
      bestDist = dist;
      best = monster;
    }
  }

  return best;
}

export async function ensureRoomCharacter(
  ctx: WorkflowExecutionContext,
  label: string,
): Promise<void> {
  const { page, sensor, character, isAborted } = ctx;
  const current = sensor.getSnapshot().room?.currentChar;
  if (current === character.id || isAborted()) {
    return;
  }

  console.log(
    `[${label}] Trocando personagem na sala de "${current || "?"}" para "${character.displayName}"...`,
  );

  await clickLogicalPoint(
    page,
    BERKAS_CONSTANTS.roomCharSwitchPoint.x,
    BERKAS_CONSTANTS.roomCharSwitchPoint.y,
  ).catch(() => {});
  await page.waitForTimeout(600);

  const charOption = page
    .locator("button, div", {
      hasText: new RegExp(`^${character.displayName}`, "i"),
    })
    .first();
  if (await charOption.isVisible().catch(() => false)) {
    await charOption.click().catch(() => {});
    await page.waitForTimeout(500);
  }

  const switched = await sensor.waitFor(
    (snap) => snap.room?.currentChar === character.id,
    5_000,
    isAborted,
    200,
  );
  if (switched) {
    return;
  }

  console.log(
    `Aguardando troca manual para "${character.displayName}" na sala...`,
  );
  const ready = await sensor.waitFor(
    (snap) => snap.room?.currentChar === character.id,
    ROOM_WAIT_TIMEOUT_MS,
    isAborted,
    250,
  );
  if (!ready) {
    if (isAborted()) {
      return;
    }
    throw new Error(
      `Personagem "${character.displayName}" nao foi selecionado na sala dentro do tempo limite.`,
    );
  }
}

async function leaveCurrentRoom(
  ctx: WorkflowExecutionContext,
  dungeonKey: string,
  label: string,
): Promise<void> {
  const { page, sensor, isAborted } = ctx;
  console.log(`[${label}] Sala atual e de outra dungeon. Voltando ao lobby...`);

  const exitBtn = page.locator('div[data-name="btn_exit"]').first();
  if (await exitBtn.isVisible().catch(() => false)) {
    await exitBtn.click().catch(() => {});
    await sensor.waitFor(
      (snap) => !snap.room || snap.room.dungeon === dungeonKey,
      ROOM_EXIT_TIMEOUT_MS,
      isAborted,
    );
  } else {
    await page.goto(GAME_LOBBY_URL, { waitUntil: "domcontentloaded" });
  }
  sensor.clearRoomState();
}

export async function prepareDungeonRoom(
  ctx: WorkflowExecutionContext,
  dungeonKey: string,
  label: string,
  rowTextPattern: RegExp,
): Promise<void> {
  const { page, sensor, character, isAborted } = ctx;

  if (!sensor.getSnapshot().isInLobby) {
    sensor.resetMatchState();
    await page.goto(GAME_LOBBY_URL, { waitUntil: "domcontentloaded" });
  }

  await sensor.syncExistingState();
  const currentDungeon = sensor.getSnapshot().room?.dungeon;
  if (currentDungeon && currentDungeon !== dungeonKey && !isAborted()) {
    await leaveCurrentRoom(ctx, dungeonKey, label);
  }

  const alreadyInRoom = await sensor.waitFor(
    (snap) => snap.isInLobby && snap.room?.dungeon === dungeonKey,
    4_000,
    isAborted,
  );
  if (alreadyInRoom) {
    await ensureRoomCharacter(ctx, label);
    return;
  }

  const playBtn = page.locator("div.gw.btn", { hasText: "PLAY" }).first();
  if (await playBtn.isVisible().catch(() => false)) {
    await playBtn.click().catch(() => {});
    await page.waitForTimeout(1_200);
  }

  const charBtn = page
    .locator("button.gchar", { hasText: character.displayName })
    .first();
  if (await charBtn.isVisible().catch(() => false)) {
    await charBtn.click().catch(() => {});
    await page.waitForTimeout(400);
    const doneBtn = page.locator("div.gw.btn", { hasText: "Done" }).first();
    if (await doneBtn.isVisible().catch(() => false)) {
      await doneBtn.click().catch(() => {});
      await page.waitForTimeout(1_200);
    }
  }

  const dungeonRow = page
    .locator("div.gspecial-row", { hasText: rowTextPattern })
    .first();
  if (await dungeonRow.isVisible().catch(() => false)) {
    await dungeonRow.click().catch(() => {});
    await page.waitForTimeout(800);
    const createBtn = page
      .locator("div.gw.btn", { hasText: "Create room" })
      .first();
    if (await createBtn.isVisible().catch(() => false)) {
      await createBtn.click().catch(() => {});
      await page.waitForTimeout(1_200);
    }
  }

  if (sensor.getSnapshot().room?.dungeon !== dungeonKey) {
    console.log(
      `[${label}] Aguardando entrada na sala de ${label}... (entre ou crie a sala que o loop comeca automaticamente)`,
    );
  }

  const readyInRoom = await sensor.waitFor(
    (snap) => snap.isInLobby && snap.room?.dungeon === dungeonKey,
    ROOM_WAIT_TIMEOUT_MS,
    isAborted,
    250,
  );
  if (!readyInRoom) {
    if (isAborted()) {
      return;
    }
    throw new Error(
      `Nao foi possivel detectar uma sala de ${label} dentro do tempo limite.`,
    );
  }

  await ensureRoomCharacter(ctx, label);
}

type FixedDifficultyKey = keyof typeof BERKAS_CONSTANTS.difficultyButtons;

type DomDifficultyClickResult = "clicked" | "disabled" | "not-found";
type DifficultySelectionResult = "selected" | "disabled" | "aborted";

const DIFFICULTY_DOM_SPEC: Record<
  FixedDifficultyKey,
  { readonly outerName: string; readonly innerName: string }
> = {
  normal: { outerName: "0", innerName: "CLASSIC" },
  hard: { outerName: "1", innerName: "CLASSIC" },
  "very-hard": { outerName: "2", innerName: "CLASSIC" },
  heroic: { outerName: "3", innerName: "CHAMPION" },
  master: { outerName: "3", innerName: "MASTER" },
};

const PROGRESSION_DESC_TO_MASTER: readonly FixedDifficultyKey[] = [
  "master",
  "heroic",
  "very-hard",
  "hard",
  "normal",
];

const PROGRESSION_DESC_TO_HEROIC: readonly FixedDifficultyKey[] = [
  "heroic",
  "very-hard",
  "hard",
  "normal",
];

async function clickGameScreenPoint(
  page: Page,
  gcscreenX: number,
  gcscreenY: number,
  fallbackViewportPoint: LogicalPoint,
): Promise<void> {
  const rect = await page
    .evaluate(() => {
      const surface =
        document.querySelector(".gcscreen") ?? document.querySelector("canvas");
      if (!surface) {
        return null;
      }
      const box = surface.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) {
        return null;
      }
      return {
        left: box.left,
        top: box.top,
        width: box.width,
        height: box.height,
      };
    })
    .catch(() => null);

  if (!rect) {
    await clickLogicalPoint(
      page,
      fallbackViewportPoint.x,
      fallbackViewportPoint.y,
    );
    return;
  }

  const u = gcscreenX / GCSCREEN_LOGICAL_SIZE.width;
  const v = gcscreenY / GCSCREEN_LOGICAL_SIZE.height;
  await page.mouse.click(rect.left + u * rect.width, rect.top + v * rect.height);
}

async function isDifficultyControlLocked(target: Locator): Promise<boolean> {
  const ariaDisabled = await target
    .getAttribute("aria-disabled")
    .catch(() => null);
  if (ariaDisabled === "true") {
    return true;
  }

  const className = await target.getAttribute("class").catch(() => null);
  if (className && /\blocked\b/.test(className)) {
    return true;
  }

  const ancestorOrSelfLocked = await target
    .evaluate((el) => {
      const group = el.closest('div[data-name="group_difficulty_button_3"]');
      let cur: Element | null = el;
      while (cur && cur !== group) {
        if (
          cur.getAttribute("aria-disabled") === "true" ||
          cur.classList.contains("locked")
        ) {
          return true;
        }
        cur = cur.parentElement;
      }
      return false;
    })
    .catch(() => false);
  if (ancestorOrSelfLocked) {
    return true;
  }

  const closeGroup = target.locator('div[data-name="close_group"]').first();
  if (await closeGroup.isVisible().catch(() => false)) {
    return true;
  }

  return false;
}

async function tryClickDifficultyDom(
  page: Page,
  key: FixedDifficultyKey,
): Promise<DomDifficultyClickResult> {
  const spec = DIFFICULTY_DOM_SPEC[key];
  const selectors = [
    `div[data-name="room_scene_s6"] div[data-name="dungeon_panel"] div[data-name="group_difficulty_button_3"] > div[data-name="${spec.outerName}"] > div[data-name="${spec.innerName}"]`,
    `div[data-name="room_scene_s6"] div[data-name="group_difficulty_button_3"] > div[data-name="${spec.outerName}"] > div[data-name="${spec.innerName}"]`,
    `div[data-name="dungeon_panel"] div[data-name="group_difficulty_button_3"] > div[data-name="${spec.outerName}"] > div[data-name="${spec.innerName}"]`,
  ];

  for (const selector of selectors) {
    const candidates = page.locator(selector);
    const count = await candidates.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const target = candidates.nth(i);
      if (!(await target.isVisible().catch(() => false))) {
        continue;
      }
      if (await isDifficultyControlLocked(target)) {
        return "disabled";
      }
      try {
        await target.click({ timeout: 1_500 });
        return "clicked";
      } catch {
        return "not-found";
      }
    }
  }

  return "not-found";
}

async function waitForDifficultyChange(
  ctx: WorkflowExecutionContext,
  targetDif: number,
  timeoutMs = DIFFICULTY_CHANGE_TIMEOUT_MS,
  pollIntervalMs = DIFFICULTY_CHANGE_POLL_INTERVAL_MS,
): Promise<boolean> {
  return ctx.sensor.waitFor(
    (snap) => (snap.room?.dif ?? -1) === targetDif,
    timeoutMs,
    ctx.isAborted,
    pollIntervalMs,
  );
}

async function selectSingleDifficulty(
  ctx: WorkflowExecutionContext,
  key: FixedDifficultyKey,
  options: ConfigureRoomOptions = {},
): Promise<DifficultySelectionResult> {
  const { page } = ctx;
  const target = BERKAS_CONSTANTS.difficultyButtons[key];
  const timeoutMs =
    options.difficultyConfirmTimeoutMs ?? DIFFICULTY_CHANGE_TIMEOUT_MS;
  const pollIntervalMs =
    options.difficultyPollIntervalMs ?? DIFFICULTY_CHANGE_POLL_INTERVAL_MS;

  // Only the game may declare a difficulty locked (disabled control or unlock
  // notice). A missed or slow click is retried and never downgrades.
  for (let attempt = 1; attempt <= DIFFICULTY_MAX_ATTEMPTS; attempt += 1) {
    if (ctx.isAborted()) {
      return "aborted";
    }
    await dismissNoticeModalIfPresent(ctx);

    const domResult = await tryClickDifficultyDom(page, key);
    if (domResult === "disabled") {
      return "disabled";
    }
    if (domResult === "not-found") {
      await clickGameScreenPoint(
        page,
        target.gcscreenX,
        target.gcscreenY,
        target,
      ).catch(() => {});
    }

    if (await waitForDifficultyChange(ctx, target.dif, timeoutMs, pollIntervalMs)) {
      return "selected";
    }
    if (await dismissUnlockNoticeIfPresent(ctx)) {
      return "disabled";
    }
  }

  if (ctx.isAborted()) {
    return "aborted";
  }
  throw new Error(
    `Selecao da dificuldade "${key}" nao confirmada apos ${DIFFICULTY_MAX_ATTEMPTS} tentativas.`,
  );
}

function buildFallbackOrderFrom(
  difficulty: FixedDifficultyKey,
): readonly FixedDifficultyKey[] {
  const startIndex = PROGRESSION_DESC_TO_MASTER.indexOf(difficulty);
  if (startIndex < 0) {
    return PROGRESSION_DESC_TO_HEROIC;
  }
  return PROGRESSION_DESC_TO_MASTER.slice(startIndex + 1);
}

async function dismissNoticeModalIfPresent(
  ctx: WorkflowExecutionContext,
): Promise<boolean> {
  const { page } = ctx;
  const confirmButtons = page.locator("button, div.gw, [role='button']", {
    hasText: /Confirm|Confirmar|OK/i,
  });
  const confirmCount = await confirmButtons.count().catch(() => 0);
  for (let i = confirmCount - 1; i >= 0; i -= 1) {
    const confirmBtn = confirmButtons.nth(i);
    if (await confirmBtn.isVisible().catch(() => false)) {
      await confirmBtn.click().catch(() => {});
      await page.waitForTimeout(280);
      return true;
    }
  }

  const hasNoticeText = await page
    .evaluate(() =>
      /unlock the next difficulty|desbloquear|notice|aviso/i.test(
        document.body?.innerText ?? "",
      ),
    )
    .catch(() => false);

  if (hasNoticeText) {
    await page.keyboard.press("Enter").catch(() => {});
    await page.waitForTimeout(180);
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(220);
    return hasNoticeText;
  }

  return false;
}

// A generic "OK" button or "notice" text is not proof of a locked difficulty;
// only the game's unlock notice may trigger a downgrade.
async function dismissUnlockNoticeIfPresent(
  ctx: WorkflowExecutionContext,
): Promise<boolean> {
  const hasUnlockNotice = await ctx.page
    .evaluate(
      (source) =>
        new RegExp(source, "i").test(document.body?.innerText ?? ""),
      UNLOCK_NOTICE_PATTERN.source,
    )
    .catch(() => false);
  if (!hasUnlockNotice) {
    return false;
  }
  await dismissNoticeModalIfPresent(ctx);
  return true;
}

async function selectProgressiveDifficulty(
  ctx: WorkflowExecutionContext,
  label: string,
  candidates: readonly FixedDifficultyKey[],
  options: ConfigureRoomOptions = {},
): Promise<void> {
  const { sensor, isAborted } = ctx;
  if (candidates.length === 0) {
    return;
  }
  const firstCandidate = candidates[0] ?? "heroic";
  const maxDesiredDif = BERKAS_CONSTANTS.difficultyButtons[firstCandidate].dif;
  if ((sensor.getSnapshot().room?.dif ?? 0) === maxDesiredDif) {
    return;
  }

  for (const key of candidates) {
    if (isAborted()) {
      return;
    }
    const target = BERKAS_CONSTANTS.difficultyButtons[key];
    const currentDif = sensor.getSnapshot().room?.dif ?? 0;
    if (currentDif === target.dif) {
      return;
    }

    const result = await selectSingleDifficulty(ctx, key, options);
    if (result === "selected") {
      console.log(
        `[${label}] Progressao automatica: selecionada maior dificuldade liberada ("${key}").`,
      );
      return;
    }
  }
}

function normalizeDifficultyForWorkflow(
  difficulty: DifficultyPreset,
  workflow: WorkflowName,
): DifficultyPreset {
  if (WORKFLOW_SUPPORTS_MASTER[workflow]) {
    return difficulty;
  }
  if (difficulty === DifficultyPreset.Master) {
    return DifficultyPreset.Heroic;
  }
  if (difficulty === DifficultyPreset.AutoMaster) {
    return DifficultyPreset.AutoHeroic;
  }
  return difficulty;
}

export interface CloseRoomSlotsOptions {
  readonly maxPasses?: number;
  readonly confirmTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly retryDelayMs?: number;
}

export function getOpenEmptyRoomSlots(room: RoomSnapshot): number[] {
  const closedSet = new Set(room.closed);
  const occupiedSet = new Set(room.occupiedSlots);
  if (occupiedSet.size === 0) {
    occupiedSet.add(0);
  }

  const openSlots: number[] = [];
  for (let slotIndex = 0; slotIndex < room.totalSlots; slotIndex += 1) {
    if (!closedSet.has(slotIndex) && !occupiedSet.has(slotIndex)) {
      openSlots.push(slotIndex);
    }
  }
  return openSlots;
}

function hasExtraOpenSlots(room: RoomSnapshot): boolean {
  const minOpenSlots = Math.max(1, room.occupiedSlots.length);
  return room.max > minOpenSlots && getOpenEmptyRoomSlots(room).length > 0;
}

async function tryClickRoomSlotCloseDom(
  page: Page,
  totalSlots: number,
  slotIndex: number,
): Promise<boolean> {
  const selectors = [
    `div[data-name="user_slot_panel_${totalSlots}"] div[data-name="user_slot${slotIndex}"] div[data-name="open_mark"]`,
    `div[data-name^="user_slot_panel_"] div[data-name="user_slot${slotIndex}"] div[data-name="open_mark"]`,
  ];

  for (const selector of selectors) {
    const candidates = page.locator(selector);
    const count = await candidates.count().catch(() => 0);
    for (let i = 0; i < count; i += 1) {
      const target = candidates.nth(i);
      if (await target.isVisible().catch(() => false)) {
        try {
          await target.click({ timeout: 1_500 });
          return true;
        } catch {
          return false;
        }
      }
    }
  }

  return false;
}

async function waitForSlotClosure(
  ctx: WorkflowExecutionContext,
  slotIndex: number,
  beforeMax: number,
  confirmTimeoutMs: number,
  pollIntervalMs: number,
): Promise<boolean> {
  return ctx.sensor.waitFor(
    (snap) => {
      const latest = snap.room;
      if (!latest) {
        return true;
      }
      return (
        latest.closed.includes(slotIndex) ||
        latest.occupiedSlots.includes(slotIndex) ||
        latest.max < beforeMax
      );
    },
    confirmTimeoutMs,
    ctx.isAborted,
    pollIntervalMs,
  );
}

export async function closeExtraRoomSlots(
  ctx: WorkflowExecutionContext,
  label: string,
  options: CloseRoomSlotsOptions = {},
): Promise<boolean> {
  const { page, sensor, isAborted } = ctx;
  const maxPasses = options.maxPasses ?? SLOT_CLOSE_MAX_PASSES;
  const confirmTimeoutMs =
    options.confirmTimeoutMs ?? SLOT_CLOSE_CONFIRM_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? SLOT_CLOSE_POLL_INTERVAL_MS;
  const retryDelayMs = options.retryDelayMs ?? SLOT_CLOSE_RETRY_DELAY_MS;

  const initialRoom = sensor.getSnapshot().room;
  if (!initialRoom || isAborted() || !hasExtraOpenSlots(initialRoom)) {
    return true;
  }

  console.log(
    `[${label}] Fechando slots extras da sala (${initialRoom.totalSlots} slots)...`,
  );

  for (let pass = 1; pass <= maxPasses; pass += 1) {
    const passRoom = sensor.getSnapshot().room;
    if (!passRoom || isAborted() || !hasExtraOpenSlots(passRoom)) {
      return true;
    }

    const targetSlots = getOpenEmptyRoomSlots(passRoom);
    for (const slotIndex of targetSlots) {
      const currentRoom = sensor.getSnapshot().room;
      if (!currentRoom || isAborted() || !hasExtraOpenSlots(currentRoom)) {
        return true;
      }
      if (
        currentRoom.closed.includes(slotIndex) ||
        currentRoom.occupiedSlots.includes(slotIndex)
      ) {
        continue;
      }

      const beforeMax = currentRoom.max;
      const clickedDom = await tryClickRoomSlotCloseDom(
        page,
        currentRoom.totalSlots,
        slotIndex,
      );

      let confirmed = false;
      if (clickedDom) {
        confirmed = await waitForSlotClosure(
          ctx,
          slotIndex,
          beforeMax,
          confirmTimeoutMs,
          pollIntervalMs,
        );
      }

      const shouldTryCoordinateFallback =
        !confirmed && (!clickedDom || pass === maxPasses);

      if (shouldTryCoordinateFallback && !isAborted()) {
        const latestRoom = sensor.getSnapshot().room;
        if (
          latestRoom &&
          !latestRoom.closed.includes(slotIndex) &&
          !latestRoom.occupiedSlots.includes(slotIndex)
        ) {
          const fallbackPoint =
            ROOM_SLOT_CLOSE_POINTS_BY_CAPACITY[latestRoom.totalSlots]?.[
              slotIndex
            ];
          if (fallbackPoint) {
            await clickLogicalPoint(
              page,
              fallbackPoint.x,
              fallbackPoint.y,
            ).catch(() => {});
            await waitForSlotClosure(
              ctx,
              slotIndex,
              latestRoom.max,
              confirmTimeoutMs,
              pollIntervalMs,
            );
          }
        }
      }
    }

    const afterPassRoom = sensor.getSnapshot().room;
    if (!afterPassRoom || isAborted() || !hasExtraOpenSlots(afterPassRoom)) {
      return true;
    }

    if (pass < maxPasses && retryDelayMs > 0) {
      await page.waitForTimeout(retryDelayMs);
    }
  }

  const finalRoom = sensor.getSnapshot().room;
  if (finalRoom && hasExtraOpenSlots(finalRoom) && !isAborted()) {
    console.warn(
      `[${label}] Aviso: ainda restam slots abertos na sala (max=${finalRoom.max}, fechados=[${finalRoom.closed.join(",")}]). Iniciando partida mesmo assim.`,
    );
    return false;
  }

  return true;
}

export interface ConfigureRoomOptions {
  readonly difficultyConfirmTimeoutMs?: number;
  readonly difficultyPollIntervalMs?: number;
}

export async function configureRoomBeforeStart(
  ctx: WorkflowExecutionContext,
  label: string,
  workflowName?: WorkflowName,
  options: ConfigureRoomOptions = {},
): Promise<void> {
  const { sensor, isAborted } = ctx;
  const difficulty = workflowName
    ? normalizeDifficultyForWorkflow(ctx.difficulty, workflowName)
    : ctx.difficulty;
  const room = sensor.getSnapshot().room;
  if (!room || isAborted()) {
    return;
  }

  await closeExtraRoomSlots(ctx, label);

  if (difficulty === DifficultyPreset.AutoMaster) {
    await selectProgressiveDifficulty(
      ctx,
      label,
      PROGRESSION_DESC_TO_MASTER,
      options,
    );
    return;
  }

  if (difficulty === DifficultyPreset.AutoHeroic) {
    await selectProgressiveDifficulty(
      ctx,
      label,
      PROGRESSION_DESC_TO_HEROIC,
      options,
    );
    return;
  }

  const targetDiff = BERKAS_CONSTANTS.difficultyButtons[difficulty];
  const currentDif = sensor.getSnapshot().room?.dif;
  if (currentDif !== targetDiff.dif && !isAborted()) {
    console.log(`[${label}] Selecionando dificuldade "${difficulty}"...`);
    const result = await selectSingleDifficulty(ctx, difficulty, options);

    if (result === "disabled") {
      console.log(
        `[${label}] Dificuldade "${difficulty}" nao liberada para este Character! Ativando progressao automatica...`,
      );
      await selectProgressiveDifficulty(
        ctx,
        label,
        buildFallbackOrderFrom(difficulty),
        options,
      );
    }
  }
}

async function clickStartCoverButton(
  ctx: WorkflowExecutionContext,
): Promise<boolean> {
  const buttons = ctx.page.locator("button.gcover-button");
  const count = await buttons.count();
  let bestIndex = -1;
  let bestX = Number.POSITIVE_INFINITY;

  for (let i = 0; i < count; i += 1) {
    const box = await buttons.nth(i).boundingBox().catch(() => null);
    if (!box) {
      continue;
    }
    if (box.x > 650 && box.y > 460 && box.x < bestX) {
      bestX = box.x;
      bestIndex = i;
    }
  }

  if (bestIndex < 0) {
    return false;
  }

  await buttons.nth(bestIndex).click().catch(() => {});
  return true;
}

export async function startMatchFromRoom(
  ctx: WorkflowExecutionContext,
  label: string,
): Promise<void> {
  const { page, sensor, isAborted } = ctx;

  await waitIfServerUpdating(ctx, label);
  await dismissNoticeModalIfPresent(ctx);
  await page.waitForTimeout(600);
  await clickStartCoverButton(ctx);

  const enteredViaClick = await sensor.waitFor(
    (snap) => snap.isInMatch,
    3_000,
    isAborted,
  );

  if (!enteredViaClick && !isAborted()) {
    await page.keyboard.press(BERKAS_CONSTANTS.startMatchKey);
  }

  const loaded = await sensor.waitFor(
    (snap) => snap.isInMatch && snap.stage !== null && snap.player !== null,
    BERKAS_CONSTANTS.matchStartTimeoutMs,
    isAborted,
  );

  if (!loaded) {
    if (isAborted()) {
      return;
    }
    throw new Error(`A partida de ${label} nao iniciou a tempo.`);
  }

  await focusMatchCanvas(page);
}

async function focusMatchCanvas(page: Page): Promise<void> {
  await clickLogicalPoint(page, MATCH_FOCUS_POINT.x, MATCH_FOCUS_POINT.y).catch(
    () => {},
  );
}

export function isMatchInProgress(snapshot: GameStateSnapshot): boolean {
  return snapshot.isInMatch && !snapshot.won && !snapshot.finishedApiSeen;
}

/** Returns true when it took over a match that was already running. */
export async function prepareAndStartMatchIfNeeded(
  ctx: WorkflowExecutionContext,
  label: string,
  workflowName: WorkflowName,
): Promise<boolean> {
  const { page, sensor } = ctx;
  if (isMatchInProgress(sensor.getSnapshot())) {
    console.log(`[${label}] Partida em andamento: assumindo o combate...`);
    await focusMatchCanvas(page);
    return true;
  }

  sensor.resetMatchState();
  await configureRoomBeforeStart(ctx, label, workflowName);
  console.log(`[${label}] Iniciando partida na sala...`);
  await startMatchFromRoom(ctx, label);
  return false;
}

export async function collectChestAndReturnToRoom(
  ctx: WorkflowExecutionContext,
  combat: CombatEngine,
  dungeonKey: string,
): Promise<void> {
  const { page, sensor, isAborted } = ctx;
  await combat.releaseAllKeys();

  await page.waitForTimeout(3_000);

  const returnDeadline = Date.now() + BERKAS_CONSTANTS.postWinLobbyTimeoutMs;
  while (Date.now() < returnDeadline) {
    if (isAborted()) {
      return;
    }

    const snap = sensor.getSnapshot();
    if (snap.isInLobby) {
      break;
    }

    if (!snap.chestPickedApiSeen) {
      const chestButton = page
        .locator("button, div", { hasText: /Chest 2|Baú 2/i })
        .last();
      if (await chestButton.isVisible().catch(() => false)) {
        await chestButton.click().catch(() => {});
      } else {
        await combat.tapKey(BERKAS_CONSTANTS.confirmKey, 80);
        await page.waitForTimeout(450);
        await combat.tapKey(BERKAS_CONSTANTS.defaultChestKey, 80);
      }
      await page.waitForTimeout(550);
      continue;
    }

    await combat.tapKey(BERKAS_CONSTANTS.confirmKey, 80);
    await page.waitForTimeout(650);
  }

  const backInRoom = await sensor.waitFor(
    (snap) =>
      snap.isInLobby &&
      snap.room?.dungeon === dungeonKey &&
      snap.room?.state === "waiting",
    15_000,
    isAborted,
    250,
  );

  if (!backInRoom && !isAborted()) {
    await page.waitForTimeout(2_000);
  }
}
