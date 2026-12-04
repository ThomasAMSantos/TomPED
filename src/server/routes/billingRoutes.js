const crypto = require('crypto');
const express = require('express');
const { query, withTransaction, parseJson } = require('../db');
const { requireAuth, sanitizeUser, formatActorCredentials } = require('../auth');
const {
    VALID_PLAN_IDS,
    PAID_FEATURES,
    normalizePlanTier,
    getAllPlans,
    getPlan,
    getPlanDurationDays,
    getPlanDurationMs
} = require('../plans');
const { getActiveMembership, canManageGroup } = require('./groupRoutes');
const { decryptText } = require('../cryptoStore');
const { recordBackupSnapshot, sanitizeSnapshotUser } = require('../backupService');
const { applyPlanTransitionInTx, syncExpiredSubscriptionForUser } = require('../planLifecycle');
const {
    getPublicBaseUrl,
    getMercadoPagoConfig,
    verifyMercadoPagoWebhookSignature,
    createCheckoutPreference,
    fetchMercadoPagoPayment,
    searchMercadoPagoPaymentsByExternalRef,
    refundMercadoPagoPayment,
    createPreapprovalSubscription,
    fetchPreapprovalSubscription,
    searchPreapprovalsByExternalRef,
    cancelPreapprovalSubscription,
    fetchAuthorizedPayment
} = require('../mercadoPago');

const WITHDRAWAL_DAYS_CDC = 7;
const WITHDRAWAL_MS_CDC = WITHDRAWAL_DAYS_CDC * 24 * 60 * 60 * 1000;

function isBillingSandboxAllowed() {
    if (process.env.ALLOW_BILLING_SANDBOX === 'true') return true;
    const mp = getMercadoPagoConfig();
    const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
    return !mp.configured && !isProd && !process.env.STRIPE_SECRET_KEY && !process.env.ASAAS_API_KEY;
}

const router = express.Router();

