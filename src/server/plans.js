const PLANS = {
    free: {
        id: 'free',
        name: 'Gratuito / Acadêmico',
        priceCents: 0,
        priceLabel: 'R$ 0/mês',
        badge: 'Ideal para internos e uso individual',
        maxOwnedGroups: 1,
        maxMembersPerGroup: 5,
        maxActivePatientsPerGroup: 2,
        maxEvolutionsPerPatient: 2,
        maxEditsPerEvolution: 2,
        maxProUnlimitedMembers: 0,
        features: [
            'Participação gratuita ilimitada em grupos convidados',
            'Até 1 grupo próprio, 5 pessoas por grupo e 2 leitos ativos',
            'Até 2 evoluções por paciente e 2 edições por evolução',
            'Peso automático da última evolução + histórico de auditoria',
            'Regra de edição no mesmo dia + Fluxograma Sífilis MS',
            'Calculadoras neonatais (Bhutani e TIG) liberadas para avaliação'
        ]
    },
    pro: {
        id: 'pro',
        name: 'Médico / Preceptor Pro',
        priceCents: 4990,
        priceLabel: 'R$ 49,90/mês',
        badge: 'Mais popular',
        maxOwnedGroups: 2,
        maxMembersPerGroup: 50,
        maxActivePatientsPerGroup: 50,
        maxEvolutionsPerPatient: null,
        maxEditsPerEvolution: null,
        maxProUnlimitedMembers: 2,
        features: [
            'Até 2 grupos / plantões, 50 pessoas por grupo e 50 leitos ativos',
            'Evoluções e edições ilimitadas para o dono + 2 membros escolhidos (contando todos os grupos)',
            'Demais membros no grupo Pro: até 2 evoluções/paciente e 2 edições/evolução',
            'Fluxo de preceptoria com coassinatura médica (CRM/RQE)',
            'Calculadoras de Icterícia (Bhutani), TIG e curvas ponderais'
        ]
    },
    ward: {
        id: 'ward',
        name: 'Centro de Neonatologia / Enfermaria',
        priceCents: 29900,
        priceLabel: 'R$ 299,00/mês',
        badge: 'Multi-setor hospitalar',
        maxOwnedGroups: null,
        maxMembersPerGroup: null,
        maxActivePatientsPerGroup: null,
        maxEvolutionsPerPatient: null,
        maxEditsPerEvolution: null,
        maxProUnlimitedMembers: null,
        features: [
            'Setores / grupos ilimitados (Alojamento Conjunto, UCINCo, UTIN)',
            'Pacientes, leitos, membros, evoluções e edições ilimitados',
            'Exportação completa de auditoria clínica e passagem de plantão',
            'Controle administrativo de aprovações e rodízio de internos',
            'Suporte dedicado para implantação hospitalar e DPA LGPD'
        ]
    }
};

function getPlan(planTier) {
    return PLANS[planTier] || PLANS.free;
}

function getAllPlans() {
    return Object.values(PLANS);
}

function hasReachedLimit(currentCount, limit) {
    return limit !== null && limit !== undefined && currentCount >= limit;
}

function getEffectiveMemberClinicalLimits(membership) {
    const planTier = membership?.plan_tier || 'free';
    if (planTier === 'ward') {
        return {
            maxEvolutionsPerPatient: null,
            maxEditsPerEvolution: null,
            evolutionScope: 'patient',
            hasUnlimitedClinical: true
        };
    }
    if (planTier === 'pro') {
        const isUnlimitedSeat = membership?.member_role === 'owner' || Boolean(membership?.pro_unlimited_access);
        if (isUnlimitedSeat) {
            return {
                maxEvolutionsPerPatient: null,
                maxEditsPerEvolution: null,
                evolutionScope: 'patient',
                hasUnlimitedClinical: true
            };
        }
        return {
            maxEvolutionsPerPatient: 2,
            maxEditsPerEvolution: 2,
            evolutionScope: 'author',
            hasUnlimitedClinical: false
        };
    }
    return {
        maxEvolutionsPerPatient: 2,
        maxEditsPerEvolution: 2,
        evolutionScope: 'patient',
        hasUnlimitedClinical: false
    };
}

module.exports = {
    PLANS,
    getPlan,
    getAllPlans,
    hasReachedLimit,
    getEffectiveMemberClinicalLimits
};
