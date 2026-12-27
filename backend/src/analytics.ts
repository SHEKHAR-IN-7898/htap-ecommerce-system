// Only for the fixed, public dashboard queries. Never share across user-specific
// filters or authorization scopes. Store pending work only, never completed rows.
export function createAnalyticsClient(endpoint: string, database: string,
  username: string, password: string) {
  const pending = new Map<string, Promise<unknown[]>>();

  async function execute(sql: string, timeoutMs: number): Promise<unknown[]> {
    const url = new URL(endpoint);
    url.searchParams.set("database", database);
    const response = await fetch(url, {
      method: "POST",
      headers: { "X-ClickHouse-User": username, "X-ClickHouse-Key": password },
      body: sql + "\nFORMAT JSONEachRow",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`ClickHouse returned HTTP ${response.status}`);
    }
    const text = (await response.text()).trim();
    return text ? text.split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  }

  return function query<T>(sql: string, timeoutMs = 30_000): Promise<T[]> {
    const statement = sql.trim();
    const key = `${timeoutMs}:${statement}`;
    let result = pending.get(key);
    if (!result) {
      result = execute(statement, timeoutMs).finally(() => pending.delete(key));
      pending.set(key, result);
    }
    return result as Promise<T[]>;
  };
}
