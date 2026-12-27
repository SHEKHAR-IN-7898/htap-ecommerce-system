import { readFile } from "node:fs/promises";
import type { Client } from "pg";

export class SyncBusyError extends Error {}

export async function initialize(source: Client) {
  const lock = await source.query(
    "SELECT pg_try_advisory_lock(hashtext('htap.fact_orders.sync')) AS acquired",
  );
  if (!lock.rows[0].acquired) throw new SyncBusyError("A sync is already running.");
  for (const [table, file] of [
    ["htap_sync_state", "005_sync_state.sql"],
    ["htap_sync_changes", "006_incremental_sync.sql"],
  ]) {
    const check = await source.query("SELECT to_regclass($1) AS name", [table]);
    if (!check.rows[0].name) {
      const url = new URL(`../../database/postgres/${file}`, import.meta.url);
      await source.query(await readFile(url, "utf8"));
    }
  }
  await source.query(`
    INSERT INTO htap_sync_state (state, started_at) VALUES ('running', NOW())
    ON CONFLICT (singleton) DO UPDATE SET state = 'running', started_at = NOW()
  `);
}

export async function planSync(source: Client, liveId: string, forceFull: boolean) {
  await source.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
  // Keep TRUNCATE out of the snapshot while allowing normal writers.
  await source.query("LOCK TABLE orders, order_items, products IN ACCESS SHARE MODE");
  const { rows: [checkpoint] } = await source.query(`
    SELECT published_uuid, EXISTS (SELECT FROM htap_sync_changes) AS pending,
      EXISTS (SELECT FROM htap_sync_changes WHERE order_id IS NULL AND product_id IS NULL) AS reset
    FROM htap_sync_state WHERE singleton
  `);
  // A new destination or a crash between EXCHANGE and COMMIT needs a fresh baseline.
  if (forceFull || checkpoint.published_uuid !== liveId || checkpoint.reset) {
    return { mode: "full" as const };
  }
  if (!checkpoint.pending) return { mode: "noop" as const };

  // Resolve category changes in the same snapshot as the data, not in the writer.
  const { rows } = await source.query<{ order_id: string }>(`
    SELECT order_id FROM htap_sync_changes WHERE order_id IS NOT NULL
    UNION
    SELECT order_id FROM order_items WHERE product_id IN (
      SELECT product_id FROM htap_sync_changes WHERE product_id IS NOT NULL
    )
    LIMIT 50001
  `);
  if (rows.length > 50000) return { mode: "full" as const };
  return { mode: "incremental" as const, ids: rows.map(row => row.order_id) };
}

export async function* batches(source: Client, ids?: string[]) {
  // pg keeps bigint IDs and numeric prices as strings. Avoid JS rounding.
  await source.query(`
    DECLARE snapshot_rows NO SCROLL CURSOR FOR
    SELECT order_id, user_id, product_id, quantity, unit_price, total_amount,
      status, category, floor(extract(epoch FROM order_created_at))::bigint AS order_created_at
    FROM order_analytics_source
    ${ids ? "WHERE order_id = ANY($1::bigint[])" : ""}
  `, ids ? [ids] : []);
  for (;;) {
    const { rows } = await source.query("FETCH FORWARD 10000 FROM snapshot_rows");
    if (!rows.length) break;
    for (const row of rows) {
      const seconds = Number(row.order_created_at);
      if (!Number.isInteger(seconds) || seconds < 0 || seconds > 4294967295) {
        throw new Error("Order timestamp outside the ClickHouse DateTime range");
      }
      row.order_created_at = seconds;
    }
    yield rows;
  }
  await source.query("CLOSE snapshot_rows");
}
