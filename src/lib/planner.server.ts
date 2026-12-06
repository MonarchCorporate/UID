// Planner: ship configuration → components to buy or craft → material bill
// against the inventory → where to mine or buy what is missing.
// Reads the tables filled by the data syncs (ship_components_catalog,
// blueprints + blueprint_components, inventory_item_catalog with the wiki
// acquisition data) with plain SQL.
import type { RowDataPacket } from "mysql2/promise";
import { getPool } from "@/lib/db/pool.server";

type Row = RowDataPacket & Record<string, unknown>;

async function q<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
  const [rows] = await getPool().query<Row[]>(sql, params);
  return rows as unknown as T[];
}

function json<T>(v: unknown, fallback: T): T {
  if (v == null) return fallback;
  if (typeof v === "object") return v as T;
  try {
    return JSON.parse(String(v)) as T;
  } catch {
    return fallback;
  }
}

const num = (v: unknown) => (v == null ? 0 : Number(v) || 0);
const norm = (s: unknown) => String(s ?? "").trim().toLowerCase();
const uuidOf = (ref: string | null) => (ref && ref.startsWith("wiki:") ? ref.slice(5) : null);

/* ------------------------------------------------------------------ */
/* Inventory                                                           */
/* ------------------------------------------------------------------ */

export type InventoryIndex = {
  have(unit: string, uuid: string | null, ref: string | null, name: string): number;
};

/** Own items plus items co-org members shared with the org (minus reservations). */
export async function loadInventory(userId: string): Promise<InventoryIndex> {
  const orgMates = await q<{ user_id: string }>(
    `SELECT DISTINCT m2.user_id FROM org_members m1
       JOIN org_members m2 ON m2.org_id = m1.org_id
      WHERE m1.user_id = ? AND m2.user_id <> ?`,
    [userId, userId],
  ).catch(() => [] as { user_id: string }[]);
  const mates = orgMates.map((r) => r.user_id);
  const items = await q<Row>(
    `SELECT i.item_ref, i.item_name, i.qty, i.qty_reserved, i.unit, c.wiki_uuid
       FROM inventory_items i
       LEFT JOIN inventory_item_catalog c ON c.item_ref = i.item_ref
      WHERE i.owner_id = ? ${mates.length ? "OR (i.visibility = 'org' AND i.owner_id IN (?))" : ""}`,
    mates.length ? [userId, mates] : [userId],
  );
  const byUuid = new Map<string, number>();
  const byRef = new Map<string, number>();
  const byName = new Map<string, number>();
  const add = (m: Map<string, number>, k: string, v: number) => m.set(k, (m.get(k) ?? 0) + v);
  for (const it of items) {
    const avail = Math.max(0, num(it.qty) - num(it.qty_reserved));
    if (!avail) continue;
    const u = String(it.unit || "pcs");
    const ref = (it.item_ref as string | null) ?? null;
    if (ref) add(byRef, `${u}:${ref}`, avail);
    const uuid = (it.wiki_uuid as string | null) ?? uuidOf(ref);
    if (uuid) add(byUuid, `${u}:${uuid}`, avail);
    const n = norm(it.item_name);
    if (n) add(byName, `${u}:${n}`, avail);
  }
  return {
    have(unit, uuid, ref, name) {
      return (
        (uuid ? byUuid.get(`${unit}:${uuid}`) : 0) ||
        (ref ? byRef.get(`${unit}:${ref}`) : 0) ||
        byName.get(`${unit}:${norm(name)}`) ||
        0
      );
    },
  };
}

/* ------------------------------------------------------------------ */
/* Material bill                                                       */
/* ------------------------------------------------------------------ */

export type MiningLocation = {
  name: string;
  parent: string | null;
  system: string | null;
  type: string | null;
  chance: number | null;
};

export type ShopOffer = { terminal: string; where: string | null; system: string | null; price: number };

export type BillMaterial = {
  key: string;
  name: string;
  unit: "pcs" | "scu";
  kind: string | null;
  item_ref: string | null;
  need: number;
  have: number;
  missing: number;
  used_by: string[];
  mineable: boolean;
  methods: { ship: boolean; ground: boolean; fps: boolean; harvest: boolean; salvage: boolean };
  locations: MiningLocation[];
  shops: ShopOffer[];
  sources_known: boolean;
  /** a blueprint exists for this ingredient (intermediate part) */
  sub_blueprint: { id: string; name: string } | null;
  /** how many of the missing pieces are crafted via sub_blueprint in this plan */
  crafted: number;
};

