import type { RequestHandler } from "express";
import type { createAnalyticsClient } from "./analytics.js";

// A single aggregate row distinguishes an empty table from an empty HTTP reply.
const sampleQuery = `
  SELECT toUInt8(count()) AS sampled
  FROM (SELECT order_id FROM fact_orders LIMIT 1)
`;

export function createHealthHandler(
  postgresTime: () => Promise<Date>,
  clickhouse: ReturnType<typeof createAnalyticsClient>,
): RequestHandler {
  return async (_req, res) => {
    const [pg, ch] = await Promise.allSettled([
      postgresTime(),
      clickhouse<{ sampled: number }>(sampleQuery, 2_000),
    ]);

    const databaseOk = pg.status === "fulfilled";
    const sampled = ch.status === "fulfilled" && ch.value.length === 1
      ? ch.value[0]?.sampled
      : undefined;
    const analyticsOk = sampled === 0 || sampled === 1;
    const ready = databaseOk && analyticsOk;

    res.set("Cache-Control", "no-store").status(ready ? 200 : 503).json({
      status: ready ? "ok" : "error",
      database: databaseOk ? "postgresql" : "unavailable",
      analytics: analyticsOk ? "clickhouse" : "unavailable",
      timestamp: databaseOk ? pg.value : undefined,
    });
  };
}
