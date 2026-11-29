const crypto = require('crypto');
const { buildActorSnapshot } = require('./auth');
const {
    calculateHV,
    calculateWeightMetrics,
    computeAlerts,
    evaluateSyphilisMS,
    generateClinicalReportText,
    getShiftDateInTimezone,
    sanitizeLabsList,
    sanitizeSerologyAndTyping
} = require('./clinical');
const { computeObjectDiff } = require('./diff');
const { encryptText, decryptText, encryptJson } = require('./cryptoStore');
const { recordBackupSnapshot } = require('./backupService');

function buildClinicalPayload(body = {}, fallbackStatic = {}) {
    const tri = body.triagens || {};
    const prot = body.protocolos || {};
    const prevProt = fallbackStatic.protocolos || {};
    const prevRiscInf = prevProt.riscosInfecciosos || fallbackStatic.riscosInfecciosos || {};
    const reqRiscInf = prot.riscosInfecciosos || {};

    return {
        leito: body.leito !== undefined ? String(body.leito).trim() : '',
        sinaisVitais: {
            fc: body.sinaisVitais?.fc ? String(body.sinaisVitais.fc).trim() : '',
            fr: body.sinaisVitais?.fr ? String(body.sinaisVitais.fr).trim() : '',
            tax: body.sinaisVitais?.tax ? String(body.sinaisVitais.tax).trim() : '',
            sat: body.sinaisVitais?.sat ? String(body.sinaisVitais.sat).trim() : ''
        },
        dieta: String(body.dieta || '').trim(),
        diurese: String(body.diurese || '').trim(),
        diureseMl: body.diureseMl !== undefined && body.diureseMl !== '' ? String(body.diureseMl).trim() : '',
        diureseHoras: body.diureseHoras !== undefined && body.diureseHoras !== '' ? String(body.diureseHoras).trim() : '24',
        evacuacoes: String(body.evacuacoes || '').trim(),
        bilirrubinaTotal: body.bilirrubinaTotal !== undefined && body.bilirrubinaTotal !== ''
            ? String(body.bilirrubinaTotal).trim()
            : '',
        fatorNeurotoxicidade: Boolean(body.fatorNeurotoxicidade),
        fototerapia: String(body.fototerapia || '').trim(),
        igSemanas: body.igSemanas !== undefined && body.igSemanas !== ''
            ? String(body.igSemanas).trim()
            : (fallbackStatic.igSemanas || ''),
        tigResumo: String(body.tigResumo || '').trim(),
        silvermanResumo: String(body.silvermanResumo || '').trim(),
        triagens: {
            coracaozinho: tri.coracaozinho || fallbackStatic.coracaozinho || 'Não Realizado',
            orelhinha: tri.orelhinha || fallbackStatic.orelhinha || 'Não Realizado',
            olhinho: tri.olhinho || fallbackStatic.olhinho || 'Não Realizado',
            linguinha: tri.linguinha || fallbackStatic.linguinha || 'Não Realizado',
            linguinhaProcedimento: tri.linguinhaProcedimento || fallbackStatic.linguinhaProcedimento || 'Frenotomia realizada',
            linguinhaProcedimentoData: tri.linguinhaProcedimentoData || fallbackStatic.linguinhaProcedimentoData || '',
            pezinho: tri.pezinho || fallbackStatic.pezinho || 'Não Realizado',
            vacinas: tri.vacinas || fallbackStatic.vacinas || 'Não Realizados'
        },
        sifilis: {
            ...(fallbackStatic.sifilis || {}),
            ...(body.sifilis || {})
        },
        protocolos: {
            hivTarvAdequada: prot.hivTarvAdequada || prevProt.hivTarvAdequada || 'DESCONHECIDO',
            hepbVacinaFeita: Boolean(prot.hepbVacinaFeita ?? prevProt.hepbVacinaFeita),
            hepbIghahbFeita: Boolean(prot.hepbIghahbFeita ?? prevProt.hepbIghahbFeita),
            coombsDireto: prot.coombsDireto || prevProt.coombsDireto || 'Pendente',
            reticulocitos: prot.reticulocitos || prevProt.reticulocitos || '',
            antiDMaterna: prot.antiDMaterna || prevProt.antiDMaterna || 'Pendente',
            maeDiabetica: Boolean(prot.maeDiabetica ?? prevProt.maeDiabetica ?? fallbackStatic.maeDiabetica),
            menorDextro: prot.menorDextro !== undefined && prot.menorDextro !== '' ? String(prot.menorDextro).trim() : '',
            dextroStatus: prot.dextroStatus || prevProt.dextroStatus || 'Em controle',
            coracaozinhoMsd: prot.coracaozinhoMsd !== undefined ? String(prot.coracaozinhoMsd).trim() : (prevProt.coracaozinhoMsd || ''),
            coracaozinhoMi: prot.coracaozinhoMi !== undefined ? String(prot.coracaozinhoMi).trim() : (prevProt.coracaozinhoMi || ''),
            reanimacao: Array.isArray(prot.reanimacao) ? prot.reanimacao : (prevProt.reanimacao || []),
            riscosInfecciosos: {
                bolsaRota18h: Boolean(reqRiscInf.bolsaRota18h ?? prevRiscInf.bolsaRota18h),
                febreMaterna: Boolean(reqRiscInf.febreMaterna ?? prevRiscInf.febreMaterna),
                egbSemProfilaxia: Boolean(reqRiscInf.egbSemProfilaxia ?? prevRiscInf.egbSemProfilaxia),
                ituNaoTratada: Boolean(reqRiscInf.ituNaoTratada ?? prevRiscInf.ituNaoTratada)
            }
        },
        antibioticos: Array.isArray(body.antibioticos) ? body.antibioticos : [],
        dispositivos: Array.isArray(body.dispositivos) ? body.dispositivos : [],
        labs: sanitizeLabsList(body.labs !== undefined ? body.labs : fallbackStatic.labs),
        evolucao: String(body.evolucao || ''),
        modeloExameFisico: String(body.modeloExameFisico || 'RNT'),
        exameFisico: String(body.exameFisico || ''),
        modeloConduta: String(body.modeloConduta || 'HABIL'),
        conduta: String(body.conduta || '')
    };
}

