const crypto = require('crypto');
const express = require('express');
const { query, withTransaction, parseJson } = require('../db');
const { requireAuth, formatActorCredentials } = require('../auth');
const { getAllPlans, getPlan } = require('../plans');
const { getActiveMembership, canManageGroup } = require('./groupRoutes');
const { decryptText } = require('../cryptoStore');
const { recordBackupSnapshot, sanitizeSnapshotUser } = require('../backupService');

function isBillingSandboxAllowed() {
    if (process.env.ALLOW_BILLING_SANDBOX === 'true') return true;
    const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
    return !isProd && !process.env.STRIPE_SECRET_KEY && !process.env.ASAAS_API_KEY;
}

const router = express.Router();

router.get('/billing/plans', requireAuth, async (req, res, next) => {
    try {
        const ownedRes = await query('SELECT COUNT(*)::int AS total FROM groups WHERE owner_id = $1 AND deleted_at IS NULL', [req.user.id]);
        const subRes = await query(
            'SELECT * FROM subscriptions WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 1',
            [req.user.id]
        );
        res.json({
            plans: getAllPlans(),
            currentPlan: getPlan(req.user.planTier),
            subscriptionStatus: req.user.subscriptionStatus,
            subscription: subRes.rows[0] || null,
            usage: {
                ownedGroups: ownedRes.rows[0]?.total || 0
            },
            sandboxMode: isBillingSandboxAllowed()
        });
    } catch (err) {
        next(err);
    }
});

router.post('/billing/checkout', requireAuth, async (req, res, next) => {
    try {
        const planTier = String(req.body.planTier || '').trim();
        if (!['free', 'pro', 'ward'].includes(planTier)) {
            return res.status(400).json({ error: 'Plano inválido.' });
        }

        const plan = getPlan(planTier);

        // Em produção, com STRIPE_SECRET_KEY ou ASAAS_API_KEY, aqui criaria a sessão de checkout externa
        // e a ativação real ocorreria no POST /api/billing/webhook após confirmação do pagamento.
        const hasExternalGateway = Boolean(process.env.STRIPE_SECRET_KEY || process.env.ASAAS_API_KEY);
        if (hasExternalGateway && planTier !== 'free') {
            return res.status(501).json({
                error: 'Gateway externo configurado: implemente a criação da sessão de checkout com sua chave.',
                plan
            });
        }
        if (!isBillingSandboxAllowed() && planTier !== 'free') {
            return res.status(402).json({
                error: 'Upgrade para planos pagos indisponível até ativação do gateway de pagamento.',
                code: 'BILLING_GATEWAY_REQUIRED',
                plan
            });
        }

        const periodEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
        await withTransaction(async (tx) => {
            await tx.query(
                `UPDATE users SET plan_tier = $1, subscription_status = 'active', updated_at = NOW() WHERE id = $2`,
                [planTier, req.user.id]
            );
            await tx.query(
                `UPDATE groups SET plan_tier = $1, updated_at = NOW() WHERE owner_id = $2`,
                [planTier, req.user.id]
            );
            if (planTier !== 'pro') {
                await tx.query(
                    `UPDATE group_memberships
                     SET pro_unlimited_access = FALSE
                     WHERE group_id IN (SELECT id FROM groups WHERE owner_id = $1)
                       AND pro_unlimited_access = TRUE`,
                    [req.user.id]
                );
            }
            await tx.query(
                `INSERT INTO subscriptions (
                    id, user_id, plan_tier, billing_cycle, price_cents, status, provider, current_period_end
                 ) VALUES ($1, $2, $3, 'monthly', $4, 'active', 'local_sandbox', $5)`,
                [crypto.randomUUID(), req.user.id, planTier, plan.priceCents, periodEnd]
            );
            await recordBackupSnapshot(tx, {
                actor: { ...req.user, planTier },
                eventCategory: 'billing',
                action: 'PLAN_CHANGE',
                entityType: 'subscription',
                entityId: req.user.id,
                snapshotData: {
                    beforePlan: req.user.planTier,
                    afterPlan: planTier,
                    sandbox: true
                },
                req
            });
        });

        res.json({
            ok: true,
            sandbox: true,
            plan,
            message: `Plano alterado para ${plan.name} (modo sandbox local).`
        });
    } catch (err) {
        next(err);
    }
});