export type BillCraft = {
  blueprint_id: string;
  name: string;
  category: string | null;
  qty: number;
  /** added automatically as an intermediate part for another craft */
  intermediate: boolean;
  owned: boolean;
  is_default: boolean;
  craft_time_seconds: number | null;
  missions: number;
  ingredients: Array<{ key: string; name: string; unit: "pcs" | "scu"; per: number; total: number }>;
  ready: boolean;
};

export type Bill = {
  crafts: BillCraft[];
  materials: BillMaterial[];
  mining: Array<{ location: string; parent: string | null; system: string | null; materials: Array<{ name: string; chance: number | null }> }>;
  totals: {
    craft_time_seconds: number;
    materials: number;
    missing_materials: number;
    blueprints_missing: number;
    buy_estimate: number;
  };
};

type Acq = {
  mineable?: boolean;
  mineable_ship?: boolean;
  mineable_ground?: boolean;
  mineable_fps?: boolean;
  harvestable?: boolean;
  salvage?: boolean;
  locations?: Array<{
    name?: string;
    display_name?: string | null;
    type?: string | null;
    system?: string | null;
    parent_name?: string | null;
    relative_probability_percent?: number | null;
    group_probability_percent?: number | null;
  }>;
};

type Shop = {
  terminal_name?: string | null;
  location?: string | null;
  parent?: string | null;
  system?: string | null;
  price_buy?: number | null;
};

function cheapest(shops: Shop[], n = 3): ShopOffer[] {
  return shops
    .filter((s) => num(s.price_buy) > 0)
    .sort((a, b) => num(a.price_buy) - num(b.price_buy))
    .slice(0, n)
    .map((s) => ({
      terminal: s.terminal_name ?? "Terminal",
      where: [s.location, s.parent].filter(Boolean).join(", ") || null,
      system: s.system ?? null,
      price: num(s.price_buy),
    }));
}

function mapLocations(acq: Acq | null): MiningLocation[] {
  const seen = new Set<string>();
  const out: MiningLocation[] = [];
  for (const l of acq?.locations ?? []) {
    const name = (l.display_name || l.name || "").trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const chance = l.relative_probability_percent ?? l.group_probability_percent ?? null;
    out.push({ name, parent: l.parent_name ?? null, system: l.system ?? null, type: l.type ?? null, chance });
  }
  return out.sort((a, b) => (b.chance ?? -1) - (a.chance ?? -1));
}

export async function accessibleBlueprintFilter(userId: string) {
  const mates = await q<{ user_id: string }>(
    `SELECT DISTINCT m2.user_id FROM org_members m1 JOIN org_members m2 ON m2.org_id = m1.org_id WHERE m1.user_id = ?`,
    [userId],
  ).catch(() => [] as { user_id: string }[]);
  const allowed = new Set([userId, ...mates.map((m) => m.user_id)]);
  return (b: Row): boolean =>
    b.source !== "manual" ||
    b.owner_id === userId ||
    (b.visibility === "org" && b.owner_id != null && allowed.has(String(b.owner_id)));
}

