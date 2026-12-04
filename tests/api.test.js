const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

process.env.DATABASE_URL = '';
process.env.PGLITE_DATA_DIR = 'memory://';
process.env.APP_SECRET = 'test-secret-key-very-long-and-deterministic-12345';

const { createApp } = require('../src/server/app');
const { initDb, query, closeDb } = require('../src/server/db');
const { setMercadoPagoTransportForTests } = require('../src/server/mercadoPago');
const { blindHash } = require('../src/server/cryptoStore');

let server;
let baseUrl;

async function reqJson(path, { method = 'GET', body, cookie, headers: extraHeaders = {} } = {}) {
    const headers = { 'Content-Type': 'application/json', ...extraHeaders };
    if (cookie && !headers.Cookie) headers.Cookie = cookie;
    const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const setCookie = res.headers.get('set-cookie');
    const data = await res.json();
    return {
        status: res.status,
        data,
        cookie: setCookie ? setCookie.split(';')[0] : cookie
    };
}

async function registerAndActivate(body) {
    const reg = await reqJson('/api/auth/register', { method: 'POST', body });
    assert.equal(reg.status, 201, `Esperava 201 no registro de ${body.email}, recebeu ${reg.status}: ${JSON.stringify(reg.data)}`);
    assert.ok(reg.cookie, 'Registro deve emitir cookie de sessão válido imediatamente');
    return reg;
}

test.before(async () => {
    await initDb();
    const app = createApp();
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
});

test.after(async () => {
    if (server) {
        await new Promise((resolve) => server.close(resolve));
    }
    await closeDb();
});

test('Fluxo completo: CRM/RQE, Matrícula, Convite, Peso de Ontem, Edição Mesmo Dia, Auditoria e Planos', async () => {
    // 1. Médico sem CRM ou sem telefone deve ser rejeitado
    const badDoc = await reqJson('/api/auth/register', {
        method: 'POST',
        body: {
            roleType: 'doctor',
            name: 'Dr. Sem CRM',
            email: 'semcrm@test.local',
            phone: '(85) 99999-0000',
            password: 'password123',
            crm: '',
            crmUf: 'CE',
            lgpdAccepted: true
        }
    });
    assert.equal(badDoc.status, 400);

    const noPhoneDoc = await reqJson('/api/auth/register', {
        method: 'POST',
        body: {
            roleType: 'doctor',
            name: 'Dr. Sem Telefone',
            email: 'semtel@test.local',
            password: 'password123',
            crm: '55442',
            crmUf: 'CE',
            lgpdAccepted: true
        }
    });
    assert.equal(noPhoneDoc.status, 400);

    // 2. Cadastro de Médico com CRM + RQE + E-mail + Telefone + Ativação por link
    const docReg = await registerAndActivate({
        roleType: 'doctor',
        name: 'Dra. Beatriz Neo',
        email: 'beatriz@test.local',
        phone: '(85) 99999-1111',
        password: 'password123',
        crm: '55443',
        crmUf: 'CE',
        rqe: '7711',
        lgpdAccepted: true
    }, { via: 'link' });
    assert.equal(docReg.data.user.crm, '55443');
    assert.equal(docReg.data.user.rqe, '7711');
    assert.equal(docReg.data.user.phone, '(85) 99999-1111');
    const docCookie = docReg.cookie;

    // 3. Cadastro de Estudante com Matrícula + Telefone + Ativação por código 6 dígitos
    const stuReg = await registerAndActivate({
        roleType: 'student',
        name: 'Pedro Acadêmico',
        email: 'pedro@test.local',
        phone: '(85) 99999-2222',
        password: 'password123',
        matricula: '202500991',
        institution: 'UFC',
        lgpdAccepted: true
    }, { via: 'code' });
    assert.equal(stuReg.data.user.matricula, '202500991');
    const stuCookie = stuReg.cookie;

    // 4. Estudante NÃO pode criar grupo
    const stuGroupAttempt = await reqJson('/api/groups', {
        method: 'POST',
        cookie: stuCookie,
        body: { name: 'Grupo Indevido' }
    });
    assert.equal(stuGroupAttempt.status, 403);

    // 5. Médica cria grupo e gera link de convite para estudantes
    const grpRes = await reqJson('/api/groups', {
        method: 'POST',
        cookie: docCookie,
        body: {
            name: 'UTIN Bloco 1',
            hospitalName: 'Hospital Universitário',
            sectorType: 'utin',
            timezone: 'America/Sao_Paulo'
        }
    });
    assert.equal(grpRes.status, 201);
    const groupId = grpRes.data.group.id;

    const invRes = await reqJson(`/api/groups/${groupId}/invites`, {
        method: 'POST',
        cookie: docCookie,
        body: { assignedRole: 'student', label: 'Internato 2026', expiresInDays: 7 }
    });
    assert.equal(invRes.status, 201);
    const token = invRes.data.invite.token;

    // 6. Estudante visualiza e aceita o convite
    const previewRes = await reqJson(`/api/invites/${token}`);
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.data.invite.valid, true);

    const acceptRes = await reqJson(`/api/invites/${token}/accept`, {
        method: 'POST',
        cookie: stuCookie
    });
    assert.equal(acceptRes.status, 200);
    assert.equal(acceptRes.data.groupId, groupId);

    // 7. Médica admite paciente com PN 3500g
    const patRes = await reqJson(`/api/groups/${groupId}/patients`, {
        method: 'POST',
        cookie: docCookie,
        body: {
            leito: '2.4',
            nome: 'RN de Larissa Mendes',
            staticData: {
                tipoParto: 'PC',
                motivoPC: 'DHEG',
                dataNasc: '2026-11-25',
                horaNasc: '10:00',
                pn: '3500',
                maeTS: 'O+',
                rnTS: 'A+',
                hdIdade: 'RNT',
                hdPeso: 'AIG',
                hdSexo: 'FEMININO'
            }
        }
    });
    assert.equal(patRes.status, 201);
    const patientId = patRes.data.patient.id;

    // Estudante do grupo já vê o paciente
    const listStu = await reqJson(`/api/groups/${groupId}/patients`, { cookie: stuCookie });
    assert.equal(listStu.status, 200);
    assert.equal(listStu.data.patients.length, 1);
    assert.ok(listStu.data.patients[0].alerts.includes('Incompatibilidade ABO'));

    // 8. Médica cria evolução e simulamos que foi registrada ONTEM no servidor
    const evo1 = await reqJson(`/api/patients/${patientId}/evolutions`, {
        method: 'POST',
        cookie: docCookie,
        body: {
            leito: '2.4',
            pesoHoje: 3360,
            triagens: { coracaozinho: 'Realizado, sem alterações' },
            evolucao: 'Evolução de ontem',
            exameFisico: 'Sem alterações',
            conduta: '1- Observar'
        }
    });
    assert.equal(evo1.status, 201);
    const evo1Id = evo1.data.evolution.id;

    // Move evo1 para ontem no banco para testar bloqueio de edição de outro dia e pré-preenchimento de ontem
    await query(
        `UPDATE evolutions
         SET shift_date = '2026-11-26',
             created_at = NOW() - INTERVAL '25 hours'
         WHERE id = $1`,
        [evo1Id]
    );

    // Médica tenta editar evolução de ontem -> bloqueado (403)!
    const editYesterdayBlocked = await reqJson(`/api/evolutions/${evo1Id}`, {
        method: 'PATCH',
        cookie: docCookie,
        body: { pesoHoje: 3350, evolucao: 'Tentativa tardia' }
    });
    assert.equal(editYesterdayBlocked.status, 403);

    // 9. Hoje: Estudante abre prontuário -> deve receber peso de ontem (3360g) e Coraçãozinho já concluído!
    const chartBefore = await reqJson(`/api/patients/${patientId}`, { cookie: stuCookie });
    assert.equal(chartBefore.status, 200);
    assert.equal(chartBefore.data.prefillForNewEvolution.pesoAnteriorG, 3360);
    assert.equal(chartBefore.data.prefillForNewEvolution.triagens.coracaozinho, 'Realizado, sem alterações');

    // Estudante cria evolução de HOJE com peso 3410g (+50g vs ontem)
    const evo2 = await reqJson(`/api/patients/${patientId}/evolutions`, {
        method: 'POST',
        cookie: stuCookie,
        body: {
            leito: '2.4',
            pesoHoje: 3410,
            triagens: { coracaozinho: 'Realizado, sem alterações', orelhinha: 'Realizado, sem alterações' },
            evolucao: 'RN ativo, boa pega',
            exameFisico: 'Icterícia Zona I',
            conduta: '1- Aguardo tempo hábil'
        }
    });
    assert.equal(evo2.status, 201);
    assert.equal(evo2.data.evolution.pesoAnteriorG, 3360);
    assert.equal(evo2.data.evolution.variacaoDiariaG, 50);
    assert.ok(evo2.data.evolution.generatedText.includes('Matrícula 202500991'));
    const evo2Id = evo2.data.evolution.id;

    // 10. Médica NÃO pode editar a evolução criada pelo estudante
    const docEditStuBlocked = await reqJson(`/api/evolutions/${evo2Id}`, {
        method: 'PATCH',
        cookie: docCookie,
        body: { pesoHoje: 3400, evolucao: 'Alterado por outro' }
    });
    assert.equal(docEditStuBlocked.status, 403);

    // 11. Estudante PODE editar no mesmo dia -> histórico grava exatamente o que mudou!
    const stuEditSameDay = await reqJson(`/api/evolutions/${evo2Id}`, {
        method: 'PATCH',
        cookie: stuCookie,
        body: {
            leito: '2.4',
            pesoHoje: 3425,
            triagens: { coracaozinho: 'Realizado, sem alterações', orelhinha: 'Realizado, sem alterações' },
            evolucao: 'RN ativo, boa pega e diurese adequada',
            exameFisico: 'Icterícia Zona I',
            conduta: '1- Solicitar bilirrubina'
        }
    });
    assert.equal(stuEditSameDay.status, 200);
    assert.equal(stuEditSameDay.data.changedFields.peso_atual_g.before, '3410');
    assert.equal(stuEditSameDay.data.changedFields.peso_atual_g.after, '3425');

    // 12. Médica coassina/valida evolução do estudante
    const cosignRes = await reqJson(`/api/evolutions/${evo2Id}/co-sign`, {
        method: 'POST',
        cookie: docCookie
    });
    assert.equal(cosignRes.status, 200);
    assert.ok(cosignRes.data.generatedText.includes('CRM/CE 55443'));
    assert.ok(cosignRes.data.generatedText.includes('RQE 7711'));

    // 13. Verificar auditoria completa no prontuário
    const chartAfter = await reqJson(`/api/patients/${patientId}`, { cookie: docCookie });
    assert.equal(chartAfter.status, 200);
    const actions = chartAfter.data.auditLogs.map((l) => l.action);
    assert.ok(actions.includes('CREATE'));
    assert.ok(actions.includes('UPDATE'));
    assert.ok(actions.includes('CO_SIGN'));

    const updateLog = chartAfter.data.auditLogs.find((l) => l.action === 'UPDATE');
    assert.equal(updateLog.actorName, 'Pedro Acadêmico');
    assert.ok(updateLog.actorCredentials.includes('202500991'));
    assert.equal(updateLog.changedFields.peso_atual_g.after, '3425');

    // 14. Calculadoras e Billing Sandbox
    const tigRes = await reqJson('/api/clinical/tig', {
        method: 'POST',
        cookie: docCookie,
        body: { pesoG: 3000, ofertaMlKgDia: 80, vigMgKgMin: 4.5 }
    });
    assert.equal(tigRes.status, 200);
    assert.equal(tigRes.data.result.volumeTotalMl, 240);
    assert.equal(tigRes.data.result.vazaoMlH, 10);

    const upgradeRes = await reqJson('/api/billing/checkout', {
        method: 'POST',
        cookie: docCookie,
        body: { planTier: 'ward' }
    });
    assert.equal(upgradeRes.status, 200);
    assert.equal(upgradeRes.data.plan.id, 'ward');

    // 15. Admissão completa em página dedicada com 1ª evolução incluída
    const fullAdmRes = await reqJson(`/api/groups/${groupId}/patients`, {
        method: 'POST',
        cookie: docCookie,
        body: {
            leito: '3.1',
            nome: 'RN de Camila Admissão Completa',
            staticData: {
                tipoParto: 'PN',
                dataNasc: '2026-11-26',
                horaNasc: '09:00',
                pn: '3200',
                hdIdade: 'RNT',
                hdPeso: 'AIG',
                hdSexo: 'MASCULINO',
                coracaozinho: 'Realizado, sem alterações'
            },
            initialEvolution: {
                pesoHoje: 3110,
                triagens: { coracaozinho: 'Realizado, sem alterações' },
                evolucao: 'Admissão em alojamento conjunto, boa sucção.',
                modeloExameFisico: 'RNT',
                exameFisico: 'Genitália masculina tópica.',
                conduta: '1- Aguardo tempo hábil'
            }
        }
    });
    assert.equal(fullAdmRes.status, 201);
    assert.ok(fullAdmRes.data.evolution);
    assert.equal(fullAdmRes.data.evolution.pesoAtualG, 3110);
    assert.ok(fullAdmRes.data.evolution.generatedText.includes('RN de Camila Admissão Completa'));

    const admChart = await reqJson(`/api/patients/${fullAdmRes.data.patient.id}`, { cookie: docCookie });
    assert.equal(admChart.status, 200);
    assert.equal(admChart.data.evolutions.length, 1);
    assert.equal(admChart.data.prefillForNewEvolution.pesoAnteriorG, 3110);
});

