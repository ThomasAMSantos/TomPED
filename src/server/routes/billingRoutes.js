const crypto = require('crypto');
const express = require('express');
const { query, withTransaction, parseJson } = require('../db');
const { requireAuth, sanitizeUser, formatActorCredentials } = require('../auth');
const { getAllPlans, getPlan } = require('../plans');
const { getActiveMembership, canManageGroup } = require('./groupRoutes');
const { decryptText } = require('../cryptoStore');
const { recordBackupSnapshot, sanitizeSnapshotUser } = require('../backupService');
const { getPublicBaseUrl } = require('../mailer');
const {
    getMercadoPagoConfig,
    verifyMercadoPagoWebhookSignature,
    createCheckoutPreference,
    fetchMercadoPagoPayment,
    searchMercadoPagoPaymentsByExternalRef
} = require('../mercadoPago');

function isBillingSandboxAllowed() {
    if (process.env.ALLOW_BILLING_SANDBOX === 'true') return true;
    const mp = getMercadoPagoConfig();
    const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
    return !mp.configured && !isProd && !process.env.STRIPE_SECRET_KEY && !process.env.ASAAS_API_KEY;
}

const router = express.Router();

router.get('/billing/plans', requireAuth, async (req, res, next) => {
    try {
        const ownedRes = await query('SELECT COUNT(*)::int AS total FROM groups WHERE owner_id = $1 AND deleted_at IS NULL', [req.user.id]);
        const subRes = await query(
            'SELECT * FROM subscriptions WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 1',
            [req.user.id]
        );
        const pendingRes = await query(
            `SELECT id, plan_tier, expected_cents, status, preference_id, created_at
             FROM billing_checkouts
             WHERE user_id = $1 AND status = 'pending' AND created_at > NOW() - INTERVAL '24 hours'
             ORDER BY created_at DESC
             LIMIT 1`,
            [req.user.id]
        );
        const mp = getMercadoPagoConfig();
        res.json({
            plans: getAllPlans(),
            currentPlan: getPlan(req.user.planTier),
            subscriptionStatus: req.user.subscriptionStatus,
            subscription: subRes.rows[0] || null,
            pendingCheckout: pendingRes.rows[0] || null,
            usage: {
                ownedGroups: ownedRes.rows[0]?.total || 0
            },
            paymentProvider: mp.configured
                ? {
                    id: 'mercadopago',
                    name: 'Mercado Pago (PIX, Cartão e Boleto)',
                    configured: true,
                    sandbox: mp.isSandbox
                }
                : { id: null, configured: false },
            sandboxMode: isBillingSandboxAllowed()
        });
    } catch (err) {
        next(err);
    }
});

async function applyPlanTransitionInTx(tx, { userId, planTier, subscriptionStatus = 'active' }) {
    await tx.query(
        'UPDATE users SET plan_tier = $1, subscription_status = $2, updated_at = NOW() WHERE id = $3',
        [planTier, subscriptionStatus, userId]
    );
    await tx.query(
        'UPDATE groups SET plan_tier = $1, updated_at = NOW() WHERE owner_id = $2',
        [planTier, userId]
    );
    if (planTier !== 'pro') {
        await tx.query(
            `UPDATE group_memberships
             SET pro_unlimited_access = FALSE
             WHERE group_id IN (SELECT id FROM groups WHERE owner_id = $1)
               AND pro_unlimited_access = TRUE`,
            [userId]
        );
    }
}

