import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { z } from "zod";
import { Compass, Hammer, Loader2, Minus, Pickaxe, Plus, Rocket, Search, Trash2, Wrench, X } from "lucide-react";
import { PageShell, SectionHeader } from "@/components/layout/PageShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { cn } from "@/lib/utils";
import { BillView, MethodIcons, Mini, fmtAuec } from "@/components/planner/BillView";
import {
  getCraftingPlan,
  getMiningReference,
  listPlannerBuilds,
  planCrafting,
  planShipBuild,
  saveCraftingPlan,
  type ShipPart,
} from "@/lib/planner.functions";
import { listBlueprintCatalog } from "@/lib/blueprints-catalog.functions";

const searchSchema = z.object({
  tab: z.enum(["schiff", "crafting", "mining"]).optional().catch(undefined),
  build: z.string().max(64).optional().catch(undefined),
  ship: z.string().max(120).optional().catch(undefined),
  refs: z.string().max(12000).optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/planer")({
  validateSearch: (s) => searchSchema.parse(s),
  component: PlanerPage,
});

type PlanItem = { blueprint_id: string; qty: number };

function PlanerPage() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: "/planer" });
  const tab = search.tab ?? "schiff";
  return (
    <PageShell
      eyebrow="Planung"
      title={
        <span className="flex items-center gap-2">
          <Compass className="h-7 w-7 text-brand" /> Planer
        </span>
      }
      description="Schiff konfigurieren, sehen was gekauft oder gecraftet werden muss, Material gegen dein Inventar rechnen und planen, wo du es abbaust."
      actions={
        <>
          <Button variant="outline" size="sm" asChild>
            <Link to="/loadout-editor">
              <Wrench className="mr-2 h-4 w-4" /> Loadout-Editor
            </Link>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link to="/inventar">Inventar</Link>
          </Button>
        </>
      }
    >
      <Tabs value={tab} onValueChange={(v) => navigate({ search: (s) => ({ ...s, tab: v as typeof tab }) })}>
        <TabsList className="grid w-full grid-cols-3 sm:w-auto sm:inline-grid">
          <TabsTrigger value="schiff">
            <Rocket className="mr-2 h-4 w-4" /> Schiff
          </TabsTrigger>
          <TabsTrigger value="crafting">
            <Hammer className="mr-2 h-4 w-4" /> Crafting
          </TabsTrigger>
          <TabsTrigger value="mining">
            <Pickaxe className="mr-2 h-4 w-4" /> Mining
          </TabsTrigger>
        </TabsList>
        <TabsContent value="schiff" className="mt-5">
          <ShipTab />
        </TabsContent>
        <TabsContent value="crafting" className="mt-5">
          <CraftingTab />
        </TabsContent>
        <TabsContent value="mining" className="mt-5">
          <MiningTab />
        </TabsContent>
      </Tabs>
    </PageShell>
  );
}

/* ------------------------------------------------------------------ */
/* Saved crafting plan (shared by the tabs)                            */
/* ------------------------------------------------------------------ */

function useCraftingPlan() {
  const getFn = useServerFn(getCraftingPlan);
  const saveFn = useServerFn(saveCraftingPlan);
  const qc = useQueryClient();
  const plan = useQuery({ queryKey: ["planner-plan"], queryFn: () => getFn() });
  const save = useMutation({
    mutationFn: (items: PlanItem[]) => saveFn({ data: { items } }),
    onMutate: (items) => qc.setQueryData(["planner-plan"], { items }),
    onError: (e) => {
      toast.error((e as Error).message);
      qc.invalidateQueries({ queryKey: ["planner-plan"] });
    },
  });
  const items = plan.data?.items ?? [];
  const add = (more: PlanItem[]) => {
    const next = [...items];
    for (const m of more) {
      const hit = next.find((x) => x.blueprint_id === m.blueprint_id);
      if (hit) hit.qty = Math.min(999, hit.qty + m.qty);
      else next.push({ ...m });
    }
    save.mutate(next);
  };
  return { items, loading: plan.isLoading, set: (i: PlanItem[]) => save.mutate(i), add };
}

