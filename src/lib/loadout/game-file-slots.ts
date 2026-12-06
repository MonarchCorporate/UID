// Builds editor slots and the factory loadout straight from the game files
// (StarCitizenWiki/scunpacked-data `ships.json`, one entry per vehicle with
// its full port tree). Every slot carries its real port path, size range,
// whether it can be changed in game, and the item installed at the factory.
// Pure functions only, so they can be tested without a database.

export type ScPort = {
  HardpointName?: string;
  ClassName?: string;
  UUID?: string;
  Name?: string;
  Type?: string;
  Editable?: boolean;
  EditableChildren?: boolean;
  CompatibleTypes?: Array<{ Type?: string; SubTypes?: string[] }>;
  MinSize?: number;
  MaxSize?: number;
  PortTags?: string | string[];
  RequiredTags?: string | string[];
  Loadout?: ScPort[] | number;
};

export type ScShip = {
  UUID?: string;
  ClassName: string;
  Name: string;
  Manufacturer?: { Code?: string; Name?: string } | null;
  IsSpaceship?: boolean;
  IsVehicle?: boolean;
  PortTags?: string | string[];
  Loadout?: ScPort[];
  /* Schiffsweite Ressourcen-Daten (ships.json), siehe domain/stats/resources */
  /* eslint-disable @typescript-eslint/no-explicit-any */
  Power?: any;
  PowerPools?: any;
  Emission?: any;
  Cooling?: any;
  Systems?: any;
  /* eslint-enable @typescript-eslint/no-explicit-any */
};

/**
 * Tags an item carries (`ship-items.json` → `tags`), by class name. Used to
 * work out which tags are available below an installed item.
 */
export type ItemTagLookup = (className: string) => string[];

/** "$TMBL_Nova flightReady" / ["A","B"] → normalized lowercase set. */
export function normTags(v: string | string[] | null | undefined): string[] {
  const arr = Array.isArray(v) ? v : (v ?? "").split(/\s+/);
  return arr.map((t) => t.trim().replace(/^\$/, "").toLowerCase()).filter(Boolean);
}

/**
 * Game rule (checked against every factory loadout in the game files): an
 * item with RequiredTags only fits a port when all of them are available
 * there, i.e. on the vehicle, on a port along the path or on a parent item.
 * This is what keeps e.g. the Nova's "Slayer" cannon off other ships.
 */
export function fitsTags(required: string[] | null | undefined, available: string[] | null | undefined): boolean {
  if (!required?.length) return true;
  if (!available) return true; // keine Daten → nicht einschränken
  const set = new Set(available);
  return required.every((t) => set.has(t));
}

/** Same shape as `HardpointEntry` in ship-catalog.functions.ts, plus game-file fields. */
export type GameSlot = {
  group: string;
  category: string;
  name: string;
  size: number | null;
  details: string | null;
  kind: "weapon" | "rack" | "ammo" | "system" | "propulsion" | null;
  expectedType: string | null;
  expectedSubType: string | null;
  sizeExact: boolean;
  /** Stable port path from the game files, used as slot key. */
  port: string;
  minSize: number | null;
  /** false = cannot be changed in game. */
  editable: boolean;
  stockRef: string | null;
  stockClass: string | null;
  stockName: string | null;
  /** Tags available at this port (lowercase); see `fitsTags`. */
  fitTags: string[];
  source: "game_files";
};

export type GameStockEntry = {
  category: string;
  port_name: string;
  class_name: string;
  size: number | null;
  item_ref: string | null;
  item_name: string | null;
  manufacturer: string | null;
  editable: boolean;
};

const SYSTEM: Record<string, { category: string; type: string; kind: GameSlot["kind"] }> = {
  PowerPlant: { category: "Power Plants", type: "PowerPlant", kind: "system" },
  Cooler: { category: "Coolers", type: "Cooler", kind: "system" },
  Shield: { category: "Shield Generators", type: "Shield", kind: "system" },
  Radar: { category: "Radar", type: "Radar", kind: "system" },
  QuantumDrive: { category: "Quantum Drives", type: "QuantumDrive", kind: "propulsion" },
};

