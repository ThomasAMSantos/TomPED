const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { SCHEMA_STATEMENTS } = require('./schema');

let state = {
    mode: null, // 'neon_postgres' | 'pglite_local'
    pool: null,
    pglite: null,
    initPromise: null,
    schemaReady: false
};

function needsPostgresSsl(connectionString) {
    if (!connectionString) return false;
    return (
        connectionString.includes('sslmode=require') ||
        connectionString.includes('.neon.tech') ||
        process.env.POSTGRES_SSL === 'true'
    );
}

async function createDriver() {
    const databaseUrl = (process.env.DATABASE_URL || '').trim();
    if (databaseUrl && !databaseUrl.startsWith('pglite://')) {
        const pool = new Pool({
            connectionString: databaseUrl,
            ssl: needsPostgresSsl(databaseUrl) ? { rejectUnauthorized: false } : undefined,
            max: Number(process.env.PG_POOL_MAX || 10)
        });
        await pool.query('SELECT 1');
        state.mode = 'neon_postgres';
        state.pool = pool;
        state.pglite = null;
        return;
    }

    const { PGlite } = await import('@electric-sql/pglite');
    let dataDir = process.env.PGLITE_DATA_DIR || path.join(process.cwd(), 'data', 'tomped-pg');
    if (databaseUrl.startsWith('pglite://')) {
        dataDir = databaseUrl.replace('pglite://', '') || 'memory://';
    }

    if (dataDir !== 'memory://' && !dataDir.startsWith('memory://')) {
        fs.mkdirSync(dataDir, { recursive: true });
    }

    const pglite = new PGlite(dataDir);
    await pglite.waitReady;
    state.mode = 'pglite_local';
    state.pglite = pglite;
    state.pool = null;
}

async function ensureSchema() {
    if (state.schemaReady) return;
    const check = await query("SELECT to_regclass('public.evolution_audit_logs') AS ready");
    if (check.rows[0]?.ready) {
        await query("ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT DEFAULT ''");
        await query('ALTER TABLE groups ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ DEFAULT NULL');
        await query('ALTER TABLE groups ADD COLUMN IF NOT EXISTS deleted_by TEXT REFERENCES users(id)');
        await query('CREATE INDEX IF NOT EXISTS idx_groups_owner_active ON groups(owner_id, deleted_at)');
        await query('ALTER TABLE group_memberships ADD COLUMN IF NOT EXISTS pro_unlimited_access BOOLEAN NOT NULL DEFAULT FALSE');
        state.schemaReady = true;
        return;
    }
    for (const stmt of SCHEMA_STATEMENTS) {
        await query(stmt);
    }
    state.schemaReady = true;
}

async function initDb() {
    if (state.schemaReady && (state.pool || state.pglite)) {
        return state;
    }
    if (!state.initPromise) {
        state.initPromise = (async () => {
            await createDriver();
            await ensureSchema();
            return state;
        })().catch((err) => {
            state.initPromise = null;
            throw err;
        });
    }
    return state.initPromise;
}

async function query(text, params = []) {
    if (!state.pool && !state.pglite) {
        await initDb();
    }
    if (state.pool) {
        return state.pool.query(text, params);
    }
    return state.pglite.query(text, params);
}

async function withTransaction(fn) {
    await initDb();
    if (state.pool) {
        const client = await state.pool.connect();
        try {
            await client.query('BEGIN');
            const result = await fn({
                query: (text, params = []) => client.query(text, params)
            });
            await client.query('COMMIT');
            return result;
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
    }

    return state.pglite.transaction(async (tx) => {
        return fn({
            query: (text, params = []) => tx.query(text, params)
        });
    });
}

function parseJson(val, fallback = {}) {
    if (val === null || val === undefined) return fallback;
    if (typeof val === 'string') {
        try {
            return JSON.parse(val);
        } catch {
            return fallback;
        }
    }
    return val;
}

function getDbMode() {
    return state.mode || (process.env.DATABASE_URL ? 'neon_postgres' : 'pglite_local');
}

async function closeDb() {
    if (state.pool) {
        await state.pool.end();
    }
    if (state.pglite) {
        await state.pglite.close();
    }
    state = {
        mode: null,
        pool: null,
        pglite: null,
        initPromise: null,
        schemaReady: false
    };
}

module.exports = {
    initDb,
    query,
    withTransaction,
    parseJson,
    getDbMode,
    closeDb
};