function mergePatientStaticProgress(oldStatic, clinicalData, staticUpdates = null) {
    const tri = clinicalData.triagens || {};
    const sanitizedSerology = staticUpdates && typeof staticUpdates === 'object'
        ? sanitizeSerologyAndTyping(staticUpdates, oldStatic)
        : {};
    return {
        ...oldStatic,
        ...sanitizedSerology,
        coracaozinho: tri.coracaozinho || oldStatic.coracaozinho,
        orelhinha: tri.orelhinha || oldStatic.orelhinha,
        olhinho: tri.olhinho || oldStatic.olhinho,
        linguinha: tri.linguinha || oldStatic.linguinha,
        linguinhaProcedimento: tri.linguinhaProcedimento || oldStatic.linguinhaProcedimento,
        linguinhaProcedimentoData: tri.linguinhaProcedimentoData || oldStatic.linguinhaProcedimentoData,
        pezinho: tri.pezinho || oldStatic.pezinho,
        vacinas: tri.vacinas || oldStatic.vacinas,
        igSemanas: clinicalData.igSemanas || oldStatic.igSemanas || '',
        sifilis: clinicalData.sifilis || oldStatic.sifilis,
        protocolos: {
            ...(oldStatic.protocolos || {}),
            ...(clinicalData.protocolos || {})
        },
        maeDiabetica: Boolean(clinicalData.protocolos?.maeDiabetica ?? oldStatic.maeDiabetica),
        riscosInfecciosos: clinicalData.protocolos?.riscosInfecciosos || oldStatic.riscosInfecciosos,
        antibioticos: clinicalData.antibioticos || [],
        dispositivos: clinicalData.dispositivos || [],
        labs: sanitizeLabsList(clinicalData.labs !== undefined ? clinicalData.labs : oldStatic.labs)
    };
}

