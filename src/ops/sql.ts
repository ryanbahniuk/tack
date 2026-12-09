import { Database } from 'bun:sqlite';
import { getDb } from '../db/connection';
import { DB_PATH } from '../paths';

const allowed = 'Only one read-only SELECT, WITH, EXPLAIN, or permitted PRAGMA statement is allowed';

function tokens(sql: string): string[] {
  const parts: string[] = [];
  const pattern = /\s+|--[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[A-Za-z_][A-Za-z_0-9]*|./gy;
  for (const match of sql.matchAll(pattern)) {
    const part = match[0];
    if (!/^\s|^--|^\/\*/.test(part)) parts.push(part);
  }
  return parts;
}

function validate(sql: string) {
  const parts = tokens(sql);
  const end = parts.indexOf(';');
  if (end !== -1 && end !== parts.length - 1) throw new Error(allowed);
  const statement = end === -1 ? parts : parts.slice(0, end);
  const first = statement[0]?.toUpperCase();
  if (first === 'PRAGMA') {
    const name = statement[1]?.toLowerCase();
    if (!['table_info', 'table_xinfo', 'index_list', 'index_info', 'foreign_key_list'].includes(name ?? '') || statement.includes('=')) throw new Error(allowed);
  } else if (!['SELECT', 'WITH', 'EXPLAIN'].includes(first ?? '')) throw new Error(allowed);
}

function readOnly<T>(path: string, fn: (db: Database) => T): T {
  getDb(path);
  const db = new Database(path, { readonly: true });
  try {
    db.exec('PRAGMA query_only = ON');
    return fn(db);
  } finally { db.close(); }
}

export function tackDbSchema(path = DB_PATH) {
  return readOnly(path, db => {
    const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    return { tables: tables.map(({ name }) => {
      const quoted = `"${name.replaceAll('"', '""')}"`;
      const columns = db.query<{ name: string; type: string; notnull: number; pk: number; dflt_value: unknown }, []>(`PRAGMA table_info(${quoted})`).all().map(({ name, type, notnull, pk, dflt_value }) => ({ name, type, notnull, pk, dflt_value }));
      const foreignKeys = db.query<{ from: string; table: string; to: string }, []>(`PRAGMA foreign_key_list(${quoted})`).all().map(({ from, table, to }) => ({ from, table, to }));
      const indexes = db.query<{ name: string }, []>(`PRAGMA index_list(${quoted})`).all().map(index => index.name);
      return { name, columns, foreignKeys, indexes };
    }) };
  });
}

export function queryTackDb({ sql, params = [], limit = 200 }: { sql: string; params?: (string | number | null)[]; limit?: number }, path = DB_PATH) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 2000) throw new Error('Limit must be an integer between 1 and 2000');
  validate(sql);
  return readOnly(path, db => {
    let stmt = db.query(sql);
    const originalColumns = stmt.columnNames;
    if (originalColumns.length && ['SELECT', 'WITH'].includes(tokens(sql)[0]?.toUpperCase() ?? '')) {
      const inner = sql.replace(/;(?:(?:\s|--[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\/))*$/, '');
      stmt = db.query(`SELECT * FROM (${inner}\n)`);
    }
    const rowColumns = stmt.columnNames;
    const columns = rowColumns.map(name => {
      if (originalColumns.includes(name)) return name;
      const base = name.replace(/:\d+$/, '');
      return originalColumns.includes(base) ? base : name;
    });
    const rows: unknown[][] = [];
    let truncated = false;
    for (const row of stmt.iterate(...params) as Iterable<Record<string, unknown>>) {
      if (rows.length === limit) { truncated = true; break; }
      rows.push(rowColumns.map(column => {
        const value = row[column];
        return value instanceof Uint8Array ? `<blob ${value.byteLength} bytes>` : value;
      }));
    }
    return { columns, rows, rowCount: rows.length, truncated };
  });
}
