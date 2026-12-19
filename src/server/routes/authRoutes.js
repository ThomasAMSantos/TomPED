const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { query, withTransaction, getDbMode } = require('../db');
const {
    DUMMY_PASSWORD_HASH,
    hashPassword,
    verifyPassword,
    signToken,
    setSessionCookie,
    clearSessionCookie,
    sanitizeUser,
    validateProfessionalFields,
    loadCurrentUser,
    requireAuth
} = require('../auth');
const { getAllPlans } = require('../plans');
const {
    blindHash,
    encryptText
} = require('../cryptoStore');
const { recordBackupSnapshot, sanitizeSnapshotUser } = require('../backupService');

function getPrivateBundleVersion() {
    try {
        const metaPath = path.join(process.cwd(), 'build-private', 'meta.json');
        if (fs.existsSync(metaPath)) {
            const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
            if (parsed && parsed.bundleVersion) return parsed.bundleVersion;
        }
    } catch {
        // fallback below
    }
    return 'dev';
}

const router = express.Router();

router.get('/me', async (req, res, next) => {
    try {
        const user = await loadCurrentUser(req);
        res.json({
            user,
            dbMode: getDbMode(),
            plans: getAllPlans(),
            ...(user ? { bundleVersion: getPrivateBundleVersion() } : {})
        });
    } catch (err) {
        next(err);
    }
});

router.post('/register', async (req, res, next) => {
    try {
        const name = String(req.body.name || '').trim();
        const email = String(req.body.email || '').trim().toLowerCase();
        const phone = String(req.body.phone || '').trim().slice(0, 30);
        const password = String(req.body.password || '');
        const lgpdAccepted = Boolean(req.body.lgpdAccepted);

        if (name.length < 3) {
            return res.status(400).json({ error: 'Informe o nome completo (mínimo 3 caracteres).' });
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ error: 'Informe um e-mail válido.' });
        }
        if (!phone || phone.replace(/\D/g, '').length < 8) {
            return res.status(400).json({ error: 'Informe um telefone válido com DDD (mínimo 8 dígitos).' });
        }
        if (password.length < 6) {
            return res.status(400).json({ error: 'A senha deve ter no mínimo 6 caracteres.' });
        }
        if (!lgpdAccepted) {
            return res.status(400).json({ error: 'É necessário aceitar os termos de uso e aviso LGPD.' });
        }

        const prof = validateProfessionalFields(req.body);
        if (prof.error) {
            return res.status(400).json({ error: prof.error });
        }

        const emailHash = blindHash(email);
        const existing = await query(
            'SELECT id FROM users WHERE email_hash = $1 OR email = $2 LIMIT 1',
            [emailHash, email]
        );
        if (existing.rows.length > 0) {
            return res.status(409).json({ error: 'Já existe uma conta cadastrada com este e-mail.' });
        }

        const userId = crypto.randomUUID();
        const passwordHash = hashPassword(password);
        const { roleType, crm, crmUf, rqe, matricula, institution, coren, corenUf } = prof.data;

        const user = await withTransaction(async (tx) => {
            const { rows } = await tx.query(
                `INSERT INTO users (
                    id, name, email, email_hash, phone, password_hash, role_type,
                    crm, crm_uf, rqe, matricula, institution, coren, coren_uf,
                    plan_tier, subscription_status, token_version, lgpd_accepted_at
                ) VALUES (
                    $1, $2, $3, $4, $5, $6, $7,
                    $8, $9, $10, $11, $12, $13, $14,
                    'free', 'active', 1, NOW()
                ) RETURNING *`,
                [
                    userId,
                    encryptText(name),
                    encryptText(email),
                    emailHash,
                    encryptText(phone),
                    passwordHash,
                    roleType,
                    encryptText(crm),
                    crmUf,
                    encryptText(rqe),
                    encryptText(matricula),
                    encryptText(institution),
                    encryptText(coren),
                    corenUf
                ]
            );
            const registered = sanitizeUser(rows[0]);
            await recordBackupSnapshot(tx, {
                actor: registered,
                eventCategory: 'auth',
                action: 'REGISTER',
                entityType: 'user',
                entityId: registered.id,
                snapshotData: {
                    user: sanitizeSnapshotUser(registered),
                    lgpdAcceptedAt: registered.lgpdAcceptedAt
                },
                req
            });
            return registered;
        });

        const token = signToken({ sub: user.id, roleType: user.roleType, tv: user.tokenVersion });
        setSessionCookie(res, token, req);

        res.status(201).json({
            user,
            token,
            dbMode: getDbMode(),
            plans: getAllPlans(),
            bundleVersion: getPrivateBundleVersion()
        });
    } catch (err) {
        next(err);
    }
});

