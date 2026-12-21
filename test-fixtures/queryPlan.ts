import { DatabaseSync } from "node:sqlite";
import { vi, type MockInstance } from "vitest";
import { createPersistenceSqlite, declaredIndexName, type PersistenceSqlite } from "../packages/persistence-sqlite/impl.ts";

export { declaredIndexName };

const SERVES = /^\s*(SELECT|UPDATE|DELETE)\b/i;

export interface PlannedStatement {
  sql: string;
  /** The plan lines SQLite prints for the statement with unbound parameters. */
  plan: string[];
  /** The names of the indexes the plan searches or scans, including the primary key and unique indexes. */
  indexes: string[];
}

export interface PlanProbe {
  /** An in-memory `persistence-sqlite` provider whose statements the probe records. */
  db: PersistenceSqlite;
  /** The recorded statements that read or write `collection`, each with its plan. */
  statements(collection: string): PlannedStatement[];
  /** The statements of `collection` whose SQL contains every fragment; throws when none does, so a renamed query fails loudly. */
  serving(collection: string, ...fragments: string[]): PlannedStatement[];
  /** Forgets the statements recorded so far. */
  reset(): void;
  stop(): void;
}

/** Records every statement `persistence-sqlite` prepares and explains it on the connection that prepared it. */
export function probePlans(): PlanProbe {
  const db = createPersistenceSqlite({ file: ":memory:" });
  const original = DatabaseSync.prototype.prepare;
  const spy: MockInstance<DatabaseSync["prepare"]> = vi.spyOn(DatabaseSync.prototype, "prepare");
  const statements = (collection: string): PlannedStatement[] => {
    const touches = new RegExp(`(?:FROM|UPDATE) "${collection}"`);
    const seen = new Set<string>();
    const out: PlannedStatement[] = [];
    spy.mock.calls.forEach(([sql], i) => {
      const connection = spy.mock.contexts[i];
      if (!(connection instanceof DatabaseSync) || !SERVES.test(sql) || !touches.test(sql) || seen.has(sql)) return;
      seen.add(sql);
      const plan = original.call(connection, `EXPLAIN QUERY PLAN ${sql}`).all().map((row) => String(row["detail"]));
      out.push({ sql, plan, indexes: plan.flatMap((line) => /USING (?:COVERING )?INDEX (\w+)/.exec(line)?.[1] ?? []) });
    });
    return out;
  };
  return {
    db,
    statements,
    serving(collection, ...fragments) {
      const found = statements(collection).filter((s) => fragments.every((f) => s.sql.includes(f)));
      if (found.length === 0) throw new Error(`no statement on "${collection}" contains ${fragments.map((f) => JSON.stringify(f)).join(" and ")}`);
      return found;
    },
    reset: () => spy.mockClear(),
    stop: () => {
      spy.mockRestore();
      db.close();
    },
  };
}
