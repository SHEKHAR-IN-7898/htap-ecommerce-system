import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg from "pg";
import { createClient } from "@clickhouse/client";
import { integer, orderIds, runBatch, summarize } from "./workload.js";

dotenv.config({ path: fileURLToPath(new URL("../../.env", import.meta.url)), quiet: true });
const env = process.env;
if (!env.DATABASE_URL) throw new Error("DATABASE_URL is missing. Configure the root .env file.");

const config = {
  orders: integer(env.OLTP_REQUESTS, 1000, 10000),
  reports: integer(env.OLAP_REQUESTS, 20, 500, 0),
  pool: integer(env.BENCH_PG_POOL, 10, 64),
  readers: integer(env.OLTP_CONCURRENCY, 10, 256),
  analysts: integer(env.OLAP_CONCURRENCY, 2, 32),
  seed: integer(env.BENCH_SEED, 42, 4294967295, 0),
  repeats: integer(env.BENCH_REPEATS, 1, 10),
};
const compare = process.argv.includes("--compare");
const pool = new pg.Pool({
  connectionString: env.DATABASE_URL, max: config.pool,
  connectionTimeoutMillis: 30000, statement_timeout: 30000,
});
const ch = config.reports ? createClient({
  url: env.CLICKHOUSE_URL ?? "http://localhost:8123",
  username: env.CLICKHOUSE_USER ?? "default", password: env.CLICKHOUSE_PASSWORD ?? "",
  database: env.CLICKHOUSE_DB ?? "htap_analytics",
  max_open_connections: Math.max(10, config.analysts),
  request_timeout: 30000,
}) : null;

const point = "SELECT id, user_id, status, total_amount, created_at FROM orders WHERE id = $1 LIMIT 1";
const revenue = "round(sum(total_amount), 2) AS revenue";
const reports = [
  `SELECT ${revenue} FROM fact_orders`,
  `SELECT category, ${revenue} FROM fact_orders GROUP BY category ORDER BY revenue DESC`,
  `SELECT toDate(order_created_at) AS day, ${revenue} FROM fact_orders GROUP BY day ORDER BY day`,
  `SELECT product_id, sum(quantity) AS units, ${revenue} FROM fact_orders GROUP BY product_id ORDER BY revenue DESC LIMIT 10`,
  `SELECT user_id, ${revenue} FROM fact_orders GROUP BY user_id ORDER BY revenue DESC LIMIT 20`,
];

async function lookup(id: number, prepared: boolean) {
  const start = performance.now();
  const client = await pool.connect();
  const acquired = performance.now();
  try {
    const result = await client.query({
      text: point, values: [id], name: prepared ? "order-by-id-v1" : undefined,
    });
    if (result.rowCount !== 1) throw new Error(`Order ${id} disappeared during the run`);
    return { poolMs: acquired - start, queryMs: performance.now() - acquired };
  } finally {
    client.release();
  }
}

async function report(i: number) {
  if (!ch) throw new Error("ClickHouse is disabled");
  const result = await ch.query({query: reports[i % reports.length], format: "JSONEachRow"});
  if (!(await result.json()).length) throw new Error("Empty report");
}

async function main() {
  const {rows: [range]} = await pool.query("SELECT min(id), max(id), count(*) FROM orders");
  const ids = orderIds(Number(range.min), Number(range.max), Number(range.count),
    config.orders, config.seed);
  let facts = 0;
  if (ch) {
    const rows = await ch.query({query: "SELECT count() AS n FROM fact_orders", format: "JSONEachRow"});
    facts = Number((await rows.json<{ n: string }>())[0]?.n);
    if (!facts) throw new Error("Sync the ClickHouse snapshot before benchmarking");
  }
  const plan = await pool.query("EXPLAIN (ANALYZE, BUFFERS) " + point, [ids[0]]);
  console.log(JSON.stringify({config, orders: Number(range.count), facts,
    plan: plan.rows.map(row => row["QUERY PLAN"])}));

  const modes = compare ? ["burst", "prepared", "bounded"] : ["bounded"];
  for (let round = 1; round <= config.repeats; round++) {
    // Rotate the first scenario so a single mode does not always run coldest.
    for (const mode of modes) {
      const prepared = mode !== "burst";
      const bounded = mode === "bounded";
      await Promise.all(Array.from({length: config.pool}, (_, i) => lookup(ids[i % ids.length], prepared)));
      for (let i = 0; i < Math.min(reports.length, config.reports); i++) await report(i);

      const [orders, analytics] = await runBatch([
        { count: ids.length, limit: bounded ? config.readers : ids.length, job: i => lookup(ids[i], prepared) },
        { count: config.reports, limit: bounded ? config.analysts : config.reports, job: report },
      ]);
      const oltp = summarize(orders);
      const olap = analytics.length ? summarize(analytics) : null;
      const batchMs = Math.max(oltp.elapsedMs, olap?.elapsedMs ?? 0);
      console.log(JSON.stringify({round, mode, batchMs, oltp, olap}, (_, value) =>
        typeof value === "number" ? Number(value.toFixed(3)) : value));
    }
    modes.push(modes.shift()!);
  }
}

try {
  await main();
} finally {
  await Promise.all([pool.end(), ch?.close()]);
}
