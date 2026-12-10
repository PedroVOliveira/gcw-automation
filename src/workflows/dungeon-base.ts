import type { Page } from "playwright";
import { CombatEngine } from "../core/combat-engine.js";
import {
  BERKAS_CONSTANTS,
  DifficultyPreset,
  GAME_LOBBY_URL,
  MAINTENANCE_CONSTANTS,
  ROOM_SLOT_CLOSE_POINTS_BY_CAPACITY,
  VIEWPORT,
  WORKFLOW_SUPPORTS_MASTER,
  type WorkflowName,
} from "../core/constants.js";
import type { WorkflowExecutionContext } from "../core/domain.js";
import type {
  MonsterSnapshot,
  PlayerSnapshot,
  RoomSnapshot,
} from "../core/state-sensor.js";

const ROOM_WAIT_TIMEOUT_MS = 90_000;
const SLOT_CLOSE_MAX_PASSES = 3;
const SLOT_CLOSE_CONFIRM_TIMEOUT_MS = 1_200;
const SLOT_CLOSE_POLL_INTERVAL_MS = 80;
const SLOT_CLOSE_RETRY_DELAY_MS = 150;
const MATCH_ENTRY_CONFIRM_TIMEOUT_MS = 3_000;

export function isPreMatchStopped(ctx: WorkflowExecutionContext): boolean {
  return ctx.isAborted() || Boolean(ctx.isPreMatchInterrupted?.());
}

