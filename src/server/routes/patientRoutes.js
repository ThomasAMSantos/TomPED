const crypto = require('crypto');
const express = require('express');
const { query, withTransaction, parseJson } = require('../db');
const { requireAuth, buildActorSnapshot, formatActorCredentials } = require('../auth');
const { getPlan, hasReachedLimit, getEffectiveMemberClinicalLimits } = require('../plans');
const { getActiveMembership } = require('./groupRoutes');
const {
    calculateHV,
    calculateWeightMetrics,
    computeAlerts,
    evaluateSyphilisMS,
    generateClinicalReportText,
    getShiftDateInTimezone,
    SEROLOGY_ITEMS,
    sanitizeLabsList,
    collectPendingWorkups
} = require('../clinical');
const { computeObjectDiff } = require('../diff');
const { encryptText, decryptText, encryptJson } = require('../cryptoStore');
const { createEvolutionInTx } = require('../evolutionService');
const { recordBackupSnapshot } = require('../backupService');

const router = express.Router();

function buildDefaultSerologyFlags(prefix) {
    const obj = { [`${prefix}TR_status`]: 'NR', [`${prefix}TR_outros`]: false, [`${prefix}TR_outrosTexto`]: '' };
    for (const [key] of SEROLOGY_ITEMS) {
        obj[`${prefix}TR_${key}`] = false;
    }
    return obj;
}

const DEFAULT_STATIC_DATA = {
    tipoParto: 'PC',
    motivoPC: '',
    dataNasc: '',
    horaNasc: '',
    apgar: '',
    capurro: '',
    estatura: '',
    pn: '',
    pc: '',
    pt: '',
    maeTS: 'O+',
    maeVDRL: 'NR',
    maeVDRLTitulacao: '',
    maeVDRLData: '',
    ...buildDefaultSerologyFlags('mae'),
    rnTS: 'O+',
    rnVDRL: 'NR',
    rnVDRLTitulacao: '',
    rnVDRLData: '',
    ...buildDefaultSerologyFlags('rn'),
    coracaozinho: 'Não Realizado',
    orelhinha: 'Não Realizado',
    olhinho: 'Não Realizado',
    linguinha: 'Não Realizado',
    linguinhaProcedimento: 'Frenotomia realizada',
    linguinhaProcedimentoData: '',
    pezinho: 'Não Realizado',
    vacinas: 'Não Realizados',
    hdIdade: 'RNT',
    hdPeso: 'AIG',
    hdSexo: 'FEMININO',
    igSemanas: '',
    sifilis: {
        sifTratMae: 'NA',
        sifVdrlMaior: '',
        sifExFisico: '',
        sifVdrlNR: '',
        sifTodosNormais: 'AGUARDANDO',
        sifLiquorNormal: 'AGUARDANDO'
    },
    maeDiabetica: false,
    riscosInfecciosos: {
        bolsaRota18h: false,
        febreMaterna: false,
        egbSemProfilaxia: false,
        ituNaoTratada: false
    },
    protocolos: {
        hivTarvAdequada: 'DESCONHECIDO',
        hepbVacinaFeita: false,
        hepbIghahbFeita: false,
        coombsDireto: 'Pendente',
        reticulocitos: '',
        antiDMaterna: 'Pendente',
        maeDiabetica: false,
        menorDextro: '',
        dextroStatus: 'Em controle',
        coracaozinhoMsd: '',
        coracaozinhoMi: '',
        reanimacao: [],
        riscosInfecciosos: {
            bolsaRota18h: false,
            febreMaterna: false,
            egbSemProfilaxia: false,
            ituNaoTratada: false
        }
    },
    antibioticos: [],
    dispositivos: [],
    labs: []
};

function sanitizeSerologyFlags(src, base, prefix) {
    const out = {
        [`${prefix}TR_outros`]: Boolean(src[`${prefix}TR_outros`] ?? base[`${prefix}TR_outros`]),
        [`${prefix}TR_outrosTexto`]: String(src[`${prefix}TR_outrosTexto`] ?? base[`${prefix}TR_outrosTexto`] ?? '').trim()
    };
    for (const [key] of SEROLOGY_ITEMS) {
        const k = `${prefix}TR_${key}`;
        out[k] = Boolean(src[k] ?? base[k]);
    }
    return out;
}

