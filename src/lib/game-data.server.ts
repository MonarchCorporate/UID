// Patch-Wächter und Daten-Gesundheit.
//
// - Prüft stündlich die aktuelle Spielversion (Star-Citizen-Wiki + UEX).
// - Sobald das Wiki Daten für einen neuen Patch liefert, laufen alle
//   Katalog-Syncs sofort nacheinander im Server (nicht über HTTP, damit
//   kein Gateway-Timeout dazwischenfunkt). Was neu dazugekommen ist, wird
//   als Patch-Eintrag gespeichert und im Backoffice angezeigt.
// - Prüft stündlich, ob jede Quelle frisch ist, und meldet Ausfälle per
//   Discord-Bot in den eingestellten Admin-Channel.
import type { RowDataPacket } from "mysql2/promise";
import { getPool } from "@/lib/db/pool.server";

const WIKI_VERSION_URL = "https://api.star-citizen.wiki/api/game-versions/default";
const UEX_VERSION_URL = "https://api.uexcorp.space/2.0/game_versions";

export type GameVersion = {
  live: string | null;
  ptu: string | null;
  wiki_code: string | null;
  wiki_released_at: string | null;
  checked_at: string;
};

export type PatchEvent = {
  version: string;
  wiki_code: string | null;
  detected_at: string;
  finished_at: string | null;
  status: "running" | "done" | "failed";
  steps: { key: string; label: string; ok: boolean; note?: string; ms: number }[];
  before: Record<string, number>;
  after: Record<string, number>;
  added: { ships: string[]; components: string[]; blueprints: string[] };
};

export type SourceHealth = {
  key: string;
  label: string;
  count: number;
  last: string | null;
  stale: boolean;
};

const STALE_HOURS = 36;

// ------------------------------------------------------------ settings ---

export async function getSetting<T>(key: string): Promise<T | null> {
  const [rows] = await getPool().query<RowDataPacket[]>("SELECT value FROM app_settings WHERE `key` = ?", [key]);
  if (!rows[0]) return null;
  try {
    return JSON.parse(rows[0].value as string) as T;
  } catch {
    return rows[0].value as unknown as T;
  }
}

export async function setSetting(key: string, value: unknown) {
  const v = typeof value === "string" ? value : JSON.stringify(value);
  await getPool().query(
    "INSERT INTO app_settings (`key`, value, updated_at) VALUES (?, ?, UTC_TIMESTAMP(6)) ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)",
    [key, v],
  );
}

// ------------------------------------------------------------- health ---

const SOURCES: { key: string; label: string; sql: string }[] = [
  { key: "ships", label: "Schiffe", sql: "SELECT COUNT(*) n, MAX(synced_at) last FROM ship_catalog" },
  { key: "prices", label: "Schiffspreise", sql: "SELECT COUNT(*) n, MAX(price_synced_at) last FROM ship_catalog" },
  { key: "components", label: "Komponenten", sql: "SELECT COUNT(*) n, MAX(last_synced_at) last FROM ship_components_catalog" },
  { key: "items", label: "Items", sql: "SELECT COUNT(*) n, MAX(last_synced_at) last FROM inventory_item_catalog WHERE source = 'wiki'" },
  { key: "blueprints", label: "Blueprints", sql: "SELECT COUNT(*) n, MAX(updated_at) last FROM blueprints WHERE source = 'wiki'" },
  { key: "game_files", label: "Spieldaten (Slots & Werksausstattung)", sql: "SELECT COUNT(*) n, MAX(synced_at) last FROM ship_game_files" },
  { key: "loadouts", label: "Standard-Loadouts", sql: "SELECT COUNT(*) n, MAX(updated_at) last FROM ship_stock_loadouts" },
  { key: "sccrafter", label: "SCCrafter-Rezepte", sql: "SELECT COALESCE(MAX(CAST(JSON_EXTRACT(value, '$.matched') AS UNSIGNED)), 0) n, MAX(updated_at) last FROM app_settings WHERE `key` = 'sccrafter_state'" },
  { key: "materials", label: "Material-Fundorte", sql: "SELECT COUNT(*) n, MAX(sources_fetched_at) last FROM inventory_item_catalog WHERE sources_fetched_at IS NOT NULL" },
];

