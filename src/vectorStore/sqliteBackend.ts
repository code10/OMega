import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { VectorDocument } from './jsonStore.js';

const VECTOR_SCHEMA_SQL = `
  PRAGMA busy_timeout = 3000;
  PRAGMA synchronous = NORMAL;

  CREATE TABLE IF NOT EXISTS vector_docs (
    id TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    source TEXT NOT NULL,
    metadata TEXT NOT NULL,
    hash TEXT NOT NULL,
    vector BLOB NOT NULL,
    timestamp TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_vector_docs_source ON vector_docs(source);
  CREATE INDEX IF NOT EXISTS idx_vector_docs_hash ON vector_docs(hash);
`;

let _cachedDatabaseSync: (new (location: string) => any) | null | undefined;

function getDatabaseSyncCtor(): (new (location: string) => any) | null {
  if (_cachedDatabaseSync !== undefined) return _cachedDatabaseSync;
  try {
    const req = createRequire(import.meta.url);
    const sqlite = req('node:sqlite');
    _cachedDatabaseSync = typeof sqlite?.DatabaseSync === 'function' ? sqlite.DatabaseSync : null;
  } catch {
    _cachedDatabaseSync = null;
  }
  return _cachedDatabaseSync ?? null;
}

export function isSqliteVectorAvailable(): boolean {
  return getDatabaseSyncCtor() !== null;
}

function encodeVectorBlob(vec: number[]): Uint8Array {
  const f32 = new Float32Array(Array.isArray(vec) ? vec.length : 0);
  for (let i = 0; i < f32.length; i++) {
    f32[i] = typeof vec[i] === 'number' && Number.isFinite(vec[i]) ? vec[i] : 0;
  }
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
}

function decodeVectorBlob(blob: unknown): number[] {
  if (!blob) return [];
  let bytes: Uint8Array;
  if (blob instanceof Uint8Array) {
    bytes = blob;
  } else if (ArrayBuffer.isView(blob)) {
    bytes = new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength);
  } else if (blob instanceof ArrayBuffer) {
    bytes = new Uint8Array(blob);
  } else {
    return [];
  }
  const count = Math.floor(bytes.byteLength / 4);
  const copy = new Uint8Array(count * 4);
  copy.set(bytes.subarray(0, count * 4));
  const f32 = new Float32Array(copy.buffer);
  return Array.from(f32);
}

/**
 * Load all vector documents from a SQLite file using a short-lived handle
 * (prevents Windows EBUSY file-lock leaks across short-lived CLI/test runs).
 */
export function loadDocumentsFromSqlite(dbPath: string): VectorDocument[] {
  const DatabaseSync = getDatabaseSyncCtor();
  if (!DatabaseSync || !fs.existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(VECTOR_SCHEMA_SQL);
    const rows = db
      .prepare('SELECT id, text, source, metadata, hash, vector, timestamp FROM vector_docs')
      .all() as Array<{
        id: string;
        text: string;
        source: string;
        metadata: string;
        hash: string;
        vector: Uint8Array;
        timestamp: string;
      }>;
    return rows.map((r) => {
      let metadata: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(r.metadata || '{}');
        if (parsed && typeof parsed === 'object') metadata = parsed;
      } catch {
        metadata = {};
      }
      return {
        id: r.id,
        text: r.text,
        source: r.source,
        metadata,
        hash: r.hash,
        vector: decodeVectorBlob(r.vector),
        timestamp: r.timestamp
      };
    });
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Atomically persist the full document list into SQLite inside a transaction
 * using compact Float32Array BLOBs.
 */
export function saveDocumentsToSqlite(dbPath: string, docs: VectorDocument[]): void {
  const DatabaseSync = getDatabaseSyncCtor();
  if (!DatabaseSync) return;
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(VECTOR_SCHEMA_SQL);
    db.exec('BEGIN');
    try {
      db.exec('DELETE FROM vector_docs');
      const stmt = db.prepare(
        `INSERT OR REPLACE INTO vector_docs (id, text, source, metadata, hash, vector, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      for (const doc of docs) {
        stmt.run(
          doc.id,
          doc.text,
          doc.source,
          JSON.stringify(doc.metadata || {}),
          doc.hash,
          encodeVectorBlob(doc.vector),
          doc.timestamp
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}