function sanitizeStaticData(input = {}, base = DEFAULT_STATIC_DATA) {
    const src = input || {};
    const baseProt = base.protocolos || DEFAULT_STATIC_DATA.protocolos;
    const srcProt = src.protocolos || {};
    const baseRisc = src.riscosInfecciosos || base.riscosInfecciosos || DEFAULT_STATIC_DATA.riscosInfecciosos;
    const protRisc = srcProt.riscosInfecciosos || baseRisc;

    return {
        ...base,
        ...src,
        ...sanitizeSerologyFlags(src, base, 'mae'),
        ...sanitizeSerologyFlags(src, base, 'rn'),
        maeDiabetica: Boolean(src.maeDiabetica ?? srcProt.maeDiabetica ?? base.maeDiabetica),
        sifilis: {
            ...(base.sifilis || {}),
            ...(src.sifilis || {})
        },
        riscosInfecciosos: {
            bolsaRota18h: Boolean(protRisc.bolsaRota18h),
            febreMaterna: Boolean(protRisc.febreMaterna),
            egbSemProfilaxia: Boolean(protRisc.egbSemProfilaxia),
            ituNaoTratada: Boolean(protRisc.ituNaoTratada)
        },
        protocolos: {
            ...baseProt,
            ...srcProt,
            maeDiabetica: Boolean(srcProt.maeDiabetica ?? src.maeDiabetica ?? baseProt.maeDiabetica),
            hepbVacinaFeita: Boolean(srcProt.hepbVacinaFeita ?? baseProt.hepbVacinaFeita),
            hepbIghahbFeita: Boolean(srcProt.hepbIghahbFeita ?? baseProt.hepbIghahbFeita),
            reanimacao: Array.isArray(srcProt.reanimacao) ? srcProt.reanimacao : (baseProt.reanimacao || []),
            riscosInfecciosos: {
                bolsaRota18h: Boolean(protRisc.bolsaRota18h),
                febreMaterna: Boolean(protRisc.febreMaterna),
                egbSemProfilaxia: Boolean(protRisc.egbSemProfilaxia),
                ituNaoTratada: Boolean(protRisc.ituNaoTratada)
            }
        },
        antibioticos: Array.isArray(src.antibioticos) ? src.antibioticos : (base.antibioticos || []),
        dispositivos: Array.isArray(src.dispositivos) ? src.dispositivos : (base.dispositivos || []),
        labs: sanitizeLabsList(src.labs !== undefined ? src.labs : base.labs)
    };
}

function getPendingScreenings(staticData = {}) {
    const pending = [];
    const checks = [
        ['coracaozinho', 'Coraçãozinho'],
        ['orelhinha', 'Orelhinha'],
        ['olhinho', 'Olhinho'],
        ['linguinha', 'Linguinha'],
        ['pezinho', 'Pezinho']
    ];
    for (const [key, label] of checks) {
        if (!staticData[key] || staticData[key] === 'Não Realizado') {
            pending.push(label);
        }
    }
    if (!staticData.vacinas || staticData.vacinas !== 'Realizados') {
        pending.push('Vacinas');
    }
    return pending;
}

router.get('/groups/:groupId/patients', requireAuth, async (req, res, next) => {
    try {
        const membership = await getActiveMembership(req.params.groupId, req.user.id);
        if (!membership) {
            return res.status(403).json({ error: 'Você não pertence a este grupo.' });
        }

        const statusFilter = String(req.query.status || 'internado');
        const params = [req.params.groupId];
        let statusSql = '';
        if (statusFilter !== 'all') {
            params.push(statusFilter);
            statusSql = `AND p.status = $2`;
        }

        const [patientsRes, latestEvoRes] = await Promise.all([
            query(
                `SELECT p.*
                 FROM patients p
                 WHERE p.group_id = $1 ${statusSql}
                 ORDER BY
                    CASE WHEN p.status = 'internado' THEN 0 ELSE 1 END,
                    p.leito ASC,
                    p.updated_at DESC`,
                params
            ),
            query(
                `SELECT DISTINCT ON (patient_id)
                    id, patient_id, author_id, author_name, author_role_type,
                    author_crm, author_crm_uf, author_rqe, author_matricula, author_coren, author_coren_uf,
                    shift_date, hv_label, peso_atual_g, peso_anterior_g, variacao_pn_pct, variacao_diaria_g,
                    clinical_data, review_status, created_at
                 FROM evolutions
                 WHERE group_id = $1
                 ORDER BY patient_id, created_at DESC`,
                [req.params.groupId]
            )
        ]);

        const latestMap = new Map();
        for (const e of latestEvoRes.rows) {
            latestMap.set(e.patient_id, e);
        }

        const todayShiftDate = getShiftDateInTimezone(new Date(), membership.timezone);

        const patients = patientsRes.rows.map((p) => {
            const staticData = parseJson(p.static_data, {});
            const latest = latestMap.get(p.id) || null;
            const latestClinical = latest ? parseJson(latest.clinical_data, {}) : {};
            const hvInfo = calculateHV(staticData.dataNasc, staticData.horaNasc, new Date(), membership.timezone);
            const weightMetrics = calculateWeightMetrics({
                pn: staticData.pn,
                pesoAnterior: latest ? latest.peso_anterior_g : null,
                pesoHoje: latest ? latest.peso_atual_g : null
            });
            const alerts = computeAlerts(staticData, latestClinical, weightMetrics, hvInfo);
            const syphilis = evaluateSyphilisMS(staticData, latestClinical);
            if (syphilis.active && syphilis.hd) alerts.push(syphilis.hd);

            return {
                id: p.id,
                groupId: p.group_id,
                leito: decryptText(p.leito),
                nome: decryptText(p.nome),
                status: p.status,
                staticData,
                hvInfo,
                alerts,
                pendingScreenings: getPendingScreenings(staticData),
                pendingExams: collectPendingWorkups(staticData, latestClinical),
                evolvedToday: Boolean(latest && latest.shift_date === todayShiftDate),
                createdAt: p.created_at,
                updatedAt: p.updated_at,
                dischargedAt: p.discharged_at,
                lastEvolution: latest ? {
                    id: latest.id,
                    authorName: decryptText(latest.author_name),
                    authorRoleType: latest.author_role_type,
                    authorCredentials: formatActorCredentials({
                        roleType: latest.author_role_type,
                        crm: decryptText(latest.author_crm),
                        crmUf: latest.author_crm_uf,
                        rqe: decryptText(latest.author_rqe),
                        matricula: decryptText(latest.author_matricula),
                        coren: decryptText(latest.author_coren),
                        corenUf: latest.author_coren_uf
                    }),
                    shiftDate: latest.shift_date,
                    hvLabel: decryptText(latest.hv_label),
                    pesoAtualG: latest.peso_atual_g,
                    pesoAnteriorG: latest.peso_anterior_g,
                    variacaoPnPct: latest.variacao_pn_pct !== null ? Number(latest.variacao_pn_pct) : null,
                    variacaoDiariaG: latest.variacao_diaria_g,
                    reviewStatus: latest.review_status,
                    createdAt: latest.created_at
                } : null
            };
        });

        patients.sort((a, b) => {
            const aActive = a.status === 'internado' ? 0 : 1;
            const bActive = b.status === 'internado' ? 0 : 1;
            if (aActive !== bActive) return aActive - bActive;
            const leitoCmp = String(a.leito || '').localeCompare(String(b.leito || ''), 'pt-BR', { numeric: true, sensitivity: 'base' });
            if (leitoCmp !== 0) return leitoCmp;
            return new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0);
        });

        res.json({ patients, todayShiftDate });
    } catch (err) {
        next(err);
    }
});