const toIso = (v: unknown) => (v ? String(v).replace(" ", "T") + (String(v).includes("+") ? "" : "Z") : null);

export async function sourceHealth(): Promise<SourceHealth[]> {
  const out: SourceHealth[] = [];
  for (const s of SOURCES) {
    const [rows] = await getPool().query<RowDataPacket[]>(s.sql);
    const last = toIso(rows[0]?.last);
    const age = last ? (Date.now() - new Date(last).getTime()) / 3_600_000 : Infinity;
    out.push({ key: s.key, label: s.label, count: Number(rows[0]?.n ?? 0), last, stale: age > STALE_HOURS });
  }
  return out;
}

async function counts(): Promise<Record<string, number>> {
  const h = await sourceHealth();
  return Object.fromEntries(h.filter((x) => x.key !== "prices").map((x) => [x.key, x.count]));
}

// ------------------------------------------------------------ discord ---

async function alert(title: string, description: string, color = 0x22d3ee) {
  const channelId = await getSetting<string>("data_alert_channel_id");
  if (!channelId || !process.env.DISCORD_BOT_TOKEN) return;
  try {
    const { postEmbed } = await import("@/lib/discord.server");
    await postEmbed(String(channelId), {
      title,
      description: description.slice(0, 3900),
      color,
      footer: { text: "UID Backoffice · Datenwächter" },
      timestamp: new Date().toISOString(),
    } as never);
  } catch (e) {
    console.error("[game-data] Discord-Meldung fehlgeschlagen:", e);
  }
}

// ------------------------------------------------------- version check ---

