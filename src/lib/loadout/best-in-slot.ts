// "Best in slot": ranks compatible components for a slot by a goal
// (e.g. burst DPS for guns, HP for shields) using the same stat functions
// the editor uses for its totals. Pure, client-safe.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { weaponStats, missileStats } from "./domain/stats/weapons";
import { shieldStats } from "./domain/stats/shields";
import { powerGeneration, powerDraw } from "./domain/stats/power";
import { coolingRate } from "./domain/stats/cooling";
import { quantumStats } from "./domain/stats/quantum";

export type Goal = {
  key: string;
  label: string;
  unit?: string;
  /** "high" = more is better, "low" = less is better */
  better: "high" | "low";
  value: (raw: any) => number;
};

const num = (v: unknown) => {
  const x = typeof v === "number" ? v : Number(v);
  return Number.isFinite(x) ? x : 0;
};

/** Spieldaten-Werte (Energie/Kühlung/Signatur), vom Server an raw gehängt. */
const res = (r: any) => (r?.__res ?? {}) as { pMax?: number; pGen?: number; cGen?: number; emMax?: number; ir?: number };
const emGoal: Goal = { key: "em", label: "EM-Signatur", better: "low", value: (r) => num(res(r).emMax) };
const pwrGoal: Goal = { key: "pwr", label: "Energie", better: "low", value: (r) => num(res(r).pMax) || powerDraw(r) };

const GOALS: Record<string, Goal[]> = {
  WeaponGun: [
    { key: "dps", label: "Burst-DPS", better: "high", value: (r) => weaponStats(r).burstDps },
    { key: "alpha", label: "Alpha", better: "high", value: (r) => weaponStats(r).alpha },
    { key: "range", label: "Reichweite", unit: "m", better: "high", value: (r) => weaponStats(r).range },
    {
      key: "eff",
      label: "DPS je Energie",
      better: "high",
      value: (r) => {
        const s = weaponStats(r);
        const p = num(res(r).pMax) || s.power;
        return p > 0 ? s.burstDps / p : 0;
      },
    },
    pwrGoal,
    emGoal,
  ],
  Missile: [{ key: "dmg", label: "Schaden", better: "high", value: (r) => missileStats(r).damage }],
  MissileLauncher: [
    { key: "count", label: "Anzahl Raketen", better: "high", value: (r) => num(r?.missile_rack?.missile_count) },
    { key: "size", label: "Raketengröße", better: "high", value: (r) => num(r?.missile_rack?.missile_size) },
  ],
  Shield: [
    { key: "hp", label: "Schild-HP", better: "high", value: (r) => shieldStats(r).hp },
    { key: "regen", label: "Regeneration", unit: "hp/s", better: "high", value: (r) => shieldStats(r).regen },
    pwrGoal,
    emGoal,
  ],
  PowerPlant: [
    { key: "gen", label: "Leistung", better: "high", value: (r) => num(res(r).pGen) || powerGeneration(r) },
    emGoal,
  ],
  Cooler: [
    { key: "cool", label: "Kühlleistung", better: "high", value: (r) => num(res(r).cGen) || coolingRate(r) },
    { key: "draw", label: "Energiebedarf", better: "low", value: (r) => num(res(r).pMax) || powerDraw(r) },
    emGoal,
    { key: "ir", label: "IR-Signatur", better: "low", value: (r) => num(res(r).ir) },
  ],
  QuantumDrive: [
    { key: "speed", label: "QT-Geschwindigkeit", better: "high", value: (r) => quantumStats(r).quantumSpeed },
    { key: "spool", label: "Spool-Zeit", unit: "s", better: "low", value: (r) => quantumStats(r).spoolTime },
    { key: "fuel", label: "Verbrauch", better: "low", value: (r) => quantumStats(r).fuelPerKm },
    pwrGoal,
    emGoal,
  ],
  Radar: [
    {
      key: "sens",
      label: "Empfindlichkeit",
      better: "high",
      value: (r) => {
        const s = r?.radar?.sensitivity ?? {};
        return num(s.infrared) + num(s.electromagnetic) + num(s.cross_section);
      },
    },
    { key: "cooldown", label: "Cooldown", unit: "s", better: "low", value: (r) => num(r?.radar?.cooldown) },
    pwrGoal,
    emGoal,
  ],
};

export function goalsFor(expectedType: string | null | undefined): Goal[] {
  return GOALS[expectedType ?? ""] ?? [];
}

export type Ranked<T> = { item: T; value: number; pct: number; best: boolean };

/**
 * Sorts best first. Ties on the goal are broken by the type's other goals
 * (e.g. equal shield HP → higher regen wins). Items without a value go last
 * (unknown is never "best"). `pct` is relative to the best value (100 = best).
 */
export function rank<T extends { raw?: unknown }>(
  items: T[],
  goal: Goal | undefined,
  tiebreak: Goal[] = [],
): Ranked<T>[] {
  if (!goal) return items.map((item) => ({ item, value: 0, pct: 0, best: false }));
  const order = [goal, ...tiebreak.filter((g) => g.key !== goal.key)];
  const scored = items.map((item) => ({ item, vals: order.map((g) => g.value(item.raw ?? null)) }));
  const known = scored.filter((s) => s.vals[0] > 0);
  const unknown = scored.filter((s) => !(s.vals[0] > 0));
  const cmp = (a: number[], b: number[]) => {
    for (let i = 0; i < order.length; i++) {
      const x = a[i] || 0;
      const y = b[i] || 0;
      if (x === y) continue;
      if (!x) return 1; // unknown secondary value sorts after known
      if (!y) return -1;
      return order[i].better === "high" ? y - x : x - y;
    }
    return 0;
  };
  known.sort((a, b) => cmp(a.vals, b.vals));
  const topVals = known[0]?.vals;
  const top = topVals?.[0] ?? 0;
  const pct = (v: number) =>
    !top || !v ? 0 : goal.better === "high" ? Math.round((v / top) * 100) : Math.round((top / v) * 100);
  return [
    ...known.map((s) => ({ item: s.item, value: s.vals[0], pct: pct(s.vals[0]), best: !!topVals && cmp(s.vals, topVals) === 0 })),
    ...unknown.map((s) => ({ item: s.item, value: 0, pct: 0, best: false })),
  ];
}

export function fmtGoal(v: number, goal: Goal): string {
  if (!v) return "—";
  const digits = v >= 100 ? 0 : v >= 10 ? 1 : 2;
  return `${v.toLocaleString("de-DE", { maximumFractionDigits: digits })}${goal.unit ? ` ${goal.unit}` : ""}`;
}