async function reconcileMercadoPagoPayment({ paymentId, expectedUserId = null, req = null }) {
    const mp = getMercadoPagoConfig();
    if (!mp.configured) {
        return {
            ok: false,
            statusCode: 503,
            code: 'BILLING_GATEWAY_REQUIRED',
            error: 'Gateway Mercado Pago não configurado no servidor.'
        };
    }

    const payment = await fetchMercadoPagoPayment({ accessToken: mp.accessToken, paymentId });
    const mpPaymentId = String(payment?.id || paymentId || '').trim();
    const mpStatus = String(payment?.status || '').toLowerCase();
    const checkoutId = String(payment?.external_reference || payment?.metadata?.checkout_id || '').trim();

    if (!checkoutId) {
        return {
            ok: false,
            statusCode: 404,
            error: 'Pagamento sem referência interna (external_reference).'
        };
    }

    return withTransaction(async (tx) => {
        const chkRes = await tx.query('SELECT * FROM billing_checkouts WHERE id = $1 LIMIT 1', [checkoutId]);
        if (chkRes.rows.length === 0) {
            return { ok: false, statusCode: 404, error: 'Sessão de checkout não encontrada.' };
        }
        const checkout = chkRes.rows[0];
        if (expectedUserId && checkout.user_id !== expectedUserId) {
            return { ok: false, statusCode: 403, error: 'Este pagamento pertence a outra conta.' };
        }

        const userRes = await tx.query('SELECT * FROM users WHERE id = $1 LIMIT 1', [checkout.user_id]);
        if (userRes.rows.length === 0) {
            return { ok: false, statusCode: 404, error: 'Usuário do checkout não encontrado.' };
        }
        const actorUser = sanitizeUser(userRes.rows[0]);

        const paidCurrency = String(payment?.currency_id || checkout.currency_id || 'BRL').toUpperCase();
        const paidCents = Math.round(Number(payment?.transaction_amount || 0) * 100);
        if (paidCurrency !== checkout.currency_id) {
            return { ok: false, statusCode: 400, error: 'Moeda do pagamento divergente.' };
        }
        if (mpStatus === 'approved' && paidCents < Number(checkout.expected_cents)) {
            return { ok: false, statusCode: 400, error: 'Valor pago inferior ao valor oficial do plano.' };
        }

        const paymentMethod = String(payment?.payment_method_id || payment?.payment_type_id || '').trim() || null;
        const payerId = payment?.payer?.id ? String(payment.payer.id) : null;

        if (mpStatus === 'approved') {
            const existingSubRes = await tx.query(
                'SELECT id, plan_tier, current_period_end FROM subscriptions WHERE provider_payment_id = $1 LIMIT 1',
                [mpPaymentId]
            );
            if (existingSubRes.rows.length > 0) {
                if (checkout.status !== 'approved') {
                    await tx.query(
                        `UPDATE billing_checkouts
                         SET status = 'approved', provider_payment_id = $1, paid_at = COALESCE(paid_at, NOW()), updated_at = NOW()
                         WHERE id = $2`,
                        [mpPaymentId, checkout.id]
                    );
                }
                return {
                    ok: true,
                    activated: true,
                    alreadyProcessed: true,
                    planTier: checkout.plan_tier,
                    plan: getPlan(checkout.plan_tier),
                    paymentStatus: mpStatus,
                    paymentId: mpPaymentId,
                    currentPeriodEnd: existingSubRes.rows[0].current_period_end
                };
            }

            const activePeriodRes = await tx.query(
                `SELECT current_period_end
                 FROM subscriptions
                 WHERE user_id = $1 AND plan_tier = $2 AND status = 'active' AND current_period_end > NOW()
                 ORDER BY current_period_end DESC
                 LIMIT 1`,
                [checkout.user_id, checkout.plan_tier]
            );
            const now = Date.now();
            const existingEndMs = activePeriodRes.rows[0]?.current_period_end
                ? new Date(activePeriodRes.rows[0].current_period_end).getTime()
                : 0;
            const baseMs = existingEndMs > now ? existingEndMs : now;
            const periodEnd = new Date(baseMs + 30 * 24 * 60 * 60 * 1000).toISOString();

            await tx.query(
                `UPDATE billing_checkouts
                 SET status = 'approved', provider_payment_id = $1, paid_at = NOW(), updated_at = NOW()
                 WHERE id = $2`,
                [mpPaymentId, checkout.id]
            );
            await applyPlanTransitionInTx(tx, {
                userId: checkout.user_id,
                planTier: checkout.plan_tier,
                subscriptionStatus: 'active'
            });
            await tx.query(
                `INSERT INTO subscriptions (
                    id, user_id, plan_tier, billing_cycle, price_cents, status,
                    provider, provider_customer_id, provider_payment_id, external_reference, payment_method, current_period_end
                 ) VALUES ($1, $2, $3, 'monthly', $4, 'active', 'mercadopago', $5, $6, $7, $8, $9)`,
                [
                    crypto.randomUUID(),
                    checkout.user_id,
                    checkout.plan_tier,
                    checkout.expected_cents,
                    payerId,
                    mpPaymentId,
                    checkout.id,
                    paymentMethod,
                    periodEnd
                ]
            );
            await recordBackupSnapshot(tx, {
                actor: { ...actorUser, planTier: checkout.plan_tier },
                eventCategory: 'billing',
                action: 'PAYMENT_APPROVED',
                entityType: 'subscription',
                entityId: mpPaymentId,
                snapshotData: {
                    provider: 'mercadopago',
                    checkoutId: checkout.id,
                    preferenceId: checkout.preference_id,
                    beforePlan: actorUser.planTier,
                    afterPlan: checkout.plan_tier,
                    paymentId: mpPaymentId,
                    amountCents: paidCents,
                    paymentMethod,
                    currentPeriodEnd: periodEnd
                },
                req
            });

            return {
                ok: true,
                activated: true,
                alreadyProcessed: false,
                planTier: checkout.plan_tier,
                plan: getPlan(checkout.plan_tier),
                paymentStatus: mpStatus,
                paymentId: mpPaymentId,
                currentPeriodEnd: periodEnd
            };
        }

        if (mpStatus === 'refunded' || mpStatus === 'charged_back') {
            await tx.query(
                `UPDATE billing_checkouts SET status = 'canceled', provider_payment_id = $1, updated_at = NOW() WHERE id = $2`,
                [mpPaymentId, checkout.id]
            );
            await tx.query(
                `UPDATE subscriptions SET status = 'canceled', updated_at = NOW() WHERE provider_payment_id = $1`,
                [mpPaymentId]
            );
            if (actorUser.planTier === checkout.plan_tier) {
                await applyPlanTransitionInTx(tx, {
                    userId: checkout.user_id,
                    planTier: 'free',
                    subscriptionStatus: 'canceled'
                });
            }
            await recordBackupSnapshot(tx, {
                actor: { ...actorUser, planTier: 'free' },
                eventCategory: 'billing',
                action: 'PAYMENT_REVERSED',
                entityType: 'subscription',
                entityId: mpPaymentId,
                snapshotData: {
                    provider: 'mercadopago',
                    checkoutId: checkout.id,
                    paymentId: mpPaymentId,
                    mpStatus,
                    revertedToPlan: 'free'
                },
                req
            });
            return {
                ok: true,
                activated: false,
                reversed: true,
                planTier: 'free',
                paymentStatus: mpStatus,
                paymentId: mpPaymentId
            };
        }

        if (mpStatus === 'rejected' || mpStatus === 'cancelled') {
            const nextCheckoutStatus = mpStatus === 'rejected' ? 'rejected' : 'canceled';
            await tx.query(
                `UPDATE billing_checkouts
                 SET status = $1, provider_payment_id = COALESCE(provider_payment_id, $2), updated_at = NOW()
                 WHERE id = $3 AND status = 'pending'`,
                [nextCheckoutStatus, mpPaymentId, checkout.id]
            );
            return {
                ok: true,
                activated: false,
                rejected: true,
                paymentStatus: mpStatus,
                paymentId: mpPaymentId
            };
        }

        await tx.query(
            `UPDATE billing_checkouts
             SET provider_payment_id = COALESCE(provider_payment_id, $1), updated_at = NOW()
             WHERE id = $2 AND status = 'pending'`,
            [mpPaymentId, checkout.id]
        );
        return {
            ok: true,
            activated: false,
            pending: true,
            paymentStatus: mpStatus || 'pending',
            paymentId: mpPaymentId
        };
    });
}

