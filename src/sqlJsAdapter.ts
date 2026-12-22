import type { SqlDatabase, SqlStatement } from './dbCleaner';

export function wrapSqlJs(db: { prepare(sql: string): any; exec(sql: string): unknown }): SqlDatabase {
  return {
    exec(sql: string) {
      db.exec(sql);
    },
    prepare(sql: string): SqlStatement {
      return {
        all(...params: unknown[]) {
          const stmt = db.prepare(sql) as {
            bind(params?: unknown[]): boolean;
            step(): boolean;
            getAsObject(): Record<string, unknown>;
            free(): boolean;
          };
          try {
            if (params.length) stmt.bind(params);
            const rows: unknown[] = [];
            while (stmt.step()) rows.push(stmt.getAsObject());
            return rows;
          } finally {
            stmt.free();
          }
        },
        get(...params: unknown[]) {
          const stmt = db.prepare(sql) as {
            bind(params?: unknown[]): boolean;
            step(): boolean;
            getAsObject(): Record<string, unknown>;
            free(): boolean;
          };
          try {
            if (params.length) stmt.bind(params);
            return stmt.step() ? stmt.getAsObject() : undefined;
          } finally {
            stmt.free();
          }
        },
        run(...params: unknown[]) {
          const stmt = db.prepare(sql) as {
            run(params?: unknown[]): void;
            free(): boolean;
          };
          try {
            stmt.run(params);
            return { changes: 0 };
          } finally {
            stmt.free();
          }
        },
      };
    },
  };
}
