const LEGACY_PLAN_MAP = {
    pro: 'monthly',
    ward: 'annual'
};

const PAID_PLAN_IDS = ['monthly', 'semiannual', 'annual'];
const VALID_PLAN_IDS = ['free', ...PAID_PLAN_IDS];

const PAID_FEATURES = [
    'Grupos / plantões, membros e leitos ilimitados',
    'Evoluções e edições ilimitadas para você em qualquer grupo',
    'Calculadoras de Icterícia (Bhutani), TIG, curvas ponderais e Sífilis MS',
    'Exportação completa de auditoria clínica (CSV/JSON) e passagem de plantão',
    'Assinatura individual (cada profissional utiliza o próprio plano)'
];

const PLANS = {
    free: {
        id: 'free',
        name: 'Grátis',
        shortName: 'Grátis',
        priceCents: 0,
        monthlyEquivalentCents: 0,
        priceLabel: 'R$ 0/mês',
        billingSummary: 'Gratuito para avaliação',
        durationDays: null,
        mpFrequency: null,
        mpFrequencyType: null,
        badge: 'Avaliação',
        savingsLabel: null,
        maxOwnedGroups: 1,
        maxMembersPerGroup: 5,
        maxActivePatientsPerGroup: 2,
        maxEvolutionsPerPatient: 2,
        maxEditsPerEvolution: 2,
        features: [
            'Participação gratuita em grupos convidados',
            'Até 1 grupo próprio, 5 pessoas por grupo e 2 leitos ativos',
            'Até 2 evoluções por paciente e 2 edições por evolução',
            'Calculadoras básicas (Bhutani e TIG) + Fluxograma Sífilis MS'
        ]
    },
    monthly: {
        id: 'monthly',
        name: 'Mensal',
        shortName: 'Mensal',
        priceCents: 3490,
        monthlyEquivalentCents: 3490,
        priceLabel: 'R$ 34,90/mês',
        billingSummary: 'R$ 34,90 • ativo por 30 dias (sem renovação automática)',
        durationDays: 30,
        mpFrequency: 1,
        mpFrequencyType: 'months',
        badge: 'Flexível',
        savingsLabel: null,
        maxOwnedGroups: null,
        maxMembersPerGroup: null,
        maxActivePatientsPerGroup: null,
        maxEvolutionsPerPatient: null,
        maxEditsPerEvolution: null,
        features: PAID_FEATURES
    },
    semiannual: {
        id: 'semiannual',
        name: 'Semestral',
        shortName: 'Semestral',
        priceCents: 14940,
        monthlyEquivalentCents: 2490,
        priceLabel: 'R$ 24,90/mês',
        billingSummary: 'R$ 149,40 • ativo por 6 meses (sem renovação automática)',
        durationDays: 180,
        mpFrequency: 6,
        mpFrequencyType: 'months',
        badge: 'Economize 29%',
        savingsLabel: 'Economia de R$ 60,00 vs mensal',
        maxOwnedGroups: null,
        maxMembersPerGroup: null,
        maxActivePatientsPerGroup: null,
        maxEvolutionsPerPatient: null,
        maxEditsPerEvolution: null,
        features: PAID_FEATURES
    },
    annual: {
        id: 'annual',
        name: 'Anual',
        shortName: 'Anual',
        priceCents: 23880,
        monthlyEquivalentCents: 1990,
        priceLabel: 'R$ 19,90/mês',
        billingSummary: 'R$ 238,80 • ativo por 12 meses (sem renovação automática)',
        durationDays: 365,
        mpFrequency: 12,
        mpFrequencyType: 'months',
        badge: 'Melhor Custo-Benefício (-43%)',
        savingsLabel: 'Economia de R$ 180,00/ano',
        featured: true,
        maxOwnedGroups: null,
        maxMembersPerGroup: null,
        maxActivePatientsPerGroup: null,
        maxEvolutionsPerPatient: null,
        maxEditsPerEvolution: null,
        features: PAID_FEATURES
    }
};

function normalizePlanTier(planTier) {
    const raw = String(planTier || '').trim().toLowerCase();
    const mapped = LEGACY_PLAN_MAP[raw] || raw;
    return PLANS[mapped] ? mapped : 'free';
}

function isPaidPlanTier(planTier) {
    return PAID_PLAN_IDS.includes(normalizePlanTier(planTier));
}

function getPlan(planTier) {
    return PLANS[normalizePlanTier(planTier)] || PLANS.free;
}

function getAllPlans() {
    return [PLANS.free, PLANS.monthly, PLANS.semiannual, PLANS.annual];
}

function getPlanDurationDays(planTier) {
    const plan = getPlan(planTier);
    return plan.durationDays || 30;
}

function getPlanDurationMs(planTier) {
    return getPlanDurationDays(planTier) * 24 * 60 * 60 * 1000;
}

function hasReachedLimit(currentCount, limit) {
    return limit !== null && limit !== undefined && currentCount >= limit;
}

/**
 * Assinatura individual:
 * - Quem comprou qualquer plano pago (Mensal, Semestral ou Anual) tem evoluções e edições ilimitadas em qualquer grupo.
 * - Quem está no plano Grátis mantém limite de 2 evoluções/paciente e 2 edições/evolução (por autor quando participa de grupo pago).
 */
function getEffectiveMemberClinicalLimits(userOrMembership, membership = null) {
    const resolvedMembership = membership || (userOrMembership && typeof userOrMembership === 'object' && ('group_id' in userOrMembership || 'member_role' in userOrMembership) ? userOrMembership : null);
    const rawUserPlan = typeof userOrMembership === 'string'
        ? userOrMembership
        : (userOrMembership?.planTier || userOrMembership?.user_plan_tier || resolvedMembership?.user_plan_tier || 'free');
    const userPlan = normalizePlanTier(rawUserPlan);

    if (isPaidPlanTier(userPlan)) {
        return {
            maxEvolutionsPerPatient: null,
            maxEditsPerEvolution: null,
            evolutionScope: 'patient',
            hasUnlimitedClinical: true
        };
    }

    const groupPlan = normalizePlanTier(resolvedMembership?.plan_tier || 'free');
    return {
        maxEvolutionsPerPatient: 2,
        maxEditsPerEvolution: 2,
        evolutionScope: isPaidPlanTier(groupPlan) ? 'author' : 'patient',
        hasUnlimitedClinical: false
    };
}

module.exports = {
    PLANS,
    PAID_FEATURES,
    PAID_PLAN_IDS,
    VALID_PLAN_IDS,
    normalizePlanTier,
    isPaidPlanTier,
    getPlan,
    getAllPlans,
    getPlanDurationDays,
    getPlanDurationMs,
    hasReachedLimit,
    getEffectiveMemberClinicalLimits
};
