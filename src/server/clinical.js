const { formatActorStamp } = require('./auth');

function safeTimezone(tz) {
    const candidate = tz || 'America/Sao_Paulo';
    try {
        new Intl.DateTimeFormat('en-CA', { timeZone: candidate }).format(new Date());
        return candidate;
    } catch {
        return 'America/Sao_Paulo';
    }
}

function getTimezoneParts(date, timeZone) {
    const tz = safeTimezone(timeZone);
    const d = date instanceof Date ? date : new Date(date);
    const formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    });
    const parts = {};
    for (const part of formatter.formatToParts(d)) {
        if (part.type !== 'literal') {
            parts[part.type] = part.value;
        }
    }
    const hour = parts.hour === '24' ? '00' : parts.hour;
    return {
        year: Number(parts.year),
        month: Number(parts.month),
        day: Number(parts.day),
        hour: Number(hour),
        minute: Number(parts.minute),
        dateStr: `${parts.year}-${parts.month}-${parts.day}`,
        timeStr: `${hour}:${parts.minute}`
    };
}

function getShiftDateInTimezone(date = new Date(), timeZone = 'America/Sao_Paulo') {
    return getTimezoneParts(date, timeZone).dateStr;
}

function formatDateTimeBR(date, timeZone = 'America/Sao_Paulo') {
    if (!date) return '--';
    const parts = getTimezoneParts(date, timeZone);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(parts.day)}/${pad(parts.month)}/${parts.year} ${pad(parts.hour)}:${pad(parts.minute)}`;
}

function formatShortDateBR(dateValue) {
    if (!dateValue) return '___';
    const raw = dateValue instanceof Date ? dateValue.toISOString() : String(dateValue).trim();
    const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T|\s)/);
    if (match) {
        return `${match[3]}/${match[2]}/${match[1].substring(2)}`;
    }
    return raw;
}

function wallClockToMinutes(dateStr, timeStr) {
    if (!dateStr) return null;
    const [y, m, d] = dateStr.split('-').map(Number);
    if (!y || !m || !d) return null;
    const [hh, mm] = (timeStr || '00:00').split(':').map(Number);
    return Math.floor(Date.UTC(y, m - 1, d, hh || 0, mm || 0) / 60000);
}

function calculateHV(dataNasc, horaNasc, referenceDate = new Date(), timeZone = 'America/Sao_Paulo') {
    if (!dataNasc || !horaNasc) {
        return { hours: null, daysOfLife: null, label: '' };
    }
    const birthMinutes = wallClockToMinutes(dataNasc, horaNasc);
    const nowParts = getTimezoneParts(referenceDate, timeZone);
    const nowMinutes = wallClockToMinutes(nowParts.dateStr, nowParts.timeStr);
    if (birthMinutes === null || nowMinutes === null) {
        return { hours: null, daysOfLife: null, label: '' };
    }
    const diffMinutes = nowMinutes - birthMinutes;
    if (diffMinutes < 0) {
        return { hours: -1, daysOfLife: 0, label: 'Data futura!' };
    }
    const hours = Math.floor(diffMinutes / 60);
    const daysOfLife = Math.floor(hours / 24) + 1;
    return {
        hours,
        daysOfLife,
        label: `${hours}H (D${daysOfLife})`
    };
}

function toNum(v) {
    if (v === '' || v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function parseApgar(apgarStr) {
    if (!apgarStr) return { apgar1: null, apgar5: null, apgar10: null };
    const nums = String(apgarStr).match(/\d+/g);
    if (!nums || nums.length === 0) return { apgar1: null, apgar5: null, apgar10: null };
    return {
        apgar1: nums[0] !== undefined ? Number(nums[0]) : null,
        apgar5: nums[1] !== undefined ? Number(nums[1]) : null,
        apgar10: nums[2] !== undefined ? Number(nums[2]) : null
    };
}

// Referência orientadora baseada em Intergrowth-21st / Fenton (p10 e p90 aproximados em gramas por IG inteira, ajustados por sexo)
const BIRTH_WEIGHT_REF = {
    24: [500, 790], 25: [570, 910], 26: [640, 1040], 27: [720, 1180],
    28: [800, 1340], 29: [900, 1520], 30: [1020, 1710], 31: [1150, 1920],
    32: [1300, 2140], 33: [1480, 2380], 34: [1700, 2650], 35: [1950, 2930],
    36: [2220, 3230], 37: [2470, 3530], 38: [2690, 3760], 39: [2860, 3920],
    40: [2980, 4050], 41: [3050, 4150], 42: [3070, 4200]
};

const BIRTH_PC_MIN_REF = {
    24: 20.0, 25: 21.0, 26: 22.0, 27: 23.0, 28: 24.0, 29: 25.0,
    30: 26.0, 31: 27.0, 32: 27.8, 33: 28.6, 34: 29.5, 35: 30.2,
    36: 31.0, 37: 31.8, 38: 32.3, 39: 32.7, 40: 33.0, 41: 33.2, 42: 33.3
};

function classifyBirthIgWeight({ igSemanas, sexo = 'FEMININO', pn, pc, dvDays = 1 }) {
    const ig = toNum(igSemanas);
    const pnNum = toNum(pn);
    const pcNum = toNum(pc);
    if (!ig || ig < 22 || ig > 44) return null;

    const clampedWeek = Math.max(24, Math.min(42, Math.round(ig)));
    const [baseP10, baseP90] = BIRTH_WEIGHT_REF[clampedWeek];
    const sexFactor = sexo === 'MASCULINO' ? 1.03 : sexo === 'FEMININO' ? 0.97 : 1.0;
    const p10 = Math.round(baseP10 * sexFactor);
    const p90 = Math.round(baseP90 * sexFactor);

    let hdIdade = 'RNT';
    if (ig < 37) hdIdade = 'RNPT';
    else if (ig >= 42) hdIdade = 'RN PÓS-TERMO';

    let hdPeso = null;
    if (pnNum && pnNum > 0) {
        if (pnNum < p10) hdPeso = 'PIG';
        else if (pnNum > p90) hdPeso = 'GIG';
        else hdPeso = 'AIG';
    }

    const pcMin = BIRTH_PC_MIN_REF[clampedWeek] || 32.5;
    const pcMax = Number((pcMin + 4.5).toFixed(1));
    let pcStatus = null;
    if (pcNum && pcNum > 0) {
        if (pcNum < pcMin) pcStatus = 'PC abaixo do esperado para IG';
        else if (pcNum > pcMax) pcStatus = 'PC acima do esperado para IG';
        else pcStatus = 'PC adequado para IG';
    }

    let correctedIgLabel = null;
    if (ig < 37 && dvDays > 1) {
        const totalDays = Math.round(ig * 7) + Math.max(0, dvDays - 1);
        correctedIgLabel = `${Math.floor(totalDays / 7)}s +${totalDays % 7}d`;
    }

    return {
        igSemanas: ig,
        hdIdade,
        hdPeso,
        p10G: p10,
        p90G: p90,
        pcMinCm: pcMin,
        pcMaxCm: pcMax,
        pcStatus,
        correctedIgLabel
    };
}

function calculateWeightMetrics({ pn, pesoAnterior, pesoAnteriorAt, pesoHoje, referenceDate = new Date() }) {
    const pnNum = toNum(pn);
    const prevNum = toNum(pesoAnterior);
    const todayNum = toNum(pesoHoje);

    let variacaoPnPct = null;
    let variacaoPnLabel = '';
    if (pnNum && pnNum > 0 && todayNum && todayNum > 0) {
        const diffPct = ((todayNum - pnNum) / pnNum) * 100;
        variacaoPnPct = Number(diffPct.toFixed(2));
        variacaoPnLabel = diffPct >= 0
            ? `Ganho de ${Math.abs(diffPct).toFixed(2)}%`
            : `Perda de ${Math.abs(diffPct).toFixed(2)}%`;
    }

    let variacaoDiariaG = null;
    let variacaoDiariaPct = null;
    let gPerKgDay = null;
    let variacaoDiariaLabel = '';

    if (prevNum && prevNum > 0 && todayNum && todayNum > 0) {
        variacaoDiariaG = Math.round(todayNum - prevNum);
        variacaoDiariaPct = Number((((todayNum - prevNum) / prevNum) * 100).toFixed(2));
        const sign = variacaoDiariaG >= 0 ? '+' : '';
        variacaoDiariaLabel = `${sign}${variacaoDiariaG}g (${sign}${variacaoDiariaPct.toFixed(2)}%)`;

        if (pesoAnteriorAt) {
            const elapsedHours = (new Date(referenceDate).getTime() - new Date(pesoAnteriorAt).getTime()) / 3600000;
            if (elapsedHours >= 6) {
                const days = elapsedHours / 24;
                const kg = todayNum / 1000;
                gPerKgDay = Number(((variacaoDiariaG / kg) / days).toFixed(1));
            }
        }
    }

    return {
        pn: pnNum,
        pesoAnterior: prevNum,
        pesoHoje: todayNum,
        variacaoPnPct,
        variacaoPnLabel,
        variacaoDiariaG,
        variacaoDiariaPct,
        gPerKgDay,
        variacaoDiariaLabel
    };
}

function calculateDiuresisRate({ diureseMl, horas = 24, pesoG }) {
    const vol = toNum(diureseMl);
    const hrs = toNum(horas) || 24;
    const peso = toNum(pesoG);
    if (!vol || vol < 0 || !peso || peso <= 0 || hrs <= 0) return null;
    const mlKgH = Number((vol / (peso / 1000) / hrs).toFixed(2));
    let status = 'Normal';
    if (mlKgH < 1.0) status = 'Oligúria (< 1,0 mL/kg/h)';
    else if (mlKgH > 5.0) status = 'Poliúria (> 5,0 mL/kg/h)';
    return { mlKgH, status, diureseMl: vol, horas: hrs };
}

function evaluateSyphilisMS(staticData = {}, clinicalData = {}) {
    const maeVDRL = staticData.maeVDRL || 'NR';
    const rnVDRL = staticData.rnVDRL || 'NR';
    const maeTR_status = staticData.maeTR_status || 'NR';
    const maeTR_sifilis = Boolean(staticData.maeTR_sifilis);
    const rnTR_status = staticData.rnTR_status || 'NR';
    const rnTR_sifilis = Boolean(staticData.rnTR_sifilis);

    const hasSifilis =
        maeVDRL === 'Reagente' ||
        rnVDRL === 'Reagente' ||
        (maeTR_status === 'Reagente' && maeTR_sifilis) ||
        (rnTR_status === 'Reagente' && rnTR_sifilis);

    if (!hasSifilis) {
        return { active: false, hd: '', conduta: [], examesReq: '' };
    }

    const sif = clinicalData.sifilis || staticData.sifilis || {};
    const tratMae = sif.sifTratMae || 'NA';
    const vdrlMaior = sif.sifVdrlMaior || '';
    const exFisico = sif.sifExFisico || '';
    const vdrlNR = sif.sifVdrlNR || '';
    const exTodosNormais = sif.sifTodosNormais || 'AGUARDANDO';
    const liquorNormal = sif.sifLiquorNormal || 'AGUARDANDO';

    let isCongenita = false;
    let hd = '';
    let conduta = [];
    let examesReq = '';

    if (tratMae === 'SIM') {
        if (vdrlMaior === 'SIM') {
            isCongenita = true;
        } else if (vdrlMaior === 'AGUARDANDO') {
            hd = 'Criança exposta à sífilis (aguardando VDRL do RN)';
            conduta = [
                'Aguardar resultado do VDRL periférico do RN para comparar titulação com o VDRL materno',
                'Manter vigilância clínica de exame físico e acompanhamento'
            ];
            examesReq = 'VDRL periférico do RN (pareado ao materno).';
        } else if (vdrlMaior === 'NAO') {
            if (exFisico === 'SIM') {
                hd = 'Criança exposta à sífilis';
                conduta = [
                    'Sem necessidade de tratamento imediato',
                    'Referenciar para seguimento clínico e laboratorial na puericultura'
                ];
            } else if (exFisico === 'NAO') {
                if (vdrlNR === 'SIM') {
                    hd = 'Avaliação para STORCH (Sífilis descartada inicialmente)';
                    conduta = [
                        'Realizar investigação para outras afecções STORCH',
                        'Seguimento clínico e laboratorial na puericultura'
                    ];
                } else if (vdrlNR === 'NAO') {
                    isCongenita = true;
                } else if (vdrlNR === 'AGUARDANDO') {
                    hd = 'Investigação de Sífilis / STORCH (aguardando VDRL do RN)';
                    conduta = [
                        'Aguardar resultado do VDRL do RN (exame físico alterado — investigar outras STORCH se VDRL NR)'
                    ];
                    examesReq = 'VDRL periférico do RN + investigação de outras afecções STORCH.';
                }
            } else if (exFisico === 'AGUARDANDO') {
                hd = 'Criança exposta à sífilis (avaliação física pendente)';
                conduta = ['Concluir exame físico minucioso do RN para definição do fluxograma MS'];
            }
        }
    } else if (tratMae === 'NAO') {
        isCongenita = true;
    } else if (tratMae === 'AGUARDANDO') {
        hd = 'Investigação de Sífilis (aguardando comprovação do tratamento materno)';
        conduta = [
            'Solicitar cartão pré-natal / comprovação do tratamento materno adequado com Penicilina Benzatina',
            'Coletar/aguardar VDRL periférico pareado do RN enquanto se confirma histórico materno'
        ];
        examesReq = 'Comprovação de tratamento materno + VDRL periférico pareado (mãe e RN).';
    }

    if (isCongenita) {
        hd = 'Sífilis Congênita';
        examesReq = 'Hemograma completo, glicemia, RX de ossos longos, líquor (celularidade, proteinorraquia e VDRL).';

        if (exTodosNormais === 'SIM') {
            conduta = [
                'Notificar caso de Sífilis Congênita',
                'Aplicar Benzilpenicilina Benzatina, 50.000 UI/kg, dose única, IM'
            ];
        } else if (exTodosNormais === 'AGUARDANDO') {
            conduta = [
                'Notificar caso de Sífilis Congênita',
                'Aguardar resultado dos exames (Líquor, RX e Hemograma) para definição de esquema terapêutico'
            ];
        } else if (exTodosNormais === 'NAO') {
            if (liquorNormal === 'SIM') {
                hd = 'Sífilis Congênita SEM Neurossífilis';
                conduta = [
                    'Notificar caso de Sífilis Congênita',
                    'Tratamento: Benzilpenicilina Cristalina IV OU Benzilpenicilina Procaína IM, por 10 dias'
                ];
            } else if (liquorNormal === 'NAO') {
                hd = 'Sífilis Congênita COM Neurossífilis';
                conduta = [
                    'Notificar caso de Sífilis Congênita',
                    'Tratamento: Benzilpenicilina Cristalina IV, por 10 dias'
                ];
            } else {
                conduta = [
                    'Notificar caso de Sífilis Congênita',
                    'Aguardar resultado do líquor para definir esquema terapêutico (Cristalina vs Procaína)'
                ];
            }
        }
    }

    return { active: true, hd, conduta, examesReq };
}

function evaluateJaundiceBhutani({ hvHours, btMgDl, gestationalWeeks = 38, hasRiskFactors = false }) {
    const hv = toNum(hvHours);
    const bt = toNum(btMgDl);
    const ig = toNum(gestationalWeeks) || 38;
    if (!hv || hv <= 0 || !bt || bt <= 0) {
        return null;
    }

    let lowRiskCut = 7.0;
    let highIntermCut = 10.0;
    let highRiskCut = 12.5;
    let photoThreshold = 15.0;

    if (hv <= 24) {
        lowRiskCut = 4.0;
        highIntermCut = 6.0;
        highRiskCut = 8.0;
        photoThreshold = ig >= 38 ? 10.0 : 8.0;
    } else if (hv <= 48) {
        lowRiskCut = 7.0;
        highIntermCut = 9.5;
        highRiskCut = 12.0;
        photoThreshold = ig >= 38 ? 13.5 : 11.5;
    } else if (hv <= 72) {
        lowRiskCut = 9.5;
        highIntermCut = 12.5;
        highRiskCut = 15.0;
        photoThreshold = ig >= 38 ? 16.0 : 14.0;
    } else {
        lowRiskCut = 11.0;
        highIntermCut = 14.5;
        highRiskCut = 17.0;
        photoThreshold = ig >= 38 ? 18.0 : 15.5;
    }

    if (hasRiskFactors) {
        photoThreshold = Number(Math.max(5.0, photoThreshold - 2.0).toFixed(1));
    }

    let zone = 'Zona de Baixo Risco';
    let riskLevel = 'low';
    if (bt >= highRiskCut) {
        zone = 'Zona de Alto Risco (Percentil ≥ 95)';
        riskLevel = 'high';
    } else if (bt >= highIntermCut) {
        zone = 'Zona Intermediária-Alta (Percentil 75–95)';
        riskLevel = 'intermediate_high';
    } else if (bt >= lowRiskCut) {
        zone = 'Zona Intermediária-Baixa (Percentil 40–75)';
        riskLevel = 'intermediate_low';
    }

    const earlyJaundice = hv < 24 && bt >= 5.0;
    const indicatesPhoto = bt >= photoThreshold;

    const guidance = earlyJaundice
        ? 'ICTERÍCIA PRECOCE (< 24h): investigar hemólise (ABO/Rh, Coombs, reticulócitos) e sepse; forte indicação de fototerapia.'
        : indicatesPhoto
            ? `Valor acima do limiar orientador (${photoThreshold} mg/dL${hasRiskFactors ? ' com fator de neurotoxicidade' : ''}) — confirmar na curva AAP.`
            : `Abaixo do limiar orientador de fototerapia (${photoThreshold} mg/dL); manter vigilância clínica.`;

    return {
        hvHours: hv,
        btMgDl: bt,
        gestationalWeeks: ig,
        hasRiskFactors: Boolean(hasRiskFactors),
        earlyJaundice,
        zone,
        riskLevel,
        photoThreshold,
        indicatesPhoto,
        guidance
    };
}

function calculateHydrationTIG({ pesoG, ofertaMlKgDia, vigMgKgMin, naMeqKgDia = 0, kMeqKgDia = 0, caMeqKgDia = 0 }) {
    const peso = toNum(pesoG);
    const oferta = toNum(ofertaMlKgDia);
    const vig = toNum(vigMgKgMin);
    if (!peso || peso <= 0 || !oferta || oferta <= 0) {
        return null;
    }

    const pesoKg = peso / 1000;
    const volumeTotalMl = Number((pesoKg * oferta).toFixed(1));
    const vazaoMlH = Number((volumeTotalMl / 24).toFixed(1));

    if (vig && vig > 0) {
        const glicoseGDia = Number(((vig * pesoKg * 1440) / 1000).toFixed(2));
        const concentracaoGlicosePct = Number(((glicoseGDia / volumeTotalMl) * 100).toFixed(2));
        const naMl = Number((((toNum(naMeqKgDia) || 0) * pesoKg) / 3.4).toFixed(1));
        const kMl = Number((((toNum(kMeqKgDia) || 0) * pesoKg) / 2.56).toFixed(1));
        const caMl = Number((((toNum(caMeqKgDia) || 0) * pesoKg) / 0.45).toFixed(1));
        const volBaseGlicose = Math.max(0, volumeTotalMl - naMl - kMl - caMl);

        let sg50Ml = null;
        let sg5Ml = null;
        if (volBaseGlicose > 0) {
            const rawSg50 = (glicoseGDia - 0.05 * volBaseGlicose) / 0.45;
            sg50Ml = Number(Math.max(0, Math.min(volBaseGlicose, rawSg50)).toFixed(1));
            sg5Ml = Number(Math.max(0, volBaseGlicose - sg50Ml).toFixed(1));
        }

        return {
            pesoKg: Number(pesoKg.toFixed(3)),
            volumeTotalMl,
            vazaoMlH,
            glicoseGDia,
            concentracaoGlicosePct,
            eletrolitosMl: { nacl20: naMl, kcl19_1: kMl, gluconatoCa10: caMl },
            sg5Ml,
            sg50Ml
        };
    }

    return {
        pesoKg: Number(pesoKg.toFixed(3)),
        volumeTotalMl,
        vazaoMlH,
        glicoseGDia: null,
        concentracaoGlicosePct: null
    };
}

function calculateEnteralNutrition({ pesoG, volumePorMamadaMl, mamadasDia = 8, kcalPer100Ml = 67 }) {
    const peso = toNum(pesoG);
    const volMamada = toNum(volumePorMamadaMl);
    const mamadas = toNum(mamadasDia) || 8;
    const kcal100 = toNum(kcalPer100Ml) || 67;
    if (!peso || peso <= 0 || !volMamada || volMamada <= 0) return null;

    const pesoKg = peso / 1000;
    const volumeTotalMl = Number((volMamada * mamadas).toFixed(1));
    const ofertaMlKgDia = Number((volumeTotalMl / pesoKg).toFixed(1));
    const ofertaKcalKgDia = Number(((volumeTotalMl * (kcal100 / 100)) / pesoKg).toFixed(1));

    return {
        pesoKg: Number(pesoKg.toFixed(3)),
        volumeTotalMl,
        ofertaMlKgDia,
        ofertaKcalKgDia,
        adequacy: ofertaKcalKgDia >= 110
            ? 'Oferta calórica plena (≥ 110 kcal/kg/dia)'
            : ofertaKcalKgDia >= 80
                ? 'Em progressão nutricional'
                : 'Oferta inicial / trófica (avaliar complemento se indicado)'
    };
}

function calculateSilvermanScore({ ban = 0, gemido = 0, retracaoEsternal = 0, tiragemIntercostal = 0, balancoToracoAbdominal = 0 }) {
    const vals = [ban, gemido, retracaoEsternal, tiragemIntercostal, balancoToracoAbdominal].map((v) => Math.max(0, Math.min(2, Number(v) || 0)));
    const total = vals.reduce((a, b) => a + b, 0);
    let classification = 'Sem desconforto respiratório';
    if (total >= 7) classification = 'Desconforto respiratório GRAVE (avaliar suporte ventilatório / CPAP / IOT)';
    else if (total >= 4) classification = 'Desconforto respiratório MODERADO';
    else if (total >= 1) classification = 'Desconforto respiratório LEVE';
    return {
        total,
        classification,
        summary: `Boletim de Silverman-Andersen: ${total}/10 (${classification})`
    };
}

const NEONATAL_DRUGS = {
    ampicilina: {
        name: 'Ampicilina (IV)',
        doseMgKg: 50,
        intervalHint: (dvDays, ig) => (ig < 34 && dvDays <= 7 ? '12/12h (50 mg/kg/dose)' : dvDays <= 7 ? '12/12h (ou 8/8h se meningite: 100 mg/kg)' : '8/8h (50 mg/kg/dose)')
    },
    gentamicina: {
        name: 'Gentamicina (IV)',
        doseMgKg: 4,
        intervalHint: (dvDays, ig) => (ig < 30 ? '4 mg/kg a cada 48h' : ig < 35 ? '4 mg/kg a cada 36h' : '4 mg/kg a cada 24h (conferir protocolo local)')
    },
    oxacilina: {
        name: 'Oxacilina (IV)',
        doseMgKg: 25,
        intervalHint: (dvDays) => (dvDays <= 7 ? '12/12h (25–50 mg/kg/dose)' : '8/8h (25–50 mg/kg/dose)')
    },
    cefotaxima: {
        name: 'Cefotaxima (IV)',
        doseMgKg: 50,
        intervalHint: (dvDays) => (dvDays <= 7 ? '12/12h (50 mg/kg/dose)' : '8/8h (50 mg/kg/dose)')
    },
    cafeina_ataque: {
        name: 'Citrato de Cafeína — Ataque (IV/VO)',
        doseMgKg: 20,
        intervalHint: () => 'Dose única de ataque (20 mg/kg)'
    },
    cafeina_manut: {
        name: 'Citrato de Cafeína — Manutenção (IV/VO)',
        doseMgKg: 5,
        intervalHint: () => '5–10 mg/kg/dose a cada 24h (iniciar 24h após ataque)'
    },
    fenobarbital_ataque: {
        name: 'Fenobarbital — Ataque (IV)',
        doseMgKg: 20,
        intervalHint: () => '20 mg/kg em infusão lenta (15–30 min)'
    }
};

function calculateNeonatalDrugDose({ pesoG, drugId, dvDays = 1, igSemanas = 38 }) {
    const peso = toNum(pesoG);
    const drug = NEONATAL_DRUGS[drugId];
    if (!peso || peso <= 0 || !drug) return null;
    const pesoKg = peso / 1000;
    const dv = toNum(dvDays) || 1;
    const ig = toNum(igSemanas) || 38;
    const doseMg = Number((pesoKg * drug.doseMgKg).toFixed(1));
    return {
        drugId,
        drugName: drug.name,
        pesoKg: Number(pesoKg.toFixed(3)),
        doseMgKg: drug.doseMgKg,
        doseMg,
        schedule: drug.intervalHint(dv, ig),
        disclaimer: 'Referência orientadora — conferir diluição, função renal e protocolo institucional (Neofax).'
    };
}

const SEROLOGY_ITEMS = [
    ['hiv', 'HIV'],
    ['hepb', 'Hep B'],
    ['sifilis', 'Sífilis'],
    ['hepc', 'Hep C'],
    ['toxo', 'Toxoplasmose'],
    ['cmv', 'CMV'],
    ['rubeola', 'Rubéola'],
    ['herpes', 'Herpes (HSV)'],
    ['htlv', 'HTLV'],
    ['chagas', 'Chagas']
];

const EXTRA_STORCH_RULES = [
    {
        key: 'toxo',
        alert: 'Exposição / Suspeita de Toxoplasmose Congênita',
        conduct: 'Investigar Toxoplasmose Congênita: sorologia IgM/IgG pareada (mãe e RN), hemograma, TGO/TGP, fundo de olho, USG transfontanela e líquor; avaliar esquema tríplice'
    },
    {
        key: 'cmv',
        alert: 'Exposição / Suspeita de CMV Congênito',
        conduct: 'Investigar CMV Congênito (<21 dias de vida): PCR/cultura CMV em urina ou saliva, fundo de olho, USG transfontanela, hemograma, TGO/TGP e PEATE/BERA'
    },
    {
        key: 'rubeola',
        alert: 'Exposição perinatal à Rubéola (STORCH)',
        conduct: 'Investigar Síndrome da Rubéola Congênita: IgM/IgG, fundo de olho, avaliação auditiva (BERA) e ecocardiograma se alterações'
    },
    {
        key: 'herpes',
        alert: 'Exposição perinatal ao Herpes (HSV)',
        conduct: 'Avaliar lesões mucocutâneas/SNC/ocular (HSV) e indicar coleta de PCR/cultura + Aciclovir IV se suspeita clínica ou exposição ativa'
    },
    {
        key: 'chagas',
        alert: 'Exposição perinatal à Doença de Chagas',
        conduct: 'Investigar transmissão vertical de Chagas: pesquisa direta de T. cruzi (micro-hematócrito/PCR) ao nascimento e sorologia IgG aos 9–12 meses'
    }
];

function formatTrStatus(staticData = {}, prefix = 'mae') {
    const status = staticData[`${prefix}TR_status`] || 'NR';
    if (status !== 'Reagente') return status;
    const regs = [];
    for (const [key, label] of SEROLOGY_ITEMS) {
        if (staticData[`${prefix}TR_${key}`]) regs.push(label);
    }
    if (staticData[`${prefix}TR_outros`]) {
        const custom = String(staticData[`${prefix}TR_outrosTexto`] || '').trim();
        regs.push(custom || 'Outras');
    }
    return regs.length > 0 ? `Reagente (${regs.join(', ')})` : 'Reagente';
}

function hasAnyTrPositive(staticData = {}, key) {
    return (
        (staticData.maeTR_status === 'Reagente' && Boolean(staticData[`maeTR_${key}`])) ||
        (staticData.rnTR_status === 'Reagente' && Boolean(staticData[`rnTR_${key}`]))
    );
}

const PENDING_EXAM_STATUSES = new Set([
    'Aguardando resultado',
    'Parcial (em andamento)',
    'Solicitado / A coletar',
    'Coletado / Aguardando resultado',
    'Em andamento',
    'Pendente',
    'AGUARDANDO'
]);

function isBloodGroup(val) {
    return /^(O|A|B|AB)[+-]$/.test(String(val || '').trim());
}

function formatVdrlStatus(staticData = {}, prefix = 'mae') {
    const status = staticData[`${prefix}VDRL`] || 'NR';
    if (status !== 'Reagente') return status;
    const tit = String(staticData[`${prefix}VDRLTitulacao`] || '').trim() || 'Titulação pendente';
    const rawDate = String(staticData[`${prefix}VDRLData`] || '').trim();
    const dateStr = rawDate ? formatShortDateBR(rawDate) : 'Data pendente';
    return `Reagente (Titulação: ${tit}, Data: ${dateStr})`;
}

function sanitizeLabsList(rawLabs) {
    if (!Array.isArray(rawLabs)) return [];
    return rawLabs
        .map((item) => {
            if (!item || typeof item !== 'object') return null;
            const exame = String(item.exame || '').trim();
            if (!exame) return null;
            return {
                exame,
                status: String(item.status || 'Aguardando resultado').trim(),
                resultado: String(item.resultado || '').trim()
            };
        })
        .filter(Boolean);
}

function sanitizeSerologyAndTyping(src = {}, base = {}) {
    const out = {};
    if (src.maeTS !== undefined) out.maeTS = String(src.maeTS || base.maeTS || 'O+').trim();
    if (src.rnTS !== undefined) out.rnTS = String(src.rnTS || base.rnTS || 'O+').trim();
    for (const prefix of ['mae', 'rn']) {
        if (src[`${prefix}VDRL`] !== undefined) out[`${prefix}VDRL`] = String(src[`${prefix}VDRL`] || 'NR').trim();
        if (src[`${prefix}VDRLTitulacao`] !== undefined) out[`${prefix}VDRLTitulacao`] = String(src[`${prefix}VDRLTitulacao`] || '').trim();
        if (src[`${prefix}VDRLData`] !== undefined) out[`${prefix}VDRLData`] = String(src[`${prefix}VDRLData`] || '').trim();
        if (src[`${prefix}TR_status`] !== undefined) out[`${prefix}TR_status`] = String(src[`${prefix}TR_status`] || 'NR').trim();
        if (src[`${prefix}TR_outros`] !== undefined) out[`${prefix}TR_outros`] = Boolean(src[`${prefix}TR_outros`]);
        if (src[`${prefix}TR_outrosTexto`] !== undefined) out[`${prefix}TR_outrosTexto`] = String(src[`${prefix}TR_outrosTexto`] || '').trim();
        for (const [key] of SEROLOGY_ITEMS) {
            const k = `${prefix}TR_${key}`;
            if (src[k] !== undefined) out[k] = Boolean(src[k]);
        }
    }
    return out;
}

function collectPendingWorkups(staticData = {}, clinicalData = {}) {
    const pending = [];
    const s = staticData || {};
    const c = clinicalData || {};
    const prot = c.protocolos || s.protocolos || {};
    const sif = c.sifilis || s.sifilis || {};

    if (PENDING_EXAM_STATUSES.has(s.maeTS) || s.maeTS === 'Desconhecido') {
        pending.push(`TS Mãe (${s.maeTS})`);
    }
    if (PENDING_EXAM_STATUSES.has(s.rnTS) || s.rnTS === 'Desconhecido') {
        pending.push(`TS RN (${s.rnTS})`);
    }
    if (PENDING_EXAM_STATUSES.has(s.maeVDRL)) {
        pending.push(`VDRL Mãe (${s.maeVDRL})`);
    } else if (s.maeVDRL === 'Reagente' && !String(s.maeVDRLTitulacao || '').trim()) {
        pending.push('Titulação VDRL Mãe (Pendente)');
    }
    if (PENDING_EXAM_STATUSES.has(s.rnVDRL)) {
        pending.push(`VDRL RN (${s.rnVDRL})`);
    } else if (
        (s.maeVDRL === 'Reagente' || (s.maeTR_status === 'Reagente' && s.maeTR_sifilis)) &&
        (!s.rnVDRL || s.rnVDRL === 'Não Realizado')
    ) {
        pending.push('VDRL RN pareado (Não realizado)');
    } else if (s.rnVDRL === 'Reagente' && !String(s.rnVDRLTitulacao || '').trim()) {
        pending.push('Titulação VDRL RN (Pendente)');
    }

    if (PENDING_EXAM_STATUSES.has(s.maeTR_status)) {
        pending.push(`TR / Sorologias Mãe (${s.maeTR_status})`);
    }
    if (PENDING_EXAM_STATUSES.has(s.rnTR_status)) {
        pending.push(`TR / Sorologias RN (${s.rnTR_status})`);
    }

    if (hasAnyTrPositive(s, 'hiv') && (!prot.hivTarvAdequada || prot.hivTarvAdequada === 'DESCONHECIDO')) {
        pending.push('HIV: comprovação TARV/CV materna pendente');
    }

    const maeTS = s.maeTS || '';
    const rnTS = s.rnTS || '';
    const hasAbo = isBloodGroup(maeTS) && isBloodGroup(rnTS) && maeTS.startsWith('O') && (rnTS.startsWith('A') || rnTS.startsWith('B'));
    const hasRh = isBloodGroup(maeTS) && isBloodGroup(rnTS) && maeTS.endsWith('-') && rnTS.endsWith('+');
    if ((hasAbo || hasRh) && PENDING_EXAM_STATUSES.has(prot.coombsDireto || 'Pendente')) {
        pending.push(`Coombs Direto (${prot.coombsDireto || 'Pendente'})`);
    }
    if (hasRh && PENDING_EXAM_STATUSES.has(prot.antiDMaterna || 'Pendente')) {
        pending.push(`Anti-D Materna (${prot.antiDMaterna || 'Pendente'})`);
    }

    const sifEval = evaluateSyphilisMS(s, { sifilis: sif });
    if (sifEval.active) {
        if (sif.sifTratMae === 'AGUARDANDO') pending.push('Sífilis: comprovação de tratamento materno pendente');
        if (sif.sifVdrlMaior === 'AGUARDANDO') pending.push('Sífilis: VDRL do RN aguardando resultado');
        if (sif.sifVdrlNR === 'AGUARDANDO') pending.push('Sífilis: resultado VDRL do RN aguardando');
        const isCong = sif.sifTratMae === 'NAO'
            || (sif.sifTratMae === 'SIM' && sif.sifVdrlMaior === 'SIM')
            || (sif.sifTratMae === 'SIM' && sif.sifVdrlMaior === 'NAO' && sif.sifExFisico === 'NAO' && sif.sifVdrlNR === 'NAO');
        if (isCong && (!sif.sifTodosNormais || sif.sifTodosNormais === 'AGUARDANDO')) {
            pending.push('Sífilis Congênita: exames (HEMO/RX/Líquor) aguardando resultado');
        }
        if (isCong && sif.sifTodosNormais === 'NAO' && (!sif.sifLiquorNormal || sif.sifLiquorNormal === 'AGUARDANDO')) {
            pending.push('Sífilis Congênita: Líquor aguardando resultado');
        }
    }

    const tri = c.triagens || s;
    const screeningLabels = [
        ['coracaozinho', 'Coraçãozinho'],
        ['orelhinha', 'Orelhinha'],
        ['olhinho', 'Olhinho'],
        ['linguinha', 'Linguinha'],
        ['pezinho', 'Pezinho']
    ];
    for (const [k, label] of screeningLabels) {
        if (PENDING_EXAM_STATUSES.has(tri[k])) {
            pending.push(`${label} (${tri[k]})`);
        }
    }

    const labs = sanitizeLabsList(c.labs !== undefined ? c.labs : s.labs);
    for (const lab of labs) {
        if (PENDING_EXAM_STATUSES.has(lab.status)) {
            const detail = lab.resultado ? ` — ${lab.resultado}` : '';
            pending.push(`${lab.exame} (${lab.status}${detail})`);
        }
    }

    return pending;
}

function evaluatePerinatalProtocols(staticData = {}, clinicalData = {}, hvInfo = {}, weightMetrics = {}) {
    const prot = clinicalData.protocolos || staticData.protocolos || {};
    const autoConduta = [];
    const autoAlerts = [];

    // 1. HIV perinatal (Mãe ou RN reagente)
    const hasHivExposure = hasAnyTrPositive(staticData, 'hiv');

    if (hasHivExposure) {
        autoAlerts.push('Exposição perinatal ao HIV');
        autoConduta.push('CONTRAINDICAR aleitamento materno (fornecer fórmula infantil + inibição de lactação)');
        if (prot.hivTarvAdequada === 'SIM') {
            autoConduta.push('Iniciar profilaxia ARV neonatal (AZT VO nas primeiras 4h de vida por 28 dias, conforme protocolo MS)');
        } else {
            autoConduta.push('Alto risco HIV: iniciar esquema ARV combinado neonatal nas primeiras 4h + solicitar Carga Viral e seguimento SAE');
        }
    }

    // 2. Hepatite B materna ou RN
    const hasHepBExposure = hasAnyTrPositive(staticData, 'hepb');
    if (hasHepBExposure) {
        autoAlerts.push('Exposição perinatal à Hepatite B');
        if (!prot.hepbVacinaFeita || !prot.hepbIghahbFeita) {
            autoConduta.push('URGENTE (<12h de vida): aplicar Vacina Hepatite B + Imunoglobulina Anti-HB (IGHAHB) em sítios musculares distintos');
        }
    }

    // 3. Hepatite C materna ou RN
    if (hasAnyTrPositive(staticData, 'hepc')) {
        autoAlerts.push('Exposição perinatal à Hepatite C');
        autoConduta.push('Encaminhar para seguimento ambulatorial (anti-HCV aos 18 meses / pesquisa RNA conforme protocolo)');
    }

    // 3b. HTLV (também contraindica aleitamento materno)
    const hasHtlvExposure = hasAnyTrPositive(staticData, 'htlv');
    if (hasHtlvExposure) {
        autoAlerts.push('Exposição perinatal ao HTLV');
        autoConduta.push('CONTRAINDICAR aleitamento materno por HTLV (fornecer fórmula infantil + inibição de lactação) e encaminhar para seguimento especializado');
    }

    // 3c. Demais STORCH (Toxoplasmose, CMV, Rubéola, Herpes, Chagas e Outras)
    for (const rule of EXTRA_STORCH_RULES) {
        if (hasAnyTrPositive(staticData, rule.key)) {
            autoAlerts.push(rule.alert);
            autoConduta.push(rule.conduct);
        }
    }
    if (hasAnyTrPositive(staticData, 'outros')) {
        const extraMae = staticData.maeTR_outros ? String(staticData.maeTR_outrosTexto || '').trim() : '';
        const extraRn = staticData.rnTR_outros ? String(staticData.rnTR_outrosTexto || '').trim() : '';
        const customText = [extraMae, extraRn].filter(Boolean).join(' / ');
        autoAlerts.push(customText ? `Sorologia/TR reagente: ${customText}` : 'Outra sorologia/TR reagente');
    }

    // 4. Incompatibilidade ABO / Rh -> vigilância hemolítica
    const maeTS = staticData.maeTS || '';
    const rnTS = staticData.rnTS || '';
    const hasAbo = isBloodGroup(maeTS) && isBloodGroup(rnTS) && maeTS.startsWith('O') && (rnTS.startsWith('A') || rnTS.startsWith('B'));
    const hasRh = isBloodGroup(maeTS) && isBloodGroup(rnTS) && maeTS.endsWith('-') && rnTS.endsWith('+');
    if (hasAbo || hasRh) {
        if (!prot.coombsDireto || prot.coombsDireto === 'Pendente' || prot.coombsDireto === 'Aguardando resultado') {
            autoConduta.push('Vigilância de icterícia precoce (<24h) + checar Coombs Direto, reticulócitos e BT se icterícia');
        }
        if (hasRh && prot.antiDMaterna !== 'Aplicada' && prot.antiDMaterna !== 'Não indicada') {
            autoConduta.push('Verificar indicação/aplicação de Imunoglobulina Anti-D materna até 72h pós-parto');
        }
    }

    // 5. Hipoglicemia neonatal
    const pn = toNum(staticData.pn);
    const hasHypoRisk =
        staticData.hdPeso === 'PIG' ||
        staticData.hdPeso === 'GIG' ||
        staticData.hdIdade === 'RNPT' ||
        (pn && (pn < 2500 || pn >= 4000)) ||
        Boolean(staticData.maeDiabetica || prot.maeDiabetica);

    if (hasHypoRisk) {
        autoAlerts.push('Risco de Hipoglicemia Neonatal');
        const dextro = toNum(prot.menorDextro);
        if (dextro !== null && dextro < 45) {
            autoAlerts.push(`Hipoglicemia registrada (Dextro ${dextro} mg/dL)`);
            autoConduta.push(`Manejar hipoglicemia (Dextro ${dextro} mg/dL): oferta enteral imediata ou SG 10% IV conforme protocolo + controle seriado`);
        } else if (prot.dextroStatus !== 'Normalizado') {
            autoConduta.push('Controle seriado de glicemia capilar (Dextro) + estímulo precoce ao aleitamento');
        }
    }

    // 6. Risco infeccioso / Sepse precoce
    const riscInf = staticData.riscosInfecciosos || prot.riscosInfecciosos || {};
    const infFactors = [];
    if (riscInf.bolsaRota18h) infFactors.push('BR ≥ 18h');
    if (riscInf.febreMaterna) infFactors.push('Febre/Corioamnionite');
    if (riscInf.egbSemProfilaxia) infFactors.push('EGB sem profilaxia ≥ 4h');
    if (riscInf.ituNaoTratada) infFactors.push('ITU materna não tratada');
    if (infFactors.length > 0) {
        autoAlerts.push(`Risco de Sepse Precoce (${infFactors.join(', ')})`);
        autoConduta.push('Vigilância infecciosa 48h (curva térmica/SSVV) e avaliar Hemograma, PCR e Hemocultura conforme protocolo');
    }

    // 7. Apgar 5º min < 7
    const apgar = parseApgar(staticData.apgar);
    if (apgar.apgar5 !== null && apgar.apgar5 < 7) {
        autoAlerts.push(`Apgar 5º min < 7 (${staticData.apgar}) — avaliar asfixia perinatal`);
        if (hvInfo.hours !== null && hvInfo.hours <= 6) {
            autoConduta.push('Janela < 6h: avaliar critérios de Encefalopatia Hipóxico-Isquêmica / Hipotermia Terapêutica (gasometria de cordão + Sarnat)');
        }
    }

    // 8. Coraçãozinho saturação MSD / MI
    const msd = toNum(prot.coracaozinhoMsd);
    const mi = toNum(prot.coracaozinhoMi);
    let coracaozinhoAlterado = false;
    if (msd !== null && mi !== null) {
        if (msd < 95 || mi < 95 || Math.abs(msd - mi) >= 3) {
            coracaozinhoAlterado = true;
            autoAlerts.push(`Coraçãozinho alterado (MSD ${msd}% / MI ${mi}%)`);
            autoConduta.push('Repetir oximetria de pulso (Teste do Coraçãozinho) em 1 hora; se persistir alterado, solicitar Ecocardiograma');
        }
    }

    // 9. Fototerapia ativa
    if (clinicalData.fototerapia && clinicalData.fototerapia.startsWith('Sim')) {
        autoConduta.push('Manter fototerapia com proteção ocular, controle térmico e reavaliação seriada de Bilirrubina');
    }

    // 10. Diurese calculada
    const diureseCalc = calculateDiuresisRate({
        diureseMl: clinicalData.diureseMl,
        horas: clinicalData.diureseHoras || 24,
        pesoG: weightMetrics.pesoHoje || pn
    });
    if (diureseCalc && diureseCalc.mlKgH < 1.0 && (hvInfo.hours === null || hvInfo.hours >= 24)) {
        autoAlerts.push(`Oligúria (${diureseCalc.mlKgH} mL/kg/h)`);
    }

    // 11. Eliminações atrasadas por HV
    if (hvInfo.hours !== null && hvInfo.hours >= 24 && /ausente|sem diurese/i.test(clinicalData.diurese || '')) {
        autoAlerts.push('Sem diurese com ≥ 24h de vida');
    }
    if (hvInfo.hours !== null && hvInfo.hours >= 48 && /ausente|sem mecônio/i.test(clinicalData.evacuacoes || '')) {
        autoAlerts.push('Atraso na eliminação de mecônio (> 48h)');
    }

    return {
        hasHivExposure,
        hasHtlvExposure,
        hasHepBExposure,
        hasAbo,
        hasRh,
        hasHypoRisk,
        infFactors,
        apgar,
        coracaozinhoAlterado,
        diureseCalc,
        autoAlerts,
        autoConduta
    };
}

function computeAlerts(staticData = {}, clinicalData = {}, weightMetrics = {}, hvInfo = {}) {
    const alertas = [];
    const maeTS = staticData.maeTS || '';
    const rnTS = staticData.rnTS || '';
    if (isBloodGroup(maeTS) && isBloodGroup(rnTS) && maeTS.startsWith('O') && (rnTS.startsWith('A') || rnTS.startsWith('B'))) {
        alertas.push('Incompatibilidade ABO');
    }
    if (isBloodGroup(maeTS) && isBloodGroup(rnTS) && maeTS.endsWith('-') && rnTS.endsWith('+')) {
        alertas.push('Incompatibilidade Rh');
    }

    const pn = toNum(staticData.pn);
    const estatura = toNum(staticData.estatura);
    const pc = toNum(staticData.pc);
    const pt = toNum(staticData.pt);
    const ig = toNum(clinicalData.igSemanas || staticData.igSemanas);

    if (pn) {
        if (pn < 2500) alertas.push('Baixo Peso');
        if (pn >= 4000) alertas.push('Macrossomia');
    }
    if (weightMetrics.variacaoPnPct !== null) {
        if (weightMetrics.variacaoPnPct < -10) alertas.push('Perda Ponderal > 10%');
        else if (weightMetrics.variacaoPnPct <= -7) alertas.push('Perda Ponderal 7–10% (revisar mamada)');
    }
    if (weightMetrics.variacaoDiariaPct !== null && weightMetrics.variacaoDiariaPct <= -3) {
        alertas.push('Perda Ponderal Diária ≥ 3%');
    }
    if (estatura) {
        if (estatura < 45) alertas.push('Comprimento Baixo');
        if (estatura > 55) alertas.push('Comprimento Alto');
    }

    if (pc) {
        if (ig) {
            const birthClass = classifyBirthIgWeight({ igSemanas: ig, sexo: staticData.hdSexo, pn, pc });
            if (birthClass && birthClass.pcStatus && birthClass.pcStatus !== 'PC adequado para IG') {
                alertas.push(birthClass.pcStatus);
            }
        } else {
            if (pc < 33) alertas.push('PC Baixo');
            if (pc > 37) alertas.push('PC Alto');
        }
    }
    if (pt) {
        if (pt < 30) alertas.push('PT Baixo');
        if (pt > 36) alertas.push('PT Alto');
    }

    const protEval = evaluatePerinatalProtocols(staticData, clinicalData, hvInfo, weightMetrics);
    for (const a of protEval.autoAlerts) {
        if (!alertas.includes(a)) alertas.push(a);
    }

    const bt = toNum(clinicalData.bilirrubinaTotal);
    if (bt && hvInfo.hours > 0) {
        const bhutani = evaluateJaundiceBhutani({
            hvHours: hvInfo.hours,
            btMgDl: bt,
            gestationalWeeks: ig || 38,
            hasRiskFactors: Boolean(clinicalData.fatorNeurotoxicidade || protEval.hasAbo || protEval.hasRh)
        });
        if (bhutani) {
            if (bhutani.earlyJaundice) {
                alertas.push(`Icterícia Precoce (<24h • BT ${bt} mg/dL)`);
            } else if (bhutani.indicatesPhoto) {
                alertas.push(`Hiperbilirrubinemia (BT ${bt} mg/dL — avaliar fototerapia)`);
            }
        }
    }

    return alertas;
}

function generateClinicalReportText({
    patient,
    clinicalData = {},
    weightMetrics = {},
    hvInfo = {},
    alerts = [],
    syphilisResult = null,
    authorSnapshot = null,
    reviewerSnapshot = null,
    reviewStatus = 'published',
    timestamp = new Date(),
    timeZone = 'America/Sao_Paulo'
}) {
    const s = patient.static_data || patient.staticData || {};
    const c = clinicalData || {};
    const getS = (k, fallback = '___') => (s[k] !== undefined && s[k] !== '' && s[k] !== null ? s[k] : fallback);
    const getC = (k, fallback = '___') => (c[k] !== undefined && c[k] !== '' && c[k] !== null ? c[k] : fallback);

    const leito = getC('leito', patient.leito || '___');
    const nome = patient.nome || getS('nome', 'RN');

    let tipoPartoStr = getS('tipoParto');
    if (tipoPartoStr === 'PC' && s.motivoPC) {
        tipoPartoStr += ` (Motivo: ${s.motivoPC})`;
    }

    const maeVDRLStr = formatVdrlStatus(s, 'mae');
    const rnVDRLStr = formatVdrlStatus(s, 'rn');

    const maeTRStr = formatTrStatus(s, 'mae');
    const rnTRStr = formatTrStatus(s, 'rn');

    const triagens = c.triagens || s;
    const getT = (k) => triagens[k] || s[k] || 'Não Realizado';

    const prot = c.protocolos || s.protocolos || {};
    let coracaozinhoStr = getT('coracaozinho');
    if (prot.coracaozinhoMsd && prot.coracaozinhoMi) {
        coracaozinhoStr += ` (MSD ${prot.coracaozinhoMsd}% | MI ${prot.coracaozinhoMi}%)`;
    }

    let linguinhaStr = getT('linguinha');
    if (linguinhaStr === 'Alterado') {
        const proc = triagens.linguinhaProcedimento || s.linguinhaProcedimento || 'Não realizado';
        const dataProc = triagens.linguinhaProcedimentoData || s.linguinhaProcedimentoData || '';
        linguinhaStr += proc === 'Não realizado'
            ? ' (Não realizado)'
            : ` (${proc} em ${formatShortDateBR(dataProc)})`;
    }

    const sif = syphilisResult || evaluateSyphilisMS(s, c);
    const protEval = evaluatePerinatalProtocols(s, c, hvInfo, weightMetrics);

    let condutaFinal = String(c.conduta || '');
    const extraConductItems = [
        ...(sif.active ? sif.conduta : []),
        ...protEval.autoConduta
    ];

    if (extraConductItems.length > 0) {
        let nextNum = 1;
        const regex = /^(\d+)[\-\.\)]/gm;
        let match;
        while ((match = regex.exec(condutaFinal)) !== null) {
            nextNum = parseInt(match[1], 10) + 1;
        }
        if (nextNum === 1 && condutaFinal.trim().length > 0) nextNum = 2;
        if (condutaFinal.trim().length > 0 && !condutaFinal.endsWith('\n')) condutaFinal += '\n';

        const lowerExisting = condutaFinal.toLowerCase();
        for (const item of extraConductItems) {
            const snippet = item.slice(0, 24).toLowerCase();
            if (!lowerExisting.includes(snippet)) {
                condutaFinal += `${nextNum}- ${item}\n`;
                nextNum++;
            }
        }
        condutaFinal = condutaFinal.trimEnd();
    }

    let hdTexto = `HD: ${getS('hdIdade', 'RNT')}, ${getS('hdPeso', 'AIG')}, SEXO ${getS('hdSexo', 'FEMININO')}`;
    if (alerts.length > 0) hdTexto += `, ${alerts.join(', ')}`;
    if (sif.active && sif.hd) hdTexto += `, ${sif.hd}`;

    const pesoLines = [];
    if (weightMetrics.pesoAnterior) {
        pesoLines.push(`PESO ANTERIOR: ${weightMetrics.pesoAnterior}g`);
    }
    if (weightMetrics.pesoHoje) {
        const parts = [`PESO DE HOJE: ${weightMetrics.pesoHoje}g`];
        if (weightMetrics.variacaoPnLabel) parts.push(`vs PN: ${weightMetrics.variacaoPnLabel}`);
        if (weightMetrics.variacaoDiariaLabel) parts.push(`vs anterior: ${weightMetrics.variacaoDiariaLabel}`);
        if (weightMetrics.gPerKgDay !== null) parts.push(`(${weightMetrics.gPerKgDay > 0 ? '+' : ''}${weightMetrics.gPerKgDay} g/kg/dia)`);
        pesoLines.push(parts.join(' | '));
    } else {
        pesoLines.push('PESO DE HOJE: ___g');
    }

    let evolucaoText = String(c.evolucao || '');
    if ((protEval.hasHivExposure || protEval.hasHtlvExposure) && /aleitamento materno exclusivo/i.test(evolucaoText)) {
        const causa = protEval.hasHivExposure && protEval.hasHtlvExposure
            ? 'HIV/HTLV'
            : protEval.hasHivExposure
                ? 'HIV'
                : 'HTLV';
        evolucaoText = evolucaoText.replace(
            /em aleitamento materno exclusivo[^.]*\./i,
            `em uso de fórmula infantil de partida (aleitamento materno contraindicado por exposição perinatal ao ${causa}), com adequada aceitação.`
        );
    }

    const extraClinica = [];
    const sv = c.sinaisVitais || {};
    const svParts = [];
    if (sv.fc) svParts.push(`FC: ${sv.fc} bpm`);
    if (sv.fr) svParts.push(`FR: ${sv.fr} irpm`);
    if (sv.tax) svParts.push(`Tax: ${sv.tax} °C`);
    if (sv.sat) svParts.push(`SatO2: ${sv.sat}%`);
    if (svParts.length > 0) extraClinica.push(`SINAIS VITAIS: ${svParts.join(' | ')}`);

    if (c.dieta) extraClinica.push(`DIETA / NUTRIÇÃO: ${c.dieta}`);
    if (c.diurese || c.evacuacoes || protEval.diureseCalc) {
        const diureseExtra = protEval.diureseCalc ? ` (${protEval.diureseCalc.mlKgH} mL/kg/h)` : '';
        extraClinica.push(`ELIMINAÇÕES: Diurese: ${c.diurese || '--'}${diureseExtra} | Evacuações: ${c.evacuacoes || '--'}`);
    }
    if (c.bilirrubinaTotal || (c.fototerapia && c.fototerapia !== 'Não')) {
        extraClinica.push(`ICTERÍCIA / BILIRRUBINA: BT ${c.bilirrubinaTotal || '--'} mg/dL | Fototerapia: ${c.fototerapia || 'Não'}`);
    }
    if (prot.menorDextro) {
        extraClinica.push(`GLICEMIA CAPILAR (DEXTRO): Menor registro ${prot.menorDextro} mg/dL (${prot.dextroStatus || 'Em controle'})`);
    }
    if (c.silvermanResumo) {
        extraClinica.push(c.silvermanResumo);
    }
    if (Array.isArray(c.antibioticos) && c.antibioticos.length > 0) {
        const atbStr = c.antibioticos.map((a) => `${a.nome} (D${a.dia}${a.duracao ? '/' + a.duracao : ''})`).join(', ');
        extraClinica.push(`ANTIBIÓTICOS: ${atbStr}`);
    }
    if (Array.isArray(c.dispositivos) && c.dispositivos.length > 0) {
        const dispStr = c.dispositivos.map((d) => `${d.nome}${d.dia ? ` (D${d.dia})` : ''}`).join(', ');
        extraClinica.push(`DISPOSITIVOS / SUPORTE: ${dispStr}`);
    }
    if (c.tigResumo) {
        extraClinica.push(`HIDRATAÇÃO VENOSA / TIG: ${c.tigResumo}`);
    }

    const labsList = sanitizeLabsList(c.labs !== undefined ? c.labs : s.labs);
    if (labsList.length > 0) {
        const labsFormatted = labsList.map((l) => {
            const detail = l.resultado ? `: ${l.resultado}` : '';
            return `${l.exame} [${l.status}]${detail}`;
        });
        extraClinica.push(`EXAMES LABORATORIAIS / COMPLEMENTARES:\n- ${labsFormatted.join('\n- ')}`);
    }

    const pendingWorkups = collectPendingWorkups(s, c);
    if (pendingWorkups.length > 0) {
        extraClinica.push(`PENDÊNCIAS / AGUARDANDO RESULTADO: ${pendingWorkups.join(' | ')}`);
    }

    const examesSifilisStr = sif.active && sif.examesReq
        ? `\n\nEXAMES SOLICITADOS (MS):\n- ${sif.examesReq}`
        : '';

    const stampLines = [];
    if (authorSnapshot) {
        stampLines.push(`Evoluído por: ${formatActorStamp(authorSnapshot)} em ${formatDateTimeBR(timestamp, timeZone)}`);
    }
    if (reviewStatus === 'pending_review') {
        stampLines.push('Status: Evolução de acadêmico aguardando revisão/validação médica.');
    } else if (reviewStatus === 'reviewed' && reviewerSnapshot) {
        stampLines.push(`Validado/Coassinado por: ${formatActorStamp(reviewerSnapshot)}`);
    }

    const sections = [
        `LEITO ${leito} - ${nome}`,
        '',
        `RN nascido de ${tipoPartoStr} ${formatShortDateBR(getS('dataNasc', ''))}, às ${getS('horaNasc')}H - HV: ${hvInfo.label || '___'}`,
        `Apgar: ${getS('apgar')} | Capurro: ${getS('capurro')} | Comp: ${getS('estatura')} cm`,
        `PN: ${getS('pn')}g | PC: ${getS('pc')} cm | PT: ${getS('pt')} cm`,
        `Mãe - TS: ${getS('maeTS')} / VDRL: ${maeVDRLStr} / Teste rápido: ${maeTRStr}`,
        `RN - TS: ${getS('rnTS')} / VDRL: ${rnVDRLStr} / Teste rápido: ${rnTRStr}`,
        '',
        hdTexto,
        '',
        'TESTES DE TRIAGEM NEONATAL:',
        `Coraçãozinho: ${coracaozinhoStr}`,
        `Orelhinha: ${getT('orelhinha')}`,
        `Olhinho: ${getT('olhinho')}`,
        `Linguinha: ${linguinhaStr}`,
        `Pezinho: ${getT('pezinho')}`,
        '',
        `VACINAS BCG e HEP B: ${getT('vacinas')}`,
        '',
        `EVOLUÇÃO: ${evolucaoText}`,
        ...pesoLines,
        ...(extraClinica.length > 0 ? ['', ...extraClinica] : []),
        '',
        'EXAME FÍSICO:',
        `${c.exameFisico || ''}${examesSifilisStr}`,
        '',
        'CONDUTA:',
        condutaFinal || '1- Aguardo tempo hábil'
    ];

    if (stampLines.length > 0) {
        sections.push('', '---', ...stampLines);
    }

    return sections.join('\n');
}

module.exports = {
    safeTimezone,
    getTimezoneParts,
    getShiftDateInTimezone,
    formatDateTimeBR,
    formatShortDateBR,
    calculateHV,
    parseApgar,
    classifyBirthIgWeight,
    calculateWeightMetrics,
    calculateDiuresisRate,
    evaluateSyphilisMS,
    evaluateJaundiceBhutani,
    calculateHydrationTIG,
    calculateEnteralNutrition,
    calculateSilvermanScore,
    calculateNeonatalDrugDose,
    NEONATAL_DRUGS,
    SEROLOGY_ITEMS,
    PENDING_EXAM_STATUSES,
    isBloodGroup,
    formatTrStatus,
    formatVdrlStatus,
    sanitizeLabsList,
    sanitizeSerologyAndTyping,
    collectPendingWorkups,
    evaluatePerinatalProtocols,
    computeAlerts,
    generateClinicalReportText
};
