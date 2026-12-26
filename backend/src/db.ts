import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import pg, { type QueryResultRow } from "pg";

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({
  path: path.resolve(__dirname, "../../.env"),
});

const max = Number(process.env.API_PG_POOL ?? 10);
if (!Number.isInteger(max) || max < 1 || max > 64) {
  throw new Error("API_PG_POOL must be an integer from 1 to 64");
}

export const pool = new Pool({
  max,
  connectionTimeoutMillis: 5000,
  connectionString: process.env.DATABASE_URL,
});

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = [],
  name?: string,
) {
  return pool.query<T>({ text, values: params, name });
}
