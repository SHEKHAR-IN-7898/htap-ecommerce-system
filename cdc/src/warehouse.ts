import type { ClickHouseClient } from "@clickhouse/client";
import type { Client } from "pg";

async function select<T>(ch: ClickHouseClient, query: string) {
  const result = await ch.query({ query, format: "JSONEachRow" });
  return result.json<T>();
}

export async function tableId(ch: ClickHouseClient, table: string) {
  const [row] = await select<{ id: string; engine: string; db_engine: string }>(ch, `
    SELECT toString(uuid) AS id, engine,
      (SELECT engine FROM system.databases WHERE name = currentDatabase()) AS db_engine
    FROM system.tables WHERE database = currentDatabase() AND name = '${table}'
  `);
  if (row?.db_engine !== "Atomic" || row.engine !== "MergeTree") {
    throw new Error("Sync requires an Atomic database and a MergeTree fact_orders table");
  }
  return row.id;
}

export async function reuseRows(ch: ClickHouseClient, stage: string, ids: string[]) {
  const keys = stage + "_keys";
  await ch.command({ query: `CREATE TABLE ${keys} (order_id UInt64) ENGINE = Memory` });
  if (ids.length) {
    await ch.insert({ table: keys, values: ids.map(order_id => ({ order_id })), format: "JSONEachRow" });
  }
  const parts = await select<{ part: string; touched: number }>(ch, `
    SELECT _partition_id AS part,
           max(order_id IN (SELECT order_id FROM ${keys})) AS touched
    FROM fact_orders GROUP BY _partition_id
  `);
  let reused = 0;
  for (const { part, touched } of parts) {
    if (!/^\d{6}$/.test(part)) throw new Error("Expected monthly fact_orders partitions");
    if (touched) {
      await ch.command({ query: `
        INSERT INTO ${stage} SELECT * FROM fact_orders
        WHERE _partition_id = '${part}' AND order_id NOT IN (SELECT order_id FROM ${keys})
      ` });
    } else {
      await ch.command({
        query: `ALTER TABLE ${stage} ATTACH PARTITION ID '${part}' FROM fact_orders`,
      });
      reused++;
    }
  }
  return reused;
}

type Totals = { items: string; cents: string };

export async function verify(source: Client, ch: ClickHouseClient, stage: string) {
  const { rows: [expected] } = await source.query<Totals>(`
    SELECT count(*)::text AS items,
      (coalesce(sum(quantity * unit_price), 0) * 100)::numeric(38,0)::text AS cents
    FROM order_items
  `);
  const [actual] = await select<Totals>(ch, `
    SELECT toString(count()) AS items,
      toString(toInt128(sum(total_amount) * 100)) AS cents FROM ${stage}
  `);
  if (expected.items !== actual?.items || expected.cents !== actual?.cents) {
    throw new Error("Staged row count or revenue mismatch");
  }
  if (expected.items === "0") {
    const { rows: [state] } = await source.query("SELECT published_uuid FROM htap_sync_state");
    if (!state.published_uuid && (await select(ch, "SELECT 1 FROM fact_orders LIMIT 1")).length) {
      throw new Error("Empty source cannot bootstrap over an existing nonempty destination");
    }
  }
  return expected;
}
