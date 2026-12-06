import { Link } from "@tanstack/react-router";
import { Check, Clock, Hammer, MapPin, Pickaxe, ShoppingCart, Sprout, Recycle, Lock, Truck, Hand } from "lucide-react";
import type { Bill, BillMaterial } from "@/lib/planner.functions";
import { cn } from "@/lib/utils";

export function fmtQty(v: number, unit: "pcs" | "scu") {
  if (unit === "scu") {
    if (v > 0 && v < 1) return `${Math.round(v * 100)} cSCU`;
    return `${v.toLocaleString("de-DE", { maximumFractionDigits: 2 })} SCU`;
  }
  return `${v.toLocaleString("de-DE", { maximumFractionDigits: 0 })}×`;
}

export function fmtAuec(v: number | null | undefined) {
  if (v == null) return "—";
  return `${Math.round(v).toLocaleString("de-DE")} aUEC`;
}

export function fmtTime(sec: number) {
  if (!sec) return "—";
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  return h ? `${h} h ${m} min` : `${m} min`;
}

export function MethodIcons({ m, className }: { m: BillMaterial["methods"]; className?: string }) {
  const items: Array<[boolean, typeof Pickaxe, string]> = [
    [m.ship, Pickaxe, "Schiff-Mining"],
    [m.ground, Truck, "Fahrzeug-Mining (ROC)"],
    [m.fps, Hand, "Hand-Mining"],
    [m.harvest, Sprout, "Ernten"],
    [m.salvage, Recycle, "Salvage"],
  ];
  return (
    <span className={cn("inline-flex items-center gap-1", className)}>
      {items
        .filter(([on]) => on)
        .map(([, Icon, label]) => (
          <span key={label} title={label} className="text-brand">
            <Icon className="h-3.5 w-3.5" />
          </span>
        ))}
    </span>
  );
}

function SourceCell({ m }: { m: BillMaterial }) {
  if (m.sub_blueprint) {
    return (
      <span className="text-xs text-muted-foreground">
        <Hammer className="mr-1 inline h-3 w-3 text-brand" />
        {m.crafted > 0 ? `${fmtQty(m.crafted, m.unit)} werden gecraftet` : "craftbar"} ·{" "}
        <Link to="/blueprints/$id" params={{ id: m.sub_blueprint.id }} className="underline-offset-2 hover:underline">
          Bauplan
        </Link>
      </span>
    );
  }
  const parts: React.ReactNode[] = [];
  if (m.mineable || m.methods.harvest || m.methods.salvage) {
    const locs = m.locations.slice(0, 3);
    parts.push(
      <div key="mine" className="flex flex-wrap items-center gap-1.5 text-xs">
        <MethodIcons m={m.methods} />
        {locs.length ? (
          locs.map((l) => (
            <span key={l.name} className="rounded border border-white/10 bg-background/40 px-1.5 py-0.5">
              {l.name}
              {l.parent ? <span className="text-muted-foreground"> · {l.parent}</span> : null}
              {l.chance != null ? <span className="ml-1 font-mono text-[10px] text-brand">{Math.round(l.chance)}%</span> : null}
            </span>
          ))
        ) : (
          <span className="text-muted-foreground">Fundorte unbekannt</span>
        )}
      </div>,
    );
  }
  if (m.shops[0]) {
    parts.push(
      <div key="shop" className="text-xs text-muted-foreground">
        <ShoppingCart className="mr-1 inline h-3 w-3" />
        {m.shops[0].terminal}
        {m.shops[0].where ? ` (${m.shops[0].where})` : ""} · {fmtAuec(m.shops[0].price)}
        {m.unit === "scu" ? "/SCU" : ""}
      </div>,
    );
  }
  if (!parts.length) {
    return (
      <span className="text-xs text-muted-foreground">
        {m.sources_known ? "keine Quelle bekannt" : "Quellen noch nicht abgeglichen"}
      </span>
    );
  }
  return <div className="space-y-1">{parts}</div>;
}

