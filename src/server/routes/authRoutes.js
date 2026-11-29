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
    encryptText,
    decryptText,
    hashVerificationToken,
    hashVerificationCode,
    safeEqualHex
} = require('../cryptoStore');
const { recordBackupSnapshot, sanitizeSnapshotUser } = require('../backupService');
const { getPublicBaseUrl, sendActivationEmail } = require('../mailer');

const VERIFICATION_TTL_MINUTES = 60;
const VERIFICATION_TTL_MS = VERIFICATION_TTL_MINUTES * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_VERIFICATION_ATTEMPTS = 5;

function createEmailVerificationChallenge(userId) {
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const rawCode = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const expiresAt = new Date(Date.now() + VERIFICATION_TTL_MS);
    return {
        rawToken,
        rawCode,
        tokenHash: hashVerificationToken(rawToken),
        codeHash: hashVerificationCode(userId, rawCode),
        expiresAt
    };
}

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
            'SELECT id, email_verified_at FROM users WHERE email_hash = $1 OR email = $2 LIMIT 1',
            [emailHash, email]
        );
        if (existing.rows.length > 0) {
            if (!existing.rows[0].email_verified_at) {
                return res.status(409).json({
                    error: 'Já existe um cadastro aguardando ativação para este e-mail. Confirme pelo link/código enviado ou clique em reenviar.',
                    code: 'EMAIL_VERIFICATION_REQUIRED',
                    requiresEmailVerification: true,
                    email
                });
            }
            return res.status(409).json({ error: 'Já existe uma conta cadastrada com este e-mail.' });
        }

        const userId = crypto.randomUUID();
        const passwordHash = hashPassword(password);
        const { roleType, crm, crmUf, rqe, matricula, institution, coren, corenUf } = prof.data;
        const challenge = createEmailVerificationChallenge(userId);
        const activationUrl = `${getPublicBaseUrl(req)}/ativar?token=${encodeURIComponent(challenge.rawToken)}`;

        await withTransaction(async (tx) => {
            const { rows } = await tx.query(
                `INSERT INTO users (
                    id, name, email, email_hash, phone, password_hash, role_type,
                    crm, crm_uf, rqe, matricula, institution, coren, coren_uf,
                    plan_tier, subscription_status, token_version,
                    email_verified_at, verification_token_hash, verification_code_hash,
                    verification_expires_at, verification_attempts, verification_sent_at,
                    lgpd_accepted_at
                ) VALUES (
                    $1, $2, $3, $4, $5, $6, $7,
                    $8, $9, $10, $11, $12, $13, $14,
                    'free', 'active', 1,
                    NULL, $15, $16,
                    $17, 0, NOW(),
                    NOW()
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
                    corenUf,
                    challenge.tokenHash,
                    challenge.codeHash,
                    challenge.expiresAt.toISOString()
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
                    lgpdAcceptedAt: registered.lgpdAcceptedAt,
                    emailVerificationRequired: true,
                    verificationExpiresAt: challenge.expiresAt.toISOString()
                },
                req
            });
            await sendActivationEmail({
                toEmail: email,
                toName: name,
                activationUrl,
                code: challenge.rawCode,
                expiresMinutes: VERIFICATION_TTL_MINUTES
            });
            return registered;
        });

        clearSessionCookie(res, req);

        res.status(201).json({
            ok: true,
            requiresEmailVerification: true,
            email,
            expiresInMinutes: VERIFICATION_TTL_MINUTES,
            message: 'Cadastro realizado! Enviamos um link e um código de 6 dígitos para o seu e-mail (válido por 1 hora) para ativar sua conta.'
        });
    } catch (err) {
        next(err);
    }
});

router.post('/verify-email', async (req, res, next) => {
    try {
        const rawToken = typeof req.body.token === 'string' ? req.body.token.trim() : '';
        if (rawToken) {
            if (rawToken.length < 16) {
                return res.status(400).json({ error: 'Link de ativação inválido.' });
            }
            const tokenHash = hashVerificationToken(rawToken);
            const { rows } = await query(
                'SELECT * FROM users WHERE verification_token_hash = $1 LIMIT 1',
                [tokenHash]
            );
            if (rows.length === 0) {
                return res.status(400).json({ error: 'Link de ativação inválido ou já utilizado.' });
            }
            const row = rows[0];
            if (!row.verification_expires_at || new Date(row.verification_expires_at) <= new Date()) {
                return res.status(400).json({
                    error: 'Este link de ativação expirou (validade de 1 hora). Solicite um novo e-mail.',
                    code: 'VERIFICATION_EXPIRED',
                    requiresEmailVerification: true
                });
            }

            const verifiedUser = await withTransaction(async (tx) => {
                const updatedRes = await tx.query(
                    `UPDATE users
                     SET email_verified_at = NOW(),
                         verification_token_hash = NULL,
                         verification_code_hash = NULL,
                         verification_expires_at = NULL,
                         verification_attempts = 0,
                         updated_at = NOW()
                     WHERE id = $1
                       AND verification_token_hash = $2
                       AND email_verified_at IS NULL
                     RETURNING *`,
                    [row.id, tokenHash]
                );
                if (updatedRes.rows.length === 0) {
                    return null;
                }
                const clean = sanitizeUser(updatedRes.rows[0]);
                await recordBackupSnapshot(tx, {
                    actor: clean,
                    eventCategory: 'auth',
                    action: 'EMAIL_VERIFIED',
                    entityType: 'user',
                    entityId: clean.id,
                    snapshotData: { method: 'link', email: clean.email },
                    req
                });
                return clean;
            });

            if (!verifiedUser) {
                return res.status(400).json({ error: 'Link de ativação já utilizado.' });
            }

            return res.json({
                ok: true,
                activatedEmail: verifiedUser.email,
                message: 'Conta ativada com sucesso! Agora faça login com sua senha.'
            });
        }

        const email = String(req.body.email || '').trim().toLowerCase();
        const code = String(req.body.code || '').replace(/\s+/g, '');
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(code)) {
            return res.status(400).json({ error: 'Informe o e-mail cadastrado e o código numérico de 6 dígitos.' });
        }

        const emailHash = blindHash(email);
        const { rows } = await query(
            'SELECT * FROM users WHERE email_hash = $1 OR email = $2 LIMIT 1',
            [emailHash, email]
        );
        if (rows.length === 0) {
            return res.status(400).json({ error: 'Código de ativação inválido ou expirado.' });
        }

        const row = rows[0];
        if (row.email_verified_at) {
            return res.json({
                ok: true,
                alreadyVerified: true,
                activatedEmail: decryptText(row.email),
                message: 'Esta conta já está ativada. Faça login para acessar.'
            });
        }

        if (!row.verification_code_hash || !row.verification_expires_at || new Date(row.verification_expires_at) <= new Date()) {
            return res.status(400).json({
                error: 'Código de ativação expirado (validade de 1 hora). Clique em "Reenviar e-mail" para receber um novo.',
                code: 'VERIFICATION_EXPIRED'
            });
        }

        const attempts = Number(row.verification_attempts || 0);
        if (attempts >= MAX_VERIFICATION_ATTEMPTS) {
            return res.status(429).json({
                error: 'Limite de tentativas incorretas atingido. Solicite um novo e-mail de ativação.',
                code: 'VERIFICATION_LOCKED'
            });
        }

        const expectedHash = hashVerificationCode(row.id, code);
        if (!safeEqualHex(row.verification_code_hash, expectedHash)) {
            const nextAttempts = attempts + 1;
            if (nextAttempts >= MAX_VERIFICATION_ATTEMPTS) {
                await query(
                    `UPDATE users
                     SET verification_attempts = $1,
                         verification_token_hash = NULL,
                         verification_code_hash = NULL,
                         verification_expires_at = NULL,
                         updated_at = NOW()
                     WHERE id = $2`,
                    [nextAttempts, row.id]
                );
                return res.status(429).json({
                    error: 'Muitas tentativas incorretas. Por segurança, o código atual foi invalidado — solicite um novo e-mail.',
                    code: 'VERIFICATION_LOCKED'
                });
            }
            await query('UPDATE users SET verification_attempts = $1, updated_at = NOW() WHERE id = $2', [nextAttempts, row.id]);
            return res.status(400).json({
                error: `Código incorreto. Restam ${MAX_VERIFICATION_ATTEMPTS - nextAttempts} tentativa(s).`
            });
        }

        const verifiedUser = await withTransaction(async (tx) => {
            const updatedRes = await tx.query(
                `UPDATE users
                 SET email_verified_at = NOW(),
                     verification_token_hash = NULL,
                     verification_code_hash = NULL,
                     verification_expires_at = NULL,
                     verification_attempts = 0,
                     updated_at = NOW()
                 WHERE id = $1
                   AND verification_code_hash = $2
                   AND email_verified_at IS NULL
                 RETURNING *`,
                [row.id, expectedHash]
            );
            if (updatedRes.rows.length === 0) {
                return null;
            }
            const clean = sanitizeUser(updatedRes.rows[0]);
            await recordBackupSnapshot(tx, {
                actor: clean,
                eventCategory: 'auth',
                action: 'EMAIL_VERIFIED',
                entityType: 'user',
                entityId: clean.id,
                snapshotData: { method: 'code', email: clean.email },
                req
            });
            return clean;
        });

        if (!verifiedUser) {
            return res.status(400).json({ error: 'Código já utilizado ou substituído. Solicite novo e-mail se necessário.' });
        }

        return res.json({
            ok: true,
            activatedEmail: verifiedUser.email,
            message: 'Conta ativada com sucesso! Agora faça login com sua senha.'
        });
    } catch (err) {
        next(err);
    }
});

router.post('/resend-verification', async (req, res, next) => {
    try {
        const email = String(req.body.email || '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ error: 'Informe um e-mail válido.' });
        }

        const emailHash = blindHash(email);
        const { rows } = await query(
            'SELECT * FROM users WHERE email_hash = $1 OR email = $2 LIMIT 1',
            [emailHash, email]
        );

        const genericOk = {
            ok: true,
            expiresInMinutes: VERIFICATION_TTL_MINUTES,
            message: 'Se o cadastro estiver pendente para este e-mail, enviaremos um novo link e código (válido por 1 hora).'
        };

        if (rows.length === 0 || rows[0].email_verified_at) {
            return res.json(genericOk);
        }

        const row = rows[0];
        if (row.verification_sent_at && (Date.now() - new Date(row.verification_sent_at).getTime()) < RESEND_COOLDOWN_MS) {
            return res.status(429).json({
                error: 'Aguarde 1 minuto antes de solicitar outro e-mail de ativação.'
            });
        }

        const challenge = createEmailVerificationChallenge(row.id);
        const activationUrl = `${getPublicBaseUrl(req)}/ativar?token=${encodeURIComponent(challenge.rawToken)}`;
        const userName = decryptText(row.name);

        await withTransaction(async (tx) => {
            const upd = await tx.query(
                `UPDATE users
                 SET verification_token_hash = $1,
                     verification_code_hash = $2,
                     verification_expires_at = $3,
                     verification_attempts = 0,
                     verification_sent_at = NOW(),
                     updated_at = NOW()
                 WHERE id = $4 AND email_verified_at IS NULL
                 RETURNING *`,
                [challenge.tokenHash, challenge.codeHash, challenge.expiresAt.toISOString(), row.id]
            );
            if (upd.rows.length > 0) {
                await recordBackupSnapshot(tx, {
                    actor: sanitizeUser(upd.rows[0]),
                    eventCategory: 'auth',
                    action: 'VERIFICATION_RESEND',
                    entityType: 'user',
                    entityId: row.id,
                    snapshotData: { verificationExpiresAt: challenge.expiresAt.toISOString() },
                    req
                });
            }
            await sendActivationEmail({
                toEmail: email,
                toName: userName,
                activationUrl,
                code: challenge.rawCode,
                expiresMinutes: VERIFICATION_TTL_MINUTES
            });
        });

        res.json({
            ok: true,
            expiresInMinutes: VERIFICATION_TTL_MINUTES,
            message: 'Novo e-mail de ativação enviado! Confira sua caixa de entrada e spam (válido por 1 hora).'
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
            'SELECT * FROM users WHERE email_hash = $1 OR email = $2 LIMIT 1',
            [emailHash, email]
        );
        const hashToVerify = rows[0] ? rows[0].password_hash : DUMMY_PASSWORD_HASH;
        const passwordValid = verifyPassword(password, hashToVerify);
        if (rows.length === 0 || !passwordValid) {
            return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
        }

        if (!rows[0].email_verified_at) {
            return res.status(403).json({
                error: 'Sua conta ainda não foi ativada. Confirme pelo link ou digite o código de 6 dígitos enviado para o seu e-mail.',
                code: 'EMAIL_NOT_VERIFIED',
                requiresEmailVerification: true,
                email
            });
        }

        const user = sanitizeUser(rows[0]);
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
