import { createFileRoute } from "@tanstack/react-router";
import { runMaterialSourcesSync, runMineableSync } from "@/lib/materials.functions";
import { checkHookSecret } from "@/lib/hook-auth.server";

// Mining locations and shops for raw materials (wiki), used by the planner and
// the mining tool. Runs after the blueprint sync, so new ingredients are covered.
export const Route = createFileRoute("/api/public/hooks/sync-material-sources")({
  server: {
    handlers: {
      GET: async () => Response.json({ ok: true, hint: "POST to trigger material sources sync" }),
      POST: async ({ request }) => {
        const unauth = checkHookSecret(request);
        if (unauth) return unauth;
        try {
          const mineable = await runMineableSync();
          const sources = await runMaterialSourcesSync();
          return Response.json({ ok: true, mineable, sources });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error("sync-material-sources error", message);
          return Response.json({ ok: false, error: message }, { status: 500 });
        }
      },
    },
  },
});
