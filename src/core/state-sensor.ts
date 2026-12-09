import type { Page, Response, WebSocket } from "playwright";
import {
  GAME_API_PATHS,
  GAME_LOBBY_URL_FRAGMENT,
  GAME_MATCH_URL_FRAGMENT,
  MAINTENANCE_CONSTANTS,
} from "./constants.js";

export interface RoomSnapshot {
  readonly id: number;
  readonly dungeon: string;
  readonly state: string;
  readonly max: number;
  readonly dif: number;
  readonly currentChar: string;
  readonly closed: readonly number[];
  readonly occupiedSlots: readonly number[];
  readonly totalSlots: number;
}

export interface PlayerSnapshot {
  readonly x: number;
  readonly y: number;
  readonly facingRight: boolean;
  readonly hp: number;
  readonly maxHp: number;
  readonly anim: string;
  readonly stage: number;
  readonly updatedAt: number;
}

export interface MonsterSnapshot {
  readonly slot: number;
  readonly monsterId: number;
  readonly x: number;
  readonly y: number;
  readonly facingRight: boolean;
  readonly anim: string;
  readonly hp: number;
  readonly maxHp: number;
}

export interface PortalSnapshot {
  readonly x: number;
  readonly y: number;
  readonly gate: boolean;
  readonly stage: number;
}

export interface DestructibleObjectSnapshot {
  readonly slot: number;
  readonly type: number;
  readonly x: number;
  readonly y: number;
  readonly stage: number;
}

export interface GameStateSnapshot {
  readonly url: string;
  readonly isInLobby: boolean;
  readonly isInMatch: boolean;
  readonly room: RoomSnapshot | null;
  readonly stage: number | null;
  readonly player: PlayerSnapshot | null;
  readonly mp: number;
  readonly skillCastSeq: number;
  readonly portal: PortalSnapshot | null;
  readonly monsters: readonly MonsterSnapshot[];
  readonly monstersStage: number | null;
  readonly destructibleObjects: readonly DestructibleObjectSnapshot[];
  readonly won: boolean;
  readonly finishedApiSeen: boolean;
  readonly chestPickedApiSeen: boolean;
}

interface RawWsMessage {
  readonly t?: unknown;
  readonly k?: unknown;
  readonly [key: string]: unknown;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function parseWsMessages(payload: string | Buffer): RawWsMessage[] {
  if (Buffer.isBuffer(payload)) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(payload);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (item): item is RawWsMessage =>
          item !== null && typeof item === "object",
      );
    }
    if (parsed !== null && typeof parsed === "object") {
      return [parsed as RawWsMessage];
    }
    return [];
  } catch {
    return [];
  }
}

export class StateSensor {
  private readonly page: Page;
  private room: RoomSnapshot | null = null;
  private stage: number | null = null;
  private player: PlayerSnapshot | null = null;
  private mp = 0;
  private skillCastSeq = 0;
  private lastPdmgCastKey = "";
  private portal: PortalSnapshot | null = null;
  private monsters: MonsterSnapshot[] = [];
  private monstersStage: number | null = null;
  private destructibleObjects: DestructibleObjectSnapshot[] = [];
  private won = false;
  private finishedApiSeen = false;
  private chestPickedApiSeen = false;
  private serverUpdateDetectedAt: number | null = null;
  private attached = false;

  constructor(page: Page) {
    this.page = page;
  }

  public attach(): void {
    if (this.attached) {
      return;
    }
    this.attached = true;

    this.page.on("websocket", (ws: WebSocket) => {
      ws.on("framesent", (frame) => {
        this.handleWsMessages(parseWsMessages(frame.payload));
      });
      ws.on("framereceived", (frame) => {
        this.handleWsMessages(parseWsMessages(frame.payload));
      });
    });

    this.page.on("response", (response: Response) => {
      this.handleHttpResponse(response);
    });
  }

  public resetMatchState(): void {
    this.stage = null;
    this.player = null;
    this.mp = 0;
    this.skillCastSeq = 0;
    this.lastPdmgCastKey = "";
    this.portal = null;
    this.monsters = [];
    this.monstersStage = null;
    this.destructibleObjects = [];
    this.won = false;
    this.finishedApiSeen = false;
    this.chestPickedApiSeen = false;
  }

  public getSnapshot(): GameStateSnapshot {
    const url = this.page.url();
    return {
      url,
      isInLobby: url.includes(GAME_LOBBY_URL_FRAGMENT),
      isInMatch: url.includes(GAME_MATCH_URL_FRAGMENT),
      room: this.room,
      stage: this.stage,
      player: this.player,
      mp: this.mp,
      skillCastSeq: this.skillCastSeq,
      portal: this.portal,
      monsters: this.monsters,
      monstersStage: this.monstersStage,
      destructibleObjects: this.destructibleObjects,
      won: this.won,
      finishedApiSeen: this.finishedApiSeen,
      chestPickedApiSeen: this.chestPickedApiSeen,
    };
  }

