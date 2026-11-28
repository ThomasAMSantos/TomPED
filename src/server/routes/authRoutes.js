const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { query } = require('../db');
const {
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
const { getDbMode } = require('../db');
const { getAllPlans } = require('../plans');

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

        const existing = await query('SELECT id FROM users WHERE email = $1 LIMIT 1', [email]);
        if (existing.rows.length > 0) {
            return res.status(409).json({ error: 'Já existe uma conta cadastrada com este e-mail.' });
        }

        const userId = crypto.randomUUID();
        const passwordHash = hashPassword(password);
        const { roleType, crm, crmUf, rqe, matricula, institution, coren, corenUf } = prof.data;

        const { rows } = await query(
            `INSERT INTO users (
                id, name, email, phone, password_hash, role_type,
                crm, crm_uf, rqe, matricula, institution, coren, coren_uf,
                plan_tier, subscription_status, lgpd_accepted_at
            ) VALUES (
                $1, $2, $3, $4, $5, $6,
                $7, $8, $9, $10, $11, $12, $13,
                'free', 'active', NOW()
            ) RETURNING *`,
            [userId, name, email, phone, passwordHash, roleType, crm, crmUf, rqe, matricula, institution, coren, corenUf]
        );

        const user = sanitizeUser(rows[0]);
        const token = signToken({ sub: user.id, roleType: user.roleType });
        setSessionCookie(res, token);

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

        const { rows } = await query('SELECT * FROM users WHERE email = $1 LIMIT 1', [email]);
        if (rows.length === 0 || !verifyPassword(password, rows[0].password_hash)) {
            return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
        }

        const user = sanitizeUser(rows[0]);
        const token = signToken({ sub: user.id, roleType: user.roleType });
        setSessionCookie(res, token);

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
    clearSessionCookie(res);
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
        if (email !== req.user.email) {
            const dup = await query('SELECT id FROM users WHERE email = $1 AND id <> $2 LIMIT 1', [email, req.user.id]);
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

        const { rows } = await query(
            `UPDATE users
             SET email = $1,
                 phone = $2,
                 rqe = $3,
                 institution = $4,
                 password_hash = COALESCE($5, password_hash),
                 updated_at = NOW()
             WHERE id = $6
             RETURNING *`,
            [email, phone, rqe, institution, nextPasswordHash, req.user.id]
        );

        res.json({ user: sanitizeUser(rows[0]) });
    } catch (err) {
        next(err);
    }
});

module.exports = router;