async function fetchJson(url: string) {
  const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

export async function fetchGameVersion(): Promise<GameVersion> {
  const [wiki, uex] = await Promise.allSettled([fetchJson(WIKI_VERSION_URL), fetchJson(UEX_VERSION_URL)]);
  const w = wiki.status === "fulfilled" ? (wiki.value?.data ?? null) : null;
  const u = uex.status === "fulfilled" ? (uex.value?.data ?? null) : null;
  const wikiCode: string | null = w?.code ?? null;
  return {
    live: u?.live ?? (wikiCode ? wikiCode.split("-")[0] : null),
    ptu: u?.ptu ?? null,
    wiki_code: wikiCode,
    wiki_released_at: w?.released_at ?? null,
    checked_at: new Date().toISOString(),
  };
}

let patchRunning = false;

/** Stündlich: neue Spielversion erkennen und bei neuen Wiki-Daten alles synchronisieren. */
export async function checkForNewPatch(opts: { force?: boolean } = {}): Promise<{ changed: boolean; version: GameVersion }> {
  const current = await fetchGameVersion();
  const stored = await getSetting<GameVersion>("game_version");
  await setSetting("game_version", current);

  const wikiChanged = !!current.wiki_code && current.wiki_code !== stored?.wiki_code;
  const liveChanged = !!current.live && current.live !== stored?.live;
  if (!opts.force && (!stored || (!wikiChanged && !liveChanged))) {
    return { changed: false, version: current };
  }
  if (!opts.force && liveChanged && !wikiChanged) {
    // Neuer Patch live, aber das Wiki hat noch keine Daten dafür: nur melden.
    await alert(
      `Patch ${current.live} ist live`,
      `Die Wiki-Daten stehen noch auf ${current.wiki_code ?? "?"}. Sobald sie aktualisiert sind, gleicht das Backoffice alle Kataloge automatisch ab.`,
    );
    return { changed: true, version: current };
  }
  if (patchRunning) return { changed: true, version: current };
  void runPatchSync(current).catch((e) => console.error("[game-data] Patch-Sync fehlgeschlagen", e));
  return { changed: true, version: current };
}

async function newNames(sql: string, since: string): Promise<string[]> {
  const [rows] = await getPool().query<RowDataPacket[]>(sql, [since.replace("T", " ").replace("Z", "")]);
  return rows.map((r) => String(r.name)).filter(Boolean);
}

/** All catalog syncs in dependency order (keys match SOURCES). */
function syncSteps(): { key: string; label: string; run: () => Promise<unknown> }[] {
  return [
    { key: "ships", label: "Schiffskatalog", run: async () => (await import("@/lib/ship-catalog.functions")).runShipCatalogSyncAll() },
    { key: "components", label: "Schiffskomponenten", run: async () => (await import("@/lib/ship-components-sync.server")).syncAllShipComponents() },
    { key: "items", label: "Items", run: async () => (await import("@/lib/items-wiki-sync.server")).syncWikiItemsAll() },
    { key: "blueprints", label: "Blueprints & Missionen", run: async () => (await import("@/lib/blueprints-sync.server")).runWikiBlueprintSync() },
    { key: "sccrafter", label: "SCCrafter-Rezepte", run: async () => (await import("@/lib/sccrafter-sync.server")).runSCCrafterSync() },
    { key: "game_files", label: "Spieldaten (Slots & Werksausstattung)", run: async () => (await import("@/lib/game-files.server")).runGameFilesSync() },
    { key: "prices", label: "Schiffspreise", run: async () => (await import("@/lib/ship-prices-sync.server")).runShipPriceSync() },
    { key: "loadouts", label: "Standard-Loadouts", run: async () => (await import("@/lib/stock-loadouts-wiki.server")).runStockLoadoutWikiSync({ onlyMissing: false }) },
    {
      key: "materials",
      label: "Material-Fundorte",
      run: async () => {
        const m = await import("@/lib/materials.functions");
        await m.runMineableSync();
        return m.runMaterialSourcesSync();
      },
    },
  ];
}

/**
 * Fills empty or stale catalogs. The nightly jobs only fire inside a short
 * window, so a fresh database (or an app that was asleep at night) would stay
 * empty; this runs every hour and shortly after start instead. A source that
 * failed is retried at most every 3 hours so an unreachable API is not hammered.
 */
let autofillRunning = false;
export async function ensureCatalogs(): Promise<{ ran: string[]; skipped?: string }> {
  if (patchRunning || autofillRunning) return { ran: [], skipped: "läuft bereits" };
  autofillRunning = true;
  try {
    const health = await sourceHealth();
    const due = new Set(health.filter((h) => h.count === 0 || h.stale).map((h) => h.key));
    if (!due.size) return { ran: [] };
    const state = (await getSetting<Record<string, { at: string; ok: boolean; note?: string }>>("catalog_autofill")) ?? {};
    const ran: string[] = [];
    for (const step of syncSteps()) {
      if (!due.has(step.key)) continue;
      const last = state[step.key];
      if (last && !last.ok && Date.now() - new Date(last.at).getTime() < 3 * 3_600_000) continue;
      try {
        await step.run();
        state[step.key] = { at: new Date().toISOString(), ok: true };
      } catch (e) {
        state[step.key] = { at: new Date().toISOString(), ok: false, note: e instanceof Error ? e.message.slice(0, 200) : String(e) };
        console.error(`[autofill] ${step.key}:`, state[step.key].note);
      }
      ran.push(step.key);
      await setSetting("catalog_autofill", state);
    }
    return { ran };
  } finally {
    autofillRunning = false;
  }
}

export async function runPatchSync(version: GameVersion): Promise<PatchEvent> {
  patchRunning = true;
  const detectedAt = new Date().toISOString();
  const event: PatchEvent = {
    version: version.live ?? version.wiki_code ?? "unbekannt",
    wiki_code: version.wiki_code,
    detected_at: detectedAt,
    finished_at: null,
    status: "running",
    steps: [],
    before: await counts(),
    after: {},
    added: { ships: [], components: [], blueprints: [] },
  };
  const history = (await getSetting<PatchEvent[]>("game_patch_history")) ?? [];
  const save = () => setSetting("game_patch_history", [event, ...history].slice(0, 12));
  await save();

  const steps = syncSteps();

  try {
    for (const s of steps) {
      const t0 = Date.now();
      try {
        await s.run();
        event.steps.push({ key: s.key, label: s.label, ok: true, ms: Date.now() - t0 });
      } catch (e) {
        event.steps.push({ key: s.key, label: s.label, ok: false, note: e instanceof Error ? e.message.slice(0, 200) : String(e), ms: Date.now() - t0 });
      }
      await save();
    }
    event.after = await counts();
    event.added = {
      ships: await newNames("SELECT name FROM ship_catalog WHERE created_at >= ? ORDER BY name LIMIT 40", detectedAt),
      components: await newNames("SELECT name FROM ship_components_catalog WHERE created_at >= ? ORDER BY name LIMIT 40", detectedAt),
      blueprints: await newNames("SELECT item_name AS name FROM blueprints WHERE created_at >= ? ORDER BY item_name LIMIT 40", detectedAt),
    };
    event.status = event.steps.every((s) => s.ok) ? "done" : "failed";
  } finally {
    event.finished_at = new Date().toISOString();
    await save();
    patchRunning = false;
  }

  const diff = Object.keys(event.after)
    .map((k) => ({ k, d: (event.after[k] ?? 0) - (event.before[k] ?? 0) }))
    .filter((x) => x.d !== 0)
    .map((x) => `• ${labelFor(x.k)}: ${x.d > 0 ? "+" : ""}${x.d}`)
    .join("\n");
  const failed = event.steps.filter((s) => !s.ok).map((s) => `• ${s.label}: ${s.note}`).join("\n");
  await alert(
    `Daten für Patch ${event.version} übernommen`,
    `${diff || "Keine neuen Einträge."}${event.added.ships.length ? `\n\nNeue Schiffe: ${event.added.ships.slice(0, 12).join(", ")}` : ""}${failed ? `\n\nFehlgeschlagen:\n${failed}` : ""}`,
    failed ? 0xf59e0b : 0x22d3ee,
  );
  return event;
}

function labelFor(key: string) {
  return SOURCES.find((s) => s.key === key)?.label ?? key;
}

/** Stündlich: veraltete Quellen einmal pro Tag melden. */
export async function checkDataHealth() {
  const h = await sourceHealth();
  const stale = h.filter((s) => s.stale);
  if (!stale.length) return { ok: true, stale: [] };
  const lastAlert = await getSetting<string>("data_health_alerted_at");
  if (lastAlert && Date.now() - new Date(lastAlert).getTime() < 20 * 3_600_000) return { ok: false, stale };
  await setSetting("data_health_alerted_at", new Date().toISOString());
  await alert(
    "Datenquellen veraltet",
    stale
      .map((s) => `• ${s.label}: ${s.last ? `zuletzt ${new Date(s.last).toLocaleString("de-DE", { timeZone: "Europe/Berlin" })}` : "noch nie"} aktualisiert`)
      .join("\n") + "\n\nBitte unter Admin → Datenquellen prüfen.",
    0xef4444,
  );
  return { ok: false, stale };
}

// ------------------------------------------------------- data quality ---

export type DataQuality = {
  game_files: { version: string | null; ok: boolean; at: string | null; note?: string; live: string | null };
  ships: { total: number; game_files: number; fleetyards_only: number; no_slots: number };
  stock_unresolved: { slots: number; examples: string[] };
  blueprints: { total: number; without_ingredients: number; ingredients_unlinked: number };
  materials: { used: number; without_source: number };
  issues: string[];
};

/**
 * Counts gaps instead of "last updated" timestamps, so a sync that ran but
 * delivered half the data shows up as a problem.
 */
export async function dataQuality(): Promise<DataQuality> {
  const one = async (sql: string) => {
    try {
      const [rows] = await getPool().query<RowDataPacket[]>(sql);
      return rows[0] ?? {};
    } catch {
      return {} as RowDataPacket;
    }
  };
  const gf = (await getSetting<{ version: string | null; ok: boolean; at: string; note?: string; unresolved_items?: string[] }>("game_files_state")) ?? null;
  const gv = await getSetting<GameVersion>("game_version");
  const ships = await one(`SELECT COUNT(*) total,
      SUM(hardpoints LIKE '%"source":"game_files"%') gf,
      SUM(hardpoints NOT LIKE '%"source":"game_files"%' AND hardpoints NOT IN ('[]', '')) fy,
      SUM(hardpoints IN ('[]', '')) none
    FROM ship_catalog`);
  const unresolved = await one("SELECT COALESCE(SUM(unresolved), 0) n FROM ship_game_files");
  const bps = await one(`SELECT COUNT(*) total,
      SUM(NOT EXISTS (SELECT 1 FROM blueprint_components c WHERE c.blueprint_id = b.id)) empty
    FROM blueprints b WHERE b.source = 'wiki'`);
  const unlinked = await one(`SELECT COUNT(*) n FROM blueprint_components c
      JOIN blueprints b ON b.id = c.blueprint_id AND b.source = 'wiki'
     WHERE c.item_ref IS NULL OR c.item_ref = ''`);
  const mats = await one(`SELECT COUNT(DISTINCT c.item_ref) used,
      COUNT(DISTINCT CASE WHEN (i.acquisition IS NULL OR i.acquisition IN ('null', '{}'))
                           AND (i.shops IS NULL OR i.shops IN ('[]', 'null')) THEN c.item_ref END) nosrc
    FROM blueprint_components c
    LEFT JOIN inventory_item_catalog i ON i.item_ref = c.item_ref
   WHERE c.unit = 'scu' AND c.item_ref IS NOT NULL`);

  const n = (v: unknown) => Number(v ?? 0) || 0;
  const q: DataQuality = {
    game_files: { version: gf?.version ?? null, ok: !!gf?.ok, at: gf?.at ?? null, note: gf?.note, live: gv?.live ?? null },
    ships: { total: n(ships.total), game_files: n(ships.gf), fleetyards_only: n(ships.fy), no_slots: n(ships.none) },
    stock_unresolved: { slots: n(unresolved.n), examples: (gf?.unresolved_items ?? []).slice(0, 25) },
    blueprints: { total: n(bps.total), without_ingredients: n(bps.empty), ingredients_unlinked: n(unlinked.n) },
    materials: { used: n(mats.used), without_source: n(mats.nosrc) },
    issues: [],
  };
  const issues = q.issues;
  if (!gf) issues.push("Spieldaten wurden noch nie importiert.");
  else if (!gf.ok) issues.push(`Letzter Spieldaten-Import fehlgeschlagen: ${gf.note ?? "unbekannt"}`);
  if (gf?.version && q.game_files.live && !gf.version.startsWith(q.game_files.live))
    issues.push(`Spieldaten stehen auf ${gf.version}, live ist ${q.game_files.live}. Das Datenpaket wird meist wenige Tage nach einem Patch aktualisiert.`);
  if (q.ships.no_slots) issues.push(`${q.ships.no_slots} Schiffe ohne Slots (meist Konzeptschiffe oder Bodenfahrzeuge).`);
  if (q.stock_unresolved.slots) issues.push(`${q.stock_unresolved.slots} Werks-Bauteile fehlen im Komponentenkatalog (Komponenten-Sync ausführen).`);
  if (q.blueprints.without_ingredients) issues.push(`${q.blueprints.without_ingredients} Blueprints ohne Zutaten.`);
  if (q.materials.without_source) issues.push(`${q.materials.without_source} von ${q.materials.used} Materialien ohne Fundort/Shop.`);
  return q;
}