async function computeBillOnce(
  userId: string,
  entries: Array<{ blueprint_id: string; qty: number }>,
  inv?: InventoryIndex,
): Promise<Bill> {
  const qtyBy = new Map<string, number>();
  for (const e of entries) if (e.qty > 0) qtyBy.set(e.blueprint_id, (qtyBy.get(e.blueprint_id) ?? 0) + e.qty);
  const ids = [...qtyBy.keys()];
  const empty: Bill = {
    crafts: [],
    materials: [],
    mining: [],
    totals: { craft_time_seconds: 0, materials: 0, missing_materials: 0, blueprints_missing: 0, buy_estimate: 0 },
  };
  if (!ids.length) return empty;

  const canSee = await accessibleBlueprintFilter(userId);
  const [bps, comps, owned, missions] = await Promise.all([
    q<Row>(
      `SELECT id, item_name, notes, craft_time_seconds, is_default, source, owner_id, visibility
         FROM blueprints WHERE id IN (?)`,
      [ids],
    ),
    q<Row>(
      `SELECT blueprint_id, item_name, item_ref, external_uuid, kind, qty, unit
         FROM blueprint_components WHERE blueprint_id IN (?) ORDER BY position, id`,
      [ids],
    ),
    q<Row>(`SELECT blueprint_id FROM user_blueprint_collection WHERE user_id = ? AND blueprint_id IN (?)`, [userId, ids]),
    q<Row>(`SELECT blueprint_id, COUNT(*) AS n FROM blueprint_missions WHERE blueprint_id IN (?) GROUP BY blueprint_id`, [ids]),
  ]);
  const ownedSet = new Set(owned.map((r) => String(r.blueprint_id)));
  const missionsBy = new Map(missions.map((r) => [String(r.blueprint_id), num(r.n)]));
  const compsBy = new Map<string, Row[]>();
  for (const c of comps) {
    const k = String(c.blueprint_id);
    (compsBy.get(k) ?? compsBy.set(k, []).get(k)!).push(c);
  }

  inv ??= await loadInventory(userId);

  const mats = new Map<string, BillMaterial & { uuid: string | null }>();
  const crafts: BillCraft[] = [];
  for (const b of bps.filter(canSee)) {
    const id = String(b.id);
    const qty = qtyBy.get(id) ?? 0;
    const ingredients: BillCraft["ingredients"] = [];
    for (const c of compsBy.get(id) ?? []) {
      const unit = (String(c.unit || "pcs") === "scu" ? "scu" : "pcs") as "pcs" | "scu";
      const uuid = (c.external_uuid as string | null) ?? uuidOf(c.item_ref as string | null);
      const ref = (c.item_ref as string | null) ?? (uuid ? `wiki:${uuid}` : null);
      const key = `${unit}:${uuid ?? ref ?? norm(c.item_name)}`;
      const per = num(c.qty);
      const total = per * qty;
      ingredients.push({ key, name: String(c.item_name), unit, per, total });
      let m = mats.get(key);
      if (!m) {
        m = {
          key,
          uuid,
          name: String(c.item_name),
          unit,
          kind: (c.kind as string | null) ?? null,
          item_ref: ref,
          need: 0,
          have: 0,
          missing: 0,
          used_by: [],
          mineable: false,
          methods: { ship: false, ground: false, fps: false, harvest: false, salvage: false },
          locations: [],
          shops: [],
          sources_known: false,
          sub_blueprint: null,
          crafted: 0,
        };
        mats.set(key, m);
      }
      m.need += total;
      if (!m.used_by.includes(String(b.item_name))) m.used_by.push(String(b.item_name));
    }
    crafts.push({
      blueprint_id: id,
      name: String(b.item_name),
      category: (b.notes as string | null) ?? null,
      qty,
      intermediate: false,
      owned: ownedSet.has(id) || !!b.is_default,
      is_default: !!b.is_default,
      craft_time_seconds: b.craft_time_seconds == null ? null : num(b.craft_time_seconds),
      missions: missionsBy.get(id) ?? 0,
      ingredients,
      ready: false,
    });
  }

  // sources (wiki acquisition + shops) and intermediate blueprints
  const list = [...mats.values()];
  const uuids = [...new Set(list.map((m) => m.uuid).filter(Boolean))] as string[];
  const refs = [...new Set(list.map((m) => m.item_ref).filter(Boolean))] as string[];
  const names = [...new Set(list.map((m) => m.name))];
  const [cat, subs] = await Promise.all([
    q<Row>(
      `SELECT item_ref, name, wiki_uuid, acquisition, shops, sources_fetched_at
         FROM inventory_item_catalog
        WHERE merged_into IS NULL AND (${uuids.length ? "wiki_uuid IN (?) OR " : ""}${refs.length ? "item_ref IN (?) OR " : ""}name IN (?))`,
      [...(uuids.length ? [uuids] : []), ...(refs.length ? [refs] : []), names],
    ),
    uuids.length
      ? q<Row>(`SELECT id, item_name, output_uuid, source, owner_id, visibility FROM blueprints WHERE output_uuid IN (?)`, [uuids])
      : Promise.resolve([] as Row[]),
  ]);
  const catBy = new Map<string, Row>();
  const rank = (r: Row) => (r.acquisition ? 2 : 0) + (r.sources_fetched_at ? 1 : 0);
  const put = (k: string, r: Row) => {
    const prev = catBy.get(k);
    if (!prev || rank(r) > rank(prev)) catBy.set(k, r);
  };
  for (const r of cat) {
    if (r.wiki_uuid) put(`u:${r.wiki_uuid}`, r);
    put(`r:${r.item_ref}`, r);
    put(`n:${norm(r.name)}`, r);
  }
  const subBy = new Map<string, { id: string; name: string }>();
  for (const s of subs.filter(canSee)) subBy.set(String(s.output_uuid), { id: String(s.id), name: String(s.item_name) });

  let buyEstimate = 0;
  for (const m of list) {
    m.have = inv.have(m.unit, m.uuid, m.item_ref, m.name);
    m.missing = Math.max(0, +(m.need - m.have).toFixed(4));
    const row =
      (m.uuid && catBy.get(`u:${m.uuid}`)) || (m.item_ref && catBy.get(`r:${m.item_ref}`)) || catBy.get(`n:${norm(m.name)}`);
    if (row) {
      const acq = json<Acq | null>(row.acquisition, null);
      m.sources_known = !!row.sources_fetched_at || !!acq;
      m.mineable = !!(acq?.mineable || acq?.mineable_ship || acq?.mineable_ground || acq?.mineable_fps);
      m.methods = {
        ship: !!acq?.mineable_ship,
        ground: !!acq?.mineable_ground,
        fps: !!acq?.mineable_fps,
        harvest: !!acq?.harvestable,
        salvage: !!acq?.salvage,
      };
      m.locations = mapLocations(acq);
      m.shops = cheapest(json<Shop[]>(row.shops, []));
      if (!m.item_ref) m.item_ref = String(row.item_ref);
    }
    if (m.uuid) m.sub_blueprint = subBy.get(m.uuid) ?? null;
    if (m.missing > 0 && m.shops[0]) buyEstimate += m.missing * m.shops[0].price;
  }

  const missingKeys = new Set(list.filter((m) => m.missing > 0).map((m) => m.key));
  for (const c of crafts) c.ready = c.ingredients.length > 0 && c.ingredients.every((i) => !missingKeys.has(i.key));

  // where to mine: locations that cover the most missing materials first
  const byLoc = new Map<string, Bill["mining"][number]>();
  for (const m of list) {
    if (!m.missing || !m.mineable) continue;
    for (const l of m.locations) {
      const k = `${l.system ?? ""}|${l.name}`;
      const e = byLoc.get(k) ?? { location: l.name, parent: l.parent, system: l.system, materials: [] };
      e.materials.push({ name: m.name, chance: l.chance });
      byLoc.set(k, e);
    }
  }
  const mining = [...byLoc.values()]
    .sort(
      (a, b) =>
        b.materials.length - a.materials.length ||
        b.materials.reduce((s, x) => s + (x.chance ?? 0), 0) - a.materials.reduce((s, x) => s + (x.chance ?? 0), 0),
    )
    .slice(0, 12);

  const materials = list
    .map(({ uuid: _u, ...m }) => m)
    .sort((a, b) => Number(b.missing > 0) - Number(a.missing > 0) || a.name.localeCompare(b.name));
  crafts.sort((a, b) => a.name.localeCompare(b.name));
  return {
    crafts,
    materials,
    mining,
    totals: {
      craft_time_seconds: crafts.reduce((s, c) => s + (c.craft_time_seconds ?? 0) * c.qty, 0),
      materials: materials.length,
      missing_materials: materials.filter((m) => m.missing > 0).length,
      blueprints_missing: crafts.filter((c) => !c.owned).length,
      buy_estimate: Math.round(buyEstimate),
    },
  };
}