router.post('/billing/checkout', requireAuth, async (req, res, next) => {
    try {
        const planTier = String(req.body.planTier || '').trim();
        if (!['free', 'pro', 'ward'].includes(planTier)) {
            return res.status(400).json({ error: 'Plano inválido.' });
        }

        const plan = getPlan(planTier);
        const mp = getMercadoPagoConfig();
        const hasOtherGateway = Boolean(process.env.STRIPE_SECRET_KEY || process.env.ASAAS_API_KEY);
        if (hasOtherGateway && planTier !== 'free') {
            return res.status(501).json({
                error: 'Gateway externo configurado: implemente a criação da sessão de checkout com sua chave.',
                plan
            });
        }

        if (planTier !== 'free' && mp.configured) {
            const checkoutId = crypto.randomUUID();
            const baseUrl = getPublicBaseUrl(req);
            const pref = await createCheckoutPreference({
                accessToken: mp.accessToken,
                isSandbox: mp.isSandbox,
                user: req.user,
                plan,
                baseUrl,
                checkoutId
            });

            await withTransaction(async (tx) => {
                await tx.query(
                    `INSERT INTO billing_checkouts (
                        id, user_id, plan_tier, expected_cents, currency_id, provider, preference_id, status
                     ) VALUES ($1, $2, $3, $4, 'BRL', 'mercadopago', $5, 'pending')`,
                    [checkoutId, req.user.id, planTier, plan.priceCents, pref.preferenceId]
                );
                await recordBackupSnapshot(tx, {
                    actor: req.user,
                    eventCategory: 'billing',
                    action: 'CHECKOUT_CREATED',
                    entityType: 'subscription',
                    entityId: checkoutId,
                    snapshotData: {
                        provider: 'mercadopago',
                        checkoutId,
                        preferenceId: pref.preferenceId,
                        targetPlan: planTier,
                        expectedCents: plan.priceCents,
                        sandbox: mp.isSandbox
                    },
                    req
                });
            });

            return res.json({
                ok: true,
                mode: 'mercadopago',
                sandbox: mp.isSandbox,
                checkoutId,
                preferenceId: pref.preferenceId,
                checkoutUrl: pref.checkoutUrl,
                plan,
                message: `Redirecionando para o pagamento seguro do ${plan.name} no Mercado Pago...`
            });
        }

        if (!isBillingSandboxAllowed() && planTier !== 'free') {
            return res.status(402).json({
                error: 'Upgrade para planos pagos indisponível até ativação do Mercado Pago (MERCADO_PAGO_ACCESS_TOKEN).',
                code: 'BILLING_GATEWAY_REQUIRED',
                plan
            });
        }

        const isSandboxRun = isBillingSandboxAllowed();
        const periodEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
        await withTransaction(async (tx) => {
            await applyPlanTransitionInTx(tx, {
                userId: req.user.id,
                planTier,
                subscriptionStatus: 'active'
            });
            await tx.query(
                `INSERT INTO subscriptions (
                    id, user_id, plan_tier, billing_cycle, price_cents, status, provider, current_period_end
                 ) VALUES ($1, $2, $3, 'monthly', $4, 'active', $5, $6)`,
                [
                    crypto.randomUUID(),
                    req.user.id,
                    planTier,
                    plan.priceCents,
                    isSandboxRun ? 'local_sandbox' : 'self_downgrade',
                    periodEnd
                ]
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
                    sandbox: isSandboxRun
                },
                req
            });
        });

        res.json({
            ok: true,
            mode: isSandboxRun ? 'sandbox' : 'free',
            sandbox: isSandboxRun,
            plan,
            message: isSandboxRun
                ? `Plano alterado para ${plan.name} (modo sandbox local).`
                : `Plano alterado para ${plan.name}.`
        });
    } catch (err) {
        next(err);
    }
});