function parsePesoHoje(rawVal) {
    if (rawVal === undefined || rawVal === '' || rawVal === null) return null;
    const peso = Math.round(Number(rawVal));
    if (!Number.isFinite(peso) || peso <= 0 || peso > 20000) {
        const err = new Error('Peso de hoje inválido (informe em gramas, ex.: 3450).');
        err.statusCode = 400;
        throw err;
    }
    return peso;
}

async function createEvolutionInTx(tx, { patient, staticData, body, user, timezone, clientIp, groupName = '', req = null }) {
    const patientLeito = decryptText(patient.leito);
    const patientNome = decryptText(patient.nome);
    const clinicalData = buildClinicalPayload(body, staticData);
    if (!clinicalData.leito) clinicalData.leito = patientLeito;

    const pesoHojeRaw = parsePesoHoje(body.pesoHoje);
    const now = new Date();
    const shiftDate = getShiftDateInTimezone(now, timezone);
    const actorSnapshot = buildActorSnapshot(user);

    const prevWeightRes = await tx.query(
        `SELECT peso_atual_g, created_at
         FROM evolutions
         WHERE patient_id = $1 AND peso_atual_g IS NOT NULL
         ORDER BY created_at DESC
         LIMIT 1`,
        [patient.id]
    );
    const prevRow = prevWeightRes.rows[0] || null;
    const pesoAnteriorG = prevRow ? prevRow.peso_atual_g : null;
    const pesoAnteriorAt = prevRow ? prevRow.created_at : null;

    const updatedStatic = mergePatientStaticProgress(staticData, clinicalData, body.staticUpdates);
    const serologyPatchKeys = Object.keys(sanitizeSerologyAndTyping(body.staticUpdates || {}, staticData));
    const staticSerologyBefore = {};
    const staticSerologyAfter = {};
    for (const k of serologyPatchKeys) {
        staticSerologyBefore[k] = staticData[k];
        staticSerologyAfter[k] = updatedStatic[k];
    }
    const serologyDiff = computeObjectDiff(staticSerologyBefore, staticSerologyAfter);
    const nextLeito = clinicalData.leito || patientLeito;

    const hvInfo = calculateHV(updatedStatic.dataNasc, updatedStatic.horaNasc, now, timezone);
    const weightMetrics = calculateWeightMetrics({
        pn: updatedStatic.pn,
        pesoAnterior: pesoAnteriorG,
        pesoAnteriorAt,
        pesoHoje: pesoHojeRaw,
        referenceDate: now
    });
    const alerts = computeAlerts(updatedStatic, clinicalData, weightMetrics, hvInfo);
    const syphilisResult = evaluateSyphilisMS(updatedStatic, clinicalData);
    const reviewStatus = user.roleType === 'student' ? 'pending_review' : 'published';

    const generatedText = generateClinicalReportText({
        patient: { ...patient, nome: patientNome, leito: nextLeito, static_data: updatedStatic },
        clinicalData,
        weightMetrics,
        hvInfo,
        alerts,
        syphilisResult,
        authorSnapshot: actorSnapshot,
        reviewStatus,
        timestamp: now,
        timeZone: timezone
    });

    const evoId = crypto.randomUUID();
    const { rows } = await tx.query(
        `INSERT INTO evolutions (
            id, patient_id, group_id, author_id,
            author_name, author_role_type, author_crm, author_crm_uf, author_rqe,
            author_matricula, author_coren, author_coren_uf,
            shift_date, hv_label, peso_atual_g, peso_anterior_g, peso_anterior_at, peso_nascer_g,
            variacao_pn_pct, variacao_diaria_g, variacao_diaria_pct,
            clinical_data, generated_text, review_status, created_at, updated_at
         ) VALUES (
            $1, $2, $3, $4,
            $5, $6, $7, $8, $9,
            $10, $11, $12,
            $13, $14, $15, $16, $17, $18,
            $19, $20, $21,
            $22::jsonb, $23, $24, $25, $25
         ) RETURNING *`,
        [
            evoId, patient.id, patient.group_id, user.id,
            encryptText(actorSnapshot.name), actorSnapshot.roleType, encryptText(actorSnapshot.crm), actorSnapshot.crmUf, encryptText(actorSnapshot.rqe),
            encryptText(actorSnapshot.matricula), encryptText(actorSnapshot.coren), actorSnapshot.corenUf,
            shiftDate, encryptText(hvInfo.label), pesoHojeRaw, pesoAnteriorG, pesoAnteriorAt, weightMetrics.pn,
            weightMetrics.variacaoPnPct, weightMetrics.variacaoDiariaG, weightMetrics.variacaoDiariaPct,
            encryptJson(clinicalData), encryptText(generatedText), reviewStatus, now.toISOString()
        ]
    );

    await tx.query(
        `UPDATE patients SET leito = $1, static_data = $2::jsonb, updated_at = NOW() WHERE id = $3`,
        [encryptText(nextLeito), encryptJson(updatedStatic), patient.id]
    );

    const createSummary = {
        leito: { label: 'Leito', before: '(novo registro)', after: nextLeito || '--' },
        peso_atual_g: {
            label: 'Peso de Hoje (g)',
            before: pesoAnteriorG ? `${pesoAnteriorG}g (anterior)` : '(sem anterior)',
            after: pesoHojeRaw ? `${pesoHojeRaw}g` : '(não informado)'
        },
        evolucao: { label: 'Evolução Clínica', before: '(novo)', after: clinicalData.evolucao || '--' },
        conduta: { label: 'Conduta', before: '(novo)', after: clinicalData.conduta || '--' }
    };

    const encryptedActorSnapshotJson = encryptJson(actorSnapshot);
    await tx.query(
        `INSERT INTO evolution_audit_logs (
            id, entity_type, entity_id, patient_id, group_id, action, actor_id, actor_snapshot, changed_fields, occurred_at, client_ip
         ) VALUES ($1, 'evolution', $2, $3, $4, 'CREATE', $5, $6::jsonb, $7::jsonb, $8, $9)`,
        [
            crypto.randomUUID(),
            evoId,
            patient.id,
            patient.group_id,
            user.id,
            encryptedActorSnapshotJson,
            encryptJson(createSummary),
            now.toISOString(),
            clientIp || null
        ]
    );

    if (Object.keys(serologyDiff).length > 0) {
        await tx.query(
            `INSERT INTO evolution_audit_logs (
                id, entity_type, entity_id, patient_id, group_id, action, actor_id, actor_snapshot, changed_fields, occurred_at, client_ip
             ) VALUES ($1, 'patient', $2, $2, $3, 'UPDATE', $4, $5::jsonb, $6::jsonb, $7, $8)`,
            [
                crypto.randomUUID(),
                patient.id,
                patient.group_id,
                user.id,
                encryptedActorSnapshotJson,
                encryptJson(serologyDiff),
                now.toISOString(),
                clientIp || null
            ]
        );
    }

    await recordBackupSnapshot(tx, {
        actor: user,
        eventCategory: 'evolution',
        action: 'EVOLUTION_CREATE',
        entityType: 'evolution',
        entityId: evoId,
        groupId: patient.group_id,
        groupName,
        patientId: patient.id,
        patientName: patientNome,
        leito: nextLeito || '',
        snapshotData: {
            evolutionId: evoId,
            leito: nextLeito || '',
            shiftDate,
            hvLabel: hvInfo.label,
            pesoHoje: pesoHojeRaw,
            pesoAnteriorG,
            variacaoPnPct: weightMetrics.variacaoPnPct,
            reviewStatus,
            clinicalData,
            generatedText,
            patientStaticData: updatedStatic
        },
        req: req || (clientIp ? { ip: clientIp } : null),
        occurredAt: now
    });

    return {
        ...rows[0],
        author_name: actorSnapshot.name,
        hv_label: hvInfo.label,
        clinical_data: clinicalData,
        generated_text: generatedText
    };
}

module.exports = {
    buildClinicalPayload,
    mergePatientStaticProgress,
    parsePesoHoje,
    createEvolutionInTx
};