/**
 * Material bill for a list of blueprints. Missing intermediate parts that have
 * a blueprint themselves (e.g. a power cell inside a shield) are crafted too,
 * so their raw materials end up in the bill (up to 3 levels deep).
 */
export async function computeBill(
  userId: string,
  entries: Array<{ blueprint_id: string; qty: number }>,
  inv?: InventoryIndex,
  opts: { expand?: boolean } = {},
): Promise<Bill> {
  inv ??= await loadInventory(userId);
  const base = entries.filter((e) => e.qty > 0);
  let extra = new Map<string, number>();
  let bill = await computeBillOnce(userId, base, inv);
  if (opts.expand === false) return bill;
  for (let depth = 0; depth < 3; depth++) {
    const next = new Map(extra);
    let changed = false;
    for (const m of bill.materials) {
      if (m.unit !== "pcs" || !m.sub_blueprint) continue;
      // computeBillOnce does not subtract crafted parts, so missing is the full amount
      const already = extra.get(m.sub_blueprint.id) ?? 0;
      const want = Math.ceil(m.missing);
      if (want > already) {
        next.set(m.sub_blueprint.id, want);
        changed = true;
      }
    }
    if (!changed) break;
    extra = next;
    bill = await computeBillOnce(userId, [...base, ...[...extra].map(([blueprint_id, qty]) => ({ blueprint_id, qty }))], inv);
  }
  if (!extra.size) return bill;
  const baseIds = new Set(base.map((e) => e.blueprint_id));
  for (const c of bill.crafts) if (!baseIds.has(c.blueprint_id) && extra.has(c.blueprint_id)) c.intermediate = true;
  // intermediate parts that are crafted in this plan are no longer missing
  const craftedBy = new Map<string, number>();
  for (const c of bill.crafts) if (extra.has(c.blueprint_id)) craftedBy.set(c.blueprint_id, (extra.get(c.blueprint_id) ?? 0));
  for (const m of bill.materials) {
    if (!m.sub_blueprint) continue;
    const n = craftedBy.get(m.sub_blueprint.id) ?? 0;
    if (!n) continue;
    m.crafted = Math.min(m.missing, n);
    m.missing = +(m.missing - m.crafted).toFixed(4);
  }
  bill.materials.sort((a, b) => Number(b.missing > 0) - Number(a.missing > 0) || a.name.localeCompare(b.name));
  const missingKeys = new Set(bill.materials.filter((m) => m.missing > 0).map((m) => m.key));
  for (const c of bill.crafts) c.ready = c.ingredients.length > 0 && c.ingredients.every((i) => !missingKeys.has(i.key));
  bill.totals.missing_materials = bill.materials.filter((m) => m.missing > 0).length;
  return bill;
}

