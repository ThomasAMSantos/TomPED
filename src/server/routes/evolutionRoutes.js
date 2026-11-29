const crypto = require('crypto');
const express = require('express');
const { query, withTransaction, parseJson } = require('../db');
const { requireAuth, buildActorSnapshot } = require('../auth');
const { getPlan, hasReachedLimit, getEffectiveMemberClinicalLimits } = require('../plans');
const { getActiveMembership } = require('./groupRoutes');
const {
    calculateHV,
    calculateWeightMetrics,
    classifyBirthIgWeight,
    calculateDiuresisRate,
    computeAlerts,
    evaluateSyphilisMS,
    evaluateJaundiceBhutani,
    calculateHydrationTIG,
    calculateEnteralNutrition,
    calculateSilvermanScore,
    calculateNeonatalDrugDose,
    NEONATAL_DRUGS,
    generateClinicalReportText,
    getShiftDateInTimezone,
    sanitizeSerologyAndTyping
} = require('../clinical');
const { computeObjectDiff } = require('../diff');
const { encryptText, decryptText, encryptJson } = require('../cryptoStore');
const {
    buildClinicalPayload,
    mergePatientStaticProgress,
    createEvolutionInTx
} = require('../evolutionService');
const { recordBackupSnapshot } = require('../backupService');

const router = express.Router();

router.post('/patients/:patientId/evolutions', requireAuth, async (req, res, next) => {
    try {
        const patientRes = await query('SELECT * FROM patients WHERE id = $1 LIMIT 1', [req.params.patientId]);
        if (patientRes.rows.length === 0) {
            return res.status(404).json({ error: 'Paciente não encontrado.' });
        }
        const patient = patientRes.rows[0];
        const membership = await getActiveMembership(patient.group_id, req.user.id);
        if (!membership) {
            return res.status(403).json({ error: 'Você não tem acesso a este grupo.' });
        }

        const staticData = parseJson(patient.static_data, {});
        const plan = getPlan(membership.plan_tier);
        const effectiveLimits = getEffectiveMemberClinicalLimits(membership);
        const created = await withTransaction(async (tx) => {
            if (effectiveLimits.maxEvolutionsPerPatient !== null) {
                const countRes = effectiveLimits.evolutionScope === 'author'
                    ? await tx.query(
                        'SELECT COUNT(*)::int AS total FROM evolutions WHERE patient_id = $1 AND author_id = $2',
                        [patient.id, req.user.id]
                    )
                    : await tx.query(
                        'SELECT COUNT(*)::int AS total FROM evolutions WHERE patient_id = $1',
                        [patient.id]
                    );
                if (hasReachedLimit(countRes.rows[0]?.total || 0, effectiveLimits.maxEvolutionsPerPatient)) {
                    const upgradeHint = membership.plan_tier === 'pro'
                        ? 'Solicite ao criador do grupo liberá-lo como um dos 2 acessos ilimitados do plano Pro ou faça upgrade para Centro de Neonatologia.'
                        : 'Faça upgrade para o plano Pro ou Centro de Neonatologia para evoluções ilimitadas.';
                    const err = new Error(
                        `Limite de ${effectiveLimits.maxEvolutionsPerPatient} evoluções por paciente atingido no plano ${plan.name}. ${upgradeHint}`
                    );
                    err.statusCode = 402;
                    err.code = 'PLAN_LIMIT_REACHED';
                    throw err;
                }
            }
            return createEvolutionInTx(tx, {
                patient,
                staticData,
                body: req.body,
                user: req.user,
                timezone: membership.timezone,
                clientIp: req.ip,
                groupName: membership.group_name,
                req
            });
        });

        res.status(201).json({
            evolution: {
                id: created.id,
                generatedText: created.generated_text,
                shiftDate: created.shift_date,
                hvLabel: created.hv_label,
                pesoAtualG: created.peso_atual_g,
                pesoAnteriorG: created.peso_anterior_g,
                variacaoPnPct: created.variacao_pn_pct !== null ? Number(created.variacao_pn_pct) : null,
                variacaoDiariaG: created.variacao_diaria_g
            }
        });
    } catch (err) {
        next(err);
    }
});

