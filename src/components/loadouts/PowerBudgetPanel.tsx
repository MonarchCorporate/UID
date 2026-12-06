// Energiebilanz, Kühlung und Signaturen des aktuellen Loadouts (erkul-Stil).
// Rechnet mit den Spieldaten-Werten aus domain/stats/resources.
import { useState } from "react";
import { Zap } from "lucide-react";
import {
  resourceModel,
  type ResMode,
  type ResPart,
  type ShipPower,
} from "@/lib/loadout/domain/stats/resources";

const GROUP: Record<string, { label: string; color: string }> = {
  WeaponGun: { label: "Waffen", color: "bg-rose-400" },
  Shield: { label: "Schilde", color: "bg-sky-400" },
  Cooler: { label: "Kühler", color: "bg-cyan-300" },
  Radar: { label: "Radar", color: "bg-violet-400" },
  QuantumDrive: { label: "QT-Antrieb", color: "bg-amber-300" },
  PowerPlant: { label: "Kraftwerk", color: "bg-orange-400" },
  Fest: { label: "Fest verbaut", color: "bg-white/35" },
};

const nf = (v: number, d = 0) => v.toLocaleString("de-DE", { maximumFractionDigits: d });

function Bar({ parts, capacity, unit }: { parts: Record<string, number>; capacity: number; unit: string }) {
  const used = Object.values(parts).reduce((a, b) => a + b, 0);
  const scale = Math.max(used, capacity, 0.0001);
  const over = used > capacity + 1e-6;
  const entries = Object.entries(parts).filter(([, v]) => v > 0.001);
  return (
    <div>
      <div className="relative h-3 w-full overflow-hidden rounded bg-white/5">
        <div className="flex h-full">
          {entries.map(([k, v]) => (
            <div
              key={k}
              className={`${GROUP[k]?.color ?? "bg-white/30"} h-full border-r border-background/60 last:border-0`}
              style={{ width: `${(v / scale) * 100}%` }}
              title={`${GROUP[k]?.label ?? k}: ${nf(v, 1)} ${unit}`}
            />
          ))}
        </div>
        {/* verfügbare Kapazität */}
        <div
          className={`absolute inset-y-0 w-0.5 ${over ? "bg-rose-300" : "bg-emerald-300"}`}
          style={{ left: `calc(${Math.min(100, (capacity / scale) * 100)}% - 1px)` }}
          title={`verfügbar: ${nf(capacity, 1)} ${unit}`}
        />
      </div>
      <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[10px] text-muted-foreground">
        {entries.map(([k, v]) => (
          <span key={k} className="inline-flex items-center gap-1">
            <span className={`inline-block h-2 w-2 rounded-sm ${GROUP[k]?.color ?? "bg-white/30"}`} />
            {GROUP[k]?.label ?? k} {nf(v, 1)}
          </span>
        ))}
      </div>
    </div>
  );
}

function Delta({ cur, ref }: { cur: number; ref: number }) {
  if (!ref || !cur || Math.abs(cur - ref) / ref < 0.005) return <span className="text-muted-foreground">= Werk</span>;
  const pct = ((cur - ref) / ref) * 100;
  return (
    <span className={pct < 0 ? "text-emerald-400" : "text-amber-300"}>
      {pct > 0 ? "+" : ""}
      {nf(pct)} % ggü. Werk
    </span>
  );
}

