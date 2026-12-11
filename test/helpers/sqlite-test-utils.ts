import { DatabaseSync, StatementSync } from "node:sqlite";

/** Captures SQL whose prepared statements are actually executed during an operation. */
export async function captureExecutedSql<T>(operation: () => T | Promise<T>): Promise<{ result: T; sql: string[] }> {
  const originals = new Map<string, (...args: unknown[]) => unknown>();
  const sql: string[] = [];
  for (const method of ["all", "get", "iterate", "run"] as const) {
    const original = StatementSync.prototype[method] as (...args: unknown[]) => unknown;
    originals.set(method, original);
    Object.defineProperty(StatementSync.prototype, method, {
      ...Object.getOwnPropertyDescriptor(StatementSync.prototype, method),
      value: function (this: StatementSync, ...args: unknown[]) {
        sql.push(this.sourceSQL);
        return original.apply(this, args);
      },
    });
  }
  try {
    return { result: await operation(), sql };
  } finally {
    for (const [method, original] of originals)
      Object.defineProperty(StatementSync.prototype, method, {
        ...Object.getOwnPropertyDescriptor(StatementSync.prototype, method),
        value: original,
      });
  }
}

export function explainCapturedSql(db: DatabaseSync, sql: string): Array<{ detail: string }> {
  const parameters = Array.from(sql.matchAll(/\?/g), () => 0);
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...parameters) as Array<{ detail: string }>;
}