const PLACEHOLDER = /placeholder/i;

function compat(p: ScPort): Set<string> {
  return new Set((p.CompatibleTypes ?? []).map((c) => c.Type ?? "").filter(Boolean));
}

function children(p: ScPort): ScPort[] {
  return Array.isArray(p.Loadout) ? p.Loadout : [];
}

function itemName(p: ScPort): string | null {
  const n = p.Name ?? null;
  return n && !PLACEHOLDER.test(n) ? n : null;
}

function ref(p: ScPort | null | undefined): string | null {
  return p?.UUID ? `wiki:${p.UUID}` : null;
}

/** "hardpoint_gun_left_wing" → "Gun Left Wing" */
export function humanizePort(name: string): string {
  const s = name
    .replace(/^\$/, "")
    .replace(/^hardpoint_/i, "")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s.replace(/\b\w/g, (c) => c.toUpperCase()) || name;
}

/** First installed weapon below a gimbal/mount (or the port itself). */
function leafWeapon(p: ScPort): ScPort | null {
  if ((p.Type ?? "").startsWith("WeaponGun")) return p;
  for (const c of children(p)) {
    const hit = leafWeapon(c);
    if (hit) return hit;
  }
  return null;
}

/** Port that actually holds the weapon (gimbal child), for size and editability. */
function weaponPort(p: ScPort): ScPort {
  if ((p.Type ?? "").startsWith("WeaponGun")) return p;
  for (const c of children(p)) if (compat(c).has("WeaponGun")) return weaponPort(c);
  return p;
}

function ammoSubType(rackName: string): string {
  const n = rackName.toLowerCase();
  if (/torpedo|tmsb|_tor/.test(n)) return "Torpedo";
  if (/rocket|_rkt|rckt/.test(n)) return "Rocket";
  return "Missile";
}