/* ------------------------------------------------------------------ */
/* Ship configuration                                                  */
/* ------------------------------------------------------------------ */

export type ShipPart = {
  item_ref: string;
  name: string;
  category: string | null;
  type: string | null;
  size: number | null;
  grade: string | null;
  manufacturer: string | null;
  count: number;
  /** delivered with the ship (stock loadout) */
  stock: number;
  /** already in the inventory */
  in_inventory: number;
  /** still to get */
  need: number;
  blueprint: { id: string; name: string; owned: boolean } | null;
  shops: ShopOffer[];
  price: number | null;
  mode: "craft" | "buy";
};

export type ShipPlan = {
  ship_slug: string;
  parts: ShipPart[];
  bill: Bill;
  totals: { parts: number; to_get: number; to_craft: number; to_buy: number; buy_cost: number; unknown_price: number };
};

export async function planShip(
  userId: string,
  input: { ship_slug: string; refs: string[]; modes?: Record<string, "craft" | "buy">; ignore_stock?: boolean },
): Promise<ShipPlan> {
  const counts = new Map<string, number>();
  for (const r of input.refs) if (r) counts.set(r, (counts.get(r) ?? 0) + 1);
  const refs = [...counts.keys()];
  const inv = await loadInventory(userId);
  if (!refs.length) {
    return {
      ship_slug: input.ship_slug,
      parts: [],
      bill: await computeBill(userId, [], inv),
      totals: { parts: 0, to_get: 0, to_craft: 0, to_buy: 0, buy_cost: 0, unknown_price: 0 },
    };
  }
  const [rows, stockRow] = await Promise.all([
    q<Row>(
      `SELECT item_ref, wiki_uuid, name, category, type_label, classification_label, size, grade, manufacturer_name, shops, min_price_buy
         FROM ship_components_catalog WHERE item_ref IN (?)`,
      [refs],
    ),
    q<Row>(`SELECT loadout FROM ship_stock_loadouts WHERE ship_slug = ?`, [input.ship_slug]),
  ]);
  const stock = new Map<string, number>();
  if (!input.ignore_stock) {
    for (const e of json<Array<{ item_ref?: string | null }>>(stockRow[0]?.loadout, [])) {
      if (e?.item_ref) stock.set(e.item_ref, (stock.get(e.item_ref) ?? 0) + 1);
    }
  }
  const byRef = new Map(rows.map((r) => [String(r.item_ref), r]));
  const uuids = rows.map((r) => r.wiki_uuid).filter(Boolean) as string[];
  const canSee = await accessibleBlueprintFilter(userId);
  const bpRows = uuids.length
    ? await q<Row>(
        `SELECT b.id, b.item_name, b.output_uuid, b.is_default, b.source, b.owner_id, b.visibility,
                (SELECT 1 FROM user_blueprint_collection c WHERE c.blueprint_id = b.id AND c.user_id = ? LIMIT 1) AS owned
           FROM blueprints b WHERE b.output_uuid IN (?)`,
        [userId, uuids],
      )
    : [];
  const bpBy = new Map<string, ShipPart["blueprint"]>();
  for (const b of bpRows.filter(canSee)) {
    const k = String(b.output_uuid);
    const owned = !!b.owned || !!b.is_default;
    const prev = bpBy.get(k);
    if (!prev || (owned && !prev.owned)) bpBy.set(k, { id: String(b.id), name: String(b.item_name), owned });
  }

  const parts: ShipPart[] = refs.map((ref) => {
    const r = byRef.get(ref);
    const count = counts.get(ref) ?? 0;
    const st = Math.min(count, stock.get(ref) ?? 0);
    const name = String(r?.name ?? ref);
    const invHave = Math.min(count - st, inv.have("pcs", (r?.wiki_uuid as string | null) ?? uuidOf(ref), ref, name));
    const bp = r?.wiki_uuid ? (bpBy.get(String(r.wiki_uuid)) ?? null) : null;
    const shops = cheapest(json<Shop[]>(r?.shops, []));
    const want = input.modes?.[ref];
    const mode: ShipPart["mode"] = bp && want !== "buy" ? "craft" : "buy";
    return {
      item_ref: ref,
      name,
      category: (r?.category as string | null) ?? null,
      type: (r?.type_label as string | null) ?? (r?.classification_label as string | null) ?? null,
      size: r?.size == null ? null : num(r.size),
      grade: (r?.grade as string | null) ?? null,
      manufacturer: (r?.manufacturer_name as string | null) ?? null,
      count,
      stock: st,
      in_inventory: invHave,
      need: Math.max(0, count - st - invHave),
      blueprint: bp,
      shops,
      price: r?.min_price_buy == null ? (shops[0]?.price ?? null) : num(r.min_price_buy),
      mode,
    };
  });
  const order = ["weapons", "missiles", "systems", "propulsion"];
  parts.sort(
    (a, b) =>
      Number(b.need > 0) - Number(a.need > 0) ||
      order.indexOf(a.category ?? "") - order.indexOf(b.category ?? "") ||
      (b.size ?? 0) - (a.size ?? 0) ||
      a.name.localeCompare(b.name),
  );

  const toCraft = parts.filter((p) => p.need > 0 && p.mode === "craft");
  const toBuy = parts.filter((p) => p.need > 0 && p.mode === "buy");
  const bill = await computeBill(
    userId,
    toCraft.map((p) => ({ blueprint_id: p.blueprint!.id, qty: p.need })),
    inv,
  );
  return {
    ship_slug: input.ship_slug,
    parts,
    bill,
    totals: {
      parts: parts.reduce((s, p) => s + p.count, 0),
      to_get: parts.reduce((s, p) => s + p.need, 0),
      to_craft: toCraft.reduce((s, p) => s + p.need, 0),
      to_buy: toBuy.reduce((s, p) => s + p.need, 0),
      buy_cost: Math.round(toBuy.reduce((s, p) => s + p.need * (p.price ?? 0), 0)),
      unknown_price: toBuy.filter((p) => p.price == null).length,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Saved crafting plan (one per user)                                  */
/* ------------------------------------------------------------------ */

export type SavedPlan = { items: Array<{ blueprint_id: string; qty: number }> };

let planTable: Promise<unknown> | undefined;
function ensurePlanTable() {
  planTable ??= getPool()
    .query(
      `CREATE TABLE IF NOT EXISTS planner_plans (
         user_id CHAR(36) NOT NULL,
         data LONGTEXT NOT NULL,
         updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
         PRIMARY KEY (user_id)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`,
    )
    .catch((e) => {
      planTable = undefined;
      throw e;
    });
  return planTable;
}

export async function getPlan(userId: string): Promise<SavedPlan> {
  await ensurePlanTable();
  const [r] = await q<Row>(`SELECT data FROM planner_plans WHERE user_id = ?`, [userId]);
  const p = json<SavedPlan>(r?.data, { items: [] });
  return { items: Array.isArray(p.items) ? p.items : [] };
}

export async function savePlan(userId: string, plan: SavedPlan) {
  await ensurePlanTable();
  await getPool().query(
    `INSERT INTO planner_plans (user_id, data) VALUES (?, ?) ON DUPLICATE KEY UPDATE data = VALUES(data)`,
    [userId, JSON.stringify(plan)],
  );
}

/* ------------------------------------------------------------------ */
/* Mining reference                                                    */
/* ------------------------------------------------------------------ */

export type MiningMaterial = {
  item_ref: string;
  name: string;
  methods: BillMaterial["methods"];
  locations: MiningLocation[];
  used_in: number;
  sell: Array<{ price: number; terminal: string; where: string | null; refinery: boolean }>;
  spots: Array<{ location: string; system: string | null; method: string | null; notes: string | null }>;
};

/** All materials the wiki lists as mineable/harvestable, with locations, usage in blueprints and sell prices. */
export async function miningReference(): Promise<{ materials: MiningMaterial[]; prices: boolean; synced: number }> {
  const rows = await q<Row>(
    `SELECT item_ref, name, wiki_uuid, acquisition FROM inventory_item_catalog
      WHERE merged_into IS NULL AND acquisition IS NOT NULL`,
  );
  const usage = await q<Row>(
    `SELECT COALESCE(external_uuid, '') AS u, LOWER(item_name) AS n, COUNT(DISTINCT blueprint_id) AS c
       FROM blueprint_components GROUP BY u, n`,
  );
  const useByU = new Map<string, number>();
  const useByN = new Map<string, number>();
  for (const u of usage) {
    if (u.u) useByU.set(String(u.u), (useByU.get(String(u.u)) ?? 0) + num(u.c));
    useByN.set(String(u.n), (useByN.get(String(u.n)) ?? 0) + num(u.c));
  }

  // UEX sell prices + org mining spots (best effort, UEX may be unreachable)
  let uex: Awaited<ReturnType<typeof import("./companion/trade.server").mining>> | null = null;
  try {
    const { mining } = await import("./companion/trade.server");
    uex = await mining();
  } catch {
    uex = null;
  }
  const base = (s: string) => norm(s).replace(/\s*\((raw|ore)\)\s*$/, "").replace(/^raw\s+/, "");
  const uexBy = new Map<string, NonNullable<typeof uex>["minerals"][number]>();
  for (const m of uex?.minerals ?? []) {
    const k = base(m.mineral);
    const prev = uexBy.get(k);
    if (!prev || (m.best_sell[0]?.price ?? 0) > (prev.best_sell[0]?.price ?? 0)) uexBy.set(k, m);
  }

  const byName = new Map<string, MiningMaterial>();
  for (const r of rows) {
    const acq = json<Acq | null>(r.acquisition, null);
    const methods = {
      ship: !!acq?.mineable_ship,
      ground: !!acq?.mineable_ground,
      fps: !!acq?.mineable_fps,
      harvest: !!acq?.harvestable,
      salvage: !!acq?.salvage,
    };
    const locations = mapLocations(acq);
    if (!acq?.mineable && !methods.ship && !methods.ground && !methods.fps && !methods.harvest && !locations.length) continue;
    const name = String(r.name);
    const u = uexBy.get(base(name));
    const entry: MiningMaterial = {
      item_ref: String(r.item_ref),
      name,
      methods,
      locations,
      used_in: (r.wiki_uuid ? useByU.get(String(r.wiki_uuid)) : 0) || useByN.get(norm(name)) || 0,
      sell: u?.best_sell ?? [],
      spots: u?.spots ?? [],
    };
    const prev = byName.get(norm(name));
    if (!prev || entry.locations.length > prev.locations.length) byName.set(norm(name), entry);
  }
  const materials = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { materials, prices: !!uex, synced: rows.length };
}

/* ------------------------------------------------------------------ */
/* Builds + companion overlay                                          */
/* ------------------------------------------------------------------ */

export async function listBuilds(userId: string) {
  const rows = await q<Row>(
    `SELECT b.id, b.name, b.ship_slug, b.slots, b.updated_at, s.name AS ship_name
       FROM ship_loadout_builds b LEFT JOIN ship_catalog s ON s.slug = b.ship_slug
      WHERE b.user_id = ? ORDER BY b.updated_at DESC LIMIT 200`,
    [userId],
  );
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    ship_slug: String(r.ship_slug),
    ship_name: (r.ship_name as string | null) ?? String(r.ship_slug),
    refs: json<Array<{ item_ref?: string | null }>>(r.slots, [])
      .map((x) => x?.item_ref)
      .filter((x): x is string => !!x),
    updated_at: String(r.updated_at),
  }));
}

