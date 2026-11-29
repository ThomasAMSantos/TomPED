const FIELD_LABELS = {
    leito: 'Leito',
    nome: 'Nome do Paciente',
    status: 'Status do Paciente',
    peso_atual_g: 'Peso de Hoje (g)',
    evolucao: 'Evolução Clínica',
    exameFisico: 'Exame Físico',
    modeloExameFisico: 'Modelo de Exame Físico',
    conduta: 'Conduta',
    modeloConduta: 'Modelo de Conduta',
    dieta: 'Dieta / Nutrição',
    diurese: 'Diurese',
    evacuacoes: 'Evacuações',
    bilirrubinaTotal: 'Bilirrubina Total (mg/dL)',
    fototerapia: 'Fototerapia',
    igSemanas: 'Idade Gestacional (sem)',
    tigResumo: 'Hidratação Venosa / TIG',
    'sinaisVitais.fc': 'FC (bpm)',
    'sinaisVitais.fr': 'FR (irpm)',
    'sinaisVitais.tax': 'Temperatura Axilar (°C)',
    'sinaisVitais.sat': 'Saturação O2 (%)',
    'triagens.coracaozinho': 'Teste do Coraçãozinho',
    'triagens.orelhinha': 'Teste da Orelhinha',
    'triagens.olhinho': 'Teste do Olhinho',
    'triagens.linguinha': 'Teste da Linguinha',
    'triagens.linguinhaProcedimento': 'Procedimento da Linguinha',
    'triagens.linguinhaProcedimentoData': 'Data Proc. Linguinha',
    'triagens.pezinho': 'Teste do Pezinho',
    'triagens.vacinas': 'Vacinas (BCG e Hep B)',
    antibioticos: 'Antibióticos',
    dispositivos: 'Dispositivos / Suporte',
    labs: 'Exames Laboratoriais / Complementares',
    'sifilis.sifTratMae': 'Sífilis: Mãe tratada adequadamente',
    'sifilis.sifVdrlMaior': 'Sífilis: VDRL RN ≥ 2 diluições',
    'sifilis.sifExFisico': 'Sífilis: Exame físico normal',
    'sifilis.sifVdrlNR': 'Sífilis: VDRL RN Não Reagente',
    'sifilis.sifTodosNormais': 'Sífilis: Exames iniciais normais',
    'sifilis.sifLiquorNormal': 'Sífilis: Líquor normal',
    tipoParto: 'Tipo de Parto',
    motivoPC: 'Motivo da Cesárea',
    dataNasc: 'Data de Nascimento',
    horaNasc: 'Hora de Nascimento',
    apgar: 'Apgar',
    capurro: 'Capurro',
    estatura: 'Comprimento (cm)',
    pn: 'Peso ao Nascer (g)',
    pc: 'Perímetro Cefálico (cm)',
    pt: 'Perímetro Torácico (cm)',
    maeTS: 'Tipo Sanguíneo Mãe',
    maeVDRL: 'VDRL Mãe',
    maeVDRLTitulacao: 'Titulação VDRL Mãe',
    maeVDRLData: 'Data VDRL Mãe',
    maeTR_status: 'Teste Rápido / Sorologias Mãe',
    maeTR_hiv: 'Mãe TR HIV',
    maeTR_hepb: 'Mãe TR Hep B',
    maeTR_sifilis: 'Mãe TR Sífilis',
    maeTR_hepc: 'Mãe TR Hep C',
    maeTR_toxo: 'Mãe Toxoplasmose',
    maeTR_cmv: 'Mãe CMV',
    maeTR_rubeola: 'Mãe Rubéola',
    maeTR_herpes: 'Mãe Herpes (HSV)',
    maeTR_htlv: 'Mãe HTLV',
    maeTR_chagas: 'Mãe Chagas',
    maeTR_outros: 'Mãe Outras Sorologias (flag)',
    maeTR_outrosTexto: 'Mãe Outras Sorologias',
    rnTS: 'Tipo Sanguíneo RN',
    rnVDRL: 'VDRL RN',
    rnVDRLTitulacao: 'Titulação VDRL RN',
    rnVDRLData: 'Data VDRL RN',
    rnTR_status: 'Teste Rápido / Sorologias RN',
    rnTR_hiv: 'RN TR HIV',
    rnTR_hepb: 'RN TR Hep B',
    rnTR_sifilis: 'RN TR Sífilis',
    rnTR_hepc: 'RN TR Hep C',
    rnTR_toxo: 'RN Toxoplasmose',
    rnTR_cmv: 'RN CMV',
    rnTR_rubeola: 'RN Rubéola',
    rnTR_herpes: 'RN Herpes (HSV)',
    rnTR_htlv: 'RN HTLV',
    rnTR_chagas: 'RN Chagas',
    rnTR_outros: 'RN Outras Sorologias (flag)',
    rnTR_outrosTexto: 'RN Outras Sorologias',
    hdIdade: 'HD Idade',
    hdPeso: 'HD Peso',
    hdSexo: 'Sexo'
};

function flattenObject(obj, prefix = '', out = {}) {
    if (!obj || typeof obj !== 'object') return out;
    for (const [key, val] of Object.entries(obj)) {
        const pathKey = prefix ? `${prefix}.${key}` : key;
        if (Array.isArray(val)) {
            out[pathKey] = JSON.stringify(val);
        } else if (val !== null && typeof val === 'object') {
            flattenObject(val, pathKey, out);
        } else {
            out[pathKey] = val === undefined || val === null ? '' : String(val);
        }
    }
    return out;
}

function humanizeKey(key) {
    if (FIELD_LABELS[key]) return FIELD_LABELS[key];
    return key.split('.').pop();
}

function computeObjectDiff(beforeObj, afterObj) {
    const flatBefore = flattenObject(beforeObj);
    const flatAfter = flattenObject(afterObj);
    const allKeys = new Set([...Object.keys(flatBefore), ...Object.keys(flatAfter)]);
    const changes = {};

    for (const key of allKeys) {
        const beforeVal = flatBefore[key] ?? '';
        const afterVal = flatAfter[key] ?? '';
        if (beforeVal !== afterVal) {
            changes[key] = {
                label: humanizeKey(key),
                before: beforeVal === '' ? '(vazio)' : beforeVal,
                after: afterVal === '' ? '(vazio)' : afterVal
            };
        }
    }
    return changes;
}

module.exports = {
    FIELD_LABELS,
    computeObjectDiff
};
