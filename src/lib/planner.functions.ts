import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

// Server functions for /planer (ship → crafting → mining). The logic lives in
// planner.server.ts and is imported lazily so it stays out of the client bundle.

export type { Bill, BillMaterial, BillCraft, ShipPlan, ShipPart, MiningMaterial } from "./planner.server";

const Entry = z.object({ blueprint_id: z.string().min(1).max(64), qty: z.number().int().min(1).max(999) });

export const planCrafting = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ items: z.array(Entry).max(200) }).parse(d))
  .handler(async ({ data, context }) => {
    const { computeBill } = await import("./planner.server");
    return computeBill(context.userId, data.items);
  });

export const planShipBuild = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) =>
    z
      .object({
        ship_slug: z.string().min(1).max(120),
        refs: z.array(z.string().min(1).max(255)).max(300),
        modes: z.record(z.string().max(255), z.enum(["craft", "buy"])).optional(),
        ignore_stock: z.boolean().optional(),
      })
      .parse(d),
  )
  .handler(async ({ data, context }) => {
    const { planShip } = await import("./planner.server");
    return planShip(context.userId, data);
  });

/** Saved builds of the user with their component refs, for the ship tab. */
export const listPlannerBuilds = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { listBuilds } = await import("./planner.server");
    return listBuilds(context.userId);
  });

export const getCraftingPlan = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { getPlan } = await import("./planner.server");
    return getPlan(context.userId);
  });

export const saveCraftingPlan = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((d) => z.object({ items: z.array(Entry).max(200) }).parse(d))
  .handler(async ({ data, context }) => {
    const { savePlan } = await import("./planner.server");
    await savePlan(context.userId, data);
    return { ok: true };
  });

export const getMiningReference = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async () => {
    const { miningReference } = await import("./planner.server");
    return miningReference();
  });
