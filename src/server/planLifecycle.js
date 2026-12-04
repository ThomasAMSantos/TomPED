const { query, withTransaction } = require('./db');
const { recordBackupSnapshot } = require('./backupService');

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

/**
 * Garante que usuários com assinatura paga vencida (current_period_end <= NOW())
 * retornem automaticamente para o plano gratuito ('free'), mantendo intactos
 * planos administrativos/manuais sem registro em subscriptions ou com validade futura.
 */
async function syncExpiredSubscriptionForUser(userId, req = null) {
    if (!userId) return { expired: false, planTier: 'free' };

    const userRes = await query(
        'SELECT id, plan_tier, subscription_status FROM users WHERE id = $1 LIMIT 1',
        [userId]
    );
    if (userRes.rows.length === 0) {
        return { expired: false, planTier: 'free' };
    }

    const currentPlan = userRes.rows[0].plan_tier || 'free';
    if (currentPlan === 'free') {
        return { expired: false, planTier: 'free' };
    }

    const subCheck = await query(
        `SELECT
            EXISTS(
                SELECT 1 FROM subscriptions
                WHERE user_id = $1 AND plan_tier IN ('pro', 'ward')
            ) AS has_paid_sub,
            EXISTS(
                SELECT 1 FROM subscriptions
                WHERE user_id = $1
                  AND plan_tier IN ('pro', 'ward')
                  AND status = 'active'
                  AND (current_period_end IS NULL OR current_period_end > NOW())
            ) AS has_active_unexpired`,
        [userId]
    );
    const flags = subCheck.rows[0] || {};
    if (!flags.has_paid_sub || flags.has_active_unexpired) {
        return { expired: false, planTier: currentPlan };
    }

    return withTransaction(async (tx) => {
        const lockedUserRes = await tx.query('SELECT * FROM users WHERE id = $1 LIMIT 1', [userId]);
        if (lockedUserRes.rows.length === 0) {
            return { expired: false, planTier: 'free' };
        }
        const beforePlan = lockedUserRes.rows[0].plan_tier || 'free';
        if (beforePlan === 'free') {
            return { expired: false, planTier: 'free' };
        }

        const recheck = await tx.query(
            `SELECT 1 FROM subscriptions
             WHERE user_id = $1
               AND plan_tier IN ('pro', 'ward')
               AND status = 'active'
               AND (current_period_end IS NULL OR current_period_end > NOW())
             LIMIT 1`,
            [userId]
        );
        if (recheck.rows.length > 0) {
            return { expired: false, planTier: beforePlan };
        }

        await tx.query(
            `UPDATE subscriptions
             SET status = 'past_due', updated_at = NOW()
             WHERE user_id = $1
               AND status = 'active'
               AND current_period_end IS NOT NULL
               AND current_period_end <= NOW()`,
            [userId]
        );

        await applyPlanTransitionInTx(tx, {
            userId,
            planTier: 'free',
            subscriptionStatus: 'active'
        });

        await recordBackupSnapshot(tx, {
            actor: { ...lockedUserRes.rows[0], planTier: 'free', plan_tier: 'free' },
            eventCategory: 'billing',
            action: 'PLAN_EXPIRED',
            entityType: 'subscription',
            entityId: userId,
            snapshotData: {
                beforePlan,
                afterPlan: 'free',
                expiredAt: new Date().toISOString()
            },
            req
        });

        return { expired: true, beforePlan, planTier: 'free' };
    });
}

module.exports = {
    applyPlanTransitionInTx,
    syncExpiredSubscriptionForUser
};