export async function waitInterruptible(
  page: Page,
  totalMs: number,
  shouldStop: () => boolean,
  chunkMs = 80,
): Promise<boolean> {
  if (shouldStop()) {
    return true;
  }
  let remaining = Math.max(0, totalMs);
  while (remaining > 0) {
    if (shouldStop()) {
      return true;
    }
    const step = Math.min(chunkMs, remaining);
    await page.waitForTimeout(step);
    remaining -= step;
  }
  return shouldStop();
}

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
  const { page, sensor } = ctx;
  const shouldStop = (): boolean => isPreMatchStopped(ctx);
  if (shouldStop() || !(await sensor.isMaintenanceOrUpdateActive())) {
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
    const waitMs = countdownMs + MAINTENANCE_CONSTANTS.postCountdownBufferMs;
    if (await waitInterruptible(page, waitMs, shouldStop, 500)) {
      return true;
    }
  } else {
    console.log(
      `[${label}] Atualizacao/manutencao do servidor detectada! Pausando e aguardando finalizar...`,
    );
  }

  const deadline = Date.now() + MAINTENANCE_CONSTANTS.maxWaitMs;

  while (Date.now() < deadline && !shouldStop()) {
    sensor.clearServerUpdateFlag();
    console.log(`[${label}] Recarregando aba (F5) para verificar retorno do servidor...`);
    await page.reload({ waitUntil: "domcontentloaded" }).catch(async () => {
      await page
        .goto(GAME_LOBBY_URL, { waitUntil: "domcontentloaded" })
        .catch(() => {});
    });
    if (await waitInterruptible(page, 3_000, shouldStop, 250)) {
      return true;
    }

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
    if (await waitInterruptible(page, sleepMs, shouldStop, 250)) {
      return true;
    }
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
  const { page, sensor, character } = ctx;
  const shouldStop = (): boolean => isPreMatchStopped(ctx);
  const current = sensor.getSnapshot().room?.currentChar;
  if (current === character.id || shouldStop()) {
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
  if (await waitInterruptible(page, 600, shouldStop)) {
    return;
  }

  const charOption = page
    .locator("button, div", {
      hasText: new RegExp(`^${character.displayName}`, "i"),
    })
    .first();
  if (await charOption.isVisible().catch(() => false)) {
    if (shouldStop()) {
      return;
    }
    await charOption.click().catch(() => {});
    if (await waitInterruptible(page, 500, shouldStop)) {
      return;
    }
  }

  const switched = await sensor.waitFor(
    (snap) => snap.room?.currentChar === character.id,
    5_000,
    shouldStop,
    200,
  );
  if (switched || shouldStop()) {
    return;
  }

  console.log(
    `Aguardando troca manual para "${character.displayName}" na sala...`,
  );
  const ready = await sensor.waitFor(
    (snap) => snap.room?.currentChar === character.id,
    ROOM_WAIT_TIMEOUT_MS,
    shouldStop,
    250,
  );
  if (!ready) {
    if (shouldStop()) {
      return;
    }
    throw new Error(
      `Personagem "${character.displayName}" nao foi selecionado na sala dentro do tempo limite.`,
    );
  }
}

export async function prepareDungeonRoom(
  ctx: WorkflowExecutionContext,
  dungeonKey: string,
  label: string,
  rowTextPattern: RegExp,
): Promise<void> {
  const { page, sensor, character } = ctx;
  const shouldStop = (): boolean => isPreMatchStopped(ctx);

  if (shouldStop()) {
    return;
  }

  if (!sensor.getSnapshot().isInLobby) {
    sensor.resetMatchState();
    await page.goto(GAME_LOBBY_URL, { waitUntil: "domcontentloaded" });
    if (shouldStop()) {
      return;
    }
  }

  const alreadyInRoom = await sensor.waitFor(
    (snap) => snap.isInLobby && snap.room?.dungeon === dungeonKey,
    4_000,
    shouldStop,
  );
  if (shouldStop()) {
    return;
  }
  if (alreadyInRoom) {
    await ensureRoomCharacter(ctx, label);
    return;
  }

  const playBtn = page.locator("div.gw.btn", { hasText: "PLAY" }).first();
  if (await playBtn.isVisible().catch(() => false)) {
    if (shouldStop()) {
      return;
    }
    await playBtn.click().catch(() => {});
    if (await waitInterruptible(page, 1_200, shouldStop)) {
      return;
    }
  }

  const charBtn = page
    .locator("button.gchar", { hasText: character.displayName })
    .first();
  if (await charBtn.isVisible().catch(() => false)) {
    if (shouldStop()) {
      return;
    }
    await charBtn.click().catch(() => {});
    if (await waitInterruptible(page, 400, shouldStop)) {
      return;
    }
    const doneBtn = page.locator("div.gw.btn", { hasText: "Done" }).first();
    if (await doneBtn.isVisible().catch(() => false)) {
      if (shouldStop()) {
        return;
      }
      await doneBtn.click().catch(() => {});
      if (await waitInterruptible(page, 1_200, shouldStop)) {
        return;
      }
    }
  }

  const dungeonRow = page
    .locator("div.gspecial-row", { hasText: rowTextPattern })
    .first();
  if (await dungeonRow.isVisible().catch(() => false)) {
    if (shouldStop()) {
      return;
    }
    await dungeonRow.click().catch(() => {});
    if (await waitInterruptible(page, 800, shouldStop)) {
      return;
    }
    const createBtn = page
      .locator("div.gw.btn", { hasText: "Create room" })
      .first();
    if (await createBtn.isVisible().catch(() => false)) {
      if (shouldStop()) {
        return;
      }
      await createBtn.click().catch(() => {});
      if (await waitInterruptible(page, 1_200, shouldStop)) {
        return;
      }
    }
  }

  if (shouldStop()) {
    return;
  }

  if (sensor.getSnapshot().room?.dungeon !== dungeonKey) {
    console.log(
      `[${label}] Aguardando entrada na sala de ${label}... (entre ou crie a sala que o loop comeca automaticamente)`,
    );
  }

  const readyInRoom = await sensor.waitFor(
    (snap) => snap.isInLobby && snap.room?.dungeon === dungeonKey,
    ROOM_WAIT_TIMEOUT_MS,
    shouldStop,
    250,
  );
  if (!readyInRoom) {
    if (shouldStop()) {
      return;
    }
    throw new Error(
      `Nao foi possivel detectar uma sala de ${label} dentro do tempo limite.`,
    );
  }

  if (shouldStop()) {
    return;
  }
  await ensureRoomCharacter(ctx, label);
}

type FixedDifficultyKey = keyof typeof BERKAS_CONSTANTS.difficultyButtons;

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

async function dismissNoticeModalIfPresent(
  ctx: WorkflowExecutionContext,
  forceKeyDismiss = false,
): Promise<boolean> {
  const { page } = ctx;
  const shouldStop = (): boolean => isPreMatchStopped(ctx);
  if (shouldStop()) {
    return false;
  }

  const confirmBtn = page
    .locator("button, div.gw, [role='button']", {
      hasText: /Confirm|Confirmar|OK/i,
    })
    .last();

  if (await confirmBtn.isVisible().catch(() => false)) {
    if (shouldStop()) {
      return false;
    }
    await confirmBtn.click().catch(() => {});
    await waitInterruptible(page, 280, shouldStop);
    return true;
  }

  const hasNoticeText = await page
    .evaluate(() =>
      /unlock the next difficulty|desbloquear|notice|aviso/i.test(
        document.body?.innerText ?? "",
      ),
    )
    .catch(() => false);

  if ((hasNoticeText || forceKeyDismiss) && !shouldStop()) {
    await page.keyboard.press("Enter").catch(() => {});
    if (await waitInterruptible(page, 180, shouldStop)) {
      return hasNoticeText;
    }
    await page.keyboard.press("Escape").catch(() => {});
    await waitInterruptible(page, 220, shouldStop);
    return hasNoticeText;
  }

  return false;
}

async function selectProgressiveDifficulty(
  ctx: WorkflowExecutionContext,
  label: string,
  candidates: readonly FixedDifficultyKey[],
): Promise<void> {
  const { page, sensor } = ctx;
  const shouldStop = (): boolean => isPreMatchStopped(ctx);
  const maxDesiredDif =
    BERKAS_CONSTANTS.difficultyButtons[candidates[0] ?? "heroic"].dif;
  if ((sensor.getSnapshot().room?.dif ?? 0) === maxDesiredDif) {
    return;
  }

  for (const key of candidates) {
    if (shouldStop()) {
      return;
    }
    const target = BERKAS_CONSTANTS.difficultyButtons[key];
    const currentDif = sensor.getSnapshot().room?.dif ?? 0;
    if (currentDif === target.dif) {
      return;
    }

    await dismissNoticeModalIfPresent(ctx);
    if (shouldStop()) {
      return;
    }
    await clickLogicalPoint(page, target.x, target.y).catch(() => {});
    if (await waitInterruptible(page, 400, shouldStop)) {
      return;
    }

    if ((sensor.getSnapshot().room?.dif ?? -1) === target.dif) {
      console.log(
        `[${label}] Progressao automatica: selecionada maior dificuldade liberada ("${key}").`,
      );
      return;
    }

    await dismissNoticeModalIfPresent(ctx, true);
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
    () => isPreMatchStopped(ctx),
    pollIntervalMs,
  );
}

export async function closeExtraRoomSlots(
  ctx: WorkflowExecutionContext,
  label: string,
  options: CloseRoomSlotsOptions = {},
): Promise<boolean> {
  const { page, sensor } = ctx;
  const shouldStop = (): boolean => isPreMatchStopped(ctx);
  const maxPasses = options.maxPasses ?? SLOT_CLOSE_MAX_PASSES;
  const confirmTimeoutMs =
    options.confirmTimeoutMs ?? SLOT_CLOSE_CONFIRM_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? SLOT_CLOSE_POLL_INTERVAL_MS;
  const retryDelayMs = options.retryDelayMs ?? SLOT_CLOSE_RETRY_DELAY_MS;

  const initialRoom = sensor.getSnapshot().room;
  if (!initialRoom || shouldStop() || !hasExtraOpenSlots(initialRoom)) {
    return true;
  }

  console.log(
    `[${label}] Fechando slots extras da sala (${initialRoom.totalSlots} slots)...`,
  );

  for (let pass = 1; pass <= maxPasses; pass += 1) {
    const passRoom = sensor.getSnapshot().room;
    if (!passRoom || shouldStop() || !hasExtraOpenSlots(passRoom)) {
      return true;
    }

    const targetSlots = getOpenEmptyRoomSlots(passRoom);
    for (const slotIndex of targetSlots) {
      const currentRoom = sensor.getSnapshot().room;
      if (!currentRoom || shouldStop() || !hasExtraOpenSlots(currentRoom)) {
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

      if (shouldTryCoordinateFallback && !shouldStop()) {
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
    if (!afterPassRoom || shouldStop() || !hasExtraOpenSlots(afterPassRoom)) {
      return true;
    }

    if (pass < maxPasses && retryDelayMs > 0) {
      if (await waitInterruptible(page, retryDelayMs, shouldStop)) {
        return true;
      }
    }
  }

  const finalRoom = sensor.getSnapshot().room;
  if (finalRoom && hasExtraOpenSlots(finalRoom) && !shouldStop()) {
    console.warn(
      `[${label}] Aviso: ainda restam slots abertos na sala (max=${finalRoom.max}, fechados=[${finalRoom.closed.join(",")}]). Iniciando partida mesmo assim.`,
    );
    return false;
  }

  return true;
}

export async function configureRoomBeforeStart(
  ctx: WorkflowExecutionContext,
  label: string,
  workflowName?: WorkflowName,
): Promise<void> {
  const { page, sensor } = ctx;
  const shouldStop = (): boolean => isPreMatchStopped(ctx);
  const difficulty = workflowName
    ? normalizeDifficultyForWorkflow(ctx.difficulty, workflowName)
    : ctx.difficulty;
  const room = sensor.getSnapshot().room;
  if (!room || shouldStop()) {
    return;
  }

  await closeExtraRoomSlots(ctx, label);
  if (shouldStop()) {
    return;
  }

  if (difficulty === DifficultyPreset.AutoMaster) {
    await selectProgressiveDifficulty(ctx, label, PROGRESSION_DESC_TO_MASTER);
    return;
  }

  if (difficulty === DifficultyPreset.AutoHeroic) {
    await selectProgressiveDifficulty(ctx, label, PROGRESSION_DESC_TO_HEROIC);
    return;
  }

  const targetDiff = BERKAS_CONSTANTS.difficultyButtons[difficulty];
  const currentDif = sensor.getSnapshot().room?.dif;
  if (currentDif !== targetDiff.dif && !shouldStop()) {
    console.log(`[${label}] Selecionando dificuldade "${difficulty}"...`);
    await clickLogicalPoint(page, targetDiff.x, targetDiff.y).catch(() => {});
    if (await waitInterruptible(page, 450, shouldStop)) {
      return;
    }

    if ((sensor.getSnapshot().room?.dif ?? -1) !== targetDiff.dif && !shouldStop()) {
      await dismissNoticeModalIfPresent(ctx, true);
      if (shouldStop()) {
        return;
      }
      console.log(
        `[${label}] Dificuldade "${difficulty}" nao liberada para este boneco! Ativando progressao automatica...`,
      );
      const fallbackOrder =
        difficulty === DifficultyPreset.Master
          ? PROGRESSION_DESC_TO_MASTER
          : PROGRESSION_DESC_TO_HEROIC;
      await selectProgressiveDifficulty(ctx, label, fallbackOrder);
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
): Promise<boolean> {
  const { page, sensor, isAborted } = ctx;
  const shouldStop = (): boolean => isPreMatchStopped(ctx);

  if (shouldStop()) {
    return false;
  }

  await waitIfServerUpdating(ctx, label);
  if (shouldStop()) {
    return false;
  }

  await dismissNoticeModalIfPresent(ctx);
  if (await waitInterruptible(page, 600, shouldStop)) {
    return false;
  }

  if (shouldStop()) {
    return false;
  }
  await clickStartCoverButton(ctx);

  // Once a start command is sent the match may already be loading, so a pause
  // is only honored if the game does not enter it within the confirm window.
  const confirmMatchEntry = (): Promise<boolean> =>
    sensor.waitFor(
      (snap) => snap.isInMatch,
      MATCH_ENTRY_CONFIRM_TIMEOUT_MS,
      isAborted,
    );

  if (!(await confirmMatchEntry())) {
    if (shouldStop()) {
      return false;
    }
    await page.keyboard.press(BERKAS_CONSTANTS.startMatchKey);
    await confirmMatchEntry();
  }

  const loaded = await sensor.waitFor(
    (snap) => snap.isInMatch && snap.stage !== null && snap.player !== null,
    BERKAS_CONSTANTS.matchStartTimeoutMs,
    () => isAborted() || (!sensor.getSnapshot().isInMatch && shouldStop()),
  );

  if (!loaded) {
    if (isAborted() || (!sensor.getSnapshot().isInMatch && shouldStop())) {
      return false;
    }
    throw new Error(`A partida de ${label} nao iniciou a tempo.`);
  }

  await clickLogicalPoint(page, 640, 360).catch(() => {});
  return true;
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
