// Ship slots, factory loadouts and fixed (bespoke) parts straight from the
// game files. Source: StarCitizenWiki/scunpacked-data, generated from
// Data.p4k with ScDataDumper for every LIVE patch; the commit message is the
// game build (e.g. "4.10.3-LIVE.13165946"), so we only re-import on a new build.
//
// Why: Fleetyards' hardpoints come from the RSI ship matrix (marketing data)
// and the old stock-loadout mapping paired ports by position across two
// sources. Here every slot is the real port with its size, editability and
// the installed item's UUID (= wiki:<uuid> in our catalogs).
import type { RowDataPacket } from "mysql2/promise";
import { getPool } from "@/lib/db/pool.server";
import { getSetting, setSetting } from "@/lib/game-data.server";
import { resFromStdItem, shipPowerFrom } from "@/lib/loadout/domain/stats/resources";
import {
  buildGameSlots,
  makeShipMatcher,
  normTags,
  type GameSlot,
  type GameStockEntry,
  type ScShip,
} from "@/lib/loadout/game-file-slots";

const REPO = "StarCitizenWiki/scunpacked-data";
const RAW = `https://raw.githubusercontent.com/${REPO}/master`;
const EDITOR_CATEGORIES = new Set([
  "Weapons",
  "Missile & Bomb Racks",
  "Shield Generators",
  "Radar",
  "Quantum Drives",
  "Power Plants",
  "Coolers",
]);

export type GameFilesState = {
  version: string | null;
  sha: string | null;
  hash?: string;
  ok: boolean;
  at: string;
  note?: string;
  ships_total?: number;
  matched?: number;
  updated?: number;
  unmatched?: string[];
  unresolved_items?: string[];
  bespoke_items?: number;
  /** Version der Einbauregeln; ändert sich → Neuimport auch ohne neuen Patch. */
  rules?: number;
  fit_rules?: number;
  npc_only?: number;
  res_items?: number;
  /** Teile ohne Bezugsquelle (nicht craftbar, kein ausbaubares Werksteil). */
  not_obtainable?: number;
  blueprints?: number;
};

const RULES_VERSION = 4;
/** Komponenten-Typen, für die Blueprints vorliegen: hier gilt die Bezugs-Prüfung. */
const OBTAIN_TYPES = new Set(["WeaponGun", "Shield", "PowerPlant", "Cooler", "QuantumDrive", "Radar"]);
/** Item-Typen, die der Editor anbietet (ship-items.json → type). */
const EDITOR_TYPES = new Set([
  "WeaponGun",
  "Missile",
  "MissileLauncher",
  "BombLauncher",
  "Bomb",
  "Shield",
  "PowerPlant",
  "Cooler",
  "QuantumDrive",
  "Radar",
]);

type ScItem = {
  className: string;
  reference?: string;
  name?: string;
  type?: string;
  tags?: string;
  required_tags?: string;
  /** schlanker Auszug aus stdItem (Ressourcen-Netz, Emission, Panzerung) */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  std?: any;
};

/**
 * Interne Varianten aus den Spieldaten, die Spieler nicht bekommen:
 * NPC-/Großkampfschiff-Versionen (Bengal, Idris-M), Grafik-Platzhalter
 * (LowPoly, Dummy, Hologramm), Sicherheitsnetz- und Test-Waffen.
 */
const NPC_VEHICLE = /^vncl_/i;
const INTERNAL_VARIANT =
  /(^test_|^bengal_|_lowpoly|_dummy|fakehologram|fps_balance|securitynetwork|_weak$|automatedturret|_idris_m(_|$)|^rn_|_ai_)/i;

async function q<T = RowDataPacket>(sql: string, params: unknown[] = []): Promise<T[]> {
  const [rows] = await getPool().query<RowDataPacket[]>(sql, params);
  return rows as unknown as T[];
}

