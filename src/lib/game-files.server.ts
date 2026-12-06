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
import {
  buildGameSlots,
  makeShipMatcher,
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
};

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
    synced_at DATETIME(6) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`);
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
    Loadout: s.Loadout,
  }));
  return { ships, hash };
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
    if (!opts.force && latest && prev?.ok && prev.sha === latest.sha) {
      // Unverändert: nur als geprüft markieren (für die Frische-Anzeige).
      await getPool().query("UPDATE ship_game_files SET synced_at = UTC_TIMESTAMP(6)");
      return prev;
    }
    const { ships, hash } = await loadShips();
    // Ohne GitHub-API (Limit/Netz): am Inhalt erkennen, ob sich etwas geändert hat.
    if (!opts.force && !latest && prev?.ok && prev.hash === hash) {
      await getPool().query("UPDATE ship_game_files SET synced_at = UTC_TIMESTAMP(6)");
      return prev;
    }
    const match = makeShipMatcher(ships);

    // Fixed parts: classes that are installed somewhere but never in a slot
    // the player can change. Computed over all game vehicles.
    const built = new Map<string, { slots: GameSlot[]; stock: GameStockEntry[] }>();
    const editableClasses = new Set<string>();
    const lockedClasses = new Set<string>();
    for (const s of ships) {
      const b = buildGameSlots(s);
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
    const conn = await getPool().getConnection();
    try {
      for (const c of catalog) {
        const hit = match({ ...c, sc_identifier: c.sc_identifier && c.sc_identifier !== "null" ? c.sc_identifier : null });
        if (!hit) {
          unmatched.push(c.slug);
          continue;
        }
        matched++;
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
            `INSERT INTO ship_game_files (slug, class_name, matched_via, version, slots, stock, unresolved, synced_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(6))
             ON DUPLICATE KEY UPDATE class_name = VALUES(class_name), matched_via = VALUES(matched_via),
               version = VALUES(version), slots = VALUES(slots), stock = VALUES(stock),
               unresolved = VALUES(unresolved), synced_at = VALUES(synced_at)`,
            [c.slug, hit.ship.ClassName, hit.via, version, b.slots.length, b.stock.length, missing.length],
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