router.post('/billing/confirm', requireAuth, async (req, res, next) => {
    try {
        const mp = getMercadoPagoConfig();
        if (!mp.configured) {
            return res.status(503).json({
                error: 'Gateway Mercado Pago não configurado no servidor.',
                code: 'BILLING_GATEWAY_REQUIRED'
            });
        }

        const rawPaymentId = String(req.body?.paymentId || req.body?.collectionId || '').trim();
        const rawCheckoutId = String(req.body?.checkoutId || '').trim();

        if (rawPaymentId && !/^[a-zA-Z0-9_-]{1,64}$/.test(rawPaymentId)) {
            return res.status(400).json({ error: 'Identificador de pagamento inválido.' });
        }

        let targetPaymentId = rawPaymentId;
        if (!targetPaymentId) {
            if (!rawCheckoutId) {
                return res.status(400).json({ error: 'Informe paymentId ou checkoutId para confirmar o pagamento.' });
            }
            const chkRes = await query(
                'SELECT * FROM billing_checkouts WHERE id = $1 AND user_id = $2 LIMIT 1',
                [rawCheckoutId, req.user.id]
            );
            if (chkRes.rows.length === 0) {
                return res.status(404).json({ error: 'Checkout não encontrado para esta conta.' });
            }
            const checkout = chkRes.rows[0];
            if (checkout.status === 'approved' && checkout.provider_payment_id) {
                return res.json({
                    ok: true,
                    activated: true,
                    alreadyProcessed: true,
                    planTier: checkout.plan_tier,
                    plan: getPlan(checkout.plan_tier),
                    paymentStatus: 'approved',
                    paymentId: checkout.provider_payment_id
                });
            }
            if (checkout.provider_payment_id) {
                targetPaymentId = checkout.provider_payment_id;
            } else {
                const matches = await searchMercadoPagoPaymentsByExternalRef({
                    accessToken: mp.accessToken,
                    externalReference: checkout.id
                });
                const chosen = matches.find((p) => String(p.status || '').toLowerCase() === 'approved') || matches[0];
                if (!chosen?.id) {
                    return res.json({
                        ok: true,
                        activated: false,
                        pending: true,
                        paymentStatus: 'pending'
                    });
                }
                targetPaymentId = String(chosen.id);
            }
        }

        const result = await reconcileMercadoPagoPayment({
            paymentId: targetPaymentId,
            expectedUserId: req.user.id,
            req
        });
        if (!result.ok) {
            return res.status(result.statusCode || 400).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        return res.json(result);
    } catch (err) {
        next(err);
    }
});

router.post('/billing/webhook', async (req, res, next) => {
    try {
        const mp = getMercadoPagoConfig();
        const topic = String(req.query?.type || req.query?.topic || req.body?.type || req.body?.topic || '').toLowerCase();
        const action = String(req.body?.action || '').toLowerCase();
        const isMercadoPagoEvent = Boolean(
            req.headers['x-signature']
            || topic === 'payment'
            || topic === 'merchant_order'
            || action.startsWith('payment.')
        );

        if (isMercadoPagoEvent) {
            if (!mp.webhookSecret) {
                return res.status(503).json({ error: 'Webhook Mercado Pago não configurado (MERCADO_PAGO_WEBHOOK_SECRET).' });
            }
            const dataId = String(req.query?.['data.id'] || req.query?.id || req.body?.data?.id || '').trim();
            const sig = verifyMercadoPagoWebhookSignature({
                xSignature: req.headers['x-signature'],
                xRequestId: req.headers['x-request-id'],
                dataId,
                secret: mp.webhookSecret
            });
            if (!sig.valid) {
                return res.status(401).json({ error: 'Assinatura de webhook Mercado Pago inválida.' });
            }
            if (!mp.configured) {
                return res.status(503).json({ error: 'MERCADO_PAGO_ACCESS_TOKEN não configurado.' });
            }
            const isPaymentNotification = topic === 'payment' || action.startsWith('payment.');
            if (!isPaymentNotification || !dataId) {
                return res.json({ received: true, ignored: topic || action || 'non_payment' });
            }

            const result = await reconcileMercadoPagoPayment({ paymentId: dataId, req });
            if (!result.ok && result.statusCode >= 500) {
                return res.status(result.statusCode).json({ error: result.error });
            }
            return res.json({ received: true, ...result });
        }

        // Fallback fail-closed para integração interna administrativa via x-webhook-secret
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
            await applyPlanTransitionInTx(tx, { userId, planTier, subscriptionStatus: nextStatus });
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
