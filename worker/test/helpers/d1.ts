import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");

class Statement {
  constructor(private readonly db: DatabaseSync, private readonly sql: string, private readonly values: unknown[] = [],
    private readonly counter: { queries: number }) {}

  bind(...values: unknown[]): Statement {
    return new Statement(this.db, this.sql, values, this.counter);
  }

  execute(): { results: any[]; meta: { changes: number } } {
    this.counter.queries += 1;
    const statement = this.db.prepare(this.sql);
    if (/^\s*(SELECT|WITH)/i.test(this.sql) || /RETURNING/i.test(this.sql)) {
      const results = statement.all(...(this.values as any[]));
      return { results, meta: { changes: results.length } };
    }
    const info = statement.run(...(this.values as any[]));
    return { results: [], meta: { changes: Number(info.changes) } };
  }

  async all<T>(): Promise<{ results: T[]; meta: { changes: number } }> {
    return this.execute();
  }

  async run(): Promise<{ results: unknown[]; meta: { changes: number } }> {
    return this.execute();
  }

  async first<T>(): Promise<T | null> {
    return (this.execute().results[0] as T) ?? null;
  }
}

export function fakeD1(path = ":memory:"): { db: D1Database; raw: DatabaseSync; counter: { queries: number } } {
  const raw = new DatabaseSync(path);
  for (const file of readdirSync(MIGRATIONS).sort()) raw.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
  const counter = { queries: 0 };
  const db = {
    prepare: (sql: string) => new Statement(raw, sql, [], counter),
    batch: async (statements: Statement[]) => statements.map((statement) => statement.execute()),
  };
  return { db: db as unknown as D1Database, raw, counter };
}