/** Material bill, crafting steps and mining suggestions for a plan. */
export function BillView({ bill, empty }: { bill: Bill; empty?: React.ReactNode }) {
  if (!bill.crafts.length) {
    return (
      <div className="border border-dashed border-brand/15 p-8 text-center text-sm text-muted-foreground">
        {empty ?? "Nichts zu craften."}
      </div>
    );
  }
  const missing = bill.materials.filter((m) => m.missing > 0);
  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Mini label="Bauschritte" value={bill.crafts.reduce((s, c) => s + c.qty, 0)} />
        <Mini label="Craft-Zeit" value={fmtTime(bill.totals.craft_time_seconds)} />
        <Mini
          label="Materialien fehlen"
          value={`${bill.totals.missing_materials} / ${bill.totals.materials}`}
          tone={bill.totals.missing_materials ? "amber" : "emerald"}
        />
        <Mini
          label="Fehlende Baupläne"
          value={bill.totals.blueprints_missing}
          tone={bill.totals.blueprints_missing ? "amber" : "emerald"}
        />
      </div>

      <div>
        <h3 className="mb-2 font-mono text-[10px] uppercase tracking-[0.25em] text-muted-foreground">Materialbedarf</h3>
        <div className="overflow-x-auto border border-brand/10">
          <table className="w-full min-w-[640px] text-sm">
            <thead className="bg-background/60 text-left font-mono text-[10px] uppercase tracking-[0.15em] text-muted-foreground">
              <tr>
                <th className="px-3 py-2">Material</th>
                <th className="px-3 py-2 text-right">Bedarf</th>
                <th className="px-3 py-2 text-right">Vorhanden</th>
                <th className="px-3 py-2 text-right">Fehlt</th>
                <th className="px-3 py-2">Wo bekommen</th>
              </tr>
            </thead>
            <tbody>
              {bill.materials.map((m) => (
                <tr key={m.key} className="border-t border-white/5 align-top">
                  <td className="px-3 py-2">
                    {m.item_ref ? (
                      <Link
                        to="/materialien/$ref"
                        params={{ ref: m.item_ref }}
                        className="font-medium underline-offset-2 hover:underline"
                      >
                        {m.name}
                      </Link>
                    ) : (
                      <span className="font-medium">{m.name}</span>
                    )}
                    <div className="text-[11px] text-muted-foreground">für {m.used_by.join(", ")}</div>
                  </td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums">{fmtQty(m.need, m.unit)}</td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums text-muted-foreground">
                    {fmtQty(Math.min(m.have, m.need), m.unit)}
                  </td>
                  <td
                    className={cn(
                      "px-3 py-2 text-right font-mono tabular-nums",
                      m.missing > 0 ? "text-amber-400" : "text-emerald-400",
                    )}
                  >
                    {m.missing > 0 ? fmtQty(m.missing, m.unit) : <Check className="ml-auto h-4 w-4" />}
                  </td>
                  <td className="px-3 py-2">{m.missing > 0 || m.crafted > 0 ? <SourceCell m={m} /> : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {missing.some((m) => m.shops[0]) && (
          <p className="mt-2 text-xs text-muted-foreground">
            Alles Fehlende zu kaufen, soweit ein Shop bekannt ist: ca. {fmtAuec(bill.totals.buy_estimate)}
          </p>
        )}
      </div>

      {bill.mining.length > 0 && (
        <div>
          <h3 className="mb-2 font-mono text-[10px] uppercase tracking-[0.25em] text-muted-foreground">
            Wo abbauen · Orte mit den meisten fehlenden Materialien zuerst
          </h3>
          <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
            {bill.mining.slice(0, 6).map((l) => (
              <div key={`${l.system}|${l.location}`} className="border border-brand/10 bg-background/40 p-3">
                <div className="flex items-center gap-2 text-sm font-medium">
                  <MapPin className="h-4 w-4 text-brand" />
                  {l.location}
                  <span className="text-xs font-normal text-muted-foreground">
                    {[l.parent, l.system].filter(Boolean).join(" · ")}
                  </span>
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {l.materials.map((x) => (
                    <span key={x.name} className="rounded border border-white/10 px-1.5 py-0.5 text-xs">
                      {x.name}
                      {x.chance != null && <span className="ml-1 font-mono text-[10px] text-brand">{Math.round(x.chance)}%</span>}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div>
        <h3 className="mb-2 font-mono text-[10px] uppercase tracking-[0.25em] text-muted-foreground">Bauschritte</h3>
        <div className="space-y-1.5">
          {[...bill.crafts]
            .sort((a, b) => Number(b.intermediate) - Number(a.intermediate))
            .map((c) => (
              <div
                key={c.blueprint_id}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 border border-white/5 bg-background/30 px-3 py-2 text-sm"
              >
                <span className="font-mono text-brand">{c.qty}×</span>
                <Link to="/blueprints/$id" params={{ id: c.blueprint_id }} className="font-medium hover:underline">
                  {c.name}
                </Link>
                {c.intermediate && (
                  <span className="rounded bg-brand/10 px-1.5 py-0.5 text-[10px] text-brand">Zwischenteil · zuerst bauen</span>
                )}
                <span className="text-xs text-muted-foreground">{c.category}</span>
                <span className="ml-auto flex items-center gap-3 text-xs">
                  {c.craft_time_seconds ? (
                    <span className="text-muted-foreground">
                      <Clock className="mr-1 inline h-3 w-3" />
                      {fmtTime(c.craft_time_seconds * c.qty)}
                    </span>
                  ) : null}
                  {c.owned ? (
                    <span className="text-emerald-400">Bauplan vorhanden</span>
                  ) : (
                    <span className="text-amber-400" title="Bauplan über Missionen freischalten">
                      <Lock className="mr-1 inline h-3 w-3" />
                      Bauplan fehlt{c.missions ? ` · ${c.missions} Mission${c.missions > 1 ? "en" : ""}` : ""}
                    </span>
                  )}
                  {c.ready ? (
                    <span className="text-emerald-400">Material komplett</span>
                  ) : (
                    <span className="text-muted-foreground">Material fehlt</span>
                  )}
                </span>
              </div>
            ))}
        </div>
      </div>
    </div>
  );
}

export function Mini({
  label,
  value,
  tone,
}: {
  label: string;
  value: React.ReactNode;
  tone?: "amber" | "emerald" | "brand";
}) {
  return (
    <div className="border border-brand/10 bg-background/50 px-3 py-2">
      <div className="font-mono text-[9px] uppercase tracking-[0.2em] text-muted-foreground">{label}</div>
      <div
        className={cn(
          "mt-0.5 font-mono text-lg tabular-nums",
          tone === "amber" && "text-amber-400",
          tone === "emerald" && "text-emerald-400",
          tone === "brand" && "text-brand",
        )}
      >
        {value}
      </div>
    </div>
  );
}