router.patch('/evolutions/:evolutionId', requireAuth, async (req, res, next) => {
    try {
        const evoRes = await query('SELECT * FROM evolutions WHERE id = $1 LIMIT 1', [req.params.evolutionId]);
        if (evoRes.rows.length === 0) {
            return res.status(404).json({ error: 'Evolução não encontrada.' });
        }
        const existing = evoRes.rows[0];
        const membership = await getActiveMembership(existing.group_id, req.user.id);
        if (!membership) {
            return res.status(403).json({ error: 'Sem acesso a este grupo.' });
        }

        if (existing.author_id !== req.user.id) {
            return res.status(403).json({ error: 'Somente o usuário que registrou esta evolução pode editá-la.' });
        }

        const todayShiftDate = getShiftDateInTimezone(new Date(), membership.timezone);
        if (existing.shift_date !== todayShiftDate) {
            return res.status(403).json({
                error: 'Edição permitida apenas no mesmo dia em que a evolução foi criada. Registre uma nova evolução para alterações posteriores.'
            });
        }

        const patientRes = await query('SELECT * FROM patients WHERE id = $1 LIMIT 1', [existing.patient_id]);
        const patient = patientRes.rows[0];
        const patientLeito = decryptText(patient.leito);
        const patientNome = decryptText(patient.nome);
        const oldStatic = parseJson(patient.static_data, {});
        const oldClinical = parseJson(existing.clinical_data, {});
        const nextClinical = buildClinicalPayload(req.body, oldStatic);
        if (!nextClinical.leito) nextClinical.leito = patientLeito;

        const nextPesoHoje = req.body.pesoHoje !== undefined && req.body.pesoHoje !== '' && req.body.pesoHoje !== null
            ? Math.round(Number(req.body.pesoHoje))
            : null;
        if (nextPesoHoje !== null && (!Number.isFinite(nextPesoHoje) || nextPesoHoje <= 0 || nextPesoHoje > 20000)) {
            return res.status(400).json({ error: 'Peso de hoje inválido (em gramas).' });
        }

        const nextStaticSerology = sanitizeSerologyAndTyping(req.body.staticUpdates || {}, oldStatic);
        const oldStaticSerology = {};
        for (const k of Object.keys(nextStaticSerology)) {
            oldStaticSerology[k] = oldStatic[k];
        }
        const serologyDiff = computeObjectDiff(oldStaticSerology, nextStaticSerology);

        const diff = computeObjectDiff(
            { peso_atual_g: existing.peso_atual_g, ...oldClinical },
            { peso_atual_g: nextPesoHoje, ...nextClinical }
        );

        if (Object.keys(diff).length === 0 && Object.keys(serologyDiff).length === 0) {
            return res.json({
                ok: true,
                unchanged: true,
                evolution: { id: existing.id, generatedText: decryptText(existing.generated_text) }
            });
        }

        const plan = getPlan(membership.plan_tier);
        const effectiveLimits = getEffectiveMemberClinicalLimits(membership);
        const now = new Date();
        const actorSnapshot = buildActorSnapshot(req.user);
        const updatedStatic = mergePatientStaticProgress(oldStatic, nextClinical, req.body.staticUpdates);
        const nextLeito = nextClinical.leito || patientLeito;

        const hvInfo = calculateHV(updatedStatic.dataNasc, updatedStatic.horaNasc, existing.created_at, membership.timezone);
        const weightMetrics = calculateWeightMetrics({
            pn: updatedStatic.pn,
            pesoAnterior: existing.peso_anterior_g,
            pesoAnteriorAt: existing.peso_anterior_at,
            pesoHoje: nextPesoHoje,
            referenceDate: existing.created_at
        });
        const alerts = computeAlerts(updatedStatic, nextClinical, weightMetrics, hvInfo);
        const syphilisResult = evaluateSyphilisMS(updatedStatic, nextClinical);
        const existingReviewer = parseJson(existing.reviewed_by_snapshot, null);
        const originalAuthor = {
            id: existing.author_id,
            name: decryptText(existing.author_name),
            roleType: existing.author_role_type,
            crm: decryptText(existing.author_crm),
            crmUf: existing.author_crm_uf,
            rqe: decryptText(existing.author_rqe),
            matricula: decryptText(existing.author_matricula),
            coren: decryptText(existing.author_coren),
            corenUf: existing.author_coren_uf
        };

        const generatedText = generateClinicalReportText({
            patient: { ...patient, nome: patientNome, leito: nextLeito, static_data: updatedStatic },
            clinicalData: nextClinical,
            weightMetrics,
            hvInfo,
            alerts,
            syphilisResult,
            authorSnapshot: originalAuthor,
            reviewerSnapshot: existingReviewer,
            reviewStatus: existing.review_status,
            timestamp: existing.created_at,
            timeZone: membership.timezone
        });

        await withTransaction(async (tx) => {
            if (effectiveLimits.maxEditsPerEvolution !== null) {
                const editsRes = await tx.query(
                    `SELECT COUNT(*)::int AS total
                     FROM evolution_audit_logs
                     WHERE entity_type = 'evolution' AND entity_id = $1 AND action = 'UPDATE'`,
                    [existing.id]
                );
                if (hasReachedLimit(editsRes.rows[0]?.total || 0, effectiveLimits.maxEditsPerEvolution)) {
                    const upgradeHint = membership.plan_tier === 'pro'
                        ? 'Solicite ao criador do grupo liberá-lo como um dos 2 acessos ilimitados do plano Pro ou faça upgrade para Centro de Neonatologia.'
                        : 'Faça upgrade para o plano Pro ou Centro de Neonatologia para edições ilimitadas.';
                    const err = new Error(
                        `Limite de ${effectiveLimits.maxEditsPerEvolution} edições nesta evolução atingido no plano ${plan.name}. ${upgradeHint}`
                    );
                    err.statusCode = 402;
                    err.code = 'PLAN_LIMIT_REACHED';
                    throw err;
                }
            }

            await tx.query(
                `UPDATE evolutions
                 SET hv_label = $1, peso_atual_g = $2, variacao_pn_pct = $3,
                     variacao_diaria_g = $4, variacao_diaria_pct = $5,
                     clinical_data = $6::jsonb, generated_text = $7, updated_at = $8
                 WHERE id = $9`,
                [
                    encryptText(hvInfo.label), nextPesoHoje, weightMetrics.variacaoPnPct,
                    weightMetrics.variacaoDiariaG, weightMetrics.variacaoDiariaPct,
                    encryptJson(nextClinical), encryptText(generatedText), now.toISOString(), existing.id
                ]
            );

            await tx.query(
                `UPDATE patients SET leito = $1, static_data = $2::jsonb, updated_at = NOW() WHERE id = $3`,
                [encryptText(nextLeito), encryptJson(updatedStatic), patient.id]
            );

            await tx.query(
                `INSERT INTO evolution_audit_logs (
                    id, entity_type, entity_id, patient_id, group_id, action, actor_id, actor_snapshot, changed_fields, occurred_at, client_ip
                 ) VALUES ($1, 'evolution', $2, $3, $4, 'UPDATE', $5, $6::jsonb, $7::jsonb, $8, $9)`,
                [
                    crypto.randomUUID(),
                    existing.id,
                    patient.id,
                    existing.group_id,
                    req.user.id,
                    encryptJson(actorSnapshot),
                    encryptJson({ ...diff, ...serologyDiff }),
                    now.toISOString(),
                    req.ip || null
                ]
            );

            await recordBackupSnapshot(tx, {
                actor: req.user,
                eventCategory: 'evolution',
                action: 'EVOLUTION_UPDATE',
                entityType: 'evolution',
                entityId: existing.id,
                groupId: existing.group_id,
                groupName: membership.group_name,
                patientId: patient.id,
                patientName: patientNome,
                leito: nextLeito || '',
                snapshotData: {
                    evolutionId: existing.id,
                    before: {
                        leito: patientLeito,
                        pesoAtualG: existing.peso_atual_g,
                        clinicalData: oldClinical,
                        generatedText: decryptText(existing.generated_text)
                    },
                    after: {
                        leito: nextLeito,
                        pesoAtualG: nextPesoHoje,
                        clinicalData: nextClinical,
                        generatedText
                    },
                    changedFields: { ...diff, ...serologyDiff }
                },
                req,
                occurredAt: now
            });
        });

        res.json({
            ok: true,
            changedFields: diff,
            evolution: {
                id: existing.id,
                generatedText,
                pesoAtualG: nextPesoHoje,
                variacaoPnPct: weightMetrics.variacaoPnPct,
                variacaoDiariaG: weightMetrics.variacaoDiariaG
            }
        });
    } catch (err) {
        next(err);
    }
});