test('Automações clínicas (HIV, Hep B, Hipoglicemia, Sepse, Coraçãozinho, Diurese) e novas calculadoras', async () => {
    const docLogin = await reqJson('/api/auth/login', {
        method: 'POST',
        body: { email: 'beatriz@test.local', password: 'password123' }
    });
    assert.equal(docLogin.status, 200);
    const docCookie = docLogin.cookie;

    const groupsRes = await reqJson('/api/groups', { cookie: docCookie });
    const groupId = groupsRes.data.groups[0].id;

    // Admissão de alto risco com HIV materno + Hep B + PIG + fatores infecciosos + Apgar < 7 + Coraçãozinho alterado + diurese baixa
    const riskPat = await reqJson(`/api/groups/${groupId}/patients`, {
        method: 'POST',
        cookie: docCookie,
        body: {
            leito: 'UTIN-01',
            nome: 'RN de Risco Perinatal',
            staticData: {
                tipoParto: 'PC',
                dataNasc: '2026-11-27',
                horaNasc: '18:00',
                apgar: '4/6',
                pn: '2100',
                igSemanas: '38',
                hdIdade: 'RNT',
                hdPeso: 'PIG',
                hdSexo: 'FEMININO',
                maeTR_status: 'Reagente',
                maeTR_hiv: true,
                maeTR_hepb: true,
                maeDiabetica: true,
                riscosInfecciosos: { bolsaRota18h: true, egbSemProfilaxia: true }
            },
            initialEvolution: {
                pesoHoje: 2050,
                diureseMl: 30,
                diureseHoras: 24,
                triagens: { coracaozinho: 'Alterado' },
                protocolos: {
                    hivTarvAdequada: 'NAO',
                    hepbVacinaFeita: false,
                    hepbIghahbFeita: false,
                    menorDextro: '38',
                    coracaozinhoMsd: '97',
                    coracaozinhoMi: '92'
                },
                evolucao: 'RN evoluindo bem. Apresenta sucção eficaz, em aleitamento materno exclusivo sob livre demanda, com boa pega e adequada aceitação.',
                exameFisico: 'REG',
                conduta: '1- Observar'
            }
        }
    });
    assert.equal(riskPat.status, 201);
    const text = riskPat.data.evolution.generatedText;
    assert.ok(!text.includes('em aleitamento materno exclusivo'), 'HIV deve substituir aleitamento materno exclusivo');
    assert.ok(text.includes('CONTRAINDICAR aleitamento materno'));
    assert.ok(text.includes('IGHAHB'));
    assert.ok(text.includes('Manejar hipoglicemia (Dextro 38 mg/dL)'));
    assert.ok(text.includes('Repetir oximetria de pulso'));
    assert.ok(text.includes('0.61 mL/kg/h'));

    const chart = await reqJson(`/api/patients/${riskPat.data.patient.id}`, { cookie: docCookie });
    assert.ok(chart.data.patient.alerts.includes('Exposição perinatal ao HIV'));
    assert.ok(chart.data.patient.alerts.includes('Exposição perinatal à Hepatite B'));
    assert.ok(chart.data.patient.alerts.includes('Hipoglicemia registrada (Dextro 38 mg/dL)'));
    assert.ok(chart.data.patient.alerts.some((a) => a.includes('Sepse Precoce')));
    assert.ok(chart.data.patient.alerts.some((a) => a.includes('Apgar 5º min < 7')));

    // Calculadoras adicionais
    const perc = await reqJson('/api/clinical/percentile', {
        method: 'POST',
        cookie: docCookie,
        body: { igSemanas: 38, sexo: 'FEMININO', pn: 2100, pc: 31, dvDays: 2 }
    });
    assert.equal(perc.status, 200);
    assert.equal(perc.data.result.hdIdade, 'RNT');
    assert.equal(perc.data.result.hdPeso, 'PIG');

    const silv = await reqJson('/api/clinical/silverman', {
        method: 'POST',
        cookie: docCookie,
        body: { ban: 1, gemido: 1, retracaoEsternal: 0, tiragemIntercostal: 2, balancoToracoAbdominal: 0 }
    });
    assert.equal(silv.status, 200);
    assert.equal(silv.data.result.total, 4);

    const ent = await reqJson('/api/clinical/enteral', {
        method: 'POST',
        cookie: docCookie,
        body: { pesoG: 2000, volumePorMamadaMl: 30, mamadasDia: 8, kcalPer100Ml: 80 }
    });
    assert.equal(ent.status, 200);
    assert.equal(ent.data.result.ofertaMlKgDia, 120);
    assert.equal(ent.data.result.ofertaKcalKgDia, 96);

    const drug = await reqJson('/api/clinical/drug-dose', {
        method: 'POST',
        cookie: docCookie,
        body: { pesoG: 2000, drugId: 'ampicilina', dvDays: 2, igSemanas: 35 }
    });
    assert.equal(drug.status, 200);
    assert.equal(drug.data.result.doseMg, 100);

    const bhutaniRisk = await reqJson('/api/clinical/bhutani', {
        method: 'POST',
        cookie: docCookie,
        body: { hvHours: 36, btMgDl: 12.0, gestationalWeeks: 38, hasRiskFactors: true }
    });
    assert.equal(bhutaniRisk.status, 200);
    assert.equal(bhutaniRisk.data.result.photoThreshold, 11.5);
    assert.equal(bhutaniRisk.data.result.indicatesPhoto, true);

    // STORCH ampliado (Toxoplasmose, CMV, HTLV e Outras)
    const yesterdayIso = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 10);
    const storchPat = await reqJson(`/api/groups/${groupId}/patients`, {
        method: 'POST',
        cookie: docCookie,
        body: {
            leito: 'Leito STORCH',
            nome: 'RN STORCH Teste',
            staticData: {
                dataNasc: yesterdayIso,
                horaNasc: '08:00',
                pn: 2900,
                igSemanas: 38,
                maeTS: 'A+',
                rnTS: 'A+',
                maeTR_status: 'Reagente',
                maeTR_toxo: true,
                maeTR_cmv: true,
                maeTR_htlv: true,
                rnTR_status: 'Reagente',
                rnTR_outros: true,
                rnTR_outrosTexto: 'Zika'
            },
            initialEvolution: {
                pesoHoje: 2850,
                evolucao: 'RN evoluindo bem. Apresenta sucção eficaz, em aleitamento materno exclusivo sob livre demanda, com boa pega e adequada aceitação.',
                exameFisico: 'REG',
                conduta: '1- Observar'
            }
        }
    });
    assert.equal(storchPat.status, 201);
    const storchText = storchPat.data.evolution.generatedText;
    assert.ok(!storchText.includes('em aleitamento materno exclusivo'), 'HTLV deve substituir aleitamento materno exclusivo');
    assert.ok(storchText.includes('HTLV'), 'Evolução deve mencionar HTLV na contraindicação');
    assert.ok(storchText.includes('Reagente (Toxoplasmose, CMV, HTLV)'));
    assert.ok(storchText.includes('Reagente (Zika)'));
    assert.ok(storchText.includes('Investigar Toxoplasmose Congênita'));
    assert.ok(storchText.includes('Investigar CMV Congênito'));
    assert.ok(storchText.includes('CONTRAINDICAR aleitamento materno por HTLV'));

    const storchChart = await reqJson(`/api/patients/${storchPat.data.patient.id}`, { cookie: docCookie });
    assert.ok(storchChart.data.patient.alerts.includes('Exposição perinatal ao HTLV'));
    assert.ok(storchChart.data.patient.alerts.includes('Exposição / Suspeita de Toxoplasmose Congênita'));
    assert.ok(storchChart.data.patient.alerts.includes('Exposição / Suspeita de CMV Congênito'));
    assert.ok(storchChart.data.patient.alerts.includes('Sorologia/TR reagente: Zika'));

    // Exames laboratoriais parciais/aguardando e atualização de sorologia direto pela evolução
    const incPat = await reqJson(`/api/groups/${groupId}/patients`, {
        method: 'POST',
        cookie: docCookie,
        body: {
            leito: 'Leito Labs',
            nome: 'RN Labs Pendentes',
            staticData: {
                dataNasc: yesterdayIso,
                horaNasc: '07:00',
                pn: 3200,
                igSemanas: 39,
                maeTS: 'O+',
                rnTS: 'Aguardando resultado',
                maeVDRL: 'Aguardando resultado',
                rnVDRL: 'Não Realizado',
                maeTR_status: 'Aguardando resultado',
                pezinho: 'Coletado / Aguardando resultado',
                labs: [
                    { exame: 'Hemocultura (HMC)', status: 'Parcial (em andamento)', resultado: 'Parcial 24h negativa' },
                    { exame: 'PCR (Proteína C Reativa)', status: 'Aguardando resultado', resultado: '' }
                ]
            },
            initialEvolution: {
                pesoHoje: 3150,
                evolucao: 'RN evoluindo bem. Apresenta sucção eficaz, em aleitamento materno exclusivo sob livre demanda.',
                exameFisico: 'REG',
                conduta: '1- Aguardar resultados pendentes'
            }
        }
    });
    assert.equal(incPat.status, 201);
    assert.ok(incPat.data.evolution.generatedText.includes('EXAMES LABORATORIAIS / COMPLEMENTARES:'));
    assert.ok(incPat.data.evolution.generatedText.includes('PENDÊNCIAS / AGUARDANDO RESULTADO:'));

    const incChart1 = await reqJson(`/api/patients/${incPat.data.patient.id}`, { cookie: docCookie });
    assert.ok(!incChart1.data.patient.alerts.includes('Incompatibilidade ABO'), 'Aguardando resultado não deve disparar ABO');
    assert.ok(!incChart1.data.patient.pendingScreenings.includes('Pezinho'), 'Pezinho coletado não deve constar como não realizado');
    assert.ok(incChart1.data.patient.pendingExams.some((p) => p.includes('VDRL Mãe')));
    assert.ok(incChart1.data.patient.pendingExams.some((p) => p.includes('Hemocultura (HMC)')));
    assert.ok(incChart1.data.patient.pendingExams.some((p) => p.includes('Pezinho')));

    const evoSerologyUpd = await reqJson(`/api/patients/${incPat.data.patient.id}/evolutions`, {
        method: 'POST',
        cookie: docCookie,
        body: {
            pesoHoje: 3140,
            staticUpdates: {
                maeTR_status: 'Reagente',
                maeTR_hiv: true,
                maeVDRL: 'Reagente',
                maeVDRLTitulacao: '1:8',
                rnTS: 'A+'
            },
            sifilis: {
                sifTratMae: 'SIM',
                sifVdrlMaior: 'AGUARDANDO'
            },
            labs: [
                { exame: 'Hemocultura (HMC)', status: 'Parcial (em andamento)', resultado: 'Parcial 48h negativa' },
                { exame: 'PCR (Proteína C Reativa)', status: 'Normal / Negativo', resultado: '0,4 mg/dL' }
            ],
            evolucao: 'RN evoluindo bem. Apresenta sucção eficaz, em aleitamento materno exclusivo sob livre demanda.',
            exameFisico: 'REG',
            conduta: '1- Observar'
        }
    });
    assert.equal(evoSerologyUpd.status, 201);
    const updText = evoSerologyUpd.data.evolution.generatedText;
    assert.ok(updText.includes('Reagente (HIV)'));
    assert.ok(updText.includes('Criança exposta à sífilis (aguardando VDRL do RN)'));
    assert.ok(!updText.includes('em aleitamento materno exclusivo'), 'Atualização inline de HIV deve contraindicar AME');
    assert.ok(updText.includes('PCR (Proteína C Reativa) [Normal / Negativo]: 0,4 mg/dL'));

    const incChart2 = await reqJson(`/api/patients/${incPat.data.patient.id}`, { cookie: docCookie });
    assert.ok(incChart2.data.patient.alerts.includes('Incompatibilidade ABO'));
    assert.ok(incChart2.data.patient.alerts.includes('Exposição perinatal ao HIV'));
    assert.ok(incChart2.data.auditLogs.some((l) => l.entityType === 'patient' && l.action === 'UPDATE' && l.changedFields.maeVDRL));

    // Verificação de headers anti-clonagem / clickjacking / CSP e separação público vs autenticado
    const secRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(secRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(secRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(secRes.headers.get('x-powered-by'), null);
    assert.ok((secRes.headers.get('content-security-policy') || '').includes("frame-ancestors 'none'"));

    const pubHtml = await (await fetch(`${baseUrl}/`)).text();
    assert.ok(!pubHtml.includes('evolutionForm'), 'Página pública não deve vazar formulário clínico');
    assert.ok(!pubHtml.includes('calculatorsModal'), 'Página pública não deve vazar calculadoras');

    const blockedWs = await fetch(`${baseUrl}/workspace.html`);
    assert.equal(blockedWs.status, 404);
    const blockedAppJs = await fetch(`${baseUrl}/js/app.js`);
    assert.equal(blockedAppJs.status, 404);

    const unauthTpl = await fetch(`${baseUrl}/api/app-shell/template`);
    assert.equal(unauthTpl.status, 401);
    const unauthBundle = await fetch(`${baseUrl}/api/app-shell/bundle.js`);
    assert.equal(unauthBundle.status, 401);

    const authTpl = await fetch(`${baseUrl}/api/app-shell/template`, {
        headers: { cookie: docCookie }
    });
    assert.equal(authTpl.status, 200);
    assert.equal(authTpl.headers.get('cache-control'), 'no-store');
    const authTplText = await authTpl.text();
    assert.ok(authTplText.includes('evolutionForm'));

    const authBundle = await fetch(`${baseUrl}/api/app-shell/bundle.js`, {
        headers: { cookie: docCookie }
    });
    assert.equal(authBundle.status, 200);
    assert.equal(authBundle.headers.get('cache-control'), 'no-store');

    // Perfil: edição permitida de e-mail/telefone e bloqueio estrito de Nome/CRM/Matrícula
    const lockAttempt = await reqJson('/api/auth/profile', {
        method: 'PATCH',
        cookie: docCookie,
        body: { name: 'Outro Nome Qualquer', crm: '999999' }
    });
    assert.equal(lockAttempt.status, 403);

    const profUpdate = await reqJson('/api/auth/profile', {
        method: 'PATCH',
        cookie: docCookie,
        body: { email: 'dra.ana.novo@tomped.local', phone: '(85) 99888-7766' }
    });
    assert.equal(profUpdate.status, 200);
    assert.equal(profUpdate.data.user.email, 'dra.ana.novo@tomped.local');
    assert.equal(profUpdate.data.user.phone, '(85) 99888-7766');

    assert.ok(authTplText.includes('btnViewGrid'));
    assert.ok(authTplText.includes('btnViewTable'));
    assert.ok(authTplText.includes('btnOpenDeleteGroup'));
    assert.ok(authTplText.includes('btnOpenLeaveGroup'));
    assert.ok(authTplText.includes('leaveGroupModal'));
    assert.ok(authTplText.includes('proSeatSummaryBox'));
    assert.ok(authTplText.includes('deleteGroupModal'));

    // Exclusão de grupo pelo criador preservando histórico no banco (LGPD)
    const stuLogin = await reqJson('/api/auth/login', {
        method: 'POST',
        body: { email: 'pedro@test.local', password: 'password123' }
    });
    assert.equal(stuLogin.status, 200);
    const stuCookie = stuLogin.cookie;

    const delInvRes = await reqJson(`/api/groups/${groupId}/invites`, {
        method: 'POST',
        cookie: docCookie,
        body: { assignedRole: 'student', label: 'Convite Antes Delete', expiresInDays: 7 }
    });
    assert.equal(delInvRes.status, 201);
    const delToken = delInvRes.data.invite.token;

    const beforePatCount = (await query('SELECT COUNT(*)::int AS total FROM patients WHERE group_id = $1', [groupId])).rows[0].total;
    const beforeEvoCount = (await query('SELECT COUNT(*)::int AS total FROM evolutions WHERE group_id = $1', [groupId])).rows[0].total;
    const beforeAuditCount = (await query('SELECT COUNT(*)::int AS total FROM evolution_audit_logs WHERE group_id = $1', [groupId])).rows[0].total;
    assert.ok(beforePatCount >= 1 && beforeEvoCount >= 1 && beforeAuditCount >= 1);

    const nonOwnerDelete = await reqJson(`/api/groups/${groupId}`, {
        method: 'DELETE',
        cookie: stuCookie
    });
    assert.equal(nonOwnerDelete.status, 403);

    const ownerDelete = await reqJson(`/api/groups/${groupId}`, {
        method: 'DELETE',
        cookie: docCookie
    });
    assert.equal(ownerDelete.status, 200);
    assert.equal(ownerDelete.data.ok, true);
    assert.equal(ownerDelete.data.preservedForLgpd, true);

    const groupsAfterDoc = await reqJson('/api/groups', { cookie: docCookie });
    assert.equal(groupsAfterDoc.status, 200);
    assert.ok(!groupsAfterDoc.data.groups.some((g) => g.id === groupId));

    const groupsAfterStu = await reqJson('/api/groups', { cookie: stuCookie });
    assert.equal(groupsAfterStu.status, 200);
    assert.ok(!groupsAfterStu.data.groups.some((g) => g.id === groupId));

    const deletedDetailAttempt = await reqJson(`/api/groups/${groupId}`, { cookie: docCookie });
    assert.equal(deletedDetailAttempt.status, 403);

    const deletedInvitePreview = await reqJson(`/api/invites/${delToken}`);
    assert.equal(deletedInvitePreview.status, 200);
    assert.equal(deletedInvitePreview.data.invite.valid, false);

    const deletedInviteAccept = await reqJson(`/api/invites/${delToken}/accept`, {
        method: 'POST',
        cookie: docCookie
    });
    assert.equal(deletedInviteAccept.status, 410);

    const grpRow = (await query('SELECT deleted_at, deleted_by FROM groups WHERE id = $1', [groupId])).rows[0];
    assert.ok(grpRow.deleted_at, 'deleted_at deve estar preenchido no banco');
    assert.ok(grpRow.deleted_by, 'deleted_by deve estar preenchido no banco');

    const afterPatCount = (await query('SELECT COUNT(*)::int AS total FROM patients WHERE group_id = $1', [groupId])).rows[0].total;
    const afterEvoCount = (await query('SELECT COUNT(*)::int AS total FROM evolutions WHERE group_id = $1', [groupId])).rows[0].total;
    const afterAuditCount = (await query('SELECT COUNT(*)::int AS total FROM evolution_audit_logs WHERE group_id = $1', [groupId])).rows[0].total;
    assert.equal(afterPatCount, beforePatCount, 'Pacientes devem permanecer salvos no banco por LGPD');
    assert.equal(afterEvoCount, beforeEvoCount, 'Evoluções devem permanecer salvas no banco por LGPD');
    assert.equal(afterAuditCount, beforeAuditCount, 'Logs de auditoria devem permanecer salvos no banco por LGPD');

    const billingAfterDelete = await reqJson('/api/billing/plans', { cookie: docCookie });
    assert.equal(billingAfterDelete.status, 200);
    assert.equal(billingAfterDelete.data.usage.ownedGroups, 0);
});

test('Regras de limites dos planos Gratuito, Pro e Centro de Neonatologia', async () => {
    const docReg = await registerAndActivate({
        roleType: 'doctor',
        name: 'Dr. Marcos Planos',
        email: 'marcos.planos@test.local',
        phone: '(85) 99811-0000',
        password: 'password123',
        crm: '77889',
        crmUf: 'CE',
        lgpdAccepted: true
    });
    const docCookie = docReg.cookie;

    // 1. Verificar tabela de limites em /api/billing/plans
    const plansRes = await reqJson('/api/billing/plans', { cookie: docCookie });
    assert.equal(plansRes.status, 200);
    const byId = Object.fromEntries(plansRes.data.plans.map((p) => [p.id, p]));
    assert.equal(byId.free.maxOwnedGroups, 1);
    assert.equal(byId.free.maxMembersPerGroup, 5);
    assert.equal(byId.free.maxActivePatientsPerGroup, 2);
    assert.equal(byId.free.maxEvolutionsPerPatient, 2);
    assert.equal(byId.free.maxEditsPerEvolution, 2);

    assert.equal(byId.pro.maxOwnedGroups, 2);
    assert.equal(byId.pro.maxMembersPerGroup, 50);
    assert.equal(byId.pro.maxActivePatientsPerGroup, 50);
    assert.equal(byId.pro.maxEvolutionsPerPatient, null);
    assert.equal(byId.pro.maxEditsPerEvolution, null);

    assert.equal(byId.ward.maxOwnedGroups, null);
    assert.equal(byId.ward.maxMembersPerGroup, null);
    assert.equal(byId.ward.maxActivePatientsPerGroup, null);
    assert.equal(byId.ward.maxEvolutionsPerPatient, null);
    assert.equal(byId.ward.maxEditsPerEvolution, null);

    // 2. Plano Gratuito: máximo 1 grupo próprio
    const g1Res = await reqJson('/api/groups', {
        method: 'POST',
        cookie: docCookie,
        body: { name: 'Gratuito Ala 1' }
    });
    assert.equal(g1Res.status, 201);
    const g1Id = g1Res.data.group.id;

    const g2Blocked = await reqJson('/api/groups', {
        method: 'POST',
        cookie: docCookie,
        body: { name: 'Gratuito Ala 2' }
    });
    assert.equal(g2Blocked.status, 402);
    assert.equal(g2Blocked.data.code, 'PLAN_LIMIT_REACHED');

    // 3. Plano Gratuito: máximo 5 pessoas no grupo (criador + 4 convidados)
    const invRes = await reqJson(`/api/groups/${g1Id}/invites`, {
        method: 'POST',
        cookie: docCookie,
        body: { assignedRole: 'student', label: 'Turma Free' }
    });
    assert.equal(invRes.status, 201);
    const invToken = invRes.data.invite.token;

    const memberCookies = [];
    for (let i = 1; i <= 5; i += 1) {
        const stu = await registerAndActivate({
            roleType: 'student',
            name: `Aluno Plano ${i}`,
            email: `aluno.plano.${i}@test.local`,
            phone: `(85) 99100-000${i}`,
            password: 'password123',
            matricula: `2026000${i}`,
            institution: 'UFC',
            lgpdAccepted: true
        });
        memberCookies.push(stu.cookie);
    }

    for (let i = 0; i < 4; i += 1) {
        const acc = await reqJson(`/api/invites/${invToken}/accept`, {
            method: 'POST',
            cookie: memberCookies[i]
        });
        assert.equal(acc.status, 200);
    }

    // 6ª pessoa no grupo (5º convidado) deve ser bloqueada no Gratuito
    const acc6Blocked = await reqJson(`/api/invites/${invToken}/accept`, {
        method: 'POST',
        cookie: memberCookies[4]
    });
    assert.equal(acc6Blocked.status, 402);
    assert.equal(acc6Blocked.data.code, 'PLAN_LIMIT_REACHED');

    const newInvBlocked = await reqJson(`/api/groups/${g1Id}/invites`, {
        method: 'POST',
        cookie: docCookie,
        body: { assignedRole: 'student' }
    });
    assert.equal(newInvBlocked.status, 402);
    assert.equal(newInvBlocked.data.code, 'PLAN_LIMIT_REACHED');

    // 4. Plano Gratuito: máximo 2 leitos ativos
    const pat1Res = await reqJson(`/api/groups/${g1Id}/patients`, {
        method: 'POST',
        cookie: docCookie,
        body: {
            leito: 'L1',
            nome: 'RN Limite 1',
            staticData: { pn: '3100', hdIdade: 'RNT', hdPeso: 'AIG', hdSexo: 'MASCULINO' },
            initialEvolution: { pesoHoje: 3050, evolucao: 'Evo 1 inicial', exameFisico: 'REG', conduta: 'Observar' }
        }
    });
    assert.equal(pat1Res.status, 201);
    const pat1Id = pat1Res.data.patient.id;

    const pat2Res = await reqJson(`/api/groups/${g1Id}/patients`, {
        method: 'POST',
        cookie: docCookie,
        body: { leito: 'L2', nome: 'RN Limite 2' }
    });
    assert.equal(pat2Res.status, 201);
    const pat2Id = pat2Res.data.patient.id;

    const pat3Blocked = await reqJson(`/api/groups/${g1Id}/patients`, {
        method: 'POST',
        cookie: docCookie,
        body: { leito: 'L3', nome: 'RN Limite 3' }
    });
    assert.equal(pat3Blocked.status, 402);
    assert.equal(pat3Blocked.data.code, 'PLAN_LIMIT_REACHED');

    // Dar alta no L2 permite admitir L3, mas reabrir L2 estoura o limite de 2 leitos ativos
    const altaRes = await reqJson(`/api/patients/${pat2Id}`, {
        method: 'PATCH',
        cookie: docCookie,
        body: { status: 'alta' }
    });
    assert.equal(altaRes.status, 200);

    const pat3AfterAlta = await reqJson(`/api/groups/${g1Id}/patients`, {
        method: 'POST',
        cookie: docCookie,
        body: { leito: 'L3', nome: 'RN Limite 3' }
    });
    assert.equal(pat3AfterAlta.status, 201);

    const reopenBlocked = await reqJson(`/api/patients/${pat2Id}`, {
        method: 'PATCH',
        cookie: docCookie,
        body: { status: 'internado' }
    });
    assert.equal(reopenBlocked.status, 402);
    assert.equal(reopenBlocked.data.code, 'PLAN_LIMIT_REACHED');

    // 5. Plano Gratuito: máximo 2 evoluções por paciente e 2 edições por evolução
    const freeEvo2 = await reqJson(`/api/patients/${pat1Id}/evolutions`, {
        method: 'POST',
        cookie: docCookie,
        body: { pesoHoje: 3060, evolucao: 'Evo 2', exameFisico: 'Normal', conduta: 'Manter' }
    });
    assert.equal(freeEvo2.status, 201);
    const freeEvo2Id = freeEvo2.data.evolution.id;

    const freeEvo3Blocked = await reqJson(`/api/patients/${pat1Id}/evolutions`, {
        method: 'POST',
        cookie: docCookie,
        body: { pesoHoje: 3070, evolucao: 'Evo 3 indevida', exameFisico: 'Normal', conduta: 'Manter' }
    });
    assert.equal(freeEvo3Blocked.status, 402);
    assert.equal(freeEvo3Blocked.data.code, 'PLAN_LIMIT_REACHED');

    const edit1 = await reqJson(`/api/evolutions/${freeEvo2Id}`, {
        method: 'PATCH',
        cookie: docCookie,
        body: { pesoHoje: 3065, evolucao: 'Evo 2 editada 1x', exameFisico: 'Normal', conduta: 'Manter' }
    });
    assert.equal(edit1.status, 200);

    const edit2 = await reqJson(`/api/evolutions/${freeEvo2Id}`, {
        method: 'PATCH',
        cookie: docCookie,
        body: { pesoHoje: 3068, evolucao: 'Evo 2 editada 2x', exameFisico: 'Normal', conduta: 'Manter' }
    });
    assert.equal(edit2.status, 200);

    const edit3Blocked = await reqJson(`/api/evolutions/${freeEvo2Id}`, {
        method: 'PATCH',
        cookie: docCookie,
        body: { pesoHoje: 3072, evolucao: 'Evo 2 editada 3x', exameFisico: 'Normal', conduta: 'Manter' }
    });
    assert.equal(edit3Blocked.status, 402);
    assert.equal(edit3Blocked.data.code, 'PLAN_LIMIT_REACHED');

    const chartFree = await reqJson(`/api/patients/${pat1Id}`, { cookie: docCookie });
    assert.equal(chartFree.status, 200);
    const evoRow = chartFree.data.evolutions.find((e) => e.id === freeEvo2Id);
    assert.equal(evoRow.editCount, 2);
    assert.equal(evoRow.maxEditsPerEvolution, 2);
    assert.equal(evoRow.canEditToday, false);

    // 6. Upgrade para Médico / Preceptor Pro: 2 grupos, 50 pessoas, 50 leitos, dono + 2 membros escolhidos (contando todos os grupos) ilimitados
    const upPro = await reqJson('/api/billing/checkout', {
        method: 'POST',
        cookie: docCookie,
        body: { planTier: 'pro' }
    });
    assert.equal(upPro.status, 200);
    assert.equal(upPro.data.plan.maxProUnlimitedMembers, 2);

    const g2ProRes = await reqJson('/api/groups', {
        method: 'POST',
        cookie: docCookie,
        body: { name: 'Pro Ala 2' }
    });
    assert.equal(g2ProRes.status, 201);
    const g2Id = g2ProRes.data.group.id;

    const g3ProBlocked = await reqJson('/api/groups', {
        method: 'POST',
        cookie: docCookie,
        body: { name: 'Pro Ala 3' }
    });
    assert.equal(g3ProBlocked.status, 402);
    assert.equal(g3ProBlocked.data.code, 'PLAN_LIMIT_REACHED');

    // Agora a 6ª pessoa consegue entrar no grupo 1 (limite Pro = 50 por grupo)
    const acc6Pro = await reqJson(`/api/invites/${invToken}/accept`, {
        method: 'POST',
        cookie: memberCookies[4]
    });
    assert.equal(acc6Pro.status, 200);

    // Dono Pro tem evoluções e edições ilimitadas desde já
    const proPatId = pat3AfterAlta.data.patient.id;
    const proEvo1 = await reqJson(`/api/patients/${proPatId}/evolutions`, {
        method: 'POST',
        cookie: docCookie,
        body: { pesoHoje: 3100, evolucao: 'Pro Evo 1', exameFisico: 'Normal', conduta: 'Manter' }
    });
    assert.equal(proEvo1.status, 201);
    const proEvo2 = await reqJson(`/api/patients/${proPatId}/evolutions`, {
        method: 'POST',
        cookie: docCookie,
        body: { pesoHoje: 3110, evolucao: 'Pro Evo 2', exameFisico: 'Normal', conduta: 'Manter' }
    });
    assert.equal(proEvo2.status, 201);
    const proEvo3Doc = await reqJson(`/api/patients/${proPatId}/evolutions`, {
        method: 'POST',
        cookie: docCookie,
        body: { pesoHoje: 3120, evolucao: 'Pro Evo 3 dono ilimitado', exameFisico: 'Normal', conduta: 'Manter' }
    });
    assert.equal(proEvo3Doc.status, 201);

    const proEditOwner3 = await reqJson(`/api/evolutions/${freeEvo2Id}`, {
        method: 'PATCH',
        cookie: docCookie,
        body: { pesoHoje: 3080, evolucao: 'Editado após upgrade p/ Pro pelo dono', exameFisico: 'Normal', conduta: 'Alta' }
    });
    assert.equal(proEditOwner3.status, 200);

    // Membro comum no grupo Pro (sem assento escolhido) fica limitado a 2 evoluções/paciente e 2 edições/evolução
    const m0Evo1 = await reqJson(`/api/patients/${proPatId}/evolutions`, {
        method: 'POST',
        cookie: memberCookies[0],
        body: { pesoHoje: 3121, evolucao: 'Membro comum evo 1', exameFisico: 'Normal', conduta: 'Manter' }
    });
    assert.equal(m0Evo1.status, 201);
    const m0Evo1Id = m0Evo1.data.evolution.id;

    const m0Evo2 = await reqJson(`/api/patients/${proPatId}/evolutions`, {
        method: 'POST',
        cookie: memberCookies[0],
        body: { pesoHoje: 3122, evolucao: 'Membro comum evo 2', exameFisico: 'Normal', conduta: 'Manter' }
    });
    assert.equal(m0Evo2.status, 201);

    const m0Evo3Blocked = await reqJson(`/api/patients/${proPatId}/evolutions`, {
        method: 'POST',
        cookie: memberCookies[0],
        body: { pesoHoje: 3123, evolucao: 'Membro comum evo 3 bloqueada', exameFisico: 'Normal', conduta: 'Manter' }
    });
    assert.equal(m0Evo3Blocked.status, 402);
    assert.equal(m0Evo3Blocked.data.code, 'PLAN_LIMIT_REACHED');

    for (let i = 1; i <= 2; i += 1) {
        const okEdit = await reqJson(`/api/evolutions/${m0Evo1Id}`, {
            method: 'PATCH',
            cookie: memberCookies[0],
            body: { pesoHoje: 3121 + i, evolucao: `Membro comum edit ${i}`, exameFisico: 'Normal', conduta: 'Manter' }
        });
        assert.equal(okEdit.status, 200);
    }
    const m0Edit3Blocked = await reqJson(`/api/evolutions/${m0Evo1Id}`, {
        method: 'PATCH',
        cookie: memberCookies[0],
        body: { pesoHoje: 3129, evolucao: 'Membro comum edit 3 bloqueada', exameFisico: 'Normal', conduta: 'Manter' }
    });
    assert.equal(m0Edit3Blocked.status, 402);
    assert.equal(m0Edit3Blocked.data.code, 'PLAN_LIMIT_REACHED');

    // Dono escolhe até 2 membros com acesso ilimitado (contando todos os grupos do dono!)
    const g2Inv = await reqJson(`/api/groups/${g2Id}/invites`, {
        method: 'POST',
        cookie: docCookie,
        body: { assignedRole: 'student', label: 'Ala 2' }
    });
    assert.equal(g2Inv.status, 201);
    const accG2M1 = await reqJson(`/api/invites/${g2Inv.data.invite.token}/accept`, {
        method: 'POST',
        cookie: memberCookies[1]
    });
    assert.equal(accG2M1.status, 200);

    const g1DetailPre = await reqJson(`/api/groups/${g1Id}`, { cookie: docCookie });
    const g2DetailPre = await reqJson(`/api/groups/${g2Id}`, { cookie: docCookie });
    const g1Students = g1DetailPre.data.members.filter((m) => m.memberRole !== 'owner');
    const g2Member1 = g2DetailPre.data.members.find((m) => m.memberRole !== 'owner');
    const mem0Id = g1Students[0].membershipId;
    const mem2Id = g1Students[2].membershipId;
    const mem3Id = g1Students[3].membershipId;

    // 1º assento no grupo 1 (member[0])
    const grantSeat1 = await reqJson(`/api/groups/${g1Id}/members/${mem0Id}`, {
        method: 'PATCH',
        cookie: docCookie,
        body: { proUnlimitedAccess: true }
    });
    assert.equal(grantSeat1.status, 200);
    assert.equal(grantSeat1.data.proUnlimitedAccess, true);

    // Agora member[0] passa a ter evoluções e edições ilimitadas igual ao dono!
    const m0Evo3AfterGrant = await reqJson(`/api/patients/${proPatId}/evolutions`, {
        method: 'POST',
        cookie: memberCookies[0],
        body: { pesoHoje: 3130, evolucao: 'Membro escolhido Pro evo 3 liberada', exameFisico: 'Normal', conduta: 'Manter' }
    });
    assert.equal(m0Evo3AfterGrant.status, 201);

    const m0Edit3AfterGrant = await reqJson(`/api/evolutions/${m0Evo1Id}`, {
        method: 'PATCH',
        cookie: memberCookies[0],
        body: { pesoHoje: 3131, evolucao: 'Membro escolhido Pro edit 3 liberada', exameFisico: 'Normal', conduta: 'Manter' }
    });
    assert.equal(m0Edit3AfterGrant.status, 200);

    // 2º assento no grupo 2 (member[1] em OUTRO grupo do mesmo dono -> total global = 2/2)
    const grantSeat2 = await reqJson(`/api/groups/${g2Id}/members/${g2Member1.membershipId}`, {
        method: 'PATCH',
        cookie: docCookie,
        body: { proUnlimitedAccess: true }
    });
    assert.equal(grantSeat2.status, 200);

    const g1AfterTwoSeats = await reqJson(`/api/groups/${g1Id}`, { cookie: docCookie });
    assert.equal(g1AfterTwoSeats.data.group.proSeatUsage.used, 2);
    assert.equal(g1AfterTwoSeats.data.group.proSeatUsage.max, 2);
    assert.equal(g1AfterTwoSeats.data.group.proSeatUsage.inOtherGroups, 1);

    // 3º membro distinto no grupo 1 é bloqueado pois já existem 2 contando todos os grupos
    const seat3Blocked = await reqJson(`/api/groups/${g1Id}/members/${mem2Id}`, {
        method: 'PATCH',
        cookie: docCookie,
        body: { proUnlimitedAccess: true }
    });
    assert.equal(seat3Blocked.status, 402);
    assert.equal(seat3Blocked.data.code, 'PLAN_LIMIT_REACHED');

    // Dono tira acesso do member[0] e escolhe member[2] no lugar ("tirar e escolher novamente")
    const revokeSeat1 = await reqJson(`/api/groups/${g1Id}/members/${mem0Id}`, {
        method: 'PATCH',
        cookie: docCookie,
        body: { proUnlimitedAccess: false }
    });
    assert.equal(revokeSeat1.status, 200);

    const grantSeat3 = await reqJson(`/api/groups/${g1Id}/members/${mem2Id}`, {
        method: 'PATCH',
        cookie: docCookie,
        body: { proUnlimitedAccess: true }
    });
    assert.equal(grantSeat3.status, 200);

    // Botão "Sair do Grupo": membro voluntariamente sai, some dos grupos ativos e libera o assento Pro
    const ownerLeaveBlocked = await reqJson(`/api/groups/${g1Id}/leave`, {
        method: 'POST',
        cookie: docCookie
    });
    assert.equal(ownerLeaveBlocked.status, 400);

    const mem2Leave = await reqJson(`/api/groups/${g1Id}/leave`, {
        method: 'POST',
        cookie: memberCookies[2]
    });
    assert.equal(mem2Leave.status, 200);

    const groupsAfterLeave = await reqJson('/api/groups', { cookie: memberCookies[2] });
    assert.ok(!groupsAfterLeave.data.groups.some((g) => g.id === g1Id));

    // Como member[2] saiu, vaga foi liberada na hora e dono pode escolher member[3]!
    const grantAfterLeave = await reqJson(`/api/groups/${g1Id}/members/${mem3Id}`, {
        method: 'PATCH',
        cookie: docCookie,
        body: { proUnlimitedAccess: true }
    });
    assert.equal(grantAfterLeave.status, 200);

    // 7. Upgrade para Centro de Neonatologia: grupos, leitos, pessoas, evoluções e edições totalmente ilimitados
    const upWard = await reqJson('/api/billing/checkout', {
        method: 'POST',
        cookie: docCookie,
        body: { planTier: 'ward' }
    });
    assert.equal(upWard.status, 200);

    const g3Ward = await reqJson('/api/groups', {
        method: 'POST',
        cookie: docCookie,
        body: { name: 'Centro Neo 3' }
    });
    assert.equal(g3Ward.status, 201);

    const wardEvo5 = await reqJson(`/api/patients/${proPatId}/evolutions`, {
        method: 'POST',
        cookie: docCookie,
        body: { pesoHoje: 3130, evolucao: 'Centro Neo Evo 5 sem limite', exameFisico: 'Normal', conduta: 'Alta' }
    });
    assert.equal(wardEvo5.status, 201);

    const wardEdit4 = await reqJson(`/api/evolutions/${freeEvo2Id}`, {
        method: 'PATCH',
        cookie: docCookie,
        body: { pesoHoje: 3085, evolucao: 'Editado após upgrade p/ Centro Neo', exameFisico: 'Normal', conduta: 'Alta' }
    });
    assert.equal(wardEdit4.status, 200);
});

test('Bloqueia armazenamento local em disco quando DATABASE_URL do Neon está ausente', () => {
    let stderr = '';
    let status = 0;
    try {
        execFileSync(
            process.execPath,
            ['-e', "require('./src/server/db').initDb().catch((e) => { console.error(e.message); process.exit(2); });"],
            {
                cwd: process.cwd(),
                env: { ...process.env, DATABASE_URL: '', PGLITE_DATA_DIR: '' },
                encoding: 'utf8'
            }
        );
    } catch (err) {
        status = err.status;
        stderr = err.stderr || '';
    }
    assert.equal(status, 2);
    assert.ok(stderr.includes('DATABASE_URL não configurada'));
});

test('Backup completo imutável no banco: inscrição, perfil, grupos, leitos, pacientes e evoluções', async () => {
    const reg = await registerAndActivate({
        roleType: 'doctor',
        name: 'Dra. Helena Backup',
        email: 'helena.backup@test.local',
        phone: '(85) 99777-8888',
        password: 'password123',
        crm: '44556',
        crmUf: 'CE',
        rqe: '1122',
        lgpdAccepted: true
    });
    const cookie = reg.cookie;
    const userId = reg.data.user.id;

    // Atualizar perfil -> gera backup PROFILE_UPDATE
    const profPatch = await reqJson('/api/auth/profile', {
        method: 'PATCH',
        cookie,
        body: { email: 'helena.backup2@test.local', phone: '(85) 99777-9999', rqe: '3344' }
    });
    assert.equal(profPatch.status, 200);

    // Criar grupo, admitir paciente no leito 5.1, mover para leito 5.2, evoluir e editar
    const grp = await reqJson('/api/groups', {
        method: 'POST',
        cookie,
        body: { name: 'UTIN Backup', hospitalName: 'Hospital Backup', sectorType: 'utin' }
    });
    assert.equal(grp.status, 201);
    const groupId = grp.data.group.id;

    const pat = await reqJson(`/api/groups/${groupId}/patients`, {
        method: 'POST',
        cookie,
        body: {
            leito: '5.1',
            nome: 'RN Backup Teste',
            staticData: { pn: '2950', hdIdade: 'RNT', hdPeso: 'AIG', hdSexo: 'FEMININO' },
            initialEvolution: { pesoHoje: 2900, evolucao: 'Admissão inicial backup', exameFisico: 'REG', conduta: 'Observar' }
        }
    });
    assert.equal(pat.status, 201);
    const patId = pat.data.patient.id;
    const evo1Id = pat.data.evolution.id;

    // Mudar leito 5.1 -> 5.2
    const moveBed = await reqJson(`/api/patients/${patId}`, {
        method: 'PATCH',
        cookie,
        body: { leito: '5.2' }
    });
    assert.equal(moveBed.status, 200);

    // Editar evolução -> gera backup EVOLUTION_UPDATE
    const editEvo = await reqJson(`/api/evolutions/${evo1Id}`, {
        method: 'PATCH',
        cookie,
        body: { leito: '5.2', pesoHoje: 2910, evolucao: 'Evolução atualizada backup', exameFisico: 'Corado', conduta: 'Manter' }
    });
    assert.equal(editEvo.status, 200);

    // Exportar dossiê completo do grupo (JSON + CSV)
    const groupExport = await reqJson(`/api/groups/${groupId}/audit-export?format=json`, { cookie });
    assert.equal(groupExport.status, 200);
    assert.ok(groupExport.data.members.some((m) => m.email === 'helena.backup2@test.local'));
    assert.ok(groupExport.data.patients.some((p) => p.leito === '5.2' && p.nome === 'RN Backup Teste'));
    assert.ok(groupExport.data.evolutions.some((e) => e.id === evo1Id));
    const grpActions = groupExport.data.backupRecords.map((b) => b.action);
    assert.ok(grpActions.includes('GROUP_CREATE'));
    assert.ok(grpActions.includes('PATIENT_ADMIT'));
    assert.ok(grpActions.includes('PATIENT_UPDATE'));
    assert.ok(grpActions.includes('EVOLUTION_CREATE'));
    assert.ok(grpActions.includes('EVOLUTION_UPDATE'));

    const csvRes = await fetch(`${baseUrl}/api/groups/${groupId}/audit-export?format=csv`, {
        headers: { Cookie: cookie }
    });
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(csvText.includes('RN Backup Teste'));
    assert.ok(csvText.includes('5.2'));

    // Deletar grupo (LGPD) -> backup completo continua íntegro em activity_backups
    const delGrp = await reqJson(`/api/groups/${groupId}`, { method: 'DELETE', cookie });
    assert.equal(delGrp.status, 200);

    // Baixar backup pessoal completo (/api/backup/my-history)
    const myBackup = await reqJson('/api/backup/my-history', { cookie });
    assert.equal(myBackup.status, 200);
    assert.equal(myBackup.data.user.email, 'helena.backup2@test.local');
    assert.ok(myBackup.data.patientsInteracted.some((p) => p.id === patId));
    assert.ok(myBackup.data.evolutionsAuthored.some((e) => e.id === evo1Id));

    const myActions = myBackup.data.activityBackups.map((b) => b.action);
    assert.ok(myActions.includes('REGISTER'));
    assert.ok(myActions.includes('PROFILE_UPDATE'));
    assert.ok(myActions.includes('GROUP_CREATE'));
    assert.ok(myActions.includes('PATIENT_ADMIT'));
    assert.ok(myActions.includes('PATIENT_UPDATE'));
    assert.ok(myActions.includes('EVOLUTION_CREATE'));
    assert.ok(myActions.includes('EVOLUTION_UPDATE'));
    assert.ok(myActions.includes('GROUP_DELETE'));

    // Garantir que nenhuma senha/hash foi gravada em activity_backups
    const rawBackupRows = await query('SELECT actor_snapshot::text AS a, snapshot_data::text AS s FROM activity_backups WHERE actor_user_id = $1', [userId]);
    assert.ok(rawBackupRows.rows.length >= 8);
    for (const r of rawBackupRows.rows) {
        assert.ok(!r.a.includes('password123') && !r.s.includes('password123'));
        assert.ok(!r.a.includes('password_hash') && !r.s.includes('password_hash'));
    }

    const bedUpdateRow = myBackup.data.activityBackups.find((b) => b.action === 'PATIENT_UPDATE');
    assert.equal(bedUpdateRow.snapshot_data.before.leito, '5.1');
    assert.equal(bedUpdateRow.snapshot_data.after.leito, '5.2');
});

test('Segurança e Criptografia: AES-256-GCM no banco, rotação token_version, CSRF, billing fail-closed e CSV seguro', async () => {
    // 1. Cadastrar e ativar usuário e criar grupo + paciente + evolução com texto sensível
    const reg = await registerAndActivate({
        roleType: 'doctor',
        name: 'Dr. Security Guard',
        email: 'secguard@test.local',
        phone: '(11) 98888-7777',
        password: 'password123',
        crm: '99123',
        crmUf: 'SP',
        rqe: '4455',
        lgpdAccepted: true
    });
    const oldCookie = reg.cookie;
    const userId = reg.data.user.id;

    const grp = await reqJson('/api/groups', {
        method: 'POST',
        cookie: oldCookie,
        body: { name: 'UTIN Blindagem', hospitalName: 'Hospital Seguro', sectorType: 'utin' }
    });
    assert.equal(grp.status, 201);

    const sensitivePatientName = '=CMD|SecretRN Sigiloso';
    const sensitiveEvoText = 'Evolucao sigilosa neonatal XYZ-987';
    const yesterdayIso = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 10);
    const pat = await reqJson(`/api/groups/${grp.data.group.id}/patients`, {
        method: 'POST',
        cookie: oldCookie,
        body: {
            leito: '9.9',
            nome: sensitivePatientName,
            staticData: {
                dataNasc: yesterdayIso,
                horaNasc: '08:00',
                pn: '3100',
                hdIdade: 'RNT',
                hdPeso: 'AIG',
                hdSexo: 'MASCULINO'
            },
            initialEvolution: { pesoHoje: 3050, evolucao: sensitiveEvoText, exameFisico: 'CORADO', conduta: 'VIGILAR' }
        }
    });
    assert.equal(pat.status, 201);

    // (a) Verificar diretamente no SQL que colunas sensíveis estão criptografadas (enc:v1:) e NÃO em texto puro
    const rawUserRes = await query('SELECT name, email, email_hash, phone, crm, rqe FROM users WHERE id = $1', [userId]);
    const rawUser = rawUserRes.rows[0];
    assert.ok(String(rawUser.name).startsWith('enc:v1:'));
    assert.ok(String(rawUser.email).startsWith('enc:v1:'));
    assert.ok(String(rawUser.phone).startsWith('enc:v1:'));
    assert.ok(String(rawUser.crm).startsWith('enc:v1:'));
    assert.ok(String(rawUser.rqe).startsWith('enc:v1:'));
    assert.equal(String(rawUser.email_hash).length, 64);
    assert.ok(!String(rawUser.email).includes('secguard@test.local'));
    assert.ok(!String(rawUser.name).includes('Security Guard'));

    const rawPatRes = await query('SELECT leito, nome, static_data::text AS sd FROM patients WHERE id = $1', [pat.data.patient.id]);
    assert.ok(String(rawPatRes.rows[0].leito).startsWith('enc:v1:'));
    assert.ok(String(rawPatRes.rows[0].nome).startsWith('enc:v1:'));
    assert.ok(rawPatRes.rows[0].sd.includes('enc:v1:'));
    assert.ok(!rawPatRes.rows[0].nome.includes('SecretRN'));
    assert.ok(!rawPatRes.rows[0].sd.includes('3100'));

    const rawEvoRes = await query('SELECT author_name, hv_label, clinical_data::text AS cd, generated_text FROM evolutions WHERE id = $1', [pat.data.evolution.id]);
    assert.ok(String(rawEvoRes.rows[0].author_name).startsWith('enc:v1:'));
    assert.ok(String(rawEvoRes.rows[0].hv_label).startsWith('enc:v1:'));
    assert.ok(String(rawEvoRes.rows[0].generated_text).startsWith('enc:v1:'));
    assert.ok(rawEvoRes.rows[0].cd.includes('enc:v1:'));
    assert.ok(!rawEvoRes.rows[0].generated_text.includes('XYZ-987'));
    assert.ok(!rawEvoRes.rows[0].cd.includes('XYZ-987'));

    const rawBackupRes = await query(
        'SELECT actor_name, actor_email, patient_name, leito, snapshot_data::text AS sd FROM activity_backups WHERE patient_id = $1',
        [pat.data.patient.id]
    );
    assert.ok(rawBackupRes.rows.length >= 2);
    for (const r of rawBackupRes.rows) {
        assert.ok(String(r.actor_name).startsWith('enc:v1:'));
        assert.ok(String(r.actor_email).startsWith('enc:v1:'));
        assert.ok(String(r.patient_name).startsWith('enc:v1:'));
        assert.ok(String(r.leito).startsWith('enc:v1:'));
        assert.ok(r.sd.includes('enc:v1:'));
        assert.ok(!r.patient_name.includes('SecretRN'));
        assert.ok(!r.sd.includes('XYZ-987'));
    }

    // Verificar também CSV formula injection neutralizado no export
    const csvRes = await fetch(`${baseUrl}/api/groups/${grp.data.group.id}/audit-export?format=csv`, {
        headers: { Cookie: oldCookie }
    });
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(csvText.includes("'=CMD|SecretRN Sigiloso"), 'Fórmula CSV deve ser neutralizada com aspa simples');

    // (b) Troca de senha rotaciona token_version e revoga sessão anterior
    const pwChange = await reqJson('/api/auth/profile', {
        method: 'PATCH',
        cookie: oldCookie,
        body: {
            currentPassword: 'password123',
            newPassword: 'newpassword456'
        }
    });
    assert.equal(pwChange.status, 200);
    const newCookie = pwChange.cookie;
    assert.ok(newCookie && newCookie !== oldCookie);

    const staleSession = await reqJson('/api/groups', { cookie: oldCookie });
    assert.equal(staleSession.status, 401);

    const activeSession = await reqJson('/api/groups', { cookie: newCookie });
    assert.equal(activeSession.status, 200);

    // (c) Bloqueio CSRF por Sec-Fetch-Site cross-site e Origin divergente
    const csrfSite = await reqJson('/api/groups', {
        method: 'POST',
        cookie: newCookie,
        headers: { 'Sec-Fetch-Site': 'cross-site' },
        body: { name: 'CSRF Group', hospitalName: 'X', sectorType: 'utin' }
    });
    assert.equal(csrfSite.status, 403);

    const csrfOrigin = await reqJson('/api/groups', {
        method: 'POST',
        cookie: newCookie,
        headers: { Origin: 'https://evil-attacker.example' },
        body: { name: 'CSRF Origin Group', hospitalName: 'X', sectorType: 'utin' }
    });
    assert.equal(csrfOrigin.status, 403);

    // (d) Webhook fail-closed sem secret (503), inválido (401), válido (200)
    const prevWebhookSecret = process.env.BILLING_WEBHOOK_SECRET;
    try {
        delete process.env.BILLING_WEBHOOK_SECRET;
        const noSecretHook = await reqJson('/api/billing/webhook', {
            method: 'POST',
            body: { userId, planTier: 'pro', status: 'active' }
        });
        assert.equal(noSecretHook.status, 503);

        process.env.BILLING_WEBHOOK_SECRET = 'webhook-super-secret-xyz';
        const badSecretHook = await reqJson('/api/billing/webhook', {
            method: 'POST',
            headers: { 'x-webhook-secret': 'wrong-secret' },
            body: { userId, planTier: 'pro', status: 'active' }
        });
        assert.equal(badSecretHook.status, 401);

        const okHook = await reqJson('/api/billing/webhook', {
            method: 'POST',
            headers: { 'x-webhook-secret': 'webhook-super-secret-xyz' },
            body: { userId, planTier: 'pro', status: 'active' }
        });
        assert.equal(okHook.status, 200);
        assert.equal(okHook.data.received, true);
    } finally {
        if (prevWebhookSecret === undefined) delete process.env.BILLING_WEBHOOK_SECRET;
        else process.env.BILLING_WEBHOOK_SECRET = prevWebhookSecret;
    }

    // (e) Checkout pago em produção rejeitado sem gateway real (402)
    const prevNodeEnv = process.env.NODE_ENV;
    const prevSandbox = process.env.ALLOW_BILLING_SANDBOX;
    try {
        process.env.NODE_ENV = 'production';
        delete process.env.ALLOW_BILLING_SANDBOX;

        const plansProd = await reqJson('/api/billing/plans', { cookie: newCookie });
        assert.equal(plansProd.status, 200);
        assert.equal(plansProd.data.sandboxMode, false);

        const checkoutProd = await reqJson('/api/billing/checkout', {
            method: 'POST',
            cookie: newCookie,
            body: { planTier: 'ward' }
        });
        assert.equal(checkoutProd.status, 402);
        assert.equal(checkoutProd.data.code, 'BILLING_GATEWAY_REQUIRED');
    } finally {
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;
        if (prevSandbox === undefined) delete process.env.ALLOW_BILLING_SANDBOX;
        else process.env.ALLOW_BILLING_SANDBOX = prevSandbox;
    }
});