/** Crafting plan with bill for the overlay; `here` = readable current location for highlighting. */
export async function companionCrafting(userId: string) {
  const plan = await getPlan(userId);
  const bill = await computeBill(userId, plan.items);
  const names = new Map(bill.crafts.map((c) => [c.blueprint_id, c]));
  return {
    items: plan.items
      .filter((i) => names.has(i.blueprint_id))
      .map((i) => ({ ...i, name: names.get(i.blueprint_id)!.name, owned: names.get(i.blueprint_id)!.owned, ready: names.get(i.blueprint_id)!.ready })),
    bill,
  };
}

export async function companionCraftingOp(userId: string, body: Record<string, unknown>) {
  const plan = await getPlan(userId);
  const id = String(body.blueprint_id ?? "").slice(0, 64);
  const qty = Math.max(0, Math.min(999, Math.floor(Number(body.qty) || 0)));
  let items = plan.items;
  switch (body.op) {
    case "qty":
      items = qty ? items.map((i) => (i.blueprint_id === id ? { ...i, qty } : i)) : items.filter((i) => i.blueprint_id !== id);
      break;
    case "remove":
      items = items.filter((i) => i.blueprint_id !== id);
      break;
    case "clear":
      items = [];
      break;
    case "add_build": {
      const b = (await listBuilds(userId)).find((x) => x.id === String(body.build_id ?? ""));
      if (!b) throw Object.assign(new Error("Konfiguration nicht gefunden"), { status: 404 });
      const sp = await planShip(userId, { ship_slug: b.ship_slug, refs: b.refs });
      for (const p of sp.parts) {
        if (p.need <= 0 || p.mode !== "craft" || !p.blueprint) continue;
        const hit = items.find((i) => i.blueprint_id === p.blueprint!.id);
        if (hit) hit.qty = Math.min(999, hit.qty + p.need);
        else items.push({ blueprint_id: p.blueprint.id, qty: p.need });
      }
      break;
    }
    default:
      throw Object.assign(new Error("Unbekannte Aktion"), { status: 400 });
  }
  await savePlan(userId, { items: items.slice(0, 200) });
  return companionCrafting(userId);
}

/** Ship builds with their parts summary for the overlay. */
export async function companionShips(userId: string, buildId: string | null) {
  const builds = await listBuilds(userId);
  const sel = builds.find((b) => b.id === buildId) ?? builds[0] ?? null;
  const plan = sel ? await planShip(userId, { ship_slug: sel.ship_slug, refs: sel.refs }) : null;
  return {
    builds: builds.map(({ refs: _r, ...b }) => b),
    selected: sel?.id ?? null,
    parts: plan?.parts ?? [],
    totals: plan?.totals ?? null,
    bill_totals: plan?.bill.totals ?? null,
  };
}