  public getMonsterById(monsterId: number): MonsterSnapshot | null {
    return (
      this.monsters.find((monster) => monster.monsterId === monsterId) ?? null
    );
  }

  public getLivingMonstersForCurrentStage(): readonly MonsterSnapshot[] {
    if (this.stage === null || this.monstersStage !== this.stage) {
      return [];
    }
    return this.monsters.filter(
      (monster) => monster.hp > 0 && !monster.anim.includes("die"),
    );
  }

  public getPortalForCurrentStage(): PortalSnapshot | null {
    if (!this.portal || this.stage === null) {
      return null;
    }
    return this.portal.stage === this.stage ? this.portal : null;
  }

  public getDestructibleObjectsForCurrentStage(): readonly DestructibleObjectSnapshot[] {
    if (this.stage === null) {
      return [];
    }
    return this.destructibleObjects.filter((obj) => obj.stage === this.stage);
  }

  public clearServerUpdateFlag(): void {
    this.serverUpdateDetectedAt = null;
  }

  public async getServerRestartCountdownMs(): Promise<number | null> {
    if (this.page.isClosed()) {
      return null;
    }
    try {
      const text = await this.page.evaluate(() => document.body?.innerText ?? "");
      const match = MAINTENANCE_CONSTANTS.countdownPattern.exec(text);
      if (!match || !match[1] || !match[2]) {
        return null;
      }
      const minutes = Number.parseInt(match[1], 10);
      const seconds = Number.parseInt(match[2], 10);
      return (minutes * 60 + seconds) * 1_000;
    } catch {
      return null;
    }
  }