router.post('/groups/:groupId/patients', requireAuth, async (req, res, next) => {
    try {
        const membership = await getActiveMembership(req.params.groupId, req.user.id);
        if (!membership) {
            return res.status(403).json({ error: 'Você não pertence a este grupo.' });
        }

        const plan = getPlan(membership.plan_tier);
        const countRes = await query(
            "SELECT COUNT(*)::int AS total FROM patients WHERE group_id = $1 AND status = 'internado'",
            [req.params.groupId]
        );
        if (hasReachedLimit(countRes.rows[0]?.total || 0, plan.maxActivePatientsPerGroup)) {
            return res.status(402).json({
                error: `Limite de ${plan.maxActivePatientsPerGroup} pacientes ativos no plano ${plan.name}. Dê alta em pacientes antigos ou faça upgrade.`,
                code: 'PLAN_LIMIT_REACHED'
            });
        }

        const nome = String(req.body.nome || '').trim();
        const leito = String(req.body.leito || '').trim();
        if (!nome) {
            return res.status(400).json({ error: 'Informe o nome do paciente (ex.: RN de Maria).' });
        }

        const staticData = sanitizeStaticData(req.body.staticData || req.body);
        const initialEvolutionBody = req.body.initialEvolution && typeof req.body.initialEvolution === 'object'
            ? req.body.initialEvolution
            : null;
        const patientId = crypto.randomUUID();
        const actorSnapshot = buildActorSnapshot(req.user);

        const result = await withTransaction(async (tx) => {
            const { rows } = await tx.query(
                `INSERT INTO patients (id, group_id, leito, nome, status, static_data, created_by)
                 VALUES ($1, $2, $3, $4, 'internado', $5::jsonb, $6)
                 RETURNING *`,
                [patientId, req.params.groupId, encryptText(leito), encryptText(nome), encryptJson(staticData), req.user.id]
            );

            await tx.query(
                `INSERT INTO evolution_audit_logs (
                    id, entity_type, entity_id, patient_id, group_id, action, actor_id, actor_snapshot, changed_fields, client_ip
                 ) VALUES ($1, 'patient', $2, $2, $3, 'CREATE', $4, $5::jsonb, $6::jsonb, $7)`,
                [
                    crypto.randomUUID(),
                    patientId,
                    req.params.groupId,
                    req.user.id,
                    encryptJson(actorSnapshot),
                    encryptJson({
                        leito: { label: 'Leito', before: '(novo)', after: leito || '--' },
                        nome: { label: 'Nome do Paciente', before: '(novo)', after: nome },
                        pn: { label: 'Peso ao Nascer (g)', before: '(novo)', after: staticData.pn || '--' }
                    }),
                    req.ip || null
                ]
            );

            await recordBackupSnapshot(tx, {
                actor: req.user,
                eventCategory: 'patient',
                action: 'PATIENT_ADMIT',
                entityType: 'patient',
                entityId: patientId,
                groupId: req.params.groupId,
                groupName: membership.group_name,
                patientId,
                patientName: nome,
                leito,
                snapshotData: {
                    status: 'internado',
                    leito,
                    nome,
                    staticData
                },
                req
            });

            let createdEvolution = null;
            if (initialEvolutionBody) {
                createdEvolution = await createEvolutionInTx(tx, {
                    patient: rows[0],
                    staticData,
                    body: { leito, ...initialEvolutionBody },
                    user: req.user,
                    timezone: membership.timezone,
                    clientIp: req.ip,
                    groupName: membership.group_name,
                    req
                });
            }

            const refreshed = createdEvolution
                ? (await tx.query('SELECT * FROM patients WHERE id = $1 LIMIT 1', [patientId])).rows[0]
                : rows[0];

            return { patient: refreshed, evolution: createdEvolution };
        });

        res.status(201).json({
            patient: {
                id: result.patient.id,
                groupId: result.patient.group_id,
                leito: decryptText(result.patient.leito),
                nome: decryptText(result.patient.nome),
                status: result.patient.status,
                staticData: parseJson(result.patient.static_data, {})
            },
            evolution: result.evolution ? {
                id: result.evolution.id,
                generatedText: decryptText(result.evolution.generated_text),
                shiftDate: result.evolution.shift_date,
                hvLabel: decryptText(result.evolution.hv_label),
                pesoAtualG: result.evolution.peso_atual_g
            } : null
        });
    } catch (err) {
        next(err);
    }
});

