const crypto = require('crypto');
const { query } = require('./db');
const { getAppSecret, decryptText } = require('./cryptoStore');
const { normalizePlanTier } = require('./plans');

const VALID_UFS = new Set([
    'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG',
    'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO'
]);

const COOKIE_NAME = 'tomped_session';
const TOKEN_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(password, salt, 64).toString('hex');
    return `${salt}:${derived}`;
}

const DUMMY_PASSWORD_HASH = hashPassword('tomped-timing-defense-constant');

function verifyPassword(password, storedHash) {
    if (!storedHash || !storedHash.includes(':')) {
        crypto.scryptSync(String(password || ''), 'dummy-salt', 64);
        return false;
    }
    const [salt, keyHex] = storedHash.split(':');
    const keyBuf = Buffer.from(keyHex, 'hex');
    const derivedBuf = crypto.scryptSync(password, salt, 64);
    if (keyBuf.length !== derivedBuf.length) return false;
    return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

function base64UrlEncode(input) {
    return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(input) {
    return Buffer.from(input, 'base64url').toString('utf8');
}

function signToken(payload, ttlSeconds = TOKEN_TTL_SECONDS) {
    const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const now = Math.floor(Date.now() / 1000);
    const body = base64UrlEncode(JSON.stringify({
        ...payload,
        iat: now,
        exp: now + ttlSeconds
    }));
    const signature = crypto
        .createHmac('sha256', getAppSecret())
        .update(`${header}.${body}`)
        .digest('base64url');
    return `${header}.${body}.${signature}`;
}

function verifyToken(token) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [header, body, sig] = parts;
    const expected = crypto
        .createHmac('sha256', getAppSecret())
        .update(`${header}.${body}`)
        .digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        return null;
    }
    try {
        const parsed = JSON.parse(base64UrlDecode(body));
        if (!parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) {
            return null;
        }
        return parsed;
    } catch {
        return null;
    }
}

function parseCookies(cookieHeader) {
    const cookies = {};
    if (!cookieHeader) return cookies;
    for (const part of cookieHeader.split(';')) {
        const idx = part.indexOf('=');
        if (idx === -1) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k) {
            try {
                cookies[k] = decodeURIComponent(v);
            } catch {
                cookies[k] = v;
            }
        }
    }
    return cookies;
}

function isHttpsRequest(req) {
    return (
        process.env.NODE_ENV === 'production' ||
        Boolean(process.env.VERCEL) ||
        Boolean(req?.secure) ||
        String(req?.headers?.['x-forwarded-proto'] || '').includes('https')
    );
}

function setSessionCookie(res, token, req = null) {
    res.cookie(COOKIE_NAME, token, {
        httpOnly: true,
        sameSite: 'lax',
        secure: isHttpsRequest(req),
        path: '/',
        maxAge: TOKEN_TTL_SECONDS * 1000
    });
}

function clearSessionCookie(res, req = null) {
    res.clearCookie(COOKIE_NAME, {
        httpOnly: true,
        sameSite: 'lax',
        secure: isHttpsRequest(req),
        path: '/'
    });
}

function extractToken(req) {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
        return authHeader.slice(7).trim();
    }
    const cookies = parseCookies(req.headers.cookie);
    return cookies[COOKIE_NAME] || null;
}

function sanitizeUser(row) {
    if (!row) return null;
    return {
        id: row.id,
        name: decryptText(row.name),
        email: decryptText(row.email),
        phone: decryptText(row.phone || ''),
        roleType: row.role_type,
        crm: decryptText(row.crm) || '',
        crmUf: row.crm_uf || '',
        rqe: decryptText(row.rqe) || '',
        matricula: decryptText(row.matricula) || '',
        institution: decryptText(row.institution) || '',
        coren: decryptText(row.coren) || '',
        corenUf: row.coren_uf || '',
        planTier: normalizePlanTier(row.plan_tier),
        subscriptionStatus: row.subscription_status || 'active',
        tokenVersion: Number(row.token_version || 1),
        lgpdAcceptedAt: row.lgpd_accepted_at,
        createdAt: row.created_at
    };
}

function validateProfessionalFields(input) {
    const roleType = String(input.roleType || '').trim();
    if (!['doctor', 'student', 'nurse'].includes(roleType)) {
        return { error: 'Tipo de perfil inválido. Escolha Médico, Estudante ou Enfermeiro.' };
    }

    const cleaned = {
        roleType,
        crm: null,
        crmUf: null,
        rqe: null,
        matricula: null,
        institution: null,
        coren: null,
        corenUf: null
    };

    if (roleType === 'doctor') {
        const crm = String(input.crm || '').replace(/\s+/g, '').toUpperCase();
        const crmUf = String(input.crmUf || '').trim().toUpperCase();
        const rqe = String(input.rqe || '').trim();
        if (!/^[A-Z0-9.-]{3,16}$/.test(crm)) {
            return { error: 'Médicos devem informar um número de CRM válido.' };
        }
        if (!VALID_UFS.has(crmUf)) {
            return { error: 'Selecione a UF válida do CRM.' };
        }
        cleaned.crm = crm;
        cleaned.crmUf = crmUf;
        cleaned.rqe = rqe || null;
    } else if (roleType === 'student') {
        const matricula = String(input.matricula || '').trim();
        const institution = String(input.institution || '').trim();
        if (matricula.length < 3 || matricula.length > 40) {
            return { error: 'Estudantes devem informar o número de matrícula (mínimo 3 caracteres).' };
        }
        cleaned.matricula = matricula;
        cleaned.institution = institution || null;
    } else if (roleType === 'nurse') {
        const coren = String(input.coren || '').replace(/\s+/g, '').toUpperCase();
        const corenUf = String(input.corenUf || '').trim().toUpperCase();
        if (!/^[A-Z0-9.-]{3,16}$/.test(coren)) {
            return { error: 'Enfermeiros devem informar um número de COREN válido.' };
        }
        if (!VALID_UFS.has(corenUf)) {
            return { error: 'Selecione a UF válida do COREN.' };
        }
        cleaned.coren = coren;
        cleaned.corenUf = corenUf;
    }

    return { data: cleaned };
}