  public async isMaintenanceOrUpdateActive(): Promise<boolean> {
    if (
      this.serverUpdateDetectedAt !== null &&
      Date.now() - this.serverUpdateDetectedAt < 30_000
    ) {
      return true;
    }

    if (this.page.isClosed()) {
      return false;
    }

    try {
      const visibleText = await this.page.evaluate(
        () => (document.body?.innerText ?? "").slice(0, 4000),
      );

      if (MAINTENANCE_CONSTANTS.textPattern.test(visibleText)) {
        this.serverUpdateDetectedAt = Date.now();
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  public async waitFor(
    predicate: (snapshot: GameStateSnapshot) => boolean,
    timeoutMs: number,
    isAborted: () => boolean,
    pollIntervalMs = 100,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (isAborted()) {
        return false;
      }
      if (predicate(this.getSnapshot())) {
        return true;
      }
      await this.page.waitForTimeout(pollIntervalMs);
    }
    return false;
  }

  private handleHttpResponse(response: Response): void {
    if (response.status() === 502 || response.status() === 503) {
      this.serverUpdateDetectedAt = Date.now();
      return;
    }
    if (response.status() < 200 || response.status() >= 300) {
      return;
    }
    const url = response.url();
    if (url.includes(GAME_API_PATHS.finish)) {
      this.finishedApiSeen = true;
      return;
    }
    if (url.includes(GAME_API_PATHS.chestPick)) {
      this.chestPickedApiSeen = true;
    }
  }

  private handleWsMessages(messages: readonly RawWsMessage[]): void {
    for (const msg of messages) {
      if (
        msg.t === "maintenance" ||
        msg.t === "update" ||
        msg.t === "shutdown"
      ) {
        this.serverUpdateDetectedAt = Date.now();
        continue;
      }
      if (msg.t === "notice" || msg.t === "system" || msg.t === "banner") {
        const text = asString(msg.text) || asString(msg.msg);
        if (MAINTENANCE_CONSTANTS.textPattern.test(text)) {
          this.serverUpdateDetectedAt = Date.now();
        }
        continue;
      }
      if (msg.t === "room") {
        this.handleRoomMessage(msg);
        continue;
      }
      if (msg.t !== "g") {
        continue;
      }
      this.handleGameFrame(msg);
    }
  }

  private handleRoomMessage(msg: RawWsMessage): void {
    const rawRoom = msg.room;
    if (rawRoom === null || typeof rawRoom !== "object") {
      this.room = null;
      return;
    }
    const record = rawRoom as Record<string, unknown>;
    const rawMembers = Array.isArray(record.members) ? record.members : [];
    const firstMember =
      rawMembers[0] !== null && typeof rawMembers[0] === "object"
        ? (rawMembers[0] as Record<string, unknown>)
        : null;

    const closed = Array.isArray(record.closed)
      ? Array.from(
          new Set(
            record.closed.filter(
              (value): value is number =>
                typeof value === "number" &&
                Number.isInteger(value) &&
                value >= 0,
            ),
          ),
        ).sort((a, b) => a - b)
      : [];

    const occupiedSlots = Array.from(
      new Set(
        rawMembers
          .filter(
            (member): member is Record<string, unknown> =>
              member !== null && typeof member === "object",
          )
          .map((member) => member.slot)
          .filter(
            (slot): slot is number =>
              typeof slot === "number" && Number.isInteger(slot) && slot >= 0,
          ),
      ),
    ).sort((a, b) => a - b);

    const max = asNumber(record.max, 4);
    const highestObservedSlot = Math.max(-1, ...closed, ...occupiedSlots);
    const totalSlots = Math.max(max + closed.length, highestObservedSlot + 1);

    this.room = {
      id: asNumber(record.id),
      dungeon: asString(record.dungeon),
      state: asString(record.state),
      max,
      dif: asNumber(record.dif, 0),
      currentChar: firstMember ? asString(firstMember.char).toLowerCase() : "",
      closed,
      occupiedSlots,
      totalSlots,
    };
  }

  private handleGameFrame(msg: RawWsMessage): void {
    const kind = asString(msg.k);
    switch (kind) {
      case "stage":
        this.stage = asNumber(msg.n, 0);
        return;
      case "st":
        this.handlePlayerState(msg);
        return;
      case "mons":
        this.handleMonsters(msg);
        return;
      case "portal":
        this.portal = {
          x: asNumber(msg.x),
          y: asNumber(msg.y),
          gate: Boolean(msg.gate),
          stage: asNumber(msg.s),
        };
        return;
      case "obj":
        this.handleObjectEvent(msg);
        return;
      case "dungeonMpState":
        this.mp = Math.max(0, Math.min(4, asNumber(msg.mp)));
        return;
      case "dungeonMpHit":
      case "dungeonMpPotion":
        this.mp = Math.max(0, Math.min(4, this.mp + asNumber(msg.gain)));
        return;
      case "pdmg":
        this.handlePlayerDamageCast(msg);
        return;
      case "win":
        this.won = true;
        return;
      default:
        return;
    }
  }

  private handlePlayerDamageCast(msg: RawWsMessage): void {
    const meta = msg.o;
    if (meta === null || typeof meta !== "object") {
      return;
    }
    const record = meta as Record<string, unknown>;
    const specialTier = asNumber(record.special, 0);
    if (specialTier <= 0) {
      return;
    }

    const castKey = `${asNumber(record.cast, 0)}:${asNumber(record.castT, 0)}:${specialTier}`;
    if (castKey === this.lastPdmgCastKey) {
      return;
    }

    this.lastPdmgCastKey = castKey;
    this.skillCastSeq += 1;
    this.mp = Math.max(0, this.mp - specialTier);
  }

  private handlePlayerState(msg: RawWsMessage): void {
    const prevAnim = this.player?.anim ?? "";
    const nextAnim = asString(msg.c);
    const isRealSkillAnim =
      /special/i.test(nextAnim) ||
      (/^skill_/i.test(nextAnim) && !/combo_shot|dash_shot/i.test(nextAnim));

    if (isRealSkillAnim && nextAnim !== prevAnim) {
      this.skillCastSeq += 1;
    }

    const stage = asNumber(msg.s, this.stage ?? 0);
    this.stage = stage;
    this.player = {
      x: asNumber(msg.x),
      y: asNumber(msg.y),
      facingRight: asNumber(msg.r, 1) === 1,
      hp: asNumber(msg.hp),
      maxHp: asNumber(msg.max, 1),
      anim: nextAnim,
      stage,
      updatedAt: Date.now(),
    };
  }

  private handleMonsters(msg: RawWsMessage): void {
    const rawList = msg.l;
    if (!Array.isArray(rawList)) {
      return;
    }
    this.monstersStage = asNumber(msg.s, this.stage ?? 0);
    const parsed: MonsterSnapshot[] = [];
    for (const entry of rawList) {
      if (!Array.isArray(entry) || entry.length < 9) {
        continue;
      }
      parsed.push({
        slot: asNumber(entry[0]),
        monsterId: asNumber(entry[1]),
        x: asNumber(entry[2]),
        y: asNumber(entry[3]),
        facingRight: asNumber(entry[4], 1) === 1,
        anim: asString(entry[5]),
        hp: asNumber(entry[7]),
        maxHp: asNumber(entry[8], 1),
      });
    }
    this.monsters = parsed;
  }

  private handleObjectEvent(msg: RawWsMessage): void {
    const action = msg.a;
    if (action === null || typeof action !== "object") {
      return;
    }
    const record = action as Record<string, unknown>;
    const fn = asString(record.fn);
    const stage = asNumber(msg.s, this.stage ?? 0);

    if (fn === "ADD_DAMAGE" && asNumber(record.DamageID, 0) === 3223) {
      this.portal = {
        x: asNumber(record.x),
        y: asNumber(record.y),
        gate: false,
        stage,
      };
      return;
    }

    if (fn !== "OBJECTGENERATER") {
      return;
    }
    if (asNumber(record.CrashAble, 0) !== 1) {
      return;
    }

    const slot = asNumber(record.Slot, 0);
    const generate = asNumber(record.Generate, 1);

    this.destructibleObjects = this.destructibleObjects.filter(
      (obj) => !(obj.stage === stage && obj.slot === slot),
    );

    if (generate === 1) {
      this.destructibleObjects.push({
        slot,
        type: asNumber(record.Type, 0),
        x: asNumber(record.x),
        y: asNumber(record.y),
        stage,
      });
    }
  }
}