router.post('/login', async (req, res, next) => {
    try {
        const email = String(req.body.email || '').trim().toLowerCase();
        const password = String(req.body.password || '');

        if (!email || !password) {
            return res.status(400).json({ error: 'Informe e-mail e senha.' });
        }

        const emailHash = blindHash(email);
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
             WHERE u.email_hash = $1 OR u.email = $2
             LIMIT 1`,
            [emailHash, email]
        );
        const hashToVerify = rows[0] ? rows[0].password_hash : DUMMY_PASSWORD_HASH;
        const passwordValid = verifyPassword(password, hashToVerify);
        if (rows.length === 0 || !passwordValid) {
            return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
        }

        const userRow = rows[0];
        if (userRow.needs_expiry_sync) {
            const { syncExpiredSubscriptionForUser } = require('../planLifecycle');
            const sync = await syncExpiredSubscriptionForUser(userRow.id, req);
            if (sync.expired) {
                userRow.plan_tier = 'free';
                userRow.subscription_status = 'active';
            }
        }
        if (userRow.plan_tier === 'free' && userRow.active_scoraped_plan) {
            userRow.plan_tier = userRow.active_scoraped_plan;
            userRow.subscription_status = 'active';
        }
        const user = sanitizeUser(userRow);
        await recordBackupSnapshot({ query }, {
            actor: user,
            eventCategory: 'auth',
            action: 'LOGIN',
            entityType: 'user',
            entityId: user.id,
            snapshotData: { email: user.email, roleType: user.roleType },
            req
        });
        const token = signToken({ sub: user.id, roleType: user.roleType, tv: user.tokenVersion });
        setSessionCookie(res, token, req);

        res.json({
            user,
            token,
            dbMode: getDbMode(),
            plans: getAllPlans(),
            bundleVersion: getPrivateBundleVersion()
        });
    } catch (err) {
        next(err);
    }
});

router.post('/logout', (req, res) => {
    clearSessionCookie(res, req);
    res.json({ ok: true });
});

router.patch('/profile', requireAuth, async (req, res, next) => {
    try {
        const attemptedLocked = [];
        if (req.body.name !== undefined && String(req.body.name).trim() !== req.user.name) {
            attemptedLocked.push('Nome');
        }
        if (req.body.crm !== undefined && String(req.body.crm).replace(/\s+/g, '').toUpperCase() !== (req.user.crm || '')) {
            attemptedLocked.push('CRM');
        }
        if (req.body.crmUf !== undefined && String(req.body.crmUf).trim().toUpperCase() !== (req.user.crmUf || '')) {
            attemptedLocked.push('UF do CRM');
        }
        if (req.body.matricula !== undefined && String(req.body.matricula).trim() !== (req.user.matricula || '')) {
            attemptedLocked.push('Matrícula');
        }
        if (req.body.coren !== undefined && String(req.body.coren).replace(/\s+/g, '').toUpperCase() !== (req.user.coren || '')) {
            attemptedLocked.push('COREN');
        }
        if (req.body.corenUf !== undefined && String(req.body.corenUf).trim().toUpperCase() !== (req.user.corenUf || '')) {
            attemptedLocked.push('UF do COREN');
        }
        if (attemptedLocked.length > 0) {
            return res.status(403).json({
                error: `Campos bloqueados para auditoria clínica não podem ser alterados: ${attemptedLocked.join(', ')}.`
            });
        }

        const email = req.body.email !== undefined
            ? String(req.body.email).trim().toLowerCase()
            : req.user.email;
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ error: 'Informe um e-mail válido.' });
        }
        const emailHash = blindHash(email);
        if (email !== req.user.email) {
            const dup = await query(
                'SELECT id FROM users WHERE (email_hash = $1 OR email = $2) AND id <> $3 LIMIT 1',
                [emailHash, email, req.user.id]
            );
            if (dup.rows.length > 0) {
                return res.status(409).json({ error: 'Este e-mail já está em uso por outra conta.' });
            }
        }

        const phone = req.body.phone !== undefined
            ? String(req.body.phone || '').trim().slice(0, 30)
            : (req.user.phone || '');
        if (req.body.phone !== undefined && (!phone || phone.replace(/\D/g, '').length < 8)) {
            return res.status(400).json({ error: 'Informe um telefone válido com DDD (mínimo 8 dígitos).' });
        }

        const rqe = req.user.roleType === 'doctor' && req.body.rqe !== undefined
            ? (String(req.body.rqe || '').trim() || null)
            : (req.user.rqe || null);
        const institution = req.user.roleType === 'student' && req.body.institution !== undefined
            ? (String(req.body.institution || '').trim() || null)
            : (req.user.institution || null);

        let nextPasswordHash = null;
        if (req.body.newPassword !== undefined && String(req.body.newPassword).length > 0) {
            const curPass = String(req.body.currentPassword || '');
            const newPass = String(req.body.newPassword || '');
            if (newPass.length < 6) {
                return res.status(400).json({ error: 'A nova senha deve ter no mínimo 6 caracteres.' });
            }
            const pwRow = await query('SELECT password_hash FROM users WHERE id = $1 LIMIT 1', [req.user.id]);
            if (!pwRow.rows[0] || !verifyPassword(curPass, pwRow.rows[0].password_hash)) {
                return res.status(401).json({ error: 'Senha atual incorreta.' });
            }
            nextPasswordHash = hashPassword(newPass);
        }

        const tokenBump = nextPasswordHash ? 1 : 0;
        const updated = await withTransaction(async (tx) => {
            const { rows } = await tx.query(
                `UPDATE users
                 SET email = $1,
                     email_hash = $2,
                     phone = $3,
                     rqe = $4,
                     institution = $5,
                     password_hash = COALESCE($6, password_hash),
                     token_version = token_version + $7,
                     updated_at = NOW()
                 WHERE id = $8
                 RETURNING *`,
                [
                    encryptText(email),
                    emailHash,
                    encryptText(phone),
                    encryptText(rqe),
                    encryptText(institution),
                    nextPasswordHash,
                    tokenBump,
                    req.user.id
                ]
            );
            const cleanUpdated = sanitizeUser(rows[0]);
            await recordBackupSnapshot(tx, {
                actor: cleanUpdated,
                eventCategory: 'profile',
                action: 'PROFILE_UPDATE',
                entityType: 'user',
                entityId: cleanUpdated.id,
                snapshotData: {
                    before: sanitizeSnapshotUser(req.user),
                    after: sanitizeSnapshotUser(cleanUpdated),
                    passwordChanged: Boolean(nextPasswordHash)
                },
                req
            });
            return cleanUpdated;
        });

        if (nextPasswordHash) {
            const refreshedToken = signToken({
                sub: updated.id,
                roleType: updated.roleType,
                tv: updated.tokenVersion
            });
            setSessionCookie(res, refreshedToken, req);
        }

        res.json({ user: updated });
    } catch (err) {
        next(err);
    }
});

module.exports = router;