router.post('/evolutions/:evolutionId/co-sign', requireAuth, async (req, res, next) => {
    try {
        if (req.user.roleType !== 'doctor') {
            return res.status(403).json({ error: 'Apenas médicos com CRM podem validar/coassinar evoluções de acadêmicos.' });
        }

        const evoRes = await query('SELECT * FROM evolutions WHERE id = $1 LIMIT 1', [req.params.evolutionId]);
        if (evoRes.rows.length === 0) {
            return res.status(404).json({ error: 'Evolução não encontrada.' });
        }
        const existing = evoRes.rows[0];
        const membership = await getActiveMembership(existing.group_id, req.user.id);
        if (!membership) {
            return res.status(403).json({ error: 'Sem acesso a este grupo.' });
        }

        const patientRes = await query('SELECT * FROM patients WHERE id = $1 LIMIT 1', [existing.patient_id]);
        const patient = patientRes.rows[0];
        const patientLeito = decryptText(patient.leito);
        const patientNome = decryptText(patient.nome);
        const staticData = parseJson(patient.static_data, {});
        const clinicalData = parseJson(existing.clinical_data, {});
        const reviewerSnapshot = buildActorSnapshot(req.user);
        const now = new Date();

        const hvInfo = calculateHV(staticData.dataNasc, staticData.horaNasc, existing.created_at, membership.timezone);
        const weightMetrics = calculateWeightMetrics({
            pn: staticData.pn,
            pesoAnterior: existing.peso_anterior_g,
            pesoAnteriorAt: existing.peso_anterior_at,
            pesoHoje: existing.peso_atual_g,
            referenceDate: existing.created_at
        });
        const alerts = computeAlerts(staticData, clinicalData, weightMetrics, hvInfo);
        const syphilisResult = evaluateSyphilisMS(staticData, clinicalData);
        const authorSnapshot = {
            id: existing.author_id,
            name: decryptText(existing.author_name),
            roleType: existing.author_role_type,
            crm: decryptText(existing.author_crm),
            crmUf: existing.author_crm_uf,
            rqe: decryptText(existing.author_rqe),
            matricula: decryptText(existing.author_matricula),
            coren: decryptText(existing.author_coren),
            corenUf: existing.author_coren_uf
        };

        const generatedText = generateClinicalReportText({
            patient: { ...patient, nome: patientNome, leito: patientLeito, static_data: staticData },
            clinicalData,
            weightMetrics,
            hvInfo,
            alerts,
            syphilisResult,
            authorSnapshot,
            reviewerSnapshot,
            reviewStatus: 'reviewed',
            timestamp: existing.created_at,
            timeZone: membership.timezone
        });

        await withTransaction(async (tx) => {
            await tx.query(
                `UPDATE evolutions
                 SET review_status = 'reviewed', reviewed_by = $1, reviewed_by_snapshot = $2::jsonb,
                     reviewed_at = $3, generated_text = $4, updated_at = $3
                 WHERE id = $5`,
                [req.user.id, encryptJson(reviewerSnapshot), now.toISOString(), encryptText(generatedText), existing.id]
            );

            await tx.query(
                `INSERT INTO evolution_audit_logs (
                    id, entity_type, entity_id, patient_id, group_id, action, actor_id, actor_snapshot, changed_fields, occurred_at, client_ip
                 ) VALUES ($1, 'evolution', $2, $3, $4, 'CO_SIGN', $5, $6::jsonb, $7::jsonb, $8, $9)`,
                [
                    crypto.randomUUID(),
                    existing.id,
                    patient.id,
                    existing.group_id,
                    req.user.id,
                    encryptJson(reviewerSnapshot),
                    encryptJson({
                        review_status: {
                            label: 'Validação Médica (Preceptoria)',
                            before: existing.review_status,
                            after: 'reviewed'
                        }
                    }),
                    now.toISOString(),
                    req.ip || null
                ]
            );

            await recordBackupSnapshot(tx, {
                actor: req.user,
                eventCategory: 'evolution',
                action: 'EVOLUTION_COSIGN',
                entityType: 'evolution',
                entityId: existing.id,
                groupId: existing.group_id,
                groupName: membership.group_name,
                patientId: patient.id,
                patientName: patientNome,
                leito: patientLeito || '',
                snapshotData: {
                    evolutionId: existing.id,
                    authorName: authorSnapshot.name,
                    previousStatus: existing.review_status,
                    newStatus: 'reviewed',
                    generatedText
                },
                req,
                occurredAt: now
            });
        });

        res.json({ ok: true, generatedText });
    } catch (err) {
        next(err);
    }
});