function buildActorSnapshot(user) {
    return {
        id: user.id,
        name: user.name,
        roleType: user.roleType || user.role_type,
        crm: user.crm || null,
        crmUf: user.crmUf || user.crm_uf || null,
        rqe: user.rqe || null,
        matricula: user.matricula || null,
        institution: user.institution || null,
        coren: user.coren || null,
        corenUf: user.corenUf || user.coren_uf || null
    };
}

function formatActorCredentials(actor) {
    if (!actor) return '';
    const role = actor.roleType || actor.role_type;
    if (role === 'doctor') {
        const parts = [`CRM/${actor.crmUf || actor.crm_uf || '--'} ${actor.crm || '--'}`];
        if (actor.rqe) parts.push(`RQE ${actor.rqe}`);
        return parts.join(' • ');
    }
    if (role === 'student') {
        const parts = [`Matrícula ${actor.matricula || '--'}`];
        if (actor.institution) parts.push(actor.institution);
        return parts.join(' • ');
    }
    if (role === 'nurse') {
        return `COREN/${actor.corenUf || actor.coren_uf || '--'} ${actor.coren || '--'}`;
    }
    return '';
}

function formatActorStamp(actor) {
    if (!actor) return '';
    const role = actor.roleType || actor.role_type;
    const prefix = role === 'doctor' ? 'Dr(a).' : role === 'student' ? 'Acad.' : 'Enf.';
    const creds = formatActorCredentials(actor);
    return creds ? `${prefix} ${actor.name} (${creds})` : `${prefix} ${actor.name}`;
}

async function loadCurrentUser(req) {
    const token = extractToken(req);
    const decoded = verifyToken(token);
    if (!decoded || !decoded.sub) return null;

    const { rows } = await query(
        `SELECT u.*,
                (
                    u.plan_tier <> 'free'
                    AND EXISTS(
                        SELECT 1 FROM subscriptions s
                        WHERE s.user_id = u.id AND s.plan_tier <> 'free'
                    )
                    AND NOT EXISTS(
                        SELECT 1 FROM subscriptions s
                        WHERE s.user_id = u.id
                          AND s.plan_tier <> 'free'
                          AND s.status = 'active'
                          AND (s.current_period_end IS NULL OR s.current_period_end > NOW())
                    )
                ) AS needs_expiry_sync,
                (
                    SELECT ss.plan_tier FROM scoraped_subscriptions ss
                    WHERE ss.user_id = u.id
                      AND ss.status = 'active'
                      AND (ss.current_period_end IS NULL OR ss.current_period_end > NOW())
                    ORDER BY ss.current_period_end DESC NULLS LAST, ss.created_at DESC
                    LIMIT 1
                ) AS active_scoraped_plan
         FROM users u
         WHERE u.id = $1
         LIMIT 1`,
        [decoded.sub]
    );
    if (rows.length === 0) return null;
    const row = rows[0];
    if (decoded.tv !== undefined && Number(row.token_version || 1) !== Number(decoded.tv)) {
        return null;
    }
    if (row.needs_expiry_sync) {
        const { syncExpiredSubscriptionForUser } = require('./planLifecycle');
        const sync = await syncExpiredSubscriptionForUser(row.id, req);
        if (sync.expired) {
            row.plan_tier = 'free';
            row.subscription_status = 'active';
        }
    }
    if (normalizePlanTier(row.plan_tier) === 'free' && row.active_scoraped_plan) {
        row.plan_tier = normalizePlanTier(row.active_scoraped_plan);
        row.subscription_status = 'active';
    }
    return sanitizeUser(row);
}

async function requireAuth(req, res, next) {
    try {
        const user = await loadCurrentUser(req);
        if (!user) {
            return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
        }
        req.user = user;
        next();
    } catch (err) {
        next(err);
    }
}

module.exports = {
    VALID_UFS,
    DUMMY_PASSWORD_HASH,
    hashPassword,
    verifyPassword,
    signToken,
    verifyToken,
    setSessionCookie,
    clearSessionCookie,
    sanitizeUser,
    validateProfessionalFields,
    buildActorSnapshot,
    formatActorCredentials,
    formatActorStamp,
    loadCurrentUser,
    requireAuth
};