let tableReady = false;
async function ensureTable() {
  if (tableReady) return;
  await getPool().query(`CREATE TABLE IF NOT EXISTS ship_game_files (
    slug VARCHAR(255) NOT NULL PRIMARY KEY,
    class_name VARCHAR(255) NOT NULL,
    matched_via VARCHAR(32) NOT NULL,
    version VARCHAR(64) NULL,
    slots INT NOT NULL DEFAULT 0,
    stock INT NOT NULL DEFAULT 0,
    unresolved INT NOT NULL DEFAULT 0,
    ship_power JSON NULL,
    synced_at DATETIME(6) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`);
  await getPool().query(`CREATE TABLE IF NOT EXISTS component_game_info (
    item_ref VARCHAR(255) NOT NULL PRIMARY KEY,
    class_name VARCHAR(255) NOT NULL,
    required_tags JSON NULL,
    npc_only TINYINT(1) NOT NULL DEFAULT 0,
    res JSON NULL,
    obtain VARCHAR(16) NULL,
    synced_at DATETIME(6) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`);
  // Spalten nachrüsten (Tabellen aus älteren Versionen)
  for (const sql of [
    "ALTER TABLE component_game_info ADD COLUMN res JSON NULL",
    "ALTER TABLE component_game_info ADD COLUMN obtain VARCHAR(16) NULL",
    "ALTER TABLE ship_game_files ADD COLUMN ship_power JSON NULL",
  ]) {
    try {
      await getPool().query(sql);
    } catch (e) {
      if (!/duplicate column/i.test(String((e as Error).message))) throw e;
    }
  }
  tableReady = true;
}