export function buildGameSlots(
  ship: ScShip,
  itemTags: ItemTagLookup = () => [],
): { slots: GameSlot[]; stock: GameStockEntry[] } {
  const slots: GameSlot[] = [];
  const shipTags = [...normTags(ship.PortTags), ship.ClassName.toLowerCase()];
  /** Tags available at port `p` (own port tags), given what its parents offer. */
  const at = (p: ScPort, parent: string[]) => [...parent, ...normTags(p.PortTags), ...normTags(p.RequiredTags)];
  /** Tags offered to the children of `p` (port + installed item). */
  const below = (p: ScPort, parent: string[]) => [...at(p, parent), ...(p.ClassName ? normTags(itemTags(p.ClassName)) : [])];
  const uniq = (a: string[]) => [...new Set(a)];
  const stock: GameStockEntry[] = [];
  let turretNo = 0;
  let rackNo = 0;

  const push = (s: Omit<GameSlot, "source" | "details" | "group"> & { group?: string }, installed: ScPort | null) => {
    s.fitTags = uniq(s.fitTags);
    slots.push({ group: s.group ?? "component", details: null, source: "game_files", ...s });
    if (installed?.ClassName) {
      stock.push({
        category: s.category,
        port_name: s.port,
        class_name: installed.ClassName,
        size: s.size,
        item_ref: ref(installed),
        item_name: itemName(installed),
        manufacturer: null,
        editable: s.editable,
      });
    }
  };

  const weaponSlot = (p: ScPort, path: string, label: string, parentLocked: boolean, parentTags: string[]) => {
    const wp = weaponPort(p);
    // Tags entlang des Pfads bis zum Port, der die Waffe hält (Gimbal-Kind).
    let tags = parentTags;
    for (let cur: ScPort | null = p; cur; ) {
      if (cur === wp) {
        tags = at(cur, tags);
        break;
      }
      tags = below(cur, tags);
      cur = children(cur).find((c) => compat(c).has("WeaponGun")) ?? null;
    }
    const leaf = leafWeapon(p);
    const size = wp.MaxSize ?? p.MaxSize ?? null;
    const min = wp.MinSize ?? null;
    const editable = !parentLocked && (wp.Editable === true || p.Editable === true);
    push(
      {
        group: "weapon",
        category: "Weapons",
        name: `${label}${size ? ` (S${size})` : ""}`,
        size,
        minSize: min,
        kind: "weapon",
        expectedType: "WeaponGun",
        expectedSubType: null,
        sizeExact: true,
        port: path,
        editable,
        stockRef: ref(leaf),
        stockClass: leaf?.ClassName ?? null,
        stockName: leaf ? itemName(leaf) : null,
        fitTags: tags,
      },
      leaf,
    );
  };

  const rackSlot = (p: ScPort, path: string, labelPrefix: string, parentLocked: boolean, parentTags: string[]) => {
    const rackTags = at(p, parentTags);
    const ammoTags = below(p, parentTags);
    const no = ++rackNo;
    const prefix = labelPrefix ? `${labelPrefix} Rack ${no}` : `Rack ${no}`;
    const size = p.MaxSize ?? null;
    const editable = !parentLocked && p.Editable !== false;
    push(
      {
        group: "weapon",
        category: "Missile & Bomb Racks",
        name: `${prefix} · Launcher${size ? ` (S${size})` : ""}`,
        size,
        minSize: p.MinSize ?? null,
        kind: "rack",
        expectedType: "MissileLauncher",
        expectedSubType: null,
        sizeExact: true,
        port: path,
        editable,
        stockRef: p.ClassName ? ref(p) : null,
        stockClass: p.ClassName ?? null,
        stockName: itemName(p),
        fitTags: rackTags,
      },
      p.ClassName ? p : null,
    );
    const sub = ammoSubType(p.ClassName ?? "");
    children(p)
      .filter((c) => compat(c).has("Missile"))
      .forEach((c, i) => {
        const ms = c.MaxSize ?? null;
        push(
          {
            group: "weapon",
            category: "Missile & Bomb Racks",
            name: `${prefix} · Mount ${i + 1}${ms ? ` (S${ms})` : ""}`,
            size: ms,
            minSize: c.MinSize ?? null,
            kind: "ammo",
            expectedType: "Missile",
            expectedSubType: sub,
            sizeExact: true,
            port: `${path}/${c.HardpointName ?? i}`,
            editable: editable || c.Editable === true,
            stockRef: ref(c),
            stockClass: c.ClassName ?? null,
            stockName: itemName(c),
            fitTags: at(c, ammoTags),
          },
          c.ClassName ? c : null,
        );
      });
  };

  const turret = (p: ScPort, path: string, parentTags: string[]) => {
    const inner = below(p, parentTags);
    const kids = children(p).filter((c) => {
      const t = compat(c);
      return t.has("WeaponGun") || t.has("Turret") || t.has("MissileLauncher") || t.has("BombLauncher");
    });
    if (!kids.length) return;
    const no = ++turretNo;
    const label = `Turret ${no}`;
    const locked = p.Editable === false && p.EditableChildren === false;
    slots.push({
      group: "weapon",
      category: "Turret Mounts",
      name: `${label} (${itemName(p) ?? humanizePort(p.HardpointName ?? "")})`,
      size: p.MaxSize ?? null,
      details: null,
      kind: null,
      expectedType: null,
      expectedSubType: null,
      sizeExact: true,
      port: path,
      minSize: p.MinSize ?? null,
      editable: p.Editable === true,
      stockRef: null,
      stockClass: p.ClassName ?? null,
      stockName: itemName(p),
      fitTags: uniq(at(p, parentTags)),
      source: "game_files",
    });
    let mount = 0;
    for (const c of kids) {
      const cp = `${path}/${c.HardpointName ?? mount}`;
      const t = compat(c);
      if (t.has("MissileLauncher") || t.has("BombLauncher")) {
        rackSlot(c, cp, label, false, inner);
      } else if (t.has("WeaponGun") || (c.Type ?? "").startsWith("Turret.GunTurret") || leafWeapon(c)) {
        mount++;
        weaponSlot(c, cp, `${label} · Mount ${mount}`, locked && c.Editable !== true && weaponPort(c).Editable !== true, inner);
      }
    }
  };

  for (const p of ship.Loadout ?? []) {
    const hp = p.HardpointName ?? "";
    if (!hp || (p.MaxSize ?? 0) <= 0) continue;
    const t = compat(p);
    const path = hp;
    const sys = Object.keys(SYSTEM).find((k) => t.has(k));
    if (sys) {
      const m = SYSTEM[sys];
      const size = p.MaxSize ?? null;
      push(
        {
          category: m.category,
          name: `${humanizePort(hp)}${size ? ` (S${size})` : ""}`,
          size,
          minSize: p.MinSize ?? null,
          kind: m.kind,
          expectedType: m.type,
          expectedSubType: null,
          sizeExact: true,
          port: path,
          editable: p.Editable !== false,
          stockRef: p.ClassName ? ref(p) : null,
          stockClass: p.ClassName ?? null,
          stockName: itemName(p),
          fitTags: at(p, shipTags),
        },
        p.ClassName ? p : null,
      );
      continue;
    }
    if (t.has("MissileLauncher") || t.has("BombLauncher")) {
      rackSlot(p, path, "", false, shipTags);
      continue;
    }
    if (t.has("WeaponGun")) {
      weaponSlot(p, path, humanizePort(hp), false, shipTags);
      continue;
    }
    if (t.has("Turret") || t.has("TurretBase")) {
      turret(p, path, shipTags);
    }
  }
  return { slots, stock };
}