router.post('/groups/:groupId/patients/import-legacy', requireAuth, async (req, res, next) => {
    try {
        const membership = await getActiveMembership(req.params.groupId, req.user.id);
        if (!membership) {
            return res.status(403).json({ error: 'Você não pertence a este grupo.' });
        }

        const items = Array.isArray(req.body.items) ? req.body.items : [];
        if (items.length === 0) {
            return res.status(400).json({ error: 'Nenhum paciente legado informado para importação.' });
        }

        const plan = getPlan(membership.plan_tier);
        const countRes = await query(
            "SELECT COUNT(*)::int AS total FROM patients WHERE group_id = $1 AND status = 'internado'",
            [req.params.groupId]
        );
        const currentActive = countRes.rows[0]?.total || 0;
        const availableSlots = plan.maxActivePatientsPerGroup === null
            ? items.length
            : (plan.maxActivePatientsPerGroup - currentActive);
        if (availableSlots <= 0) {
            return res.status(402).json({
                error: `Limite de ${plan.maxActivePatientsPerGroup} pacientes ativos atingido no plano ${plan.name}.`,
                code: 'PLAN_LIMIT_REACHED'
            });
        }

        const toImport = items.slice(0, availableSlots);
        const actorSnapshot = buildActorSnapshot(req.user);
        const shiftDate = getShiftDateInTimezone(new Date(), membership.timezone);
        let importedCount = 0;

        await withTransaction(async (tx) => {
            for (const raw of toImport) {
                const f = raw.formData || raw;
                const nome = String(raw.nome || f.nome || 'RN Importado').trim();
                const leito = String(raw.leito || f.leito || '').trim();
                const staticData = sanitizeStaticData({
                    tipoParto: f.tipoParto || 'PC',
                    motivoPC: f.motivoPC || '',
                    dataNasc: f.dataNasc || '',
                    horaNasc: f.horaNasc || '',
                    apgar: f.apgar || '',
                    capurro: f.capurro || '',
                    estatura: f.estatura || '',
                    pn: f.pn || '',
                    pc: f.pc || '',
                    pt: f.pt || '',
                    maeTS: f.maeTS || 'O+',
                    maeVDRL: f.maeVDRL || 'NR',
                    maeVDRLTitulacao: f.maeVDRLTitulacao || '',
                    maeVDRLData: f.maeVDRLData || '',
                    maeTR_status: f.maeTR_status || 'NR',
                    maeTR_hiv: Boolean(f.maeTR_hiv),
                    maeTR_hepb: Boolean(f.maeTR_hepb),
                    maeTR_sifilis: Boolean(f.maeTR_sifilis),
                    maeTR_hepc: Boolean(f.maeTR_hepc),
                    rnTS: f.rnTS || 'O+',
                    rnVDRL: f.rnVDRL || 'NR',
                    rnVDRLTitulacao: f.rnVDRLTitulacao || '',
                    rnVDRLData: f.rnVDRLData || '',
                    rnTR_status: f.rnTR_status || 'NR',
                    rnTR_hiv: Boolean(f.rnTR_hiv),
                    rnTR_sifilis: Boolean(f.rnTR_sifilis),
                    coracaozinho: f.coracaozinho || 'Não Realizado',
                    orelhinha: f.orelhinha || 'Não Realizado',
                    olhinho: f.olhinho || 'Não Realizado',
                    linguinha: f.linguinha || 'Não Realizado',
                    linguinhaProcedimento: f.linguinhaProcedimento || 'Frenotomia realizada',
                    linguinhaProcedimentoData: f.linguinhaProcedimentoData || '',
                    pezinho: f.pezinho || 'Não Realizado',
                    vacinas: f.vacinas || 'Não Realizados',
                    hdIdade: f.hdIdade || 'RNT',
                    hdPeso: f.hdPeso || 'AIG',
                    hdSexo: f.hdSexo || 'FEMININO',
                    sifilis: {
                        sifTratMae: f.sifTratMae || 'NA',
                        sifVdrlMaior: f.sifVdrlMaior || '',
                        sifExFisico: f.sifExFisico || '',
                        sifVdrlNR: f.sifVdrlNR || '',
                        sifTodosNormais: f.sifTodosNormais || 'AGUARDANDO',
                        sifLiquorNormal: f.sifLiquorNormal || 'AGUARDANDO'
                    }
                });

                const patientId = crypto.randomUUID();
                await tx.query(
                    `INSERT INTO patients (id, group_id, leito, nome, status, static_data, created_by)
                     VALUES ($1, $2, $3, $4, 'internado', $5::jsonb, $6)`,
                    [patientId, req.params.groupId, encryptText(leito), encryptText(nome), encryptJson(staticData), req.user.id]
                );

                const pesoHoje = f.pesoHoje ? Number(f.pesoHoje) : null;
                if (pesoHoje || f.evolucao || f.exameFisico || f.conduta) {
                    const evoId = crypto.randomUUID();
                    const hvInfo = calculateHV(staticData.dataNasc, staticData.horaNasc, new Date(), membership.timezone);
                    const weightMetrics = calculateWeightMetrics({ pn: staticData.pn, pesoHoje });
                    const clinicalData = {
                        leito,
                        evolucao: f.evolucao || '',
                        modeloExameFisico: f.modeloExameFisico || 'RNT',
                        exameFisico: f.exameFisico || '',
                        modeloConduta: f.modeloConduta || 'HABIL',
                        conduta: f.conduta || '',
                        triagens: {
                            coracaozinho: staticData.coracaozinho,
                            orelhinha: staticData.orelhinha,
                            olhinho: staticData.olhinho,
                            linguinha: staticData.linguinha,
                            linguinhaProcedimento: staticData.linguinhaProcedimento,
                            linguinhaProcedimentoData: staticData.linguinhaProcedimentoData,
                            pezinho: staticData.pezinho,
                            vacinas: staticData.vacinas
                        },
                        sifilis: staticData.sifilis
                    };
                    const alerts = computeAlerts(staticData, clinicalData, weightMetrics, hvInfo);
                    const syphilisResult = evaluateSyphilisMS(staticData, clinicalData);
                    const reviewStatus = req.user.roleType === 'student' ? 'pending_review' : 'published';
                    const generatedText = generateClinicalReportText({
                        patient: { leito, nome, static_data: staticData },
                        clinicalData,
                        weightMetrics,
                        hvInfo,
                        alerts,
                        syphilisResult,
                        authorSnapshot: actorSnapshot,
                        reviewStatus,
                        timestamp: new Date(),
                        timeZone: membership.timezone
                    });

                    await tx.query(
                        `INSERT INTO evolutions (
                            id, patient_id, group_id, author_id,
                            author_name, author_role_type, author_crm, author_crm_uf, author_rqe,
                            author_matricula, author_coren, author_coren_uf,
                            shift_date, hv_label, peso_atual_g, peso_nascer_g, variacao_pn_pct,
                            clinical_data, generated_text, review_status
                         ) VALUES (
                            $1, $2, $3, $4,
                            $5, $6, $7, $8, $9,
                            $10, $11, $12,
                            $13, $14, $15, $16, $17,
                            $18::jsonb, $19, $20
                         )`,
                        [
                            evoId, patientId, req.params.groupId, req.user.id,
                            encryptText(actorSnapshot.name), actorSnapshot.roleType, encryptText(actorSnapshot.crm), actorSnapshot.crmUf, encryptText(actorSnapshot.rqe),
                            encryptText(actorSnapshot.matricula), encryptText(actorSnapshot.coren), actorSnapshot.corenUf,
                            shiftDate, encryptText(hvInfo.label), pesoHoje, weightMetrics.pn, weightMetrics.variacaoPnPct,
                            encryptJson(clinicalData), encryptText(generatedText), reviewStatus
                        ]
                    );
                }

                await tx.query(
                    `INSERT INTO evolution_audit_logs (
                        id, entity_type, entity_id, patient_id, group_id, action, actor_id, actor_snapshot, changed_fields, client_ip
                     ) VALUES ($1, 'patient', $2, $2, $3, 'CREATE', $4, $5::jsonb, $6::jsonb, $7)`,
                    [
                        crypto.randomUUID(),
                        patientId,
                        req.params.groupId,
                        req.user.id,
                        encryptJson(actorSnapshot),
                        encryptJson({ origem: { label: 'Origem', before: 'LocalStorage legado', after: 'Importado para o grupo' } }),
                        req.ip || null
                    ]
                );

                await recordBackupSnapshot(tx, {
                    actor: req.user,
                    eventCategory: 'patient',
                    action: 'PATIENT_IMPORT',
                    entityType: 'patient',
                    entityId: patientId,
                    groupId: req.params.groupId,
                    groupName: membership.group_name,
                    patientId,
                    patientName: nome,
                    leito,
                    snapshotData: {
                        status: 'internado',
                        leito,
                        nome,
                        staticData,
                        pesoHoje
                    },
                    req
                });

                importedCount++;
            }
        });

        res.status(201).json({
            importedCount,
            skippedCount: items.length - importedCount
        });
    } catch (err) {
        next(err);
    }
});

