const { Pool } = require('pg');
const { SCHEMA_STATEMENTS } = require('./schema');
const { decryptJson } = require('./cryptoStore');

let state = {
    mode: null, // 'neon_postgres' | 'memory_test'
    pool: null,
    pglite: null,
    initPromise: null,
    schemaReady: false
};

function needsPostgresSsl(connectionString) {
    if (!connectionString) return false;
    return (
        connectionString.includes('sslmode=require') ||
        connectionString.includes('sslmode=verify-full') ||
        connectionString.includes('.neon.tech') ||
        process.env.POSTGRES_SSL === 'true'
    );
}

async function createDriver() {
    const databaseUrl = (process.env.DATABASE_URL || '').trim();
    const allowMemoryTest = process.env.PGLITE_DATA_DIR === 'memory://' || databaseUrl === 'pglite://memory';

    if (databaseUrl && !databaseUrl.startsWith('pglite://')) {
        const isServerless = Boolean(process.env.VERCEL);
        const pool = new Pool({
            connectionString: databaseUrl,
            ssl: needsPostgresSsl(databaseUrl) ? { rejectUnauthorized: true } : undefined,
            max: Number(process.env.PG_POOL_MAX || (isServerless ? 4 : 10)),
            connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS || 10000),
            idleTimeoutMillis: Number(process.env.PG_IDLE_TIMEOUT_MS || (isServerless ? 5000 : 30000)),
            query_timeout: Number(process.env.PG_QUERY_TIMEOUT_MS || 15000),
            keepAlive: true,
            keepAliveInitialDelayMillis: 1000,
            allowExitOnIdle: isServerless
        });
        pool.on('error', (err) => {
            console.error('[TomPED PG Pool Error]', err && err.message ? err.message : err);
        });
        state.mode = 'neon_postgres';
        state.pool = pool;
        state.pglite = null;
        return;
    }

    if (!allowMemoryTest) {
        throw new Error(
            'DATABASE_URL não configurada. Nenhum armazenamento local em disco é permitido no TomPED: configure DATABASE_URL com sua connection string do Neon PostgreSQL.'
        );
    }

    const { PGlite } = await import('@electric-sql/pglite');
    const pglite = new PGlite('memory://');
    await pglite.waitReady;
    state.mode = 'memory_test';
    state.pglite = pglite;
    state.pool = null;
}

async function ensureSchema() {
    if (state.schemaReady) return;
    const check = await query(
        `SELECT
            to_regclass('public.idx_users_email_hash') AS email_idx,
            to_regclass('public.activity_backups') AS backups_tbl,
            to_regclass('public.billing_checkouts') AS billing_tbl,
            to_regclass('public.idx_subscriptions_provider_payment') AS sub_pay_idx,
            to_regclass('public.idx_subscriptions_user_status_end') AS sub_user_end_idx,
            to_regclass('public.idx_subscriptions_billing_mode') AS sub_billing_mode_idx,
            to_regclass('public.idx_billing_checkouts_status') AS checkout_status_idx,
            to_regclass('public.idx_evolutions_group_patient_created') AS evo_group_patient_idx,
            to_regclass('public.scoraped_config') AS scoraped_cfg_tbl,
            to_regclass('public.scoraped_devices') AS scoraped_dev_tbl,
            to_regclass('public.scoraped_subscriptions') AS scoraped_sub_tbl,
            to_regclass('public.scoraped_challenges') AS scoraped_chl_tbl,
            EXISTS(
                SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'scoraped_config' AND column_name = 'switch_cooldown_hours'
            ) AS scoraped_v2_cfg,
            EXISTS(
                SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'scoraped_devices' AND column_name = 'last_switch_at'
            ) AS scoraped_v2_dev`
    );
    const row = check.rows[0] || {};
    if (
        row.email_idx
        && row.backups_tbl
        && row.billing_tbl
        && row.sub_pay_idx
        && row.sub_user_end_idx
        && row.sub_billing_mode_idx
        && row.checkout_status_idx
        && row.evo_group_patient_idx
        && row.scoraped_cfg_tbl
        && row.scoraped_dev_tbl
        && row.scoraped_sub_tbl
        && row.scoraped_chl_tbl
        && row.scoraped_v2_cfg
        && row.scoraped_v2_dev
    ) {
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
    return decryptJson(val, fallback);
}

function getDbMode() {
    return state.mode || (process.env.DATABASE_URL ? 'neon_postgres' : 'unconfigured');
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