/** Lowercase alphanumerics only. */
export function normKey(s: string | null | undefined): string {
  return (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Ship name without the manufacturer prefix ("Aegis Gladius" → "Gladius"). */
export function bareShipName(ship: ScShip): string {
  const m = ship.Manufacturer ?? {};
  const name = ship.Name ?? "";
  for (const pre of [m.Name ?? "", m.Code ?? "", (m.Name ?? "").split(" ")[0] ?? ""]) {
    if (pre && name.toLowerCase().startsWith(`${pre.toLowerCase()} `)) return name.slice(pre.length + 1);
  }
  return name;
}

export type CatalogShip = { slug: string; name: string; manufacturer_code: string | null; sc_identifier: string | null };

/**
 * Finds the game-file vehicle for a catalog ship. Order: Fleetyards
 * scIdentifier (= game class name), slug == class name, manufacturer + name,
 * manufacturer + name contained in the game name (shortest wins, so special
 * editions never beat the base ship).
 */
export function makeShipMatcher(ships: ScShip[]) {
  const byClass = new Map<string, ScShip>();
  const byName = new Map<string, ScShip[]>();
  for (const s of ships) {
    if (!s.ClassName) continue;
    byClass.set(normKey(s.ClassName), s);
    const k = normKey(s.Manufacturer?.Code) + normKey(bareShipName(s));
    const arr = byName.get(k) ?? [];
    arr.push(s);
    byName.set(k, arr);
  }
  const shortest = (arr: ScShip[]) => [...arr].sort((a, b) => a.ClassName.length - b.ClassName.length)[0];
  return (c: CatalogShip): { ship: ScShip; via: string } | null => {
    if (c.sc_identifier) {
      const s = byClass.get(normKey(c.sc_identifier));
      if (s) return { ship: s, via: "sc_identifier" };
    }
    const s1 = byClass.get(normKey(c.slug));
    if (s1) return { ship: s1, via: "class_name" };
    const code = normKey(c.manufacturer_code);
    const n = normKey(c.name);
    const l = byName.get(code + n);
    if (l?.length) return { ship: shortest(l), via: "name" };
    if (code && n.length >= 4) {
      const hits = ships.filter(
        (s) => normKey(s.Manufacturer?.Code) === code && normKey(s.Name).includes(n) && !/collector|wikelo|_pu_|_ai_/i.test(s.ClassName),
      );
      if (hits.length) return { ship: shortest(hits), via: "name_contains" };
    }
    return null;
  };
}
