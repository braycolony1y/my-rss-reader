import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { BASE_SCHEMA_VERSION, SCHEMA, SCHEMA_VERSION, SMART_GENERATION_SCHEMA } from './schema.js';

export function openSqlite(filename, { readOnly = false, cacheKiB = 32768, smartGenerations = false } = {}) {
    if (!readOnly) mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(filename, { readOnly, enableForeignKeyConstraints: true });
    try {
        // SQLite derives WAL/SHM permissions from the database file at creation.
        if(!readOnly&&filename!==':memory:')chmodSync(filename,0o600);
        // The page-cache budget is per connection, allocated as pages are used.
        // Temporary b-trees stay on disk: VACUUM/large sorts would otherwise
        // allocate a database-sized anonymous copy. No mmap: mapped pages count
        // as process RSS, which the memory budget uses to defer worker jobs.
        db.exec(`PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON; PRAGMA cache_size=-${cacheKiB}; PRAGMA temp_store=FILE; PRAGMA mmap_size=0;`);
        if (!readOnly) {
            const version = db.prepare('PRAGMA user_version').get().user_version;
            if (version > SCHEMA_VERSION) throw Error('SQLite schema is newer than this application; refusing to downgrade');
            // synchronous=FULL (as in HEAD): every committed save survives a
            // power/VM failure, which is the priority over write latency.
            db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=1000; PRAGMA journal_size_limit=16777216;');
            db.exec('BEGIN IMMEDIATE');
            try {
                db.exec(SCHEMA);
                // A maintenance worker spawned by a running v1 main process
                // can load this module. Only a new writer opts into migration.
                const targetVersion = smartGenerations ? SCHEMA_VERSION : Math.max(version, BASE_SCHEMA_VERSION);
                if (targetVersion === SCHEMA_VERSION) db.exec(SMART_GENERATION_SCHEMA);
                db.exec(`PRAGMA user_version=${targetVersion}; COMMIT`);
            }
            catch (error) { db.exec('ROLLBACK'); throw error; }
            db.exec('PRAGMA optimize=0x10002');
        }
        return db;
    } catch (error) { db.close(); throw error; }
}

export function assertIntegrity(db, { full = false } = {}) {
    const result = db.prepare(full ? 'PRAGMA integrity_check' : 'PRAGMA quick_check').all();
    if (result.some(row => Object.values(row)[0] !== 'ok')) throw Error('SQLite integrity check failed');
    if (db.prepare('PRAGMA foreign_key_check').get()) throw Error('SQLite foreign key check failed');
    return true;
}