function buildMpSignatureHeader({ dataId, requestId, tsSec, secret }) {
    const manifest = `id:${String(dataId).toLowerCase()};request-id:${requestId};ts:${tsSec};`;
    const v1 = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
    return `ts=${tsSec},v1=${v1}`;
}

test('Pagamentos Mercado Pago Checkout Pro: preferência, webhook HMAC-SHA256, PIX confirm, anti-fraude, idempotência e estorno', async () => {
    const userA = await registerAndActivate({
        roleType: 'doctor',
        name: 'Dra. Marina MP',
        email: 'marina.mp@test.local',
        phone: '(11) 98765-1111',
        password: 'password123',
        crm: '77112',
        crmUf: 'SP',
        lgpdAccepted: true
    });
    const userB = await registerAndActivate({
        roleType: 'doctor',
        name: 'Dr. Outro MP',
        email: 'outro.mp@test.local',
        phone: '(11) 98765-2222',
        password: 'password123',
        crm: '77113',
        crmUf: 'SP',
        lgpdAccepted: true
    });

    const prevToken = process.env.MERCADO_PAGO_ACCESS_TOKEN;
    const prevSecret = process.env.MERCADO_PAGO_WEBHOOK_SECRET;
    const prevSandbox = process.env.ALLOW_BILLING_SANDBOX;

    const paymentsDb = new Map();
    const prefsCreated = [];
    let proCheckoutId = null;
    let wardCheckoutId = null;

    try {
        process.env.MERCADO_PAGO_ACCESS_TOKEN = 'TEST-mp-access-token-sandbox-001';
        process.env.MERCADO_PAGO_WEBHOOK_SECRET = 'mp-webhook-hmac-secret-999';
        delete process.env.ALLOW_BILLING_SANDBOX;

        setMercadoPagoTransportForTests(async ({ method, path, body }) => {
            if (method === 'POST' && path === '/checkout/preferences') {
                const prefId = `pref-${prefsCreated.length + 1}`;
                prefsCreated.push({ prefId, body });
                return {
                    id: prefId,
                    init_point: `https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=${prefId}`,
                    sandbox_init_point: `https://sandbox.mercadopago.com.br/checkout/v1/redirect?pref_id=${prefId}`
                };
            }
            if (method === 'GET' && path.startsWith('/v1/payments/search')) {
                const url = new URL(`https://api.mercadopago.com${path}`);
                const ref = url.searchParams.get('external_reference');
                const matches = [...paymentsDb.values()].filter((p) => p.external_reference === ref);
                return { results: matches };
            }
            if (method === 'GET' && path.startsWith('/v1/payments/')) {
                const pid = decodeURIComponent(path.replace('/v1/payments/', ''));
                const found = paymentsDb.get(pid);
                if (!found) {
                    const err = new Error('Pagamento não encontrado');
                    err.statusCode = 404;
                    throw err;
                }
                return found;
            }
            throw new Error(`Unexpected MP transport call: ${method} ${path}`);
        });

        // 1. /api/billing/plans deve expor Mercado Pago ativo
        const plansRes = await reqJson('/api/billing/plans', { cookie: userA.cookie });
        assert.equal(plansRes.status, 200);
        assert.equal(plansRes.data.paymentProvider?.id, 'mercadopago');
        assert.equal(plansRes.data.paymentProvider?.configured, true);
        assert.equal(plansRes.data.sandboxMode, false);

        // 2. Criar preferência Checkout Pro para plano Pro (R$ 49,90)
        const chkPro = await reqJson('/api/billing/checkout', {
            method: 'POST',
            cookie: userA.cookie,
            body: { planTier: 'pro' }
        });
        assert.equal(chkPro.status, 200);
        assert.equal(chkPro.data.mode, 'mercadopago');
        assert.ok(chkPro.data.checkoutUrl.includes('sandbox.mercadopago.com.br'));
        proCheckoutId = chkPro.data.checkoutId;
        assert.equal(prefsCreated[0].body.items[0].unit_price, 49.9);
        assert.equal(prefsCreated[0].body.items[0].currency_id, 'BRL');

        // Usuário permanece Free antes da confirmação real de pagamento
        const prePlan = await reqJson('/api/billing/plans', { cookie: userA.cookie });
        assert.equal(prePlan.data.currentPlan.id, 'free');
        assert.equal(prePlan.data.pendingCheckout?.id, proCheckoutId);

        // Registrar estados simulados de pagamentos no Mercado Pago
        paymentsDb.set('100001', {
            id: 100001,
            status: 'approved',
            currency_id: 'BRL',
            transaction_amount: 1.0, // adulterado / insuficiente
            external_reference: proCheckoutId,
            payment_method_id: 'pix'
        });
        paymentsDb.set('100002', {
            id: 100002,
            status: 'pending',
            currency_id: 'BRL',
            transaction_amount: 49.9,
            external_reference: proCheckoutId,
            payment_method_id: 'pix'
        });
        paymentsDb.set('100003', {
            id: 100003,
            status: 'approved',
            currency_id: 'BRL',
            transaction_amount: 49.9,
            external_reference: proCheckoutId,
            payment_method_id: 'pix',
            payer: { id: 987654321 }
        });

        // 3. Rejeita pagamento com valor menor que o oficial do plano
        const tamperRes = await reqJson('/api/billing/confirm', {
            method: 'POST',
            cookie: userA.cookie,
            body: { paymentId: '100001' }
        });
        assert.equal(tamperRes.status, 400);

        // 4. Bloqueia usuário B tentando reivindicar pagamento da conta A
        const hijackRes = await reqJson('/api/billing/confirm', {
            method: 'POST',
            cookie: userB.cookie,
            body: { paymentId: '100003' }
        });
        assert.equal(hijackRes.status, 403);

        // 5. PIX pendente não ativa o plano antes da compensação
        const pendRes = await reqJson('/api/billing/confirm', {
            method: 'POST',
            cookie: userA.cookie,
            body: { paymentId: '100002' }
        });
        assert.equal(pendRes.status, 200);
        assert.equal(pendRes.data.activated, false);
        assert.equal(pendRes.data.pending, true);

        // 6. Webhook com x-signature inválido deve falhar com 401
        const badSigHook = await reqJson('/api/billing/webhook?type=payment&data.id=100003', {
            method: 'POST',
            headers: {
                'x-signature': 'ts=1742505638,v1=deadbeef',
                'x-request-id': 'req-bad-1'
            },
            body: { type: 'payment', data: { id: '100003' } }
        });
        assert.equal(badSigHook.status, 401);

        // 7. Webhook com assinatura HMAC-SHA256 válida ativa o plano Pro
        const tsNow = Math.floor(Date.now() / 1000);
        const goodSig = buildMpSignatureHeader({
            dataId: '100003',
            requestId: 'req-ok-1',
            tsSec: tsNow,
            secret: process.env.MERCADO_PAGO_WEBHOOK_SECRET
        });
        const okHook = await reqJson('/api/billing/webhook?type=payment&data.id=100003', {
            method: 'POST',
            headers: {
                'x-signature': goodSig,
                'x-request-id': 'req-ok-1'
            },
            body: { type: 'payment', action: 'payment.updated', data: { id: '100003' } }
        });
        assert.equal(okHook.status, 200);
        assert.equal(okHook.data.received, true);
        assert.equal(okHook.data.activated, true);
        assert.equal(okHook.data.planTier, 'pro');

        // 8. Reconfirmação / retorno de URL é idempotente (não duplica assinatura)
        const idempRes = await reqJson('/api/billing/confirm', {
            method: 'POST',
            cookie: userA.cookie,
            body: { paymentId: '100003', checkoutId: proCheckoutId }
        });
        assert.equal(idempRes.status, 200);
        assert.equal(idempRes.data.activated, true);
        assert.equal(idempRes.data.alreadyProcessed, true);

        const subsAfterApprove = await query(
            'SELECT plan_tier, provider, provider_payment_id, payment_method FROM subscriptions WHERE user_id = $1 AND provider_payment_id = $2',
            [userA.data.user.id, '100003']
        );
        assert.equal(subsAfterApprove.rows.length, 1);
        assert.equal(subsAfterApprove.rows[0].provider, 'mercadopago');
        assert.equal(subsAfterApprove.rows[0].payment_method, 'pix');

        // 9. Estorno / chargeback via webhook rebaixa o plano para Free e grava auditoria
        paymentsDb.set('100003', {
            ...paymentsDb.get('100003'),
            status: 'refunded'
        });
        const refundSig = buildMpSignatureHeader({
            dataId: '100003',
            requestId: 'req-refund-1',
            tsSec: tsNow,
            secret: process.env.MERCADO_PAGO_WEBHOOK_SECRET
        });
        const refundHook = await reqJson('/api/billing/webhook?type=payment&data.id=100003', {
            method: 'POST',
            headers: {
                'x-signature': refundSig,
                'x-request-id': 'req-refund-1'
            },
            body: { type: 'payment', data: { id: '100003' } }
        });
        assert.equal(refundHook.status, 200);
        assert.equal(refundHook.data.reversed, true);

        const afterRefundPlans = await reqJson('/api/billing/plans', { cookie: userA.cookie });
        assert.equal(afterRefundPlans.data.currentPlan.id, 'free');

        // 10. Segundo checkout (Centro Neo R$ 299) confirmado apenas por checkoutId (busca via external_reference)
        const chkWard = await reqJson('/api/billing/checkout', {
            method: 'POST',
            cookie: userA.cookie,
            body: { planTier: 'ward' }
        });
        assert.equal(chkWard.status, 200);
        wardCheckoutId = chkWard.data.checkoutId;
        assert.equal(prefsCreated[1].body.items[0].unit_price, 299);

        paymentsDb.set('200001', {
            id: 200001,
            status: 'approved',
            currency_id: 'BRL',
            transaction_amount: 299.0,
            external_reference: wardCheckoutId,
            payment_method_id: 'master'
        });

        const confirmByCheckout = await reqJson('/api/billing/confirm', {
            method: 'POST',
            cookie: userA.cookie,
            body: { checkoutId: wardCheckoutId }
        });
        assert.equal(confirmByCheckout.status, 200);
        assert.equal(confirmByCheckout.data.activated, true);
        assert.equal(confirmByCheckout.data.planTier, 'ward');

        const meAfterWard = await reqJson('/api/auth/me', { cookie: userA.cookie });
        assert.equal(meAfterWard.data.user.planTier, 'ward');
    } finally {
        setMercadoPagoTransportForTests(null);
        if (prevToken === undefined) delete process.env.MERCADO_PAGO_ACCESS_TOKEN;
        else process.env.MERCADO_PAGO_ACCESS_TOKEN = prevToken;
        if (prevSecret === undefined) delete process.env.MERCADO_PAGO_WEBHOOK_SECRET;
        else process.env.MERCADO_PAGO_WEBHOOK_SECRET = prevSecret;
        if (prevSandbox === undefined) delete process.env.ALLOW_BILLING_SANDBOX;
        else process.env.ALLOW_BILLING_SANDBOX = prevSandbox;
    }
});