/** Latest data commit: message = game build. Unauthenticated GitHub API (60/h). */
export async function latestGameFilesVersion(): Promise<{ sha: string; version: string } | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/commits/master`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "uid-backoffice" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { sha?: string; commit?: { message?: string } };
    if (!j.sha) return null;
    return { sha: j.sha, version: (j.commit?.message ?? "").split("\n")[0].trim() || j.sha.slice(0, 7) };
  } catch {
    return null;
  }
}

async function loadShips(): Promise<{ ships: ScShip[]; hash: string }> {
  const res = await fetch(`${RAW}/ships.json`, { signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error(`ships.json: HTTP ${res.status}`);
  const text = await res.text();
  const { createHash } = await import("node:crypto");
  const hash = createHash("sha256").update(text).digest("hex");
  const all = JSON.parse(text) as ScShip[];
  if (!Array.isArray(all) || all.length < 100) throw new Error(`ships.json: unerwartet (${Array.isArray(all) ? all.length : typeof all} Einträge)`);
  // Keep only what we need so the large payload can be freed.
  const ships = all.map((s) => ({
    UUID: s.UUID,
    ClassName: s.ClassName,
    Name: s.Name,
    Manufacturer: s.Manufacturer ? { Code: s.Manufacturer.Code, Name: s.Manufacturer.Name } : null,
    IsSpaceship: s.IsSpaceship,
    IsVehicle: s.IsVehicle,
    PortTags: s.PortTags,
    Power: s.Power,
    PowerPools: s.PowerPools,
    Emission: s.Emission,
    Cooling: s.Cooling,
    Systems: {
      PowerPlants: { Ports: s.Systems?.PowerPlants?.Ports ?? [] },
      Armors: { Ports: s.Systems?.Armors?.Ports ?? [] },
    },
    Loadout: s.Loadout,
  }));
  return { ships, hash };
}

/**
 * Craftbare Teile (blueprints.json → Output.Class, klein geschrieben).
 * null, wenn die Datei nicht geladen werden konnte – dann wird nichts
 * als „nicht erhältlich“ markiert.
 */
async function loadCraftable(): Promise<Set<string> | null> {
  try {
    const res = await fetch(`${RAW}/blueprints.json`, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) return null;
    const all = (await res.json()) as Array<{ Output?: { Class?: string; Type?: string } }>;
    if (!Array.isArray(all)) return null;
    const out = new Set<string>();
    for (const b of all) {
      const c = b?.Output?.Class;
      if (c && OBTAIN_TYPES.has(b.Output?.Type ?? "")) out.add(c.toLowerCase());
    }
    // Plausibilität: es gibt Hunderte craftbare Schiffskomponenten.
    return out.size >= 100 ? out : null;
  } catch {
    return null;
  }
}

/** Item tags + required tags (ship-items.json, ~15 MB). */
async function loadItems(): Promise<ScItem[]> {
  const res = await fetch(`${RAW}/ship-items.json`, { signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error(`ship-items.json: HTTP ${res.status}`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const all = ((await res.json()) as Array<ScItem & { stdItem?: any }>).map((i) => ({ ...i, std: i.stdItem }));
  if (!Array.isArray(all) || all.length < 500) throw new Error("ship-items.json: unerwartet");
  return all.map((i) => ({
    className: i.className,
    reference: i.reference,
    name: i.name,
    type: i.type,
    tags: i.tags,
    required_tags: i.required_tags,
    std:
      EDITOR_TYPES.has(i.type ?? "") || i.type === "Armor"
        ? {
            ResourceNetwork: i.std?.ResourceNetwork
              ? { Usage: i.std.ResourceNetwork.Usage, Generation: i.std.ResourceNetwork.Generation }
              : undefined,
            Emission: i.std?.Emission,
            Armor: i.std?.Armor ? { SignalMultipliers: i.std.Armor.SignalMultipliers } : undefined,
          }
        : undefined,
  }));
}

let running = false;

/**
 * Imports slots + factory loadouts for every catalog ship that exists in the
 * game files. Skips when the data build did not change since the last
 * successful run (unless `force`). Never writes empty results over existing data.
 */
export async function runGameFilesSync(opts: { force?: boolean } = {}): Promise<GameFilesState> {
  if (running) throw new Error("Spieldaten-Abgleich läuft bereits");
  running = true;
  const prev = await getSetting<GameFilesState>("game_files_state");
  try {
    await ensureTable();
    const latest = await latestGameFilesVersion();
    const rulesCurrent = prev?.rules === RULES_VERSION;
    if (!opts.force && rulesCurrent && latest && prev?.ok && prev.sha === latest.sha) {
      // Unverändert: nur als geprüft markieren (für die Frische-Anzeige).
      await getPool().query("UPDATE ship_game_files SET synced_at = UTC_TIMESTAMP(6)");
      return prev;
    }
    const { ships, hash } = await loadShips();
    // Ohne GitHub-API (Limit/Netz): am Inhalt erkennen, ob sich etwas geändert hat.
    if (!opts.force && rulesCurrent && !latest && prev?.ok && prev.hash === hash) {
      await getPool().query("UPDATE ship_game_files SET synced_at = UTC_TIMESTAMP(6)");
      return prev;
    }
    const match = makeShipMatcher(ships);
    const items = await loadItems();
    const craftable = await loadCraftable();
    const itemByClass = new Map(items.filter((i) => i.className).map((i) => [i.className.toLowerCase(), i]));
    const tagsOf = (cls: string) => normTags(itemByClass.get(cls.toLowerCase())?.tags);
    const stdOf = (cls: string) => itemByClass.get(cls.toLowerCase())?.std;

    // Fixed parts: classes that are installed somewhere but never in a slot
    // the player can change. Computed over all game vehicles.
    const built = new Map<string, { slots: GameSlot[]; stock: GameStockEntry[] }>();
    const editableClasses = new Set<string>();
    const lockedClasses = new Set<string>();
    for (const s of ships) {
      const b = buildGameSlots(s, tagsOf);
      built.set(s.ClassName, b);
      for (const e of b.stock) {
        if (!EDITOR_CATEGORIES.has(e.category)) continue;
        (e.editable ? editableClasses : lockedClasses).add(e.class_name.toLowerCase());
      }
    }
    const bespoke = new Set([...lockedClasses].filter((c) => !editableClasses.has(c)));

    const catalog = await q<{ slug: string; name: string; manufacturer_code: string | null; sc_identifier: string | null }>(
      `SELECT slug, name, manufacturer_code,
              JSON_UNQUOTE(JSON_EXTRACT(raw, '$.scIdentifier')) AS sc_identifier
         FROM ship_catalog`,
    );
    const known = await q<{ item_ref: string }>("SELECT item_ref FROM ship_components_catalog");
    const knownRefs = new Set(known.map((r) => r.item_ref));

    const version = latest?.version ?? null;
    const unmatched: string[] = [];
    const unresolved = new Set<string>();
    let matched = 0;
    let updated = 0;
    let bespokeRows = 0;
    const playableClasses = new Set<string>();
    const conn = await getPool().getConnection();
    try {
      for (const c of catalog) {
        const hit = match({ ...c, sc_identifier: c.sc_identifier && c.sc_identifier !== "null" ? c.sc_identifier : null });
        if (!hit) {
          unmatched.push(c.slug);
          continue;
        }
        matched++;
        for (const e of built.get(hit.ship.ClassName)?.stock ?? []) playableClasses.add(e.class_name.toLowerCase());
        const b = built.get(hit.ship.ClassName);
        if (!b || b.slots.length === 0) continue; // ground vehicles without weapons/components
        const missing = b.stock.filter((e) => !e.item_ref || !knownRefs.has(e.item_ref));
        for (const e of missing) unresolved.add(e.class_name);
        const defaultLoadout = b.slots
          .filter((s) => s.category !== "Turret Mounts")
          .map((s) => ({
            category: s.category,
            type: s.group,
            subType: s.kind,
            size: s.size,
            itemName: s.stockName ?? s.stockClass,
            manufacturer: null,
            mounts: null,
            kind: s.kind,
          }));
        await conn.beginTransaction();
        try {
          await conn.query("UPDATE ship_catalog SET hardpoints = ?, default_loadout = ? WHERE slug = ?", [
            JSON.stringify(b.slots),
            JSON.stringify(defaultLoadout),
            c.slug,
          ]);
          await conn.query(
            `INSERT INTO ship_stock_loadouts (ship_slug, class_name, loadout, source, fetched_at)
             VALUES (?, ?, ?, 'game_files', UTC_TIMESTAMP(6))
             ON DUPLICATE KEY UPDATE class_name = VALUES(class_name), loadout = VALUES(loadout),
               source = VALUES(source), fetched_at = VALUES(fetched_at)`,
            [c.slug, hit.ship.ClassName, JSON.stringify(b.stock)],
          );
          await conn.query("DELETE FROM ship_bespoke_components WHERE ship_slug = ?", [c.slug]);
          const seen = new Set<string>();
          for (const e of b.stock) {
            if (!e.item_ref || seen.has(e.item_ref) || !bespoke.has(e.class_name.toLowerCase())) continue;
            seen.add(e.item_ref);
            await conn.query(
              `INSERT INTO ship_bespoke_components (ship_slug, class_name, item_ref, port_name, source)
               VALUES (?, ?, ?, ?, 'game_files')`,
              [c.slug, e.class_name.toLowerCase(), e.item_ref, e.port_name],
            );
            bespokeRows++;
          }
          await conn.query(
            `INSERT INTO ship_game_files (slug, class_name, matched_via, version, slots, stock, unresolved, ship_power, synced_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(6))
             ON DUPLICATE KEY UPDATE class_name = VALUES(class_name), matched_via = VALUES(matched_via),
               version = VALUES(version), slots = VALUES(slots), stock = VALUES(stock),
               unresolved = VALUES(unresolved), ship_power = VALUES(ship_power), synced_at = VALUES(synced_at)`,
            [
              c.slug,
              hit.ship.ClassName,
              hit.via,
              version,
              b.slots.length,
              b.stock.length,
              missing.length,
              JSON.stringify(shipPowerFrom(hit.ship, stdOf)),
            ],
          );
          await conn.commit();
          updated++;
        } catch (e) {
          await conn.rollback();
          throw e;
        }
      }
    } finally {
      conn.release();
    }
    if (catalog.length > 0 && updated === 0) throw new Error("Kein Schiff aus den Spieldaten zugeordnet");

    // Einbauregeln: RequiredTags je Teil, und Teile, die nur auf NPC-/nicht
    // spielbaren Fahrzeugen verbaut sind (z. B. Bengal-Geschütze).
    // Teile, die nur auf nicht spielbaren Fahrzeugen (Vanduul) stecken.
    const onPlayerVehicle = new Set<string>();
    const onNpcVehicle = new Set<string>();
    // Teile, die als Werksausstattung in einem änderbaren Slot eines
    // spielbaren Schiffs stecken: lassen sich ausbauen und weiterverwenden.
    const removableStock = new Set<string>();
    for (const [cls, b] of built) {
      const npc = NPC_VEHICLE.test(cls);
      const target = npc ? onNpcVehicle : onPlayerVehicle;
      for (const e of b.stock) {
        target.add(e.class_name.toLowerCase());
        if (!npc && e.editable) removableStock.add(e.class_name.toLowerCase());
      }
    }
    // Bezugsquelle laut Spieldaten (nur für Typen mit Blueprints):
    //  craft = herstellbar, stock = ausbaubares Werksteil, none = weder noch
    //  (z. B. Platzhalter, Vanduul-Waffen, nie veröffentlichte Hersteller).
    // Shop-Daten aus dem Katalog werden erst bei der Auswahl berücksichtigt.
    const obtainOf = (type: string | undefined, cls: string): string | null => {
      if (!craftable || !OBTAIN_TYPES.has(type ?? "")) return null;
      if (craftable.has(cls)) return "craft";
      if (removableStock.has(cls)) return "stock";
      return "none";
    };
    const rules: Array<[string, string, string | null, number, string | null, string | null]> = [];
    for (const i of items) {
      if (!i.reference || !EDITOR_TYPES.has(i.type ?? "")) continue;
      const cls = i.className.toLowerCase();
      const req = normTags(i.required_tags);
      const internal = INTERNAL_VARIANT.test(i.className) || /placeholder/i.test(i.name ?? "");
      const npcOnly =
        !playableClasses.has(cls) && !onPlayerVehicle.has(cls) && (internal || onNpcVehicle.has(cls)) ? 1 : 0;
      const res = resFromStdItem(i.std);
      const obtain = obtainOf(i.type, cls);
      if (!req.length && !npcOnly && !res && !obtain) continue;
      rules.push([
        `wiki:${i.reference}`,
        i.className,
        req.length ? JSON.stringify(req) : null,
        npcOnly,
        res ? JSON.stringify(res) : null,
        obtain,
      ]);
    }
    const rc = await getPool().getConnection();
    try {
      await rc.beginTransaction();
      await rc.query("DELETE FROM component_game_info");
      for (let k = 0; k < rules.length; k += 200) {
        const chunk = rules.slice(k, k + 200);
        await rc.query(
          `INSERT INTO component_game_info (item_ref, class_name, required_tags, npc_only, res, obtain, synced_at) VALUES ${chunk
            .map(() => "(?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(6))")
            .join(",")}
           ON DUPLICATE KEY UPDATE required_tags = VALUES(required_tags), npc_only = VALUES(npc_only), res = VALUES(res),
             obtain = VALUES(obtain)`,
          chunk.flat(),
        );
      }
      await rc.commit();
    } catch (e) {
      await rc.rollback();
      throw e;
    } finally {
      rc.release();
    }
    const state: GameFilesState = {
      version,
      sha: latest?.sha ?? null,
      hash,
      ok: true,
      at: new Date().toISOString(),
      ships_total: catalog.length,
      matched,
      updated,
      unmatched: unmatched.slice(0, 200),
      unresolved_items: [...unresolved].sort().slice(0, 200),
      bespoke_items: bespokeRows,
      rules: RULES_VERSION,
      fit_rules: rules.filter((r) => r[2]).length,
      res_items: rules.filter((r) => r[4]).length,
      npc_only: rules.filter((r) => r[3]).length,
      not_obtainable: rules.filter((r) => r[5] === "none").length,
      blueprints: craftable?.size ?? 0,
    };
    await setSetting("game_files_state", state);
    return state;
  } catch (e) {
    const state: GameFilesState = {
      ...(prev ?? { version: null, sha: null }),
      ok: false,
      at: new Date().toISOString(),
      note: e instanceof Error ? e.message.slice(0, 300) : String(e),
    };
    await setSetting("game_files_state", state);
    throw e;
  } finally {
    running = false;
  }
}