export function PowerBudgetPanel({
  parts,
  stockParts,
  ship,
  loading,
}: {
  parts: ResPart[];
  stockParts: ResPart[];
  ship: ShipPower | null | undefined;
  loading?: boolean;
}) {
  const [mode, setMode] = useState<ResMode>("scm");
  const m = resourceModel(parts, ship, mode);
  const s = resourceModel(stockParts, ship, mode);
  const powerOver = m.demand - m.gen;
  const coolOver = m.coolUsed - m.coolGen;
  const noData = !ship && !loading;

  return (
    <div className="rounded-lg border border-white/10 bg-card/40 p-3">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Zap className="h-4 w-4 text-brand" />
        <h3 className="flex-1 font-display text-sm uppercase tracking-[0.18em]">Energie &amp; Signaturen</h3>
        <div className="flex rounded-md border border-white/10 p-0.5 font-mono text-[10px] uppercase tracking-[0.12em]">
          {(
            [
              ["scm", "Normalflug"],
              ["qt", "Quantum-Flug"],
            ] as const
          ).map(([k, l]) => (
            <button
              key={k}
              onClick={() => setMode(k)}
              className={`rounded px-2 py-1 ${mode === k ? "bg-brand/20 text-brand" : "text-muted-foreground hover:text-foreground"}`}
            >
              {l}
            </button>
          ))}
        </div>
      </div>

      {noData ? (
        <p className="text-sm text-muted-foreground">
          Für dieses Schiff liegen noch keine Energie-Daten aus den Spieldaten vor (Spieldaten-Abgleich ausstehend).
        </p>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_14rem]">
          <div>
            <div className="mb-1.5 flex items-baseline justify-between gap-2">
              <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-muted-foreground">Energie (Segmente)</span>
              <span className="font-mono text-sm tabular-nums">
                <span className={powerOver > 0.05 ? "text-amber-300" : "text-emerald-300"}>{nf(m.demand, 1)}</span>
                <span className="text-muted-foreground"> / {nf(m.gen, 1)}</span>
              </span>
            </div>
            <Bar parts={m.demandBy} capacity={m.gen} unit="Seg." />
            <p className="mt-1.5 text-[11px] text-muted-foreground">
              {powerOver > 0.05
                ? `Voller Bedarf übersteigt die Leistung um ${nf(powerOver, 1)} Segmente – im Spiel per Pips verteilen.`
                : `Reserve ${nf(-powerOver, 1)} Segmente – alles kann gleichzeitig voll laufen.`}
            </p>
          </div>
          <div>
            <div className="mb-1.5 flex items-baseline justify-between gap-2">
              <span className="font-mono text-[10px] uppercase tracking-[0.18em] text-muted-foreground">Kühlung</span>
              <span className="font-mono text-sm tabular-nums">
                <span className={coolOver > 0.05 ? "text-rose-300" : "text-emerald-300"}>{nf(m.coolUsed, 1)}</span>
                <span className="text-muted-foreground"> / {nf(m.coolGen, 1)}</span>
              </span>
            </div>
            <Bar parts={m.coolBy} capacity={m.coolGen} unit="Kühlm." />
            <p className="mt-1.5 text-[11px] text-muted-foreground">
              {coolOver > 0.05
                ? `Kühlung reicht nicht: ${nf(coolOver, 1)} zu wenig – Teile überhitzen bei Volllast.`
                : `Auslastung ${m.coolGen ? nf((m.coolUsed / m.coolGen) * 100) : "—"} %`}
            </p>
          </div>
          <div className="space-y-2">
            <div className="rounded-md border border-white/8 bg-background/40 px-3 py-2">
              <div className="font-mono text-[10px] uppercase tracking-[0.18em] text-muted-foreground">EM-Signatur</div>
              <div className="font-mono text-lg tabular-nums">{nf(m.em)}</div>
              <div className="font-mono text-[10px]">
                <Delta cur={m.em} ref={s.em} />
              </div>
            </div>
            <div className="rounded-md border border-white/8 bg-background/40 px-3 py-2">
              <div className="font-mono text-[10px] uppercase tracking-[0.18em] text-muted-foreground">IR-Signatur</div>
              <div className="font-mono text-lg tabular-nums">{nf(m.ir)}</div>
              <div className="font-mono text-[10px]">
                <Delta cur={m.ir} ref={s.ir} />
              </div>
            </div>
          </div>
        </div>
      )}
      {!noData && (
        <p className="mt-3 border-t border-white/5 pt-2 text-[10px] leading-relaxed text-muted-foreground">
          Werte aus den Spieldaten bei voller Last. Normalflug: Waffen und Schilde an, QT-Antrieb aus – gegen die
          Werksausstattung aller Schiffe geprüft. Quantum-Flug: Schilde und Waffen aus, QT-Antrieb an (Näherung).
          {m.missing > 0 && ` ${m.missing} Teil(e) ohne Spieldaten sind nicht eingerechnet.`}
        </p>
      )}
    </div>
  );
}
