// Energie, Kühlung und Signaturen nach dem Ressourcen-Netz (ab 4.0).
// Datenbasis sind die Spieldaten (scunpacked ship-items / ships.json), nicht
// die Wiki-Rohdaten. Das Modell rechnet so wie ScDataDumper die Schiffswerte
// ausweist; gegen alle Werksausstattungen geprüft (siehe Test-Skript).
//
//  - Energie: Kraftwerke liefern Segmente (Pips), Verbraucher brauchen min/max.
//    Waffen ziehen höchstens so viel, wie der Waffen-Pool des Schiffs fasst.
//  - Kühlung: Kühler liefern Kühlmittel; Verbraucher (außer Waffen/Kühler)
//    brauchen ihren Max-Wert, das Kraftwerk so viel, wie Energie gebraucht wird.
//  - EM: Max-EM je Komponente; Kraftwerk anteilig je genutztem Segment,
//    Waffen anteilig nach Pool-Auslastung.
//  - IR: IR der Kühler anteilig zur Kühlmittel-Auslastung.

export type ResInfo = {
  pMin: number;
  pMax: number;
  pGen: number;
  cMax: number;
  cGen: number;
  emMin: number;
  emMax: number;
  ir: number;
};

export type ShipPower = {
  /** Energie-Segmente der Werks-Kraftwerke laut Spieldaten. */
  gen: number;
  /** Summe der Nennleistung der Werks-Kraftwerke (zum Hochrechnen). */
  stockPpGen: number;
  /** WeaponGun: Energie-Segmente des Waffen-Pools; Shield: Anzahl gleichzeitig aktiver Schildgeneratoren. */
  pools: { WeaponGun?: number; Shield?: number };
  /** Signatur-Multiplikatoren der Panzerung. */
  emMul?: number;
  irMul?: number;
  /** Nicht austauschbare Verbraucher (Flugsteuerung, Lebenserhaltung, …). */
  fixedPower: Record<string, number>;
  fixedCool: Record<string, number>;
  fixedEm: Record<string, number>;
  /** Referenzwerte der Werksausstattung (Normalflug). */
  ref?: { power?: number; cooling?: number; coolGen?: number; em?: number; ir?: number };
  /** Referenzwerte im Quantum-Flug. */
  refQt?: { power?: number; cooling?: number; em?: number; ir?: number };
};

export type ResGroup = "WeaponGun" | "Shield" | "Cooler" | "Radar" | "QuantumDrive" | "PowerPlant";
export type ResPart = { group: ResGroup; res: ResInfo | null | undefined };
export type ResMode = "scm" | "qt";

export type ResourceModel = {
  /** verfügbare Energie-Segmente */
  gen: number;
  /** maximaler Bedarf aller eingeschalteten Verbraucher */
  demand: number;
  /** Bedarf je Gruppe (inkl. "Fest") */
  demandBy: Record<string, number>;
  coolGen: number;
  coolUsed: number;
  coolBy: Record<string, number>;
  em: number;
  emBy: Record<string, number>;
  ir: number;
  /** Teile ohne Spieldaten (Werte unvollständig) */
  missing: number;
};

const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);

export function resourceModel(parts: ResPart[], ship: ShipPower | null | undefined, mode: ResMode = "scm"): ResourceModel {
  const all = (g: ResGroup) => parts.filter((p) => p.group === g && p.res).map((p) => p.res as ResInfo);
  // Nur so viele Schildgeneratoren laufen wie der Schild-Pool erlaubt (die stärksten).
  const shieldPool = ship?.pools?.Shield ?? 0;
  const by = (g: ResGroup) =>
    g === "Shield" && shieldPool > 0 ? [...all(g)].sort((a, b) => b.pMax - a.pMax).slice(0, shieldPool) : all(g);
  const missing = parts.filter((p) => !p.res).length;
  const pps = by("PowerPlant");
  const ppGen = sum(pps.map((r) => r.pGen));
  const gen = ship && ship.stockPpGen > 0 && ship.gen > 0 ? (ship.gen * ppGen) / ship.stockPpGen : ppGen;

  const on = (g: ResGroup) => (g === "Shield" || g === "WeaponGun" ? mode === "scm" : g === "QuantumDrive" ? mode === "qt" : true);

  const weapons = by("WeaponGun");
  const wRaw = sum(weapons.map((r) => r.pMax));
  const pool = ship?.pools?.WeaponGun ?? 0;
  const wPower = on("WeaponGun") ? (pool > 0 ? Math.min(wRaw, pool) : wRaw) : 0;

  const demandBy: Record<string, number> = { WeaponGun: wPower };
  for (const g of ["Shield", "Cooler", "Radar", "QuantumDrive"] as ResGroup[]) {
    demandBy[g] = on(g) ? sum(by(g).map((r) => r.pMax)) : 0;
  }
  demandBy.Fest = sum(Object.values(ship?.fixedPower ?? {}));
  const demand = sum(Object.values(demandBy));

  const coolGen = sum(by("Cooler").map((r) => r.cGen));
  const coolBy: Record<string, number> = {};
  for (const g of ["Shield", "Radar", "QuantumDrive"] as ResGroup[]) coolBy[g] = on(g) ? sum(by(g).map((r) => r.cMax)) : 0;
  coolBy.PowerPlant = demand;
  coolBy.Fest = sum(Object.values(ship?.fixedCool ?? {}));
  const coolUsed = sum(Object.values(coolBy));

  const emBy: Record<string, number> = {};
  emBy.WeaponGun = wRaw > 0 ? sum(weapons.map((r) => r.emMax)) * (wPower / wRaw) : 0;
  for (const g of ["Shield", "Cooler", "Radar", "QuantumDrive"] as ResGroup[]) emBy[g] = on(g) ? sum(by(g).map((r) => r.emMax)) : 0;
  emBy.PowerPlant = gen > 0 ? (sum(pps.map((r) => r.emMax)) / gen) * demand : 0;
  const emMul = ship?.emMul ?? 1;
  for (const k of Object.keys(emBy)) emBy[k] *= emMul;
  emBy.Fest = sum(Object.values(ship?.fixedEm ?? {}));
  const em = sum(Object.values(emBy));

  const coolerIr = sum(by("Cooler").map((r) => r.ir));
  const ir = coolGen > 0 ? coolerIr * (coolUsed / coolGen) * (ship?.irMul ?? 1) : 0;

  return { gen, demand, demandBy, coolGen, coolUsed, coolBy, em, emBy, ir, missing };
}

