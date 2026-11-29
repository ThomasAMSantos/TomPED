require('dotenv').config();
const crypto = require('crypto');
const { initDb, query, withTransaction, closeDb } = require('./db');
const { hashPassword, buildActorSnapshot } = require('./auth');
const {
    calculateHV,
    calculateWeightMetrics,
    computeAlerts,
    generateClinicalReportText,
    getShiftDateInTimezone
} = require('./clinical');
const { sanitizeStaticData } = require('./routes/patientRoutes');
const { blindHash, encryptText, encryptJson } = require('./cryptoStore');

async function seed() {
    await initDb();

    const docEmail = 'dra.ana@tomped.local';
    const docEmailHash = blindHash(docEmail);
    const existing = await query('SELECT id FROM users WHERE email_hash = $1 OR email = $2 LIMIT 1', [docEmailHash, docEmail]);
    if (existing.rows.length > 0) {
        console.log('ℹ️  Dados de demonstração já existem no banco.');
        await closeDb();
        return;
    }

    const docId = crypto.randomUUID();
    const stuId = crypto.randomUUID();
    const groupId = crypto.randomUUID();
    const patient1Id = crypto.randomUUID();
    const patient2Id = crypto.randomUUID();

    await withTransaction(async (tx) => {
        await tx.query(
            `INSERT INTO users (id, name, email, email_hash, phone, password_hash, role_type, crm, crm_uf, rqe, plan_tier, token_version, email_verified_at, lgpd_accepted_at)
             VALUES ($1, $2, $3, $4, $5, $6, 'doctor', $7, 'CE', $8, 'pro', 1, NOW(), NOW())`,
            [
                docId,
                encryptText('Dra. Ana Beatriz Lima'),
                encryptText(docEmail),
                docEmailHash,
                encryptText('(85) 99999-1001'),
                hashPassword('123456'),
                encryptText('18492'),
                encryptText('9042 - Neonatologia')
            ]
        );

        const stuEmail = 'lucas.interno@tomped.local';
        await tx.query(
            `INSERT INTO users (id, name, email, email_hash, phone, password_hash, role_type, matricula, institution, plan_tier, token_version, email_verified_at, lgpd_accepted_at)
             VALUES ($1, $2, $3, $4, $5, $6, 'student', $7, $8, 'free', 1, NOW(), NOW())`,
            [
                stuId,
                encryptText('Lucas Ferreira (Interno)'),
                encryptText(stuEmail),
                blindHash(stuEmail),
                encryptText('(85) 99999-1002'),
                hashPassword('123456'),
                encryptText('202401882'),
                encryptText('UFC - Medicina')
            ]
        );

        await tx.query(
            `INSERT INTO groups (id, name, hospital_name, sector_type, owner_id, timezone, plan_tier)
             VALUES ($1, 'Alojamento Conjunto - Ala A', 'Maternidade Escola Demo', 'alojamento_conjunto', $2, 'America/Sao_Paulo', 'pro')`,
            [groupId, docId]
        );

        await tx.query(
            `INSERT INTO group_memberships (id, group_id, user_id, member_role, status)
             VALUES ($1, $2, $3, 'owner', 'active'), ($4, $2, $5, 'student', 'active')`,
            [crypto.randomUUID(), groupId, docId, crypto.randomUUID(), stuId]
        );

        const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
        const birthDateStr = twoDaysAgo.toISOString().split('T')[0];

        const static1 = sanitizeStaticData({
            tipoParto: 'PC',
            motivoPC: 'Iteratividade',
            dataNasc: birthDateStr,
            horaNasc: '08:30',
            apgar: '9/10',
            capurro: '39s +2d',
            estatura: '49',
            pn: '3620',
            pc: '35',
            pt: '34',
            maeTS: 'O+',
            rnTS: 'A+',
            hdIdade: 'RNT',
            hdPeso: 'AIG',
            hdSexo: 'FEMININO',
            igSemanas: '39',
            coracaozinho: 'Realizado, sem alterações',
            olhinho: 'Realizado, sem alterações',
            vacinas: 'Realizados'
        });

        await tx.query(
            `INSERT INTO patients (id, group_id, leito, nome, status, static_data, created_by)
             VALUES ($1, $2, $3, $4, 'internado', $5::jsonb, $6)`,
            [patient1Id, groupId, encryptText('1.1'), encryptText('RN de Camila Souza'), encryptJson(static1), docId]
        );

        const docActor = buildActorSnapshot({
            id: docId,
            name: 'Dra. Ana Beatriz Lima',
            roleType: 'doctor',
            crm: '18492',
            crmUf: 'CE',
            rqe: '9042 - Neonatologia'
        });
        const yShift = getShiftDateInTimezone(yesterday, 'America/Sao_Paulo');
        const hvY = calculateHV(static1.dataNasc, static1.horaNasc, yesterday, 'America/Sao_Paulo');
        const wmY = calculateWeightMetrics({ pn: 3620, pesoHoje: 3480, referenceDate: yesterday });
        const clinY = {
            leito: '1.1',
            sinaisVitais: { fc: '138', fr: '44', tax: '36.6', sat: '98' },
            dieta: 'AME livre demanda',
            diurese: 'Presente',
            evacuacoes: 'Mecônio presente',
            bilirrubinaTotal: '',
            fototerapia: 'Não',
            igSemanas: '39',
            triagens: {
                coracaozinho: 'Realizado, sem alterações',
                orelhinha: 'Não Realizado',
                olhinho: 'Realizado, sem alterações',
                linguinha: 'Não Realizado',
                pezinho: 'Não Realizado',
                vacinas: 'Realizados'
            },
            antibioticos: [],
            dispositivos: [],
            evolucao: 'RN em bom estado geral, boa sucção ao seio materno, eliminações presentes.',
            modeloExameFisico: 'RNT',
            exameFisico: 'Recém-nascido ativo, reativo, icterícia Zona I, sem sopros.',
            modeloConduta: 'HABIL',
            conduta: '1- Aguardo tempo hábil\n2- Realizar orelhinha e pezinho'
        };
        const alertsY = computeAlerts(static1, clinY, wmY, hvY);
        const genY = generateClinicalReportText({
            patient: { id: patient1Id, leito: '1.1', nome: 'RN de Camila Souza', static_data: static1 },
            clinicalData: clinY,
            weightMetrics: wmY,
            hvInfo: hvY,
            alerts: alertsY,
            authorSnapshot: docActor,
            reviewStatus: 'published',
            timestamp: yesterday,
            timeZone: 'America/Sao_Paulo'
        });

        const evo1Id = crypto.randomUUID();
        await tx.query(
            `INSERT INTO evolutions (
                id, patient_id, group_id, author_id,
                author_name, author_role_type, author_crm, author_crm_uf, author_rqe,
                shift_date, hv_label, peso_atual_g, peso_nascer_g, variacao_pn_pct,
                clinical_data, generated_text, review_status, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, 'doctor', $6, 'CE', $7, $8, $9, 3480, 3620, $10, $11::jsonb, $12, 'published', $13, $13)`,
            [
                evo1Id, patient1Id, groupId, docId,
                encryptText(docActor.name), encryptText('18492'), encryptText('9042 - Neonatologia'),
                yShift, encryptText(hvY.label), wmY.variacaoPnPct,
                encryptJson(clinY), encryptText(genY), yesterday.toISOString()
            ]
        );

        await tx.query(
            `INSERT INTO evolution_audit_logs (id, entity_type, entity_id, patient_id, group_id, action, actor_id, actor_snapshot, changed_fields, occurred_at)
             VALUES ($1, 'evolution', $2, $3, $4, 'CREATE', $5, $6::jsonb, $7::jsonb, $8)`,
            [
                crypto.randomUUID(),
                evo1Id,
                patient1Id,
                groupId,
                docId,
                encryptJson(docActor),
                encryptJson({ peso_atual_g: { label: 'Peso (g)', before: '(novo)', after: '3480g' } }),
                yesterday.toISOString()
            ]
        );

        const static2 = sanitizeStaticData({
            tipoParto: 'PN',
            dataNasc: birthDateStr,
            horaNasc: '14:15',
            apgar: '8/9',
            capurro: '37s +1d',
            estatura: '47',
            pn: '2450',
            pc: '32.5',
            pt: '31',
            maeTS: 'O+',
            rnTS: 'O+',
            maeVDRL: 'Reagente',
            maeVDRLTitulacao: '1:8',
            maeVDRLData: birthDateStr,
            hdIdade: 'RNT',
            hdPeso: 'PIG',
            hdSexo: 'MASCULINO',
            igSemanas: '37'
        });
        await tx.query(
            `INSERT INTO patients (id, group_id, leito, nome, status, static_data, created_by)
             VALUES ($1, $2, $3, $4, 'internado', $5::jsonb, $6)`,
            [patient2Id, groupId, encryptText('1.2'), encryptText('RN de Juliana Alves'), encryptJson(static2), docId]
        );
    });

    console.log('✅ Banco populado com contas e pacientes de demonstração!');
    console.log('   Médica:    dra.ana@tomped.local  / senha: 123456 (CRM/CE 18492 | RQE 9042)');
    console.log('   Estudante: lucas.interno@tomped.local / senha: 123456 (Matrícula 202401882)');
    await closeDb();
}

seed().catch(async (err) => {
    console.error('Erro ao popular seed:', err);
    await closeDb();
    process.exit(1);
});