test('Ciclo de vida SaaS completo: expiração 30d, renovação antecipada dia 25, recorrente (/preapproval), cancelamento e estorno CDC 7 dias', async () => {
    const owner = await registerAndActivate({
        roleType: 'doctor',
        name: 'Dra. Ciclo MP',
        email: 'ciclo.mp@test.local',
        phone: '(11) 98888-1111',
        password: 'password123',
        crm: '88111',
        crmUf: 'SP',
        lgpdAccepted: true
    });
    const member = await registerAndActivate({
        roleType: 'doctor',
        name: 'Dr. Membro MP',
        email: 'membro.mp@test.local',
        phone: '(11) 98888-2222',
        password: 'password123',
        crm: '88112',
        crmUf: 'SP',
        lgpdAccepted: true
    });
    const adminVitalicio = await registerAndActivate({
        roleType: 'doctor',
        name: 'Admin 2099',
        email: 'admin2099@test.local',
        phone: '(11) 98888-3333',
        password: 'password123',
        crm: '88113',
        crmUf: 'SP',
        lgpdAccepted: true
    });
    const sublessManual = await registerAndActivate({
        roleType: 'doctor',
        name: 'Cortesia Manual',
        email: 'cortesia@test.local',
        phone: '(11) 98888-4444',
        password: 'password123',
        crm: '88114',
        crmUf: 'SP',
        lgpdAccepted: true
    });
    const refundUser = await registerAndActivate({
        roleType: 'doctor',
        name: 'Dra. Arrependimento CDC',
        email: 'cdc7d@test.local',
        phone: '(11) 98888-5555',
        password: 'password123',
        crm: '88115',
        crmUf: 'SP',
        lgpdAccepted: true
    });

    // Normalização de datas ISO no clinical-client (correção do bug 31T23:59:59.000Z/12/99)
    const { formatShortDateBR } = await import('../public/js/clinical-client.js');
    assert.equal(formatShortDateBR('2099-12-31T23:59:59.000Z'), '31/12/99');
    assert.equal(formatShortDateBR(new Date('2099-12-31T23:59:59.000Z')), '31/12/99');
    assert.equal(formatShortDateBR('2026-04-05'), '05/04/26');

    const prevToken = process.env.MERCADO_PAGO_ACCESS_TOKEN;
    const prevSecret = process.env.MERCADO_PAGO_WEBHOOK_SECRET;
    const prevSandbox = process.env.ALLOW_BILLING_SANDBOX;

    const paymentsDb = new Map();
    const preapprovalsDb = new Map();
    const authorizedPaymentsDb = new Map();
    const refundCalls = [];
    const cancelledPreapprovals = [];

    try {
        process.env.MERCADO_PAGO_ACCESS_TOKEN = 'TEST-mp-lifecycle-token';
        process.env.MERCADO_PAGO_WEBHOOK_SECRET = 'mp-lifecycle-webhook-secret';
        delete process.env.ALLOW_BILLING_SANDBOX;

        setMercadoPagoTransportForTests(async ({ method, path, body }) => {
            if (method === 'POST' && path === '/checkout/preferences') {
                const prefId = `pref-lc-${paymentsDb.size + 1}-${Date.now()}`;
                return {
                    id: prefId,
                    init_point: `https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=${prefId}`,
                    sandbox_init_point: `https://sandbox.mercadopago.com.br/checkout/v1/redirect?pref_id=${prefId}`
                };
            }
            if (method === 'POST' && path === '/preapproval') {
                const preId = `pre-lc-${preapprovalsDb.size + 1}`;
                const created = {
                    id: preId,
                    status: 'pending',
                    external_reference: body.external_reference,
                    reason: body.reason,
                    auto_recurring: body.auto_recurring,
                    init_point: `https://www.mercadopago.com.br/subscriptions/checkout?preapproval_id=${preId}`
                };
                preapprovalsDb.set(preId, created);
                return created;
            }
            if (method === 'GET' && path.startsWith('/preapproval/search')) {
                const url = new URL(`https://api.mercadopago.com${path}`);
                const ref = url.searchParams.get('external_reference');
                return { results: [...preapprovalsDb.values()].filter((p) => p.external_reference === ref) };
            }
            if (method === 'GET' && path.startsWith('/preapproval/')) {
                const preId = decodeURIComponent(path.replace('/preapproval/', ''));
                const found = preapprovalsDb.get(preId);
                if (!found) {
                    const err = new Error('Preapproval não encontrado');
                    err.statusCode = 404;
                    throw err;
                }
                return found;
            }
            if (method === 'PUT' && path.startsWith('/preapproval/')) {
                const preId = decodeURIComponent(path.replace('/preapproval/', ''));
                const found = preapprovalsDb.get(preId);
                if (!found) {
                    const err = new Error('Preapproval não encontrado');
                    err.statusCode = 404;
                    throw err;
                }
                const updated = { ...found, ...body };
                preapprovalsDb.set(preId, updated);
                if (body?.status === 'cancelled') cancelledPreapprovals.push(preId);
                return updated;
            }
            if (method === 'GET' && path.startsWith('/authorized_payments/')) {
                const authId = decodeURIComponent(path.replace('/authorized_payments/', ''));
                const found = authorizedPaymentsDb.get(authId);
                if (!found) {
                    const err = new Error('Authorized payment não encontrado');
                    err.statusCode = 404;
                    throw err;
                }
                return found;
            }
            if (method === 'GET' && path.startsWith('/v1/payments/search')) {
                const url = new URL(`https://api.mercadopago.com${path}`);
                const ref = url.searchParams.get('external_reference');
                return { results: [...paymentsDb.values()].filter((p) => p.external_reference === ref) };
            }
            if (method === 'POST' && /^\/v1\/payments\/[^/]+\/refunds$/.test(path)) {
                const pid = decodeURIComponent(path.split('/')[3]);
                refundCalls.push(pid);
                const existing = paymentsDb.get(pid);
                if (existing) paymentsDb.set(pid, { ...existing, status: 'refunded' });
                return { id: `ref-${pid}`, status: 'approved', payment_id: pid };
            }
            if (method === 'GET' && path.startsWith('/v1/payments/')) {
                const pid = decodeURIComponent(path.replace('/v1/payments/', ''));
                const found = paymentsDb.get(pid);
                if (!found) {
                    const err = new Error('Pagamento não encontrado');
                    err.statusCode = 404;
                    throw err;
                }
                return found;
            }
            throw new Error(`Unexpected MP transport call: ${method} ${path}`);
        });

        // --- (A) Compra avulsa + Renovação antecipada no dia 25 (+30 dias acumulativos = ~35 dias) ---
        const chk1 = await reqJson('/api/billing/checkout', {
            method: 'POST',
            cookie: owner.cookie,
            body: { planTier: 'pro', billingMode: 'one_time' }
        });
        assert.equal(chk1.status, 200);
        paymentsDb.set('300001', {
            id: 300001,
            status: 'approved',
            currency_id: 'BRL',
            transaction_amount: 79.0,
            external_reference: chk1.data.checkoutId,
            payment_method_id: 'pix'
        });
        const conf1 = await reqJson('/api/billing/confirm', {
            method: 'POST',
            cookie: owner.cookie,
            body: { paymentId: '300001', checkoutId: chk1.data.checkoutId }
        });
        assert.equal(conf1.status, 200);
        assert.equal(conf1.data.activated, true);
        assert.equal(conf1.data.planTier, 'pro');

        // Simular que passaram 25 dias (restam apenas 5 dias na assinatura atual)
        await query(
            `UPDATE subscriptions
             SET current_period_end = NOW() + INTERVAL '5 days',
                 created_at = NOW() - INTERVAL '25 days'
             WHERE user_id = $1 AND provider_payment_id = '300001'`,
            [owner.data.user.id]
        );

        const chk2 = await reqJson('/api/billing/checkout', {
            method: 'POST',
            cookie: owner.cookie,
            body: { planTier: 'pro', billingMode: 'one_time' }
        });
        assert.equal(chk2.status, 200);
        paymentsDb.set('300002', {
            id: 300002,
            status: 'approved',
            currency_id: 'BRL',
            transaction_amount: 79.0,
            external_reference: chk2.data.checkoutId,
            payment_method_id: 'pix'
        });
        const conf2 = await reqJson('/api/billing/confirm', {
            method: 'POST',
            cookie: owner.cookie,
            body: { paymentId: '300002', checkoutId: chk2.data.checkoutId }
        });
        assert.equal(conf2.status, 200);
        assert.equal(conf2.data.activated, true);
        const daysAfterEarlyRenew = (new Date(conf2.data.currentPeriodEnd).getTime() - Date.now()) / (24 * 60 * 60 * 1000);
        assert.ok(daysAfterEarlyRenew > 34.5 && daysAfterEarlyRenew < 35.5, `Esperava ~35 dias acumulados, obteve ${daysAfterEarlyRenew.toFixed(2)}`);

        // Owner cria grupo no plano Pro e adiciona member
        const gRes = await reqJson('/api/groups', {
            method: 'POST',
            cookie: owner.cookie,
            body: { name: 'UTI Ciclo Vida', hospitalName: 'Hosp Ciclo', sectorType: 'utin' }
        });
        assert.equal(gRes.status, 201);
        const groupId = gRes.data.group.id;
        await query(
            `INSERT INTO group_memberships (id, group_id, user_id, member_role, status)
             VALUES ($1, $2, $3, 'doctor', 'active')`,
            [crypto.randomUUID(), groupId, member.data.user.id]
        );

        // Prepara conta vitalícia (2099-12-31) e conta cortesia sem assinatura para garantir preservação
        await query(`UPDATE users SET plan_tier = 'ward' WHERE id = $1`, [adminVitalicio.data.user.id]);
        await query(
            `INSERT INTO subscriptions (id, user_id, plan_tier, billing_cycle, price_cents, status, provider, current_period_end)
             VALUES ($1, $2, 'ward', 'monthly', 29900, 'active', 'admin_seed', '2099-12-31T23:59:59.000Z')`,
            [crypto.randomUUID(), adminVitalicio.data.user.id]
        );
        await query(`UPDATE users SET plan_tier = 'pro' WHERE id = $1`, [sublessManual.data.user.id]);

        // --- (B) Expiração automática após 30 dias ---
        await query(
            `UPDATE subscriptions
             SET current_period_end = NOW() - INTERVAL '2 hours'
             WHERE user_id = $1`,
            [owner.data.user.id]
        );

        // Quando o membro acessa o grupo, a expiração do dono já reflete imediatamente em planTier/limits
        const memberGroups = await reqJson('/api/groups', { cookie: member.cookie });
        assert.equal(memberGroups.status, 200);
        const targetGroupMemberView = memberGroups.data.groups.find((g) => g.id === groupId);
        assert.equal(targetGroupMemberView.planTier, 'free');
        assert.equal(targetGroupMemberView.limits.id, 'free');

        const ownerMeAfterExp = await reqJson('/api/auth/me', { cookie: owner.cookie });
        assert.equal(ownerMeAfterExp.data.user.planTier, 'free');
        const ownerSubRows = await query(
            `SELECT status FROM subscriptions WHERE user_id = $1`,
            [owner.data.user.id]
        );
        assert.ok(ownerSubRows.rows.every((r) => r.status === 'past_due'), 'Todas assinaturas vencidas devem ir para past_due');

        // Contas vitalícias e cortesia manual permanecem intactas
        const adminMe = await reqJson('/api/auth/me', { cookie: adminVitalicio.cookie });
        assert.equal(adminMe.data.user.planTier, 'ward');
        const manualMe = await reqJson('/api/auth/me', { cookie: sublessManual.cookie });
        assert.equal(manualMe.data.user.planTier, 'pro');

        // --- (C) Assinatura mensal recorrente (/preapproval), cobrança mês 1 sem duplicar e renovação mês 2 + cancelamento ---
        const recCheckout = await reqJson('/api/billing/checkout', {
            method: 'POST',
            cookie: owner.cookie,
            body: { planTier: 'ward', billingMode: 'recurring' }
        });
        assert.equal(recCheckout.status, 200);
        assert.equal(recCheckout.data.billingMode, 'recurring');
        assert.ok(recCheckout.data.preapprovalId);
        const preId = recCheckout.data.preapprovalId;

        preapprovalsDb.set(preId, {
            ...preapprovalsDb.get(preId),
            status: 'authorized',
            payment_method_id: 'credit_card',
            payer_id: 998877
        });

        const recConfirm = await reqJson('/api/billing/confirm', {
            method: 'POST',
            cookie: owner.cookie,
            body: { preapprovalId: preId, checkoutId: recCheckout.data.checkoutId }
        });
        assert.equal(recConfirm.status, 200);
        assert.equal(recConfirm.data.activated, true);
        assert.equal(recConfirm.data.planTier, 'ward');
        const initialPeriodEndMs = new Date(recConfirm.data.currentPeriodEnd).getTime();

        const plansWhileRec = await reqJson('/api/billing/plans', { cookie: owner.cookie });
        assert.equal(plansWhileRec.data.activeRecurring?.preapprovalId, preId);
        assert.equal(plansWhileRec.data.activeRecurring?.planTier, 'ward');

        // Mês 1: webhook subscription_authorized_payment vincula auth-pay-1 sem duplicar +30 dias
        paymentsDb.set('300010', {
            id: 300010,
            status: 'approved',
            currency_id: 'BRL',
            transaction_amount: 299.0,
            payment_method_id: 'master',
            metadata: { preapproval_id: preId, checkout_id: recCheckout.data.checkoutId }
        });
        authorizedPaymentsDb.set('auth-m1', {
            id: 'auth-m1',
            preapproval_id: preId,
            payment: { id: 300010, status: 'approved' }
        });
        const tsNow = Math.floor(Date.now() / 1000);
        const sigM1 = buildMpSignatureHeader({
            dataId: 'auth-m1',
            requestId: 'req-auth-m1',
            tsSec: tsNow,
            secret: process.env.MERCADO_PAGO_WEBHOOK_SECRET
        });
        const hookM1 = await reqJson('/api/billing/webhook?type=subscription_authorized_payment&data.id=auth-m1', {
            method: 'POST',
            headers: { 'x-signature': sigM1, 'x-request-id': 'req-auth-m1' },
            body: { type: 'subscription_authorized_payment', data: { id: 'auth-m1' } }
        });
        assert.equal(hookM1.status, 200);
        assert.equal(hookM1.data.alreadyProcessed, true);
        assert.equal(new Date(hookM1.data.currentPeriodEnd).getTime(), initialPeriodEndMs);

        // Mês 2 (30 dias depois): renovação automática soma +30 dias
        await query(
            `UPDATE subscriptions
             SET created_at = NOW() - INTERVAL '30 days',
                 current_period_end = NOW() + INTERVAL '2 days'
             WHERE user_id = $1 AND provider_subscription_id = $2`,
            [owner.data.user.id, preId]
        );
        paymentsDb.set('300011', {
            id: 300011,
            status: 'approved',
            currency_id: 'BRL',
            transaction_amount: 299.0,
            payment_method_id: 'master',
            metadata: { preapproval_id: preId, checkout_id: recCheckout.data.checkoutId }
        });
        authorizedPaymentsDb.set('auth-m2', {
            id: 'auth-m2',
            preapproval_id: preId,
            payment: { id: 300011, status: 'approved' }
        });
        const sigM2 = buildMpSignatureHeader({
            dataId: 'auth-m2',
            requestId: 'req-auth-m2',
            tsSec: tsNow,
            secret: process.env.MERCADO_PAGO_WEBHOOK_SECRET
        });
        const hookM2 = await reqJson('/api/billing/webhook?type=subscription_authorized_payment&data.id=auth-m2', {
            method: 'POST',
            headers: { 'x-signature': sigM2, 'x-request-id': 'req-auth-m2' },
            body: { type: 'subscription_authorized_payment', data: { id: 'auth-m2' } }
        });
        assert.equal(hookM2.status, 200);
        assert.equal(hookM2.data.activated, true);
        assert.equal(hookM2.data.alreadyProcessed, false);
        const daysAfterM2 = (new Date(hookM2.data.currentPeriodEnd).getTime() - Date.now()) / (24 * 60 * 60 * 1000);
        assert.ok(daysAfterM2 > 31.5 && daysAfterM2 < 32.5, `Esperava ~32 dias após renovação mês 2, obteve ${daysAfterM2.toFixed(2)}`);

        // Usuário cancela a renovação automática mantendo o acesso pago restante
        const cancelRecRes = await reqJson('/api/billing/cancel-recurring', {
            method: 'POST',
            cookie: owner.cookie
        });
        assert.equal(cancelRecRes.status, 200);
        assert.equal(cancelRecRes.data.cancelledRecurring, true);
        assert.ok(cancelledPreapprovals.includes(preId));

        const plansAfterCancelRec = await reqJson('/api/billing/plans', { cookie: owner.cookie });
        assert.equal(plansAfterCancelRec.data.activeRecurring, null);
        assert.equal(plansAfterCancelRec.data.currentPlan.id, 'ward');

        // --- (D) Direito de Arrependimento (7 dias - Art. 49 do CDC) ---
        const chkRef = await reqJson('/api/billing/checkout', {
            method: 'POST',
            cookie: refundUser.cookie,
            body: { planTier: 'pro', billingMode: 'one_time' }
        });
        assert.equal(chkRef.status, 200);
        paymentsDb.set('400001', {
            id: 400001,
            status: 'approved',
            currency_id: 'BRL',
            transaction_amount: 79.0,
            external_reference: chkRef.data.checkoutId,
            payment_method_id: 'pix'
        });
        const confRef = await reqJson('/api/billing/confirm', {
            method: 'POST',
            cookie: refundUser.cookie,
            body: { paymentId: '400001', checkoutId: chkRef.data.checkoutId }
        });
        assert.equal(confRef.status, 200);
        assert.equal(confRef.data.planTier, 'pro');

        // Fora do prazo de 7 dias (> 7 dias) deve bloquear com 403 REFUND_WINDOW_EXPIRED
        await query(
            `UPDATE subscriptions SET created_at = NOW() - INTERVAL '8 days' WHERE user_id = $1 AND provider_payment_id = '400001'`,
            [refundUser.data.user.id]
        );
        const plansOutOfWindow = await reqJson('/api/billing/plans', { cookie: refundUser.cookie });
        assert.equal(plansOutOfWindow.data.refundableSubscription, null);

        const expiredRefundAttempt = await reqJson('/api/billing/refund', {
            method: 'POST',
            cookie: refundUser.cookie,
            body: {}
        });
        assert.equal(expiredRefundAttempt.status, 403);
        assert.equal(expiredRefundAttempt.data.code, 'REFUND_WINDOW_EXPIRED');

        // Dentro dos 7 dias (dia 2): /api/billing/plans exibe elegibilidade e POST /api/billing/refund estorna + reverte para Free
        preapprovalsDb.set('pre-refund-7d', {
            id: 'pre-refund-7d',
            status: 'authorized',
            external_reference: chkRef.data.checkoutId
        });
        await query(
            `UPDATE subscriptions
             SET created_at = NOW() - INTERVAL '2 days',
                 billing_mode = 'recurring',
                 provider_subscription_id = 'pre-refund-7d'
             WHERE user_id = $1 AND provider_payment_id = '400001'`,
            [refundUser.data.user.id]
        );

        const plansInWindow = await reqJson('/api/billing/plans', { cookie: refundUser.cookie });
        assert.ok(plansInWindow.data.refundableSubscription);
        assert.equal(plansInWindow.data.refundableSubscription.paymentId, '400001');

        const refundOk = await reqJson('/api/billing/refund', {
            method: 'POST',
            cookie: refundUser.cookie,
            body: { subscriptionId: plansInWindow.data.refundableSubscription.subscriptionId }
        });
        assert.equal(refundOk.status, 200);
        assert.equal(refundOk.data.refunded, true);
        assert.equal(refundOk.data.planTier, 'free');
        assert.ok(refundCalls.includes('400001'));
        assert.ok(cancelledPreapprovals.includes('pre-refund-7d'));

        const meAfterRefund = await reqJson('/api/auth/me', { cookie: refundUser.cookie });
        assert.equal(meAfterRefund.data.user.planTier, 'free');
    } finally {
        setMercadoPagoTransportForTests(null);
        if (prevToken === undefined) delete process.env.MERCADO_PAGO_ACCESS_TOKEN;
        else process.env.MERCADO_PAGO_ACCESS_TOKEN = prevToken;
        if (prevSecret === undefined) delete process.env.MERCADO_PAGO_WEBHOOK_SECRET;
        else process.env.MERCADO_PAGO_WEBHOOK_SECRET = prevSecret;
        if (prevSandbox === undefined) delete process.env.ALLOW_BILLING_SANDBOX;
        else process.env.ALLOW_BILLING_SANDBOX = prevSandbox;
    }
});
