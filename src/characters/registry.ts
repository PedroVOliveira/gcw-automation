import { KeymapPreset } from "../core/constants.js";
import type { Character, Keybindings } from "../core/domain.js";
import { COMBAT_RANGES, createStandardCombatProfile } from "./profiles.js";

interface CharacterSpec {
  readonly id: string;
  readonly displayName: string;
  readonly className: string;
  readonly attackRangeX: number;
}

const STARTER_CHARACTERS: Record<string, CharacterSpec> = {
  elesis: {
    id: "elesis",
    displayName: "Elesis",
    className: "Knight",
    attackRangeX: COMBAT_RANGES.melee,
  },
  lire: {
    id: "lire",
    displayName: "Lire",
    className: "Archer",
    attackRangeX: COMBAT_RANGES.ranged,
  },
  arme: {
    id: "arme",
    displayName: "Arme",
    className: "Mage",
    attackRangeX: COMBAT_RANGES.ranged,
  },
  lass: {
    id: "lass",
    displayName: "Lass",
    className: "Thief",
    attackRangeX: COMBAT_RANGES.melee,
  },
  ryan: {
    id: "ryan",
    displayName: "Ryan",
    className: "Druid",
    attackRangeX: COMBAT_RANGES.melee,
  },
  ronan: {
    id: "ronan",
    displayName: "Ronan",
    className: "Spell Knight",
    attackRangeX: COMBAT_RANGES.melee,
  },
};

export function resolveCharacter(
  characterId: string,
  keymapOrBindings: KeymapPreset | Keybindings,
): Character {
  const normalized = characterId.trim().toLowerCase();
  const spec = STARTER_CHARACTERS[normalized];
  if (!spec) {
    const available = Object.keys(STARTER_CHARACTERS).join(", ");
    throw new Error(
      `Character "${characterId}" nao cadastrado. Disponiveis: ${available}`,
    );
  }

  return {
    id: spec.id,
    displayName: spec.displayName,
    className: spec.className,
    combatProfile: createStandardCombatProfile(
      keymapOrBindings,
      spec.attackRangeX,
    ),
  };
}

export function listRegisteredCharacters(): readonly string[] {
  return Object.keys(STARTER_CHARACTERS);
}