router.post('/clinical/bhutani', requireAuth, (req, res) => {
    const result = evaluateJaundiceBhutani(req.body || {});
    if (!result) {
        return res.status(400).json({ error: 'Informe Horas de Vida e Bilirrubina Total válidos.' });
    }
    res.json({ result });
});

router.post('/clinical/tig', requireAuth, (req, res) => {
    const result = calculateHydrationTIG(req.body || {});
    if (!result) {
        return res.status(400).json({ error: 'Informe peso (g) e oferta hídrica (mL/kg/dia) válidos.' });
    }
    res.json({ result });
});

router.post('/clinical/percentile', requireAuth, (req, res) => {
    const result = classifyBirthIgWeight(req.body || {});
    if (!result) {
        return res.status(400).json({ error: 'Informe idade gestacional válida (22 a 44 semanas).' });
    }
    res.json({ result });
});

router.post('/clinical/silverman', requireAuth, (req, res) => {
    const result = calculateSilvermanScore(req.body || {});
    res.json({ result });
});

router.post('/clinical/enteral', requireAuth, (req, res) => {
    const result = calculateEnteralNutrition(req.body || {});
    if (!result) {
        return res.status(400).json({ error: 'Informe peso (g) e volume por mamada (mL) válidos.' });
    }
    res.json({ result });
});

router.get('/clinical/drugs', requireAuth, (req, res) => {
    const list = Object.entries(NEONATAL_DRUGS).map(([id, d]) => ({
        id,
        name: d.name,
        doseMgKg: d.doseMgKg
    }));
    res.json({ drugs: list });
});

router.post('/clinical/drug-dose', requireAuth, (req, res) => {
    const result = calculateNeonatalDrugDose(req.body || {});
    if (!result) {
        return res.status(400).json({ error: 'Informe peso (g) e medicamento válidos.' });
    }
    res.json({ result });
});

router.post('/clinical/diuresis', requireAuth, (req, res) => {
    const result = calculateDiuresisRate(req.body || {});
    if (!result) {
        return res.status(400).json({ error: 'Informe volume urinário (mL), horas e peso (g) válidos.' });
    }
    res.json({ result });
});

module.exports = router;