router.get('/patients/:patientId', requireAuth, async (req, res, next) => {
    try {
        const patientRes = await query('SELECT * FROM patients WHERE id = $1 LIMIT 1', [req.params.patientId]);
        if (patientRes.rows.length === 0) {
            return res.status(404).json({ error: 'Paciente não encontrado.' });
        }

        const p = patientRes.rows[0];
        const membership = await getActiveMembership(p.group_id, req.user.id);
        if (!membership) {
            return res.status(403).json({ error: 'Você não tem permissão para acessar este paciente.' });
        }

        const staticData = parseJson(p.static_data, {});
        const todayShiftDate = getShiftDateInTimezone(new Date(), membership.timezone);

        const [evolutionsRes, auditRes] = await Promise.all([
            query(
                `SELECT * FROM evolutions
                 WHERE patient_id = $1
                 ORDER BY created_at DESC`,
                [p.id]
            ),
            query(
                `SELECT * FROM evolution_audit_logs
                 WHERE patient_id = $1
                 ORDER BY occurred_at DESC`,
                [p.id]
            )
        ]);

        const groupPlan = getPlan(membership.plan_tier);
        const userPlan = getPlan(req.user.planTier);
        const effectiveLimits = getEffectiveMemberClinicalLimits(req.user, membership);
        const editCountByEvoId = new Map();
        for (const a of auditRes.rows) {
            if (a.entity_type === 'evolution' && a.action === 'UPDATE' && a.entity_id) {
                editCountByEvoId.set(a.entity_id, (editCountByEvoId.get(a.entity_id) || 0) + 1);
            }
        }

        const evolutions = evolutionsRes.rows.map((e) => {
            const clinicalData = parseJson(e.clinical_data, {});
            const reviewerSnapshot = parseJson(e.reviewed_by_snapshot, null);
            const authorSnapshot = {
                id: e.author_id,
                name: decryptText(e.author_name),
                roleType: e.author_role_type,
                crm: decryptText(e.author_crm),
                crmUf: e.author_crm_uf,
                rqe: decryptText(e.author_rqe),
                matricula: decryptText(e.author_matricula),
                coren: decryptText(e.author_coren),
                corenUf: e.author_coren_uf
            };
            const isAuthor = e.author_id === req.user.id;
            const isSameDay = e.shift_date === todayShiftDate;
            const editCount = editCountByEvoId.get(e.id) || 0;
            const editLimitReached = hasReachedLimit(editCount, effectiveLimits.maxEditsPerEvolution);
            return {
                id: e.id,
                patientId: e.patient_id,
                groupId: e.group_id,
                authorId: e.author_id,
                authorName: authorSnapshot.name,
                authorRoleType: e.author_role_type,
                authorCredentials: formatActorCredentials(authorSnapshot),
                authorSnapshot,
                shiftDate: e.shift_date,
                hvLabel: decryptText(e.hv_label),
                pesoAtualG: e.peso_atual_g,
                pesoAnteriorG: e.peso_anterior_g,
                pesoAnteriorAt: e.peso_anterior_at,
                pesoNascerG: e.peso_nascer_g,
                variacaoPnPct: e.variacao_pn_pct !== null ? Number(e.variacao_pn_pct) : null,
                variacaoDiariaG: e.variacao_diaria_g,
                variacaoDiariaPct: e.variacao_diaria_pct !== null ? Number(e.variacao_diaria_pct) : null,
                clinicalData,
                generatedText: decryptText(e.generated_text),
                reviewStatus: e.review_status,
                reviewedBy: e.reviewed_by,
                reviewerCredentials: reviewerSnapshot ? formatActorCredentials(reviewerSnapshot) : null,
                reviewerSnapshot,
                reviewedAt: e.reviewed_at,
                createdAt: e.created_at,
                updatedAt: e.updated_at,
                editCount,
                maxEditsPerEvolution: effectiveLimits.maxEditsPerEvolution,
                canEditToday: isAuthor && isSameDay && !editLimitReached,
                editBlockedReason: !isAuthor
                    ? 'Somente quem registrou esta evolução pode editá-la.'
                    : !isSameDay
                        ? 'Edição bloqueada: só é permitida no mesmo dia do registro.'
                        : editLimitReached
                            ? `Limite de ${effectiveLimits.maxEditsPerEvolution} edições nesta evolução atingido (${userPlan.name}).`
                            : null,
                canCoSign: req.user.roleType === 'doctor' && e.review_status === 'pending_review'
            };
        });

        const latestEvo = evolutions[0] || null;
        const latestWeightedEvo = evolutions.find((e) => e.pesoAtualG !== null && e.pesoAtualG !== undefined) || null;
        const hvInfo = calculateHV(staticData.dataNasc, staticData.horaNasc, new Date(), membership.timezone);
        const latestClinical = latestEvo ? latestEvo.clinicalData : {};
        const weightMetrics = calculateWeightMetrics({
            pn: staticData.pn,
            pesoAnterior: latestWeightedEvo ? latestWeightedEvo.pesoAnteriorG : null,
            pesoHoje: latestWeightedEvo ? latestWeightedEvo.pesoAtualG : null
        });
        const alerts = computeAlerts(staticData, latestClinical, weightMetrics, hvInfo);

        const weightHistory = evolutions
            .filter((e) => e.pesoAtualG !== null && e.pesoAtualG !== undefined)
            .slice()
            .reverse()
            .map((e) => ({
                evolutionId: e.id,
                shiftDate: e.shiftDate,
                createdAt: e.createdAt,
                hvLabel: e.hvLabel,
                pesoG: e.pesoAtualG,
                variacaoPnPct: e.variacaoPnPct,
                variacaoDiariaG: e.variacaoDiariaG
            }));

        const auditLogs = auditRes.rows.map((a) => {
            const actorSnapshot = parseJson(a.actor_snapshot, {});
            return {
                id: a.id,
                entityType: a.entity_type,
                entityId: a.entity_id,
                action: a.action,
                actorName: actorSnapshot.name || '--',
                actorRoleType: actorSnapshot.roleType || '',
                actorCredentials: formatActorCredentials(actorSnapshot),
                actorSnapshot,
                changedFields: parseJson(a.changed_fields, {}),
                occurredAt: a.occurred_at
            };
        });

        res.json({
            patient: {
                id: p.id,
                groupId: p.group_id,
                leito: decryptText(p.leito),
                nome: decryptText(p.nome),
                status: p.status,
                staticData,
                hvInfo,
                alerts,
                pendingScreenings: getPendingScreenings(staticData),
                pendingExams: collectPendingWorkups(staticData, latestClinical),
                createdAt: p.created_at,
                updatedAt: p.updated_at,
                dischargedAt: p.discharged_at
            },
            prefillForNewEvolution: {
                todayShiftDate,
                timezone: membership.timezone,
                pn: staticData.pn ? Number(staticData.pn) : null,
                pesoAnteriorG: latestWeightedEvo ? latestWeightedEvo.pesoAtualG : null,
                pesoAnteriorAt: latestWeightedEvo ? latestWeightedEvo.createdAt : null,
                pesoAnteriorAuthor: latestWeightedEvo ? latestWeightedEvo.authorName : null,
                triagens: {
                    coracaozinho: staticData.coracaozinho || 'Não Realizado',
                    orelhinha: staticData.orelhinha || 'Não Realizado',
                    olhinho: staticData.olhinho || 'Não Realizado',
                    linguinha: staticData.linguinha || 'Não Realizado',
                    linguinhaProcedimento: staticData.linguinhaProcedimento || 'Frenotomia realizada',
                    linguinhaProcedimentoData: staticData.linguinhaProcedimentoData || '',
                    pezinho: staticData.pezinho || 'Não Realizado',
                    vacinas: staticData.vacinas || 'Não Realizados'
                },
                antibioticos: staticData.antibioticos || [],
                dispositivos: staticData.dispositivos || [],
                labs: sanitizeLabsList(staticData.labs),
                sifilis: staticData.sifilis || DEFAULT_STATIC_DATA.sifilis,
                protocolos: staticData.protocolos || DEFAULT_STATIC_DATA.protocolos,
                lastClinicalData: latestClinical
            },
            planLimits: {
                planTier: userPlan.id,
                planName: userPlan.name,
                groupPlanTier: groupPlan.id,
                groupPlanName: groupPlan.name,
                maxEvolutionsPerPatient: effectiveLimits.maxEvolutionsPerPatient,
                maxEditsPerEvolution: effectiveLimits.maxEditsPerEvolution,
                hasUnlimitedClinical: effectiveLimits.hasUnlimitedClinical,
                evolutionsCount: evolutions.length
            },
            evolutions,
            weightHistory,
            auditLogs
        });
    } catch (err) {
        next(err);
    }
});