router.get('/billing/plans', requireAuth, async (req, res, next) => {
    try {
        await syncExpiredSubscriptionForUser(req.user.id, req);
        const userRes = await query('SELECT plan_tier, subscription_status FROM users WHERE id = $1 LIMIT 1', [req.user.id]);
        const effectivePlanTier = normalizePlanTier(userRes.rows[0]?.plan_tier || req.user.planTier || 'free');
        const effectiveSubStatus = userRes.rows[0]?.subscription_status || req.user.subscriptionStatus || 'active';

        const ownedRes = await query('SELECT COUNT(*)::int AS total FROM groups WHERE owner_id = $1 AND deleted_at IS NULL', [req.user.id]);
        const subRes = await query(
            `SELECT *
             FROM subscriptions
             WHERE user_id = $1
             ORDER BY (CASE WHEN status = 'active' THEN 0 ELSE 1 END), current_period_end DESC NULLS LAST, created_at DESC
             LIMIT 1`,
            [req.user.id]
        );
        const latestPaidRes = await query(
            `SELECT id, plan_tier, price_cents, status, provider, provider_payment_id, provider_subscription_id,
                    external_reference, payment_method, billing_mode, current_period_end, created_at
             FROM subscriptions
             WHERE user_id = $1
               AND provider = 'mercadopago'
               AND status = 'active'
               AND price_cents > 0
               AND created_at > NOW() - INTERVAL '7 days'
               AND (provider_payment_id IS NOT NULL OR provider_subscription_id IS NOT NULL)
             ORDER BY created_at DESC
             LIMIT 1`,
            [req.user.id]
        );
        const recurringRes = await query(
            `SELECT id, plan_tier, provider_subscription_id, current_period_end, billing_mode, created_at
             FROM subscriptions
             WHERE user_id = $1
               AND provider = 'mercadopago'
               AND status = 'active'
               AND billing_mode = 'recurring'
               AND provider_subscription_id IS NOT NULL
             ORDER BY current_period_end DESC NULLS LAST, created_at DESC
             LIMIT 1`,
            [req.user.id]
        );
        const pendingRes = await query(
            `SELECT id, plan_tier, billing_mode, expected_cents, status, preference_id, created_at
             FROM billing_checkouts
             WHERE user_id = $1 AND status = 'pending' AND created_at > NOW() - INTERVAL '24 hours'
             ORDER BY created_at DESC
             LIMIT 1`,
            [req.user.id]
        );

        let refundableSubscription = null;
        const latestPaid = latestPaidRes.rows[0];
        if (latestPaid) {
            const purchasedMs = new Date(latestPaid.created_at).getTime();
            const deadlineMs = purchasedMs + WITHDRAWAL_MS_CDC;
            const remainingMs = deadlineMs - Date.now();
            if (remainingMs > 0) {
                const subPlan = getPlan(latestPaid.plan_tier);
                refundableSubscription = {
                    subscriptionId: latestPaid.id,
                    paymentId: latestPaid.provider_payment_id || null,
                    preapprovalId: latestPaid.provider_subscription_id || null,
                    planTier: latestPaid.plan_tier,
                    planName: subPlan.name,
                    priceCents: Number(latestPaid.price_cents || subPlan.priceCents),
                    paymentMethod: latestPaid.payment_method || null,
                    purchasedAt: latestPaid.created_at,
                    refundDeadline: new Date(deadlineMs).toISOString(),
                    daysRemaining: Math.max(1, Math.ceil(remainingMs / (24 * 60 * 60 * 1000)))
                };
            }
        }

        const activeRec = recurringRes.rows[0] || null;
        const activeRecurring = activeRec
            ? {
                subscriptionId: activeRec.id,
                preapprovalId: activeRec.provider_subscription_id,
                planTier: activeRec.plan_tier,
                planName: getPlan(activeRec.plan_tier).name,
                nextBillingAt: activeRec.current_period_end
            }
            : null;

        const mp = getMercadoPagoConfig();
        res.json({
            plans: getAllPlans(),
            paidFeatures: PAID_FEATURES,
            currentPlan: getPlan(effectivePlanTier),
            subscriptionStatus: effectiveSubStatus,
            subscription: subRes.rows[0] || null,
            pendingCheckout: pendingRes.rows[0] || null,
            refundableSubscription,
            activeRecurring,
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

async function activateSubscriptionPeriodInTx(tx, {
    checkout,
    actorUser,
    paymentId = null,
    preapprovalId = null,
    paymentMethod = null,
    payerId = null,
    paidCents = null,
    billingMode = 'one_time',
    req = null
}) {
    if (paymentId) {
        const existingByPayment = await tx.query(
            'SELECT id, plan_tier, current_period_end FROM subscriptions WHERE provider_payment_id = $1 LIMIT 1',
            [paymentId]
        );
        if (existingByPayment.rows.length > 0) {
            if (checkout.status !== 'approved') {
                await tx.query(
                    `UPDATE billing_checkouts
                     SET status = 'approved', provider_payment_id = $1, paid_at = COALESCE(paid_at, NOW()), updated_at = NOW()
                     WHERE id = $2`,
                    [paymentId, checkout.id]
                );
            }
            return {
                ok: true,
                activated: true,
                alreadyProcessed: true,
                planTier: checkout.plan_tier,
                plan: getPlan(checkout.plan_tier),
                paymentStatus: 'approved',
                paymentId,
                preapprovalId: preapprovalId || null,
                currentPeriodEnd: existingByPayment.rows[0].current_period_end
            };
        }
    }

    // Se a assinatura recorrente (/preapproval) acabou de ativar o mês 1 e logo depois chega o webhook
    // do primeiro pagamento autorizado sem provider_payment_id preenchido ainda, vinculamos o pagamento à linha sem duplicar +30 dias.
    if (paymentId && preapprovalId) {
        const attachInitialRes = await tx.query(
            `SELECT id, current_period_end
             FROM subscriptions
             WHERE provider_subscription_id = $1
               AND provider_payment_id IS NULL
               AND status = 'active'
               AND created_at > NOW() - INTERVAL '48 hours'
             ORDER BY created_at DESC
             LIMIT 1`,
            [preapprovalId]
        );
        if (attachInitialRes.rows.length > 0) {
            await tx.query(
                `UPDATE subscriptions
                 SET provider_payment_id = $1,
                     payment_method = COALESCE($2, payment_method),
                     updated_at = NOW()
                 WHERE id = $3`,
                [paymentId, paymentMethod, attachInitialRes.rows[0].id]
            );
            await tx.query(
                `UPDATE billing_checkouts
                 SET status = 'approved', provider_payment_id = $1, paid_at = COALESCE(paid_at, NOW()), updated_at = NOW()
                 WHERE id = $2`,
                [paymentId, checkout.id]
            );
            return {
                ok: true,
                activated: true,
                alreadyProcessed: true,
                planTier: checkout.plan_tier,
                plan: getPlan(checkout.plan_tier),
                paymentStatus: 'approved',
                paymentId,
                preapprovalId,
                currentPeriodEnd: attachInitialRes.rows[0].current_period_end
            };
        }
    }

    if (preapprovalId && !paymentId) {
        const existingPre = await tx.query(
            `SELECT id, plan_tier, current_period_end
             FROM subscriptions
             WHERE provider_subscription_id = $1
               AND status = 'active'
               AND created_at > NOW() - INTERVAL '25 days'
             ORDER BY created_at DESC
             LIMIT 1`,
            [preapprovalId]
        );
        if (existingPre.rows.length > 0) {
            if (checkout.status !== 'approved') {
                await tx.query(
                    `UPDATE billing_checkouts
                     SET status = 'approved', paid_at = COALESCE(paid_at, NOW()), updated_at = NOW()
                     WHERE id = $1`,
                    [checkout.id]
                );
            }
            return {
                ok: true,
                activated: true,
                alreadyProcessed: true,
                planTier: checkout.plan_tier,
                plan: getPlan(checkout.plan_tier),
                paymentStatus: 'authorized',
                preapprovalId,
                currentPeriodEnd: existingPre.rows[0].current_period_end
            };
        }
    }

    const targetPlanTier = normalizePlanTier(checkout.plan_tier);
    const activePeriodRes = await tx.query(
        `SELECT current_period_end
         FROM subscriptions
         WHERE user_id = $1 AND plan_tier != 'free' AND status = 'active' AND current_period_end > NOW()
         ORDER BY current_period_end DESC
         LIMIT 1`,
        [checkout.user_id]
    );
    const now = Date.now();
    const existingEndMs = activePeriodRes.rows[0]?.current_period_end
        ? new Date(activePeriodRes.rows[0].current_period_end).getTime()
        : 0;
    const baseMs = existingEndMs > now ? existingEndMs : now;
    const durationDays = getPlanDurationDays(targetPlanTier);
    const periodEnd = new Date(baseMs + getPlanDurationMs(targetPlanTier)).toISOString();

    await tx.query(
        `UPDATE billing_checkouts
         SET status = 'approved',
             provider_payment_id = COALESCE($1, provider_payment_id),
             paid_at = COALESCE(paid_at, NOW()),
             updated_at = NOW()
         WHERE id = $2`,
        [paymentId, checkout.id]
    );
    await applyPlanTransitionInTx(tx, {
        userId: checkout.user_id,
        planTier: targetPlanTier,
        subscriptionStatus: 'active'
    });
    await tx.query(
        `INSERT INTO subscriptions (
            id, user_id, plan_tier, billing_cycle, price_cents, status,
            provider, provider_customer_id, provider_subscription_id, provider_payment_id,
            external_reference, payment_method, billing_mode, current_period_end
         ) VALUES ($1, $2, $3, $4, $5, 'active', 'mercadopago', $6, $7, $8, $9, $10, $11, $12)`,
        [
            crypto.randomUUID(),
            checkout.user_id,
            targetPlanTier,
            targetPlanTier,
            checkout.expected_cents,
            payerId,
            preapprovalId,
            paymentId,
            checkout.id,
            paymentMethod,
            billingMode,
            periodEnd
        ]
    );
    await recordBackupSnapshot(tx, {
        actor: { ...actorUser, planTier: targetPlanTier },
        eventCategory: 'billing',
        action: billingMode === 'recurring' ? 'RECURRING_SUBSCRIPTION_ACTIVATED' : 'PAYMENT_APPROVED',
        entityType: 'subscription',
        entityId: paymentId || preapprovalId || checkout.id,
        snapshotData: {
            provider: 'mercadopago',
            billingMode,
            checkoutId: checkout.id,
            preferenceId: checkout.preference_id,
            beforePlan: actorUser.planTier,
            afterPlan: targetPlanTier,
            durationDays,
            paymentId,
            preapprovalId,
            amountCents: paidCents ?? checkout.expected_cents,
            paymentMethod,
            currentPeriodEnd: periodEnd
        },
        req
    });

    return {
        ok: true,
        activated: true,
        alreadyProcessed: false,
        planTier: targetPlanTier,
        plan: getPlan(targetPlanTier),
        durationDays,
        paymentStatus: paymentId ? 'approved' : 'authorized',
        paymentId,
        preapprovalId,
        currentPeriodEnd: periodEnd
    };
}

async function revertUserIfNoActivePeriodInTx(tx, { userId, planTier }) {
    const remainingRes = await tx.query(
        `SELECT plan_tier, current_period_end
         FROM subscriptions
         WHERE user_id = $1 AND status = 'active' AND (current_period_end IS NULL OR current_period_end > NOW())
         ORDER BY current_period_end DESC NULLS FIRST
         LIMIT 1`,
        [userId]
    );
    if (remainingRes.rows.length > 0) {
        const nextTier = remainingRes.rows[0].plan_tier;
        await applyPlanTransitionInTx(tx, {
            userId,
            planTier: nextTier,
            subscriptionStatus: 'active'
        });
        return nextTier;
    }
    await applyPlanTransitionInTx(tx, {
        userId,
        planTier: 'free',
        subscriptionStatus: planTier ? 'canceled' : 'active'
    });
    return 'free';
}

async function reconcileMercadoPagoPayment({ paymentId, expectedUserId = null, preapprovalIdHint = null, req = null }) {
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
    const preapprovalId = preapprovalIdHint || (payment?.metadata?.preapproval_id ? String(payment.metadata.preapproval_id) : null);
    let checkoutId = String(payment?.external_reference || payment?.metadata?.checkout_id || '').trim();

    if (!checkoutId && preapprovalId) {
        const byPreRes = await query(
            'SELECT id FROM billing_checkouts WHERE preference_id = $1 ORDER BY created_at DESC LIMIT 1',
            [preapprovalId]
        );
        if (byPreRes.rows.length > 0) {
            checkoutId = byPreRes.rows[0].id;
        }
    }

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
            return activateSubscriptionPeriodInTx(tx, {
                checkout,
                actorUser,
                paymentId: mpPaymentId,
                preapprovalId: preapprovalId || (checkout.billing_mode === 'recurring' ? checkout.preference_id : null),
                paymentMethod,
                payerId,
                paidCents,
                billingMode: checkout.billing_mode || 'one_time',
                req
            });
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
            const nextPlan = await revertUserIfNoActivePeriodInTx(tx, { userId: checkout.user_id, planTier: checkout.plan_tier });
            await recordBackupSnapshot(tx, {
                actor: { ...actorUser, planTier: nextPlan },
                eventCategory: 'billing',
                action: 'PAYMENT_REVERSED',
                entityType: 'subscription',
                entityId: mpPaymentId,
                snapshotData: {
                    provider: 'mercadopago',
                    checkoutId: checkout.id,
                    paymentId: mpPaymentId,
                    mpStatus,
                    revertedToPlan: nextPlan
                },
                req
            });
            return {
                ok: true,
                activated: false,
                reversed: true,
                planTier: nextPlan,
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

async function reconcileMercadoPagoPreapproval({ preapprovalId, expectedUserId = null, req = null }) {
    const mp = getMercadoPagoConfig();
    if (!mp.configured) {
        return {
            ok: false,
            statusCode: 503,
            code: 'BILLING_GATEWAY_REQUIRED',
            error: 'Gateway Mercado Pago não configurado no servidor.'
        };
    }

    const pre = await fetchPreapprovalSubscription({ accessToken: mp.accessToken, preapprovalId });
    const mpPreId = String(pre?.id || preapprovalId || '').trim();
    const mpStatus = String(pre?.status || '').toLowerCase();
    let checkoutId = String(pre?.external_reference || '').trim();

    if (!checkoutId) {
        const byPre = await query(
            'SELECT id FROM billing_checkouts WHERE preference_id = $1 ORDER BY created_at DESC LIMIT 1',
            [mpPreId]
        );
        if (byPre.rows.length > 0) checkoutId = byPre.rows[0].id;
    }

    if (!checkoutId) {
        return { ok: false, statusCode: 404, error: 'Assinatura sem referência interna (external_reference).' };
    }

    return withTransaction(async (tx) => {
        const chkRes = await tx.query('SELECT * FROM billing_checkouts WHERE id = $1 LIMIT 1', [checkoutId]);
        if (chkRes.rows.length === 0) {
            return { ok: false, statusCode: 404, error: 'Sessão de assinatura não encontrada.' };
        }
        const checkout = chkRes.rows[0];
        if (expectedUserId && checkout.user_id !== expectedUserId) {
            return { ok: false, statusCode: 403, error: 'Esta assinatura pertence a outra conta.' };
        }

        const userRes = await tx.query('SELECT * FROM users WHERE id = $1 LIMIT 1', [checkout.user_id]);
        if (userRes.rows.length === 0) {
            return { ok: false, statusCode: 404, error: 'Usuário da assinatura não encontrado.' };
        }
        const actorUser = sanitizeUser(userRes.rows[0]);

        const autoRec = pre?.auto_recurring || {};
        const currency = String(autoRec.currency_id || checkout.currency_id || 'BRL').toUpperCase();
        const amountCents = Math.round(Number(autoRec.transaction_amount || 0) * 100);
        if (currency !== checkout.currency_id) {
            return { ok: false, statusCode: 400, error: 'Moeda da assinatura divergente.' };
        }
        if (mpStatus === 'authorized' && amountCents < Number(checkout.expected_cents)) {
            return { ok: false, statusCode: 400, error: 'Valor da assinatura inferior ao valor oficial do plano.' };
        }

        const payerId = pre?.payer_id ? String(pre.payer_id) : null;
        if (mpStatus === 'authorized') {
            return activateSubscriptionPeriodInTx(tx, {
                checkout,
                actorUser,
                preapprovalId: mpPreId,
                paymentMethod: pre?.payment_method_id || 'card_recurring',
                payerId,
                paidCents: amountCents,
                billingMode: 'recurring',
                req
            });
        }

        if (mpStatus === 'cancelled') {
            await tx.query(
                `UPDATE subscriptions
                 SET billing_mode = 'recurring_canceled', updated_at = NOW()
                 WHERE provider_subscription_id = $1 AND status = 'active'`,
                [mpPreId]
            );
            await tx.query(
                `UPDATE billing_checkouts SET status = 'canceled', updated_at = NOW() WHERE id = $1 AND status = 'pending'`,
                [checkout.id]
            );
            return {
                ok: true,
                activated: false,
                cancelledRecurring: true,
                paymentStatus: 'cancelled',
                preapprovalId: mpPreId
            };
        }

        return {
            ok: true,
            activated: false,
            pending: true,
            paymentStatus: mpStatus || 'pending',
            preapprovalId: mpPreId
        };
    });
}

async function reconcileAuthorizedRecurringPayment({ authorizedPaymentId, req = null }) {
    const mp = getMercadoPagoConfig();
    if (!mp.configured) {
        return { ok: false, statusCode: 503, error: 'Gateway Mercado Pago não configurado.' };
    }
    const authPay = await fetchAuthorizedPayment({ accessToken: mp.accessToken, authorizedPaymentId });
    const preapprovalId = authPay?.preapproval_id ? String(authPay.preapproval_id).trim() : null;
    const underlyingPaymentId = authPay?.payment?.id ? String(authPay.payment.id).trim() : null;
    if (!underlyingPaymentId) {
        return { ok: true, activated: false, pending: true, ignored: 'authorized_payment_without_payment_id' };
    }
    return reconcileMercadoPagoPayment({
        paymentId: underlyingPaymentId,
        preapprovalIdHint: preapprovalId,
        req
    });
}

router.post('/billing/checkout', requireAuth, async (req, res, next) => {
    try {
        const rawPlanTier = String(req.body.planTier || '').trim();
        if (!['free', 'monthly', 'semiannual', 'annual', 'pro', 'ward'].includes(rawPlanTier)) {
            return res.status(400).json({ error: 'Plano inválido.' });
        }
        const planTier = normalizePlanTier(rawPlanTier);

        const billingMode = req.body.billingMode === 'recurring' ? 'recurring' : 'one_time';
        const payerEmail = req.body.payerEmail ? String(req.body.payerEmail).trim() : null;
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

            if (billingMode === 'recurring') {
                const pre = await createPreapprovalSubscription({
                    accessToken: mp.accessToken,
                    isSandbox: mp.isSandbox,
                    user: req.user,
                    plan,
                    baseUrl,
                    checkoutId,
                    payerEmail
                });

                await withTransaction(async (tx) => {
                    await tx.query(
                        `INSERT INTO billing_checkouts (
                            id, user_id, plan_tier, expected_cents, currency_id, provider, preference_id, status, billing_mode
                         ) VALUES ($1, $2, $3, $4, 'BRL', 'mercadopago', $5, 'pending', 'recurring')`,
                        [checkoutId, req.user.id, planTier, plan.priceCents, pre.preapprovalId]
                    );
                    await recordBackupSnapshot(tx, {
                        actor: req.user,
                        eventCategory: 'billing',
                        action: 'RECURRING_CHECKOUT_CREATED',
                        entityType: 'subscription',
                        entityId: checkoutId,
                        snapshotData: {
                            provider: 'mercadopago',
                            billingMode: 'recurring',
                            checkoutId,
                            preapprovalId: pre.preapprovalId,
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
                    billingMode: 'recurring',
                    sandbox: mp.isSandbox,
                    checkoutId,
                    preapprovalId: pre.preapprovalId,
                    checkoutUrl: pre.checkoutUrl,
                    plan,
                    message: `Redirecionando para ativar a assinatura automática do plano ${plan.name} no Mercado Pago...`
                });
            }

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
                        id, user_id, plan_tier, expected_cents, currency_id, provider, preference_id, status, billing_mode
                     ) VALUES ($1, $2, $3, $4, 'BRL', 'mercadopago', $5, 'pending', 'one_time')`,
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
                        billingMode: 'one_time',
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
                billingMode: 'one_time',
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
        const periodEnd = new Date(Date.now() + getPlanDurationMs(planTier)).toISOString();
        await withTransaction(async (tx) => {
            await applyPlanTransitionInTx(tx, {
                userId: req.user.id,
                planTier,
                subscriptionStatus: 'active'
            });
            await tx.query(
                `INSERT INTO subscriptions (
                    id, user_id, plan_tier, billing_cycle, price_cents, status, provider, current_period_end
                 ) VALUES ($1, $2, $3, $4, $5, 'active', $6, $7)`,
                [
                    crypto.randomUUID(),
                    req.user.id,
                    planTier,
                    planTier === 'free' ? 'free' : planTier,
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
        const rawPreapprovalId = String(req.body?.preapprovalId || '').trim();
        const rawCheckoutId = String(req.body?.checkoutId || '').trim();

        if (rawPaymentId && !/^[a-zA-Z0-9_-]{1,64}$/.test(rawPaymentId)) {
            return res.status(400).json({ error: 'Identificador de pagamento inválido.' });
        }
        if (rawPreapprovalId && !/^[a-zA-Z0-9_-]{1,80}$/.test(rawPreapprovalId)) {
            return res.status(400).json({ error: 'Identificador de assinatura inválido.' });
        }

        let targetPaymentId = rawPaymentId;
        let targetPreapprovalId = rawPreapprovalId;

        if (!targetPaymentId && !targetPreapprovalId) {
            if (!rawCheckoutId) {
                return res.status(400).json({ error: 'Informe paymentId, preapprovalId ou checkoutId para confirmar o pagamento.' });
            }
            const chkRes = await query(
                'SELECT * FROM billing_checkouts WHERE id = $1 AND user_id = $2 LIMIT 1',
                [rawCheckoutId, req.user.id]
            );
            if (chkRes.rows.length === 0) {
                return res.status(404).json({ error: 'Checkout não encontrado para esta conta.' });
            }
            const checkout = chkRes.rows[0];
            if (checkout.status === 'approved' && (checkout.provider_payment_id || checkout.billing_mode === 'recurring')) {
                return res.json({
                    ok: true,
                    activated: true,
                    alreadyProcessed: true,
                    planTier: checkout.plan_tier,
                    plan: getPlan(checkout.plan_tier),
                    paymentStatus: checkout.billing_mode === 'recurring' ? 'authorized' : 'approved',
                    paymentId: checkout.provider_payment_id || null,
                    preapprovalId: checkout.billing_mode === 'recurring' ? checkout.preference_id : null
                });
            }

            if (checkout.billing_mode === 'recurring') {
                if (checkout.preference_id) {
                    targetPreapprovalId = checkout.preference_id;
                } else {
                    const preMatches = await searchPreapprovalsByExternalRef({
                        accessToken: mp.accessToken,
                        externalReference: checkout.id
                    });
                    const chosenPre = preMatches.find((p) => String(p.status || '').toLowerCase() === 'authorized') || preMatches[0];
                    if (chosenPre?.id) targetPreapprovalId = String(chosenPre.id);
                }
            }

            if (!targetPreapprovalId) {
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
        }

        const result = targetPreapprovalId && !targetPaymentId
            ? await reconcileMercadoPagoPreapproval({
                preapprovalId: targetPreapprovalId,
                expectedUserId: req.user.id,
                req
            })
            : await reconcileMercadoPagoPayment({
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

/**
 * Direito de Arrependimento (Art. 49 do CDC - 7 dias corridos):
 * Permite estorno integral direto pelo site para compras no Mercado Pago dentro de 7 dias.
 */
router.post('/billing/refund', requireAuth, async (req, res, next) => {
    try {
        const mp = getMercadoPagoConfig();
        if (!mp.configured) {
            return res.status(503).json({
                error: 'Gateway Mercado Pago não configurado no servidor.',
                code: 'BILLING_GATEWAY_REQUIRED'
            });
        }

        const requestedSubId = req.body?.subscriptionId ? String(req.body.subscriptionId).trim() : null;
        const subRes = requestedSubId
            ? await query(
                `SELECT * FROM subscriptions
                 WHERE id = $1 AND user_id = $2 AND provider = 'mercadopago' AND status = 'active' AND price_cents > 0
                 LIMIT 1`,
                [requestedSubId, req.user.id]
            )
            : await query(
                `SELECT * FROM subscriptions
                 WHERE user_id = $1 AND provider = 'mercadopago' AND status = 'active' AND price_cents > 0
                 ORDER BY created_at DESC
                 LIMIT 1`,
                [req.user.id]
            );

        if (subRes.rows.length === 0) {
            return res.status(404).json({
                error: 'Nenhuma compra ativa elegível para estorno foi encontrada nesta conta.'
            });
        }

        const sub = subRes.rows[0];
        const purchasedMs = new Date(sub.created_at).getTime();
        if (Date.now() - purchasedMs > WITHDRAWAL_MS_CDC) {
            return res.status(403).json({
                error: 'O prazo legal de 7 dias corridos para arrependimento (Art. 49 do CDC) já expirou para este pagamento.',
                code: 'REFUND_WINDOW_EXPIRED'
            });
        }

        let targetPaymentId = sub.provider_payment_id ? String(sub.provider_payment_id).trim() : null;
        if (!targetPaymentId && sub.external_reference) {
            const matches = await searchMercadoPagoPaymentsByExternalRef({
                accessToken: mp.accessToken,
                externalReference: sub.external_reference
            });
            const paidMatch = matches.find((p) => String(p.status || '').toLowerCase() === 'approved');
            if (paidMatch?.id) targetPaymentId = String(paidMatch.id);
        }

        if (!targetPaymentId && !sub.provider_subscription_id) {
            return res.status(400).json({
                error: 'Pagamento sem identificador no Mercado Pago para estorno automático.'
            });
        }

        let mpRefund = null;
        if (targetPaymentId) {
            mpRefund = await refundMercadoPagoPayment({
                accessToken: mp.accessToken,
                paymentId: targetPaymentId,
                idempotencyKey: `refund-${sub.id}`
            });
        }

        if (sub.provider_subscription_id) {
            await cancelPreapprovalSubscription({
                accessToken: mp.accessToken,
                preapprovalId: sub.provider_subscription_id
            });
        }

        const revertedPlanTier = await withTransaction(async (tx) => {
            await tx.query(
                `UPDATE subscriptions
                 SET status = 'canceled',
                     billing_mode = CASE WHEN billing_mode = 'recurring' THEN 'recurring_canceled' ELSE billing_mode END,
                     provider_payment_id = COALESCE(provider_payment_id, $1),
                     updated_at = NOW()
                 WHERE id = $2`,
                [targetPaymentId, sub.id]
            );
            if (sub.provider_subscription_id) {
                await tx.query(
                    `UPDATE subscriptions
                     SET billing_mode = 'recurring_canceled', updated_at = NOW()
                     WHERE user_id = $1
                       AND provider_subscription_id = $2
                       AND status = 'active'
                       AND billing_mode = 'recurring'`,
                    [req.user.id, sub.provider_subscription_id]
                );
            }
            if (sub.external_reference) {
                await tx.query(
                    `UPDATE billing_checkouts
                     SET status = 'canceled', provider_payment_id = COALESCE(provider_payment_id, $1), updated_at = NOW()
                     WHERE id = $2`,
                    [targetPaymentId, sub.external_reference]
                );
            } else if (targetPaymentId) {
                await tx.query(
                    `UPDATE billing_checkouts SET status = 'canceled', updated_at = NOW() WHERE provider_payment_id = $1`,
                    [targetPaymentId]
                );
            }

            const nextPlan = await revertUserIfNoActivePeriodInTx(tx, {
                userId: req.user.id,
                planTier: sub.plan_tier
            });
            await recordBackupSnapshot(tx, {
                actor: { ...req.user, planTier: nextPlan },
                eventCategory: 'billing',
                action: 'PAYMENT_REFUNDED_CDC_7D',
                entityType: 'subscription',
                entityId: targetPaymentId || sub.provider_subscription_id || sub.id,
                snapshotData: {
                    provider: 'mercadopago',
                    subscriptionId: sub.id,
                    paymentId: targetPaymentId,
                    preapprovalId: sub.provider_subscription_id || null,
                    refundId: mpRefund?.id ? String(mpRefund.id) : null,
                    refundStatus: mpRefund?.status || 'canceled',
                    amountCents: sub.price_cents,
                    revertedToPlan: nextPlan
                },
                req
            });
            return nextPlan;
        });

        return res.json({
            ok: true,
            refunded: true,
            refundId: mpRefund?.id ? String(mpRefund.id) : null,
            refundStatus: mpRefund?.status || 'approved',
            paymentId: targetPaymentId,
            planTier: revertedPlanTier,
            plan: getPlan(revertedPlanTier),
            message: mpRefund?.status === 'in_process'
                ? 'Estorno solicitado ao Mercado Pago (em processamento pelo Banco/PIX) e assinatura cancelada.'
                : 'Estorno integral processado pelo Mercado Pago (Direito de Arrependimento - Art. 49 do CDC) e plano revertido.'
        });
    } catch (err) {
        next(err);
    }
});

/**
 * Cancela a renovação automática mensal no Mercado Pago (/preapproval),
 * preservando os dias já pagos até current_period_end.
 */
router.post('/billing/cancel-recurring', requireAuth, async (req, res, next) => {
    try {
        const mp = getMercadoPagoConfig();
        if (!mp.configured) {
            return res.status(503).json({
                error: 'Gateway Mercado Pago não configurado no servidor.',
                code: 'BILLING_GATEWAY_REQUIRED'
            });
        }

        const recRes = await query(
            `SELECT id, plan_tier, provider_subscription_id, current_period_end
             FROM subscriptions
             WHERE user_id = $1
               AND provider = 'mercadopago'
               AND status = 'active'
               AND billing_mode = 'recurring'
               AND provider_subscription_id IS NOT NULL
             ORDER BY current_period_end DESC NULLS LAST, created_at DESC
             LIMIT 1`,
            [req.user.id]
        );
        if (recRes.rows.length === 0) {
            return res.status(404).json({ error: 'Nenhuma renovação automática ativa encontrada.' });
        }

        const sub = recRes.rows[0];
        await cancelPreapprovalSubscription({
            accessToken: mp.accessToken,
            preapprovalId: sub.provider_subscription_id
        });

        await withTransaction(async (tx) => {
            await tx.query(
                `UPDATE subscriptions
                 SET billing_mode = 'recurring_canceled', updated_at = NOW()
                 WHERE user_id = $1
                   AND provider_subscription_id = $2
                   AND status = 'active'
                   AND billing_mode = 'recurring'`,
                [req.user.id, sub.provider_subscription_id]
            );
            await recordBackupSnapshot(tx, {
                actor: req.user,
                eventCategory: 'billing',
                action: 'RECURRING_SUBSCRIPTION_CANCELED',
                entityType: 'subscription',
                entityId: sub.provider_subscription_id,
                snapshotData: {
                    provider: 'mercadopago',
                    subscriptionId: sub.id,
                    preapprovalId: sub.provider_subscription_id,
                    accessPreservedUntil: sub.current_period_end
                },
                req
            });
        });

        return res.json({
            ok: true,
            cancelledRecurring: true,
            accessUntil: sub.current_period_end,
            message: 'Renovação automática cancelada. Seu acesso atual continua ativo até o fim do período já pago.'
        });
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
            || topic === 'subscription_preapproval'
            || topic === 'subscription_authorized_payment'
            || action.startsWith('payment.')
            || action.startsWith('subscription_')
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

            let result;
            if ((topic === 'payment' || action.startsWith('payment.')) && dataId) {
                result = await reconcileMercadoPagoPayment({ paymentId: dataId, req });
            } else if ((topic === 'subscription_preapproval' || action.startsWith('subscription_preapproval')) && dataId) {
                result = await reconcileMercadoPagoPreapproval({ preapprovalId: dataId, req });
            } else if ((topic === 'subscription_authorized_payment' || action.startsWith('subscription_authorized_payment')) && dataId) {
                result = await reconcileAuthorizedRecurringPayment({ authorizedPaymentId: dataId, req });
            } else {
                return res.json({ received: true, ignored: topic || action || 'non_payment' });
            }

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
        if (!userId || !['free', 'monthly', 'semiannual', 'annual', 'pro', 'ward'].includes(planTier || '')) {
            return res.status(400).json({ error: 'Payload de webhook incompleto.' });
        }

        const nextStatus = ['active', 'trialing', 'past_due', 'canceled'].includes(status) ? status : 'active';
        await withTransaction(async (tx) => {
            await applyPlanTransitionInTx(tx, { userId, planTier: normalizePlanTier(planTier), subscriptionStatus: nextStatus });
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