/* ------------------------------------------------------------------ */
/* Ship                                                                */
/* ------------------------------------------------------------------ */

function ShipTab() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: "/planer" });
  const buildsFn = useServerFn(listPlannerBuilds);
  const planFn = useServerFn(planShipBuild);
  const builds = useQuery({ queryKey: ["planner-builds"], queryFn: () => buildsFn() });
  const [modes, setModes] = useState<Record<string, "craft" | "buy">>({});
  const [ignoreStock, setIgnoreStock] = useState(false);
  const plan = useCraftingPlan();

  const selected = useMemo(() => {
    if (search.ship && search.refs != null) {
      return {
        key: `adhoc:${search.ship}`,
        name: "Aktuelle Konfiguration aus dem Editor",
        ship_slug: search.ship,
        refs: search.refs.split(",").filter(Boolean),
        build_id: search.build ?? null,
      };
    }
    const b = builds.data?.find((x) => x.id === search.build) ?? builds.data?.[0];
    return b ? { key: b.id, name: b.name, ship_slug: b.ship_slug, refs: b.refs, build_id: b.id } : null;
  }, [search.ship, search.refs, search.build, builds.data]);

  useEffect(() => setModes({}), [selected?.key]);

  const shipPlan = useQuery({
    queryKey: ["planner-ship", selected?.ship_slug, selected?.refs.join(","), modes, ignoreStock],
    queryFn: () =>
      planFn({ data: { ship_slug: selected!.ship_slug, refs: selected!.refs, modes, ignore_stock: ignoreStock } }),
    enabled: !!selected,
    placeholderData: (prev) => prev,
  });
  const p = shipPlan.data;

  if (builds.isLoading) return <Busy />;
  if (!selected) {
    return (
      <div className="border border-dashed border-brand/15 p-10 text-center">
        <p className="text-sm text-muted-foreground">Du hast noch keine gespeicherte Schiffskonfiguration.</p>
        <Button className="mt-4" asChild>
          <Link to="/loadout-editor">
            <Wrench className="mr-2 h-4 w-4" /> Im Loadout-Editor ein Schiff konfigurieren
          </Link>
        </Button>
      </div>
    );
  }

  const toCraft = p?.parts.filter((x) => x.need > 0 && x.mode === "craft") ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end gap-3 border border-brand/10 bg-background/60 p-4">
        <div className="min-w-[260px] flex-1">
          <label className="font-mono text-[10px] uppercase tracking-[0.25em] text-muted-foreground">Konfiguration</label>
          <select
            className="mt-1 h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
            value={search.ship && search.refs != null ? "adhoc" : selected.key}
            onChange={(e) => navigate({ search: (s) => ({ ...s, build: e.target.value, ship: undefined, refs: undefined }) })}
          >
            {search.ship && search.refs != null && <option value="adhoc">{selected.name} ({selected.ship_slug})</option>}
            {(builds.data ?? []).map((b) => (
              <option key={b.id} value={b.id}>
                {b.ship_name} · {b.name}
              </option>
            ))}
          </select>
        </div>
        <label className="flex items-center gap-2 pb-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            className="h-3.5 w-3.5 accent-brand"
            checked={ignoreStock}
            onChange={(e) => setIgnoreStock(e.target.checked)}
          />
          Werksausstattung nicht abziehen (Schiff noch nicht gekauft / Teile verkauft)
        </label>
        <Button variant="outline" size="sm" asChild>
          <Link
            to="/loadout-editor/$slug"
            params={{ slug: selected.ship_slug }}
            search={selected.build_id ? { id: selected.build_id } : {}}
          >
            <Wrench className="mr-2 h-4 w-4" /> Bearbeiten
          </Link>
        </Button>
      </div>

      {!p ? (
        <Busy />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
            <Mini label="Teile zu besorgen" value={`${p.totals.to_get} / ${p.totals.parts}`} tone="brand" />
            <Mini label="davon craften" value={p.totals.to_craft} />
            <Mini label="davon kaufen" value={p.totals.to_buy} />
            <Mini
              label="Kaufpreis"
              value={p.totals.unknown_price ? `${fmtAuec(p.totals.buy_cost)} +?` : fmtAuec(p.totals.buy_cost)}
            />
          </div>

          <section className="space-y-3">
            <SectionHeader icon={Rocket} title="Bauteile" subtitle="// was die Konfiguration braucht" />
            <PartsTable
              parts={p.parts}
              onMode={(ref, mode) => setModes((m) => ({ ...m, [ref]: mode }))}
              busy={shipPlan.isFetching}
            />
          </section>

          <section className="space-y-3">
            <SectionHeader
              icon={Hammer}
              title="Crafting-Bedarf"
              subtitle="// material für alle teile, die du craftest"
              actions={
                toCraft.length ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      plan.add(toCraft.map((x) => ({ blueprint_id: x.blueprint!.id, qty: x.need })));
                      toast.success("In den Crafting-Plan übernommen", {
                        action: { label: "Öffnen", onClick: () => navigate({ search: (s) => ({ ...s, tab: "crafting" }) }) },
                      });
                    }}
                  >
                    <Plus className="mr-2 h-4 w-4" /> In Crafting-Plan übernehmen
                  </Button>
                ) : null
              }
            />
            <BillView
              bill={p.bill}
              empty={
                p.totals.to_get === 0
                  ? "Alles da: Die Konfiguration ist mit Werksausstattung und Inventar komplett."
                  : "Keines der fehlenden Teile wird gecraftet. Stell oben bei einem Teil mit Bauplan auf „Craften“."
              }
            />
          </section>
        </>
      )}
    </div>
  );
}