router.post('/billing/webhook', async (req, res, next) => {
    try {
        // Endpoint preparado para Stripe / Asaas / Mercado Pago
        const expectedToken = String(process.env.BILLING_WEBHOOK_SECRET || '');
        if (!expectedToken) {
            return res.status(503).json({ error: 'Webhook de cobrança não configurado.' });
        }
        const receivedToken = String(req.headers['x-webhook-secret'] || '');
        const expectedBuf = Buffer.from(expectedToken, 'utf8');
        const receivedBuf = Buffer.from(receivedToken, 'utf8');
        if (expectedBuf.length !== receivedBuf.length || !crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
            return res.status(401).json({ error: 'Assinatura de webhook inválida.' });
        }

        const { userId, planTier, status } = req.body || {};
        if (!userId || !['free', 'pro', 'ward'].includes(planTier || '')) {
            return res.status(400).json({ error: 'Payload de webhook incompleto.' });
        }

        const nextStatus = ['active', 'trialing', 'past_due', 'canceled'].includes(status) ? status : 'active';
        await withTransaction(async (tx) => {
            await tx.query(
                `UPDATE users SET plan_tier = $1, subscription_status = $2, updated_at = NOW() WHERE id = $3`,
                [planTier, nextStatus, userId]
            );
            await tx.query(
                `UPDATE groups SET plan_tier = $1, updated_at = NOW() WHERE owner_id = $2`,
                [planTier, userId]
            );
        });

        res.json({ received: true });
    } catch (err) {
        next(err);
    }
});

function csvEscape(v) {
    let str = String(v ?? '');
    if (/^\s*[=+\-@\t\r]/.test(str)) {
        str = `'${str}`;
    }
    return `"${str.replace(/"/g, '""')}"`;
}

