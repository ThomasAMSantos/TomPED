const crypto = require('crypto');
const express = require('express');
const { query, withTransaction, parseJson } = require('../db');
const { requireAuth, formatActorCredentials } = require('../auth');
const { getAllPlans, getPlan } = require('../plans');
const { getActiveMembership, canManageGroup } = require('./groupRoutes');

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
            sandboxMode: !process.env.STRIPE_SECRET_KEY && !process.env.ASAAS_API_KEY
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
        const expectedToken = process.env.BILLING_WEBHOOK_SECRET;
        if (expectedToken && req.headers['x-webhook-secret'] !== expectedToken) {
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
    const str = String(v ?? '').replace(/"/g, '""');
    return `"${str}"`;
}

router.get('/groups/:groupId/audit-export', requireAuth, async (req, res, next) => {
    try {
        const membership = await getActiveMembership(req.params.groupId, req.user.id);
        if (!canManageGroup(membership, req.user)) {
            return res.status(403).json({ error: 'Apenas médicos responsáveis podem exportar a auditoria do grupo.' });
        }

        const { rows } = await query(
            `SELECT a.*, p.leito, p.nome AS patient_name
             FROM evolution_audit_logs a
             JOIN patients p ON p.id = a.patient_id
             WHERE a.group_id = $1
             ORDER BY a.occurred_at DESC
             LIMIT 1000`,
            [req.params.groupId]
        );

        const format = String(req.query.format || 'json').toLowerCase();
        if (format === 'csv') {
            const header = ['Data/Hora', 'Acao', 'Entidade', 'Leito', 'Paciente', 'Autor', 'Registro', 'Alteracoes'].map(csvEscape).join(',');
            const lines = rows.map((r) => {
                const actor = parseJson(r.actor_snapshot, {});
                const diff = parseJson(r.changed_fields, {});
                const diffSummary = Object.values(diff)
                    .map((d) => `${d.label || ''}: ${d.before} -> ${d.after}`)
                    .join(' | ');
                return [
                    r.occurred_at,
                    r.action,
                    r.entity_type,
                    r.leito,
                    r.patient_name,
                    actor.name || '',
                    formatActorCredentials(actor),
                    diffSummary
                ].map(csvEscape).join(',');
            });
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="tomped_auditoria_${req.params.groupId}.csv"`);
            return res.send('\uFEFF' + [header, ...lines].join('\n'));
        }

        res.json({
            groupId: req.params.groupId,
            exportedAt: new Date().toISOString(),
            total: rows.length,
            logs: rows.map((r) => ({
                id: r.id,
                occurredAt: r.occurred_at,
                action: r.action,
                entityType: r.entity_type,
                entityId: r.entity_id,
                patientName: r.patient_name,
                leito: r.leito,
                actor: parseJson(r.actor_snapshot, {}),
                changedFields: parseJson(r.changed_fields, {})
            }))
        });
    } catch (err) {
        next(err);
    }
});

module.exports = router;