/** Kategorie eines Editor-Slots → Ressourcen-Gruppe (Raketen zählen nicht). */
export function resGroupOf(category: string): ResGroup | null {
  switch (category) {
    case "Weapons":
      return "WeaponGun";
    case "Shield Generators":
      return "Shield";
    case "Coolers":
      return "Cooler";
    case "Radar":
      return "Radar";
    case "Quantum Drives":
      return "QuantumDrive";
    case "Power Plants":
      return "PowerPlant";
    default:
      return null;
  }
}

/** Ressourcen-Werte eines Spieldaten-Items (ship-items.json → stdItem). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function resFromStdItem(sd: any): ResInfo | null {
  const rn = sd?.ResourceNetwork;
  if (!rn) return null;
  const u = rn.Usage ?? {};
  const g = rn.Generation ?? {};
  const em = sd?.Emission?.Em ?? {};
  const r = (v: unknown) => {
    const x = typeof v === "number" ? v : Number(v);
    return Number.isFinite(x) ? Math.round(x * 1000) / 1000 : 0;
  };
  const irv = sd?.Emission?.Ir;
  return {
    pMin: r(u.Power?.Minimum),
    pMax: r(u.Power?.Maximum),
    pGen: r(g.Power),
    cMax: r(u.Coolant?.Maximum),
    cGen: r(g.Coolant),
    emMin: r(em.Minimum),
    emMax: r(em.Maximum),
    ir: r(typeof irv === "object" && irv ? irv.Maximum : irv),
  };
}

const EDITOR_GROUPS = new Set(["WeaponGun", "Shield", "Cooler", "Radar", "QuantumDrive", "PowerPlant"]);
const pick = (o: Record<string, number> | null | undefined) =>
  Object.fromEntries(Object.entries(o ?? {}).filter(([k, v]) => !EDITOR_GROUPS.has(k) && typeof v === "number" && v > 0));

/** Schiffsweite Energie-Daten aus ships.json (Power/Cooling/Emission/PowerPools). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function shipPowerFrom(ship: any, stdOf: (cls: string) => any): ShipPower | null {
  const P = ship?.Power;
  if (!P || typeof P.GenerationSegments !== "number") return null;
  const C = ship.Cooling ?? {};
  const E = ship.Emission ?? {};
  const ppPorts: Array<{ ClassName?: string }> = ship.Systems?.PowerPlants?.Ports ?? [];
  const poolSize = ship.PowerPools?.WeaponGun?.Size;
  const shieldPool = ship.PowerPools?.Shield?.Size;
  const armor = ship.Systems?.Armors?.Ports?.[0]?.ClassName;
  const sig = armor ? stdOf(armor)?.Armor?.SignalMultipliers : null;
  const pools: ShipPower["pools"] = {};
  if (typeof poolSize === "number" && poolSize > 0) pools.WeaponGun = poolSize;
  if (typeof shieldPool === "number" && shieldPool > 0) pools.Shield = shieldPool;
  return {
    gen: P.GenerationSegments,
    stockPpGen: sum(ppPorts.map((p) => (p.ClassName ? (resFromStdItem(stdOf(p.ClassName))?.pGen ?? 0) : 0))),
    pools,
    emMul: typeof sig?.Electromagnetic === "number" ? sig.Electromagnetic : 1,
    irMul: typeof sig?.Infrared === "number" ? sig.Infrared : 1,
    fixedPower: pick(P.UsedSegmentsGrouped),
    fixedCool: pick(C.UsedSegmentsShieldsGrouped),
    fixedEm: pick(E.EmGroupsShields),
    ref: {
      power: P.UsedSegmentsShields,
      cooling: C.UsedSegmentsShields,
      coolGen: C.GenerationSegments,
      em: E.EmShields,
      ir: E.IrShields,
    },
    refQt: {
      power: P.UsedSegmentsQuantum,
      cooling: C.UsedSegmentsQuantum,
      em: E.EmQuantum,
      ir: E.IrQuantum,
    },
  };
}