router.get('/backup/my-history', requireAuth, async (req, res, next) => {
    try {
        const userRes = await query('SELECT * FROM users WHERE id = $1 LIMIT 1', [req.user.id]);
        const userSnapshot = userRes.rows[0] ? sanitizeSnapshotUser(userRes.rows[0]) : sanitizeSnapshotUser(req.user);

        const membershipsRes = await query(
            `SELECT gm.id, gm.group_id, gm.member_role, gm.status, gm.pro_unlimited_access, gm.joined_at,
                    g.name AS group_name, g.hospital_name, g.sector_type, g.deleted_at
             FROM group_memberships gm
             JOIN groups g ON g.id = gm.group_id
             WHERE gm.user_id = $1
             ORDER BY gm.joined_at DESC`,
            [req.user.id]
        );

        const patientsRes = await query(
            `SELECT DISTINCT p.id, p.group_id, p.leito, p.nome, p.status, p.static_data, p.created_at, p.updated_at, p.discharged_at
             FROM patients p
             LEFT JOIN evolutions e ON e.patient_id = p.id
             WHERE p.created_by = $1 OR e.author_id = $1
             ORDER BY p.updated_at DESC`,
            [req.user.id]
        );

        const evolutionsRes = await query(
            `SELECT id, patient_id, group_id, shift_date, hv_label, peso_atual_g, variacao_pn_pct,
                    clinical_data, generated_text, review_status, created_at, updated_at
             FROM evolutions
             WHERE author_id = $1
             ORDER BY created_at DESC`,
            [req.user.id]
        );

        const backupsRes = await query(
            `SELECT id, event_category, action, entity_type, entity_id,
                    group_id, group_name, patient_id, patient_name, leito,
                    actor_snapshot, snapshot_data, client_ip, occurred_at
             FROM activity_backups
             WHERE actor_user_id = $1
             ORDER BY occurred_at DESC
             LIMIT 2000`,
            [req.user.id]
        );

        const payload = {
            exportedAt: new Date().toISOString(),
            user: userSnapshot,
            memberships: membershipsRes.rows,
            patientsInteracted: patientsRes.rows.map((p) => ({
                ...p,
                leito: decryptText(p.leito),
                nome: decryptText(p.nome),
                static_data: parseJson(p.static_data, {})
            })),
            evolutionsAuthored: evolutionsRes.rows.map((e) => ({
                ...e,
                hv_label: decryptText(e.hv_label),
                clinical_data: parseJson(e.clinical_data, {}),
                generated_text: decryptText(e.generated_text)
            })),
            activityBackupsCount: backupsRes.rows.length,
            activityBackups: backupsRes.rows.map((b) => ({
                ...b,
                group_name: decryptText(b.group_name),
                patient_name: decryptText(b.patient_name),
                leito: decryptText(b.leito),
                actor_snapshot: parseJson(b.actor_snapshot, {}),
                snapshot_data: parseJson(b.snapshot_data, {})
            }))
        };

        if (req.query.download === '1' || req.query.download === 'true') {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="tomped_backup_${req.user.id.slice(0, 8)}.json"`);
            return res.send(JSON.stringify(payload, null, 2));
        }

        res.json(payload);
    } catch (err) {
        next(err);
    }
});

router.get('/groups/:groupId/audit-export', requireAuth, async (req, res, next) => {
    try {
        const membership = await getActiveMembership(req.params.groupId, req.user.id);
        if (!canManageGroup(membership, req.user)) {
            return res.status(403).json({ error: 'Apenas médicos responsáveis podem exportar a auditoria e backup do grupo.' });
        }

        const format = String(req.query.format || 'json').toLowerCase();
        const backupsRes = await query(
            `SELECT id, actor_user_id, actor_name, actor_email, actor_phone, actor_credentials, actor_snapshot,
                    event_category, action, entity_type, entity_id,
                    group_id, group_name, patient_id, patient_name, leito, snapshot_data, client_ip, occurred_at
             FROM activity_backups
             WHERE group_id = $1
             ORDER BY occurred_at DESC
             LIMIT 2000`,
            [req.params.groupId]
        );

        const auditRes = await query(
            `SELECT a.*, p.leito, p.nome AS patient_name
             FROM evolution_audit_logs a
             JOIN patients p ON p.id = a.patient_id
             WHERE a.group_id = $1
             ORDER BY a.occurred_at DESC
             LIMIT 1000`,
            [req.params.groupId]
        );

        if (format === 'csv') {
            const header = ['Data/Hora', 'Categoria', 'Acao', 'Entidade', 'Leito', 'Paciente', 'Autor', 'Email', 'Telefone', 'Registro'].map(csvEscape).join(',');
            const lines = backupsRes.rows.map((r) => [
                r.occurred_at,
                r.event_category,
                r.action,
                r.entity_type,
                decryptText(r.leito),
                decryptText(r.patient_name),
                decryptText(r.actor_name),
                decryptText(r.actor_email),
                decryptText(r.actor_phone),
                decryptText(r.actor_credentials)
            ].map(csvEscape).join(','));
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="tomped_backup_grupo_${req.params.groupId}.csv"`);
            return res.send('\uFEFF' + [header, ...lines].join('\n'));
        }

        const membersRes = await query(
            `SELECT gm.id, gm.member_role, gm.status, gm.pro_unlimited_access, gm.joined_at,
                    u.id AS user_id, u.name, u.email, u.phone, u.role_type,
                    u.crm, u.crm_uf, u.rqe, u.matricula, u.institution, u.coren, u.coren_uf
             FROM group_memberships gm
             JOIN users u ON u.id = gm.user_id
             WHERE gm.group_id = $1
             ORDER BY gm.joined_at ASC`,
            [req.params.groupId]
        );

        const patientsRes = await query(
            `SELECT id, leito, nome, status, static_data, created_by, created_at, updated_at, discharged_at
             FROM patients
             WHERE group_id = $1
             ORDER BY updated_at DESC`,
            [req.params.groupId]
        );

        const evolutionsRes = await query(
            `SELECT id, patient_id, author_id, author_name, author_role_type, shift_date, hv_label,
                    peso_atual_g, peso_anterior_g, variacao_pn_pct, clinical_data, generated_text,
                    review_status, reviewed_by, reviewed_at, created_at, updated_at
             FROM evolutions
             WHERE group_id = $1
             ORDER BY created_at DESC`,
            [req.params.groupId]
        );

        const payload = {
            groupId: req.params.groupId,
            groupName: membership.group_name,
            exportedAt: new Date().toISOString(),
            total: auditRes.rows.length,
            members: membersRes.rows.map((m) => sanitizeSnapshotUser({ ...m, id: m.user_id })),
            patients: patientsRes.rows.map((p) => ({
                ...p,
                leito: decryptText(p.leito),
                nome: decryptText(p.nome),
                static_data: parseJson(p.static_data, {})
            })),
            evolutions: evolutionsRes.rows.map((e) => ({
                ...e,
                author_name: decryptText(e.author_name),
                hv_label: decryptText(e.hv_label),
                clinical_data: parseJson(e.clinical_data, {}),
                generated_text: decryptText(e.generated_text)
            })),
            logs: auditRes.rows.map((r) => ({
                id: r.id,
                occurredAt: r.occurred_at,
                action: r.action,
                entityType: r.entity_type,
                entityId: r.entity_id,
                patientName: decryptText(r.patient_name),
                leito: decryptText(r.leito),
                actor: parseJson(r.actor_snapshot, {}),
                changedFields: parseJson(r.changed_fields, {})
            })),
            backupRecords: backupsRes.rows.map((b) => ({
                ...b,
                actor_name: decryptText(b.actor_name),
                actor_email: decryptText(b.actor_email),
                actor_phone: decryptText(b.actor_phone),
                actor_credentials: decryptText(b.actor_credentials),
                group_name: decryptText(b.group_name),
                patient_name: decryptText(b.patient_name),
                leito: decryptText(b.leito),
                actor_snapshot: parseJson(b.actor_snapshot, {}),
                snapshot_data: parseJson(b.snapshot_data, {})
            }))
        };

        if (req.query.download === '1' || req.query.download === 'true') {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="tomped_backup_grupo_${req.params.groupId}.json"`);
            return res.send(JSON.stringify(payload, null, 2));
        }

        res.json(payload);
    } catch (err) {
        next(err);
    }
});

module.exports = router;