router.patch('/patients/:patientId', requireAuth, async (req, res, next) => {
    try {
        const patientRes = await query('SELECT * FROM patients WHERE id = $1 LIMIT 1', [req.params.patientId]);
        if (patientRes.rows.length === 0) {
            return res.status(404).json({ error: 'Paciente não encontrado.' });
        }

        const existing = patientRes.rows[0];
        const membership = await getActiveMembership(existing.group_id, req.user.id);
        if (!membership) {
            return res.status(403).json({ error: 'Sem acesso a este paciente.' });
        }

        const oldStatic = parseJson(existing.static_data, {});
        const existingLeito = decryptText(existing.leito);
        const existingNome = decryptText(existing.nome);
        const nextLeito = req.body.leito !== undefined ? String(req.body.leito).trim() : existingLeito;
        const nextNome = req.body.nome !== undefined ? String(req.body.nome).trim() : existingNome;
        const nextStatus = req.body.status !== undefined ? String(req.body.status).trim() : existing.status;

        if (!nextNome) {
            return res.status(400).json({ error: 'Nome do paciente não pode ficar vazio.' });
        }
        if (!['internado', 'alta', 'transferido', 'obito'].includes(nextStatus)) {
            return res.status(400).json({ error: 'Status inválido.' });
        }

        const nextStatic = req.body.staticData
            ? sanitizeStaticData(req.body.staticData, oldStatic)
            : oldStatic;

        const diff = computeObjectDiff(
            { leito: existingLeito, nome: existingNome, status: existing.status, ...oldStatic },
            { leito: nextLeito, nome: nextNome, status: nextStatus, ...nextStatic }
        );

        let action = 'UPDATE';
        if (existing.status === 'internado' && nextStatus !== 'internado') action = 'DISCHARGE';
        if (existing.status !== 'internado' && nextStatus === 'internado') {
            action = 'REOPEN';
            const plan = getPlan(membership.plan_tier);
            const activeCountRes = await query(
                "SELECT COUNT(*)::int AS total FROM patients WHERE group_id = $1 AND status = 'internado'",
                [existing.group_id]
            );
            if (hasReachedLimit(activeCountRes.rows[0]?.total || 0, plan.maxActivePatientsPerGroup)) {
                return res.status(402).json({
                    error: `Limite de ${plan.maxActivePatientsPerGroup} pacientes ativos no plano ${plan.name}. Dê alta em pacientes antigos ou faça upgrade.`,
                    code: 'PLAN_LIMIT_REACHED'
                });
            }
        }

        const dischargedAt = nextStatus === 'internado'
            ? null
            : (existing.discharged_at || new Date().toISOString());

        const actorSnapshot = buildActorSnapshot(req.user);

        await withTransaction(async (tx) => {
            await tx.query(
                `UPDATE patients
                 SET leito = $1, nome = $2, status = $3, static_data = $4::jsonb,
                     discharged_at = $5, updated_at = NOW()
                 WHERE id = $6`,
                [encryptText(nextLeito), encryptText(nextNome), nextStatus, encryptJson(nextStatic), dischargedAt, existing.id]
            );

            if (Object.keys(diff).length > 0) {
                await tx.query(
                    `INSERT INTO evolution_audit_logs (
                        id, entity_type, entity_id, patient_id, group_id, action, actor_id, actor_snapshot, changed_fields, client_ip
                     ) VALUES ($1, 'patient', $2, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)`,
                    [
                        crypto.randomUUID(),
                        existing.id,
                        existing.group_id,
                        action,
                        req.user.id,
                        encryptJson(actorSnapshot),
                        encryptJson(diff),
                        req.ip || null
                    ]
                );
            }

            await recordBackupSnapshot(tx, {
                actor: req.user,
                eventCategory: 'patient',
                action: `PATIENT_${action}`,
                entityType: 'patient',
                entityId: existing.id,
                groupId: existing.group_id,
                groupName: membership.group_name,
                patientId: existing.id,
                patientName: nextNome,
                leito: nextLeito || '',
                snapshotData: {
                    before: {
                        leito: existingLeito,
                        nome: existingNome,
                        status: existing.status,
                        staticData: oldStatic
                    },
                    after: {
                        leito: nextLeito,
                        nome: nextNome,
                        status: nextStatus,
                        staticData: nextStatic
                    },
                    changedFields: diff
                },
                req
            });
        });

        res.json({ ok: true, changedFields: diff });
    } catch (err) {
        next(err);
    }
});

module.exports = {
    router,
    DEFAULT_STATIC_DATA,
    sanitizeStaticData
};