function PartsTable({
  parts,
  onMode,
  busy,
}: {
  parts: ShipPart[];
  onMode: (ref: string, mode: "craft" | "buy") => void;
  busy: boolean;
}) {
  return (
    <div className={cn("overflow-x-auto border border-brand/10 transition-opacity", busy && "opacity-70")}>
      <table className="w-full min-w-[720px] text-sm">
        <thead className="bg-background/60 text-left font-mono text-[10px] uppercase tracking-[0.15em] text-muted-foreground">
          <tr>
            <th className="px-3 py-2">Teil</th>
            <th className="px-3 py-2 text-right">Anzahl</th>
            <th className="px-3 py-2 text-right" title="mit dem Schiff geliefert">Werk</th>
            <th className="px-3 py-2 text-right">Inventar</th>
            <th className="px-3 py-2 text-right">Besorgen</th>
            <th className="px-3 py-2">Weg</th>
          </tr>
        </thead>
        <tbody>
          {parts.map((x) => (
            <tr key={x.item_ref} className={cn("border-t border-white/5 align-top", x.need === 0 && "text-muted-foreground")}>
              <td className="px-3 py-2">
                <Link to="/schiffskomponenten/$ref" params={{ ref: x.item_ref }} className="font-medium hover:underline">
                  {x.name}
                </Link>
                <div className="text-[11px] text-muted-foreground">
                  {[x.size != null ? `S${x.size}` : null, x.grade ? `Grade ${x.grade}` : null, x.type, x.manufacturer]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              </td>
              <td className="px-3 py-2 text-right font-mono">{x.count}</td>
              <td className="px-3 py-2 text-right font-mono">{x.stock || "—"}</td>
              <td className="px-3 py-2 text-right font-mono">{x.in_inventory || "—"}</td>
              <td className={cn("px-3 py-2 text-right font-mono", x.need > 0 ? "text-amber-400" : "text-emerald-400")}>
                {x.need || "✓"}
              </td>
              <td className="px-3 py-2">
                {x.need === 0 ? (
                  <span className="text-xs">{x.stock ? "Werksausstattung" : "im Inventar"}</span>
                ) : (
                  <div className="space-y-1">
                    <div className="inline-flex overflow-hidden rounded-md border border-white/10 text-xs">
                      <button
                        type="button"
                        disabled={!x.blueprint}
                        onClick={() => onMode(x.item_ref, "craft")}
                        title={x.blueprint ? "" : "Für dieses Teil gibt es keinen Bauplan"}
                        className={cn(
                          "px-2.5 py-1",
                          x.mode === "craft" ? "bg-brand/20 text-brand" : "text-muted-foreground",
                          !x.blueprint && "cursor-not-allowed opacity-40",
                        )}
                      >
                        <Hammer className="mr-1 inline h-3 w-3" /> Craften
                      </button>
                      <button
                        type="button"
                        onClick={() => onMode(x.item_ref, "buy")}
                        className={cn("px-2.5 py-1", x.mode === "buy" ? "bg-brand/20 text-brand" : "text-muted-foreground")}
                      >
                        Kaufen
                      </button>
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      {x.mode === "craft" && x.blueprint ? (
                        x.blueprint.owned ? (
                          <span className="text-emerald-400">Bauplan vorhanden</span>
                        ) : (
                          <Link to="/blueprints/$id" params={{ id: x.blueprint.id }} className="text-amber-400 hover:underline">
                            Bauplan fehlt – wie freischalten?
                          </Link>
                        )
                      ) : x.shops[0] ? (
                        <>
                          {fmtAuec(x.shops[0].price)} · {x.shops[0].terminal}
                          {x.shops[0].where ? ` (${x.shops[0].where})` : ""}
                        </>
                      ) : (
                        "kein Shop bekannt"
                      )}
                    </div>
                  </div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Crafting                                                            */
/* ------------------------------------------------------------------ */

function CraftingTab() {
  const plan = useCraftingPlan();
  const catFn = useServerFn(listBlueprintCatalog);
  const billFn = useServerFn(planCrafting);
  const catalog = useQuery({ queryKey: ["bp-catalog-crafting"], queryFn: () => catFn({ data: {} }), staleTime: 60_000 });
  const names = useMemo(() => new Map((catalog.data?.blueprints ?? []).map((b) => [b.id, b])), [catalog.data]);
  const [open, setOpen] = useState(false);
  const [onlyOwned, setOnlyOwned] = useState(false);

  const bill = useQuery({
    queryKey: ["planner-bill", plan.items],
    queryFn: () => billFn({ data: { items: plan.items } }),
    enabled: !plan.loading,
    placeholderData: (prev) => prev,
  });

  const options = useMemo(
    () =>
      [...(catalog.data?.blueprints ?? [])]
        .filter((b) => b.ingredients.length && (!onlyOwned || b.owned || b.is_default))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [catalog.data, onlyOwned],
  );

  const setQty = (id: string, qty: number) =>
    plan.set(
      qty <= 0
        ? plan.items.filter((x) => x.blueprint_id !== id)
        : plan.items.map((x) => (x.blueprint_id === id ? { ...x, qty: Math.min(999, qty) } : x)),
    );

  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <SectionHeader
          icon={Hammer}
          title="Crafting-Plan"
          subtitle="// was du bauen willst · wird gespeichert"
          actions={
            plan.items.length ? (
              <Button variant="ghost" size="sm" onClick={() => plan.set([])}>
                <Trash2 className="mr-2 h-4 w-4" /> Leeren
              </Button>
            ) : null
          }
        />
        <div className="border border-brand/10 bg-background/60 p-4">
          <div className="flex flex-wrap items-center gap-3">
            <Popover open={open} onOpenChange={setOpen}>
              <PopoverTrigger asChild>
                <Button variant="outline" className="w-full justify-start sm:w-96" disabled={catalog.isLoading}>
                  {catalog.isLoading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Plus className="mr-2 h-4 w-4" />}
                  Bauplan hinzufügen…
                </Button>
              </PopoverTrigger>
              <PopoverContent className="w-[min(28rem,90vw)] p-0" align="start">
                <Command filter={(v, s) => (v.toLowerCase().includes(s.toLowerCase()) ? 1 : 0)}>
                  <CommandInput placeholder="Bauplan suchen…" />
                  <CommandList className="max-h-80">
                    <CommandEmpty>Kein Treffer.</CommandEmpty>
                    <CommandGroup>
                      {options.map((b) => (
                        <CommandItem
                          key={b.id}
                          value={`${b.name} ${b.category ?? ""}`}
                          onSelect={() => {
                            plan.add([{ blueprint_id: b.id, qty: 1 }]);
                            setOpen(false);
                          }}
                        >
                          <span className="flex-1">{b.name}</span>
                          <span className="text-[10px] text-muted-foreground">{b.category}</span>
                          {(b.owned || b.is_default) && <span className="ml-2 text-[10px] text-emerald-400">✓</span>}
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  </CommandList>
                </Command>
              </PopoverContent>
            </Popover>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                className="h-3.5 w-3.5 accent-brand"
                checked={onlyOwned}
                onChange={(e) => setOnlyOwned(e.target.checked)}
              />
              nur Baupläne, die ich habe
            </label>
          </div>

          {plan.items.length === 0 ? (
            <p className="mt-4 text-sm text-muted-foreground">
              Noch leer. Füge Baupläne hinzu oder übernimm die Bauteile einer Schiffskonfiguration im Tab „Schiff“.
            </p>
          ) : (
            <div className="mt-4 divide-y divide-white/5 border border-white/5">
              {plan.items.map((it) => {
                const b = names.get(it.blueprint_id);
                return (
                  <div key={it.blueprint_id} className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
                    <div className="min-w-[200px] flex-1">
                      <Link to="/blueprints/$id" params={{ id: it.blueprint_id }} className="font-medium hover:underline">
                        {b?.name ?? "Bauplan"}
                      </Link>
                      <div className="text-[11px] text-muted-foreground">{b?.category}</div>
                    </div>
                    <div className="flex items-center gap-1">
                      <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => setQty(it.blueprint_id, it.qty - 1)}>
                        <Minus className="h-3.5 w-3.5" />
                      </Button>
                      <Input
                        type="number"
                        min={1}
                        max={999}
                        value={it.qty}
                        onChange={(e) => setQty(it.blueprint_id, Math.max(1, Number(e.target.value) || 1))}
                        className="h-7 w-16 text-center font-mono"
                      />
                      <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => setQty(it.blueprint_id, it.qty + 1)}>
                        <Plus className="h-3.5 w-3.5" />
                      </Button>
                      <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => setQty(it.blueprint_id, 0)}>
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      <section className="space-y-3">
        <SectionHeader icon={Pickaxe} title="Materialbedarf" subtitle="// gegen dein inventar und das geteilte org-inventar" />
        {bill.data ? <BillView bill={bill.data} empty="Füge oben Baupläne hinzu." /> : <Busy />}
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Mining                                                              */
/* ------------------------------------------------------------------ */

type MethodKey = "all" | "ship" | "ground" | "fps" | "harvest";

function MiningTab() {
  const refFn = useServerFn(getMiningReference);
  const billFn = useServerFn(planCrafting);
  const plan = useCraftingPlan();
  const ref = useQuery({ queryKey: ["planner-mining"], queryFn: () => refFn(), staleTime: 5 * 60_000 });
  const bill = useQuery({
    queryKey: ["planner-bill", plan.items],
    queryFn: () => billFn({ data: { items: plan.items } }),
    enabled: !plan.loading && plan.items.length > 0,
  });
  const [q, setQ] = useState("");
  const [method, setMethod] = useState<MethodKey>("all");
  const [system, setSystem] = useState("");
  const [place, setPlace] = useState("");

  const mats = ref.data?.materials ?? [];
  const systems = useMemo(
    () => [...new Set(mats.flatMap((m) => m.locations.map((l) => l.system).filter(Boolean) as string[]))].sort(),
    [mats],
  );
  const places = useMemo(
    () =>
      [
        ...new Set(
          mats.flatMap((m) => m.locations.filter((l) => !system || l.system === system).map((l) => l.name)),
        ),
      ].sort(),
    [mats, system],
  );
  const needed = useMemo(
    () => new Set((bill.data?.materials ?? []).filter((m) => m.missing > 0).map((m) => m.name.toLowerCase())),
    [bill.data],
  );

  const rows = useMemo(() => {
    const s = q.trim().toLowerCase();
    return mats
      .filter((m) => (method === "all" ? true : m.methods[method]))
      .filter((m) => !s || m.name.toLowerCase().includes(s))
      .filter((m) => !system || m.locations.some((l) => l.system === system))
      .filter((m) => !place || m.locations.some((l) => l.name === place))
      .sort(
        (a, b) =>
          Number(needed.has(b.name.toLowerCase())) - Number(needed.has(a.name.toLowerCase())) ||
          (b.sell[0]?.price ?? 0) - (a.sell[0]?.price ?? 0) ||
          a.name.localeCompare(b.name),
      );
  }, [mats, q, method, system, place, needed]);

  const METHODS: Array<[MethodKey, string]> = [
    ["all", "Alle"],
    ["ship", "Schiff"],
    ["ground", "ROC / Fahrzeug"],
    ["fps", "Von Hand"],
    ["harvest", "Ernten"],
  ];

  return (
    <div className="space-y-6">
      {plan.items.length > 0 && (
        <section className="space-y-3">
          <SectionHeader icon={Compass} title="Für deinen Crafting-Plan" subtitle="// fehlendes material, das man abbauen kann" />
          {!bill.data ? (
            <Busy />
          ) : bill.data.mining.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {bill.data.totals.missing_materials
                ? "Das fehlende Material lässt sich nicht abbauen oder die Fundorte sind noch nicht abgeglichen."
                : "Dir fehlt kein Material."}
            </p>
          ) : (
            <BillMiningOnly bill={bill.data} />
          )}
        </section>
      )}

      <section className="space-y-3">
        <SectionHeader icon={Pickaxe} title="Rohstoffe" subtitle="// fundorte, abbau-methode, verkaufspreis" />
        <div className="flex flex-wrap items-center gap-2 border border-brand/10 bg-background/60 p-3">
          <div className="relative min-w-[200px] flex-1">
            <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Rohstoff suchen…" className="pl-8" />
          </div>
          <select
            className="h-9 rounded-md border border-input bg-background px-2 text-sm"
            value={system}
            onChange={(e) => {
              setSystem(e.target.value);
              setPlace("");
            }}
          >
            <option value="">Alle Systeme</option>
            {systems.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
          <select
            className="h-9 max-w-[220px] rounded-md border border-input bg-background px-2 text-sm"
            value={place}
            onChange={(e) => setPlace(e.target.value)}
          >
            <option value="">Alle Orte</option>
            {places.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
          <div className="flex flex-wrap gap-1">
            {METHODS.map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setMethod(k)}
                className={cn(
                  "rounded-md border px-2.5 py-1 text-xs",
                  method === k ? "border-brand/50 bg-brand/15 text-brand" : "border-white/10 text-muted-foreground",
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {ref.isLoading ? (
          <Busy />
        ) : mats.length === 0 ? (
          <div className="border border-dashed border-brand/15 p-8 text-center text-sm text-muted-foreground">
            Noch keine Fundorte abgeglichen. Ein Admin startet unter{" "}
            <Link to="/admin/sync" className="underline">
              Admin → Datenabgleich
            </Link>{" "}
            „Material-Fundorte“.
          </div>
        ) : (
          <div className="overflow-x-auto border border-brand/10">
            <table className="w-full min-w-[760px] text-sm">
              <thead className="bg-background/60 text-left font-mono text-[10px] uppercase tracking-[0.15em] text-muted-foreground">
                <tr>
                  <th className="px-3 py-2">Rohstoff</th>
                  <th className="px-3 py-2">Methode</th>
                  <th className="px-3 py-2">Fundorte (Wahrscheinlichkeit)</th>
                  <th className="px-3 py-2 text-right">Bester Verkauf</th>
                  <th className="px-3 py-2 text-right">In Bauplänen</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((m) => {
                  const locs = m.locations
                    .filter((l) => !system || l.system === system)
                    .sort((a, b) => Number(b.name === place) - Number(a.name === place) || (b.chance ?? -1) - (a.chance ?? -1));
                  return (
                    <tr key={m.item_ref} className="border-t border-white/5 align-top">
                      <td className="px-3 py-2">
                        <Link to="/materialien/$ref" params={{ ref: m.item_ref }} className="font-medium hover:underline">
                          {m.name}
                        </Link>
                        {needed.has(m.name.toLowerCase()) && (
                          <span className="ml-2 rounded bg-amber-400/15 px-1.5 py-0.5 text-[10px] text-amber-400">fehlt im Plan</span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        <MethodIcons m={m.methods} />
                      </td>
                      <td className="px-3 py-2">
                        <div className="flex flex-wrap gap-1">
                          {locs.slice(0, 5).map((l) => (
                            <span
                              key={`${l.system}|${l.name}`}
                              className={cn(
                                "rounded border px-1.5 py-0.5 text-xs",
                                l.name === place ? "border-brand/50 text-brand" : "border-white/10",
                              )}
                              title={[l.parent, l.system, l.type].filter(Boolean).join(" · ")}
                            >
                              {l.name}
                              {l.chance != null && <span className="ml-1 font-mono text-[10px] text-brand">{Math.round(l.chance)}%</span>}
                            </span>
                          ))}
                          {locs.length > 5 && <span className="text-xs text-muted-foreground">+{locs.length - 5}</span>}
                          {m.spots.map((s) => (
                            <span
                              key={`spot-${s.location}`}
                              className="rounded border border-emerald-500/30 px-1.5 py-0.5 text-xs text-emerald-400"
                              title={s.notes ?? "von der Organisation eingetragen"}
                            >
                              {s.location}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="px-3 py-2 text-right">
                        {m.sell[0] ? (
                          <div>
                            <div className="font-mono">{fmtAuec(m.sell[0].price)}</div>
                            <div className="text-[11px] text-muted-foreground">{m.sell[0].terminal}</div>
                          </div>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right font-mono">{m.used_in || "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-xs text-muted-foreground">
          Fundorte und Wahrscheinlichkeiten aus der Star-Citizen-Wiki, Verkaufspreise von UEX
          {ref.data && !ref.data.prices ? " (gerade nicht erreichbar)" : ""}, grün markierte Orte von deiner Organisation.
        </p>
      </section>
    </div>
  );
}

function BillMiningOnly({ bill }: { bill: NonNullable<Awaited<ReturnType<typeof planCrafting>>> }) {
  const mineable = bill.materials.filter((m) => m.missing > 0 && m.mineable);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {mineable.map((m) => (
          <span key={m.key} className="rounded border border-amber-400/30 px-2 py-1 text-xs">
            {m.name} <span className="font-mono text-amber-400">{m.unit === "scu" ? `${m.missing.toLocaleString("de-DE")} SCU` : `${m.missing}×`}</span>
          </span>
        ))}
      </div>
      <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
        {bill.mining.slice(0, 6).map((l, i) => (
          <div key={`${l.system}|${l.location}`} className="border border-brand/10 bg-background/40 p-3 text-sm">
            <div className="font-medium">
              <span className="mr-2 font-mono text-brand">{i + 1}.</span>
              {l.location} <span className="text-xs text-muted-foreground">{[l.parent, l.system].filter(Boolean).join(" · ")}</span>
            </div>
            <div className="mt-1 text-xs text-muted-foreground">
              {l.materials.map((x) => `${x.name}${x.chance != null ? ` ${Math.round(x.chance)}%` : ""}`).join(" · ")}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function Busy() {
  return (
    <div className="flex items-center justify-center p-10 text-muted-foreground">
      <Loader2 className="h-5 w-5 animate-spin" />
    </div>
  );
}
