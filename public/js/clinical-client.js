export const RNT_EXAM_TEMPLATE = (sexo = 'FEMININO') => {
    let genitalia = '-  GENITURINÁRIO: Genitália típica. Ânus pérvio.';
    if (sexo === 'FEMININO') {
        genitalia = '-  GENITURINÁRIO: Genitália feminina tópica, sem alterações. Ânus pérvio.';
    } else if (sexo === 'MASCULINO') {
        genitalia = '-  GENITURINÁRIO: Genitália masculina tópica, testículos tópicos bilateralmente em bolsa escrotal, sem alterações. Ânus pérvio.';
    }
    return `Recém-nascido em bom estado geral, ativo, reativo, eupneico, afebril, acianótico e anictérico.
-  NEUROLÓGICO: Fontanela anterior (bregma) plana e normotensa. Reflexos primitivos presentes, simétricos e adequados para a idade.
-  CABEÇA E PESCOÇO: Crânio sem deformidades. Orelhas normoimplantadas. Palato íntegro. Clavículas íntegras, sem crepitações.
-  AP: Murmúrio vesicular presente bilateralmente, sem ruídos adventícios.
-  ACV: Bulhas normofonéticas em dois tempos, ritmo cardíaco regular, sem sopros.
-  ABDOME: Plano, flácido, normotenso, ruídos hidroaéreos presentes, sem visceromegalias ou dor à palpação. Coto umbilical de aspecto gelatinoso, sem sinais flogísticos.
${genitalia}
-  SISTEMA MUSCULOESQUELÉTICO: Extremidades simétricas e bem perfundidas. Ortolani e Barlow negativos bilateralmente. Hálux sem alterações.
-  PELE: Íntegra, corada, sem lesões cutâneas ou exantemáticas.`;
};

export const RNPT_EXAM_TEMPLATE = (sexo = 'FEMININO') => {
    let genitalia = '-  GENITURINÁRIO: Genitália típica. Ânus pérvio.';
    if (sexo === 'FEMININO') genitalia = '-  GENITURINÁRIO: Genitália típica feminina. Ânus pérvio.';
    else if (sexo === 'MASCULINO') genitalia = '-  GENITURINÁRIO: Genitália típica masculina. Ânus pérvio.';
    return `REG/BEG, eupneico/taquipneico leve, reativo ao manuseio, acianótico, afebril, anictérico.
-  NEUROLÓGICO: Bregma plana e normotensa. Reflexos adequados para a idade gestacional.
-  CABEÇA E PESCOÇO: Crânio sem deformidades. Orelhas com cartilagem fina. Palato íntegro. Clavículas íntegras.
-  AP: Murmúrio vesicular presente bilateralmente, sem ruídos adventícios (ou leve tiragem intercostal).
-  ACV: Bulhas normofonéticas em dois tempos, ritmo cardíaco regular, sem sopros.
-  ABDOME: Simétrico, flácido, sem visceromegalias. Coto umbilical com bom aspecto.
${genitalia}
-  SISTEMA MUSCULOESQUELÉTICO: Extremidades simétricas.
-  PELE: Fina, gelatinosa, sem lesões.`;
};

export const DEFAULT_EVOLUTION_TEXT =
    'RN evoluindo bem. Apresenta sucção eficaz, em aleitamento materno exclusivo sob livre demanda, com boa pega e adequada aceitação. Eliminações fisiológicas presentes, com diurese e evacuações compatíveis com a idade. Mantém sono e períodos de vigília adequados.';

export const HIV_EVOLUTION_TEXT =
    'RN evoluindo bem. Apresenta sucção eficaz, em uso de fórmula infantil de partida (aleitamento materno contraindicado por exposição perinatal ao HIV), com adequada aceitação. Eliminações fisiológicas presentes, com diurese e evacuações compatíveis com a idade. Mantém sono e períodos de vigília adequados.';

export const CONDUTA_TEMPLATES = {
    HABIL: '1- Aguardo tempo hábil',
    ALTA: `1 - Alta Hospitalar
2 - Realizar Puericultura em UBS - 1ª Consulta com 07 dias de vida;
3 - Seguir Calendário Vacinal - Próximas vacinas com 02 meses de vida;
4 - Realizar Teste do Pezinho 2º - 5º dia de vida;
5 - Repetir Teste do Olhinho com 06 meses de vida e Avaliação Oftalmológica com 01 ano de idade;
6 - Receita para casa.`
};

export function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function formatDateTimeBR(isoOrDate, timeZone = 'America/Sao_Paulo') {
    if (!isoOrDate) return '--';
    try {
        const d = new Date(isoOrDate);
        return new Intl.DateTimeFormat('pt-BR', {
            timeZone,
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        }).format(d);
    } catch {
        return String(isoOrDate);
    }
}

export function formatShortDateBR(dateValue) {
    if (!dateValue) return '___';
    const raw = dateValue instanceof Date ? dateValue.toISOString() : String(dateValue).trim();
    const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T|\s)/);
    if (match) {
        return `${match[3]}/${match[2]}/${match[1].substring(2)}`;
    }
    return raw;
}

export function calculateClientHV(dataNasc, horaNasc) {
    if (!dataNasc || !horaNasc) return { hours: null, daysOfLife: null, label: '' };
    const birth = new Date(`${dataNasc}T${horaNasc}`);
    const diffMs = Date.now() - birth.getTime();
    if (Number.isNaN(diffMs)) return { hours: null, daysOfLife: null, label: '' };
    if (diffMs < 0) return { hours: -1, daysOfLife: 0, label: 'Data futura!' };
    const hours = Math.floor(diffMs / 3600000);
    const days = Math.floor(hours / 24) + 1;
    return { hours, daysOfLife: days, label: `${hours}H (D${days})` };
}

export function parseApgar(apgarStr) {
    if (!apgarStr) return { apgar1: null, apgar5: null };
    const nums = String(apgarStr).match(/\d+/g);
    if (!nums || nums.length === 0) return { apgar1: null, apgar5: null };
    return {
        apgar1: nums[0] !== undefined ? Number(nums[0]) : null,
        apgar5: nums[1] !== undefined ? Number(nums[1]) : null
    };
}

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

export function classifyBirthIgWeight({ igSemanas, sexo = 'FEMININO', pn, pc, dvDays = 1 }) {
    const ig = Number(igSemanas);
    const pnNum = pn ? Number(pn) : null;
    const pcNum = pc ? Number(pc) : null;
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

    return { igSemanas: ig, hdIdade, hdPeso, p10G: p10, p90G: p90, pcMinCm: pcMin, pcMaxCm: pcMax, pcStatus, correctedIgLabel };
}

export function calculateClientWeightMetrics({ pn, pesoAnterior, pesoAnteriorAt, pesoHoje }) {
    const pnNum = pn ? Number(pn) : null;
    const prevNum = pesoAnterior ? Number(pesoAnterior) : null;
    const todayNum = pesoHoje ? Number(pesoHoje) : null;

    let variacaoPnPct = null;
    let variacaoPnLabel = '';
    if (pnNum && todayNum) {
        const pct = ((todayNum - pnNum) / pnNum) * 100;
        variacaoPnPct = Number(pct.toFixed(2));
        variacaoPnLabel = pct >= 0
            ? `Ganho de ${Math.abs(pct).toFixed(2)}%`
            : `Perda de ${Math.abs(pct).toFixed(2)}%`;
    }

    let variacaoDiariaG = null;
    let variacaoDiariaPct = null;
    let variacaoDiariaLabel = '';
    let gPerKgDay = null;
    if (prevNum && todayNum) {
        variacaoDiariaG = Math.round(todayNum - prevNum);
        variacaoDiariaPct = Number((((todayNum - prevNum) / prevNum) * 100).toFixed(2));
        const sign = variacaoDiariaG >= 0 ? '+' : '';
        variacaoDiariaLabel = `${sign}${variacaoDiariaG}g (${sign}${variacaoDiariaPct.toFixed(2)}%)`;

        if (pesoAnteriorAt) {
            const elapsedH = (Date.now() - new Date(pesoAnteriorAt).getTime()) / 3600000;
            if (elapsedH >= 6) {
                gPerKgDay = Number(((variacaoDiariaG / (todayNum / 1000)) / (elapsedH / 24)).toFixed(1));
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
        variacaoDiariaLabel,
        gPerKgDay
    };
}

export function calculateDiuresisRate({ diureseMl, horas = 24, pesoG }) {
    const vol = Number(diureseMl);
    const hrs = Number(horas) || 24;
    const peso = Number(pesoG);
    if (!vol || vol < 0 || !peso || peso <= 0 || hrs <= 0) return null;
    const mlKgH = Number((vol / (peso / 1000) / hrs).toFixed(2));
    let status = 'Normal';
    if (mlKgH < 1.0) status = 'Oligúria (< 1,0 mL/kg/h)';
    else if (mlKgH > 5.0) status = 'Poliúria (> 5,0 mL/kg/h)';
    return { mlKgH, status };
}

export function evaluateClientBhutani({ hvHours, btMgDl, gestationalWeeks = 38, hasRiskFactors = false }) {
    const hv = Number(hvHours);
    const bt = Number(btMgDl);
    const ig = Number(gestationalWeeks) || 38;
    if (!hv || hv <= 0 || !bt || bt <= 0) return null;

    let lowRiskCut = 7.0;
    let highIntermCut = 10.0;
    let highRiskCut = 12.5;
    let photoThreshold = 15.0;

    if (hv <= 24) {
        lowRiskCut = 4.0; highIntermCut = 6.0; highRiskCut = 8.0;
        photoThreshold = ig >= 38 ? 10.0 : 8.0;
    } else if (hv <= 48) {
        lowRiskCut = 7.0; highIntermCut = 9.5; highRiskCut = 12.0;
        photoThreshold = ig >= 38 ? 13.5 : 11.5;
    } else if (hv <= 72) {
        lowRiskCut = 9.5; highIntermCut = 12.5; highRiskCut = 15.0;
        photoThreshold = ig >= 38 ? 16.0 : 14.0;
    } else {
        lowRiskCut = 11.0; highIntermCut = 14.5; highRiskCut = 17.0;
        photoThreshold = ig >= 38 ? 18.0 : 15.5;
    }

    if (hasRiskFactors) photoThreshold = Number(Math.max(5.0, photoThreshold - 2.0).toFixed(1));

    let zone = 'Zona de Baixo Risco';
    if (bt >= highRiskCut) zone = 'Zona de Alto Risco (Percentil ≥ 95)';
    else if (bt >= highIntermCut) zone = 'Zona Intermediária-Alta (Percentil 75–95)';
    else if (bt >= lowRiskCut) zone = 'Zona Intermediária-Baixa (Percentil 40–75)';

    return {
        earlyJaundice: hv < 24 && bt >= 5.0,
        zone,
        photoThreshold,
        indicatesPhoto: bt >= photoThreshold
    };
}

export function evaluateClientSyphilis(staticData = {}, sif = {}) {
    const hasSifilis =
        staticData.maeVDRL === 'Reagente' ||
        staticData.rnVDRL === 'Reagente' ||
        (staticData.maeTR_status === 'Reagente' && staticData.maeTR_sifilis) ||
        (staticData.rnTR_status === 'Reagente' && staticData.rnTR_sifilis);

    if (!hasSifilis) return { active: false, hd: '', conduta: [], examesReq: '' };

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
        if (vdrlMaior === 'SIM') isCongenita = true;
        else if (vdrlMaior === 'AGUARDANDO') {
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

export const SEROLOGY_ITEMS = [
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

export function hasAnyTrPositive(staticData = {}, key) {
    return (
        (staticData.maeTR_status === 'Reagente' && Boolean(staticData[`maeTR_${key}`])) ||
        (staticData.rnTR_status === 'Reagente' && Boolean(staticData[`rnTR_${key}`]))
    );
}

export function formatTrStatus(staticData = {}, prefix = 'mae') {
    const status = staticData[`${prefix}TR_status`] || 'NR';
    if (status !== 'Reagente') return status;
    const reagentes = [];
    for (const [key, label] of SEROLOGY_ITEMS) {
        if (staticData[`${prefix}TR_${key}`]) reagentes.push(label);
    }
    if (staticData[`${prefix}TR_outros`]) {
        const extra = String(staticData[`${prefix}TR_outrosTexto`] || '').trim();
        reagentes.push(extra || 'Outras');
    }
    return reagentes.length > 0 ? `Reagente (${reagentes.join(', ')})` : 'Reagente';
}

export const PENDING_EXAM_STATUSES = new Set([
    'Aguardando resultado',
    'Parcial (em andamento)',
    'Solicitado / A coletar',
    'Coletado / Aguardando resultado',
    'Em andamento',
    'Pendente',
    'AGUARDANDO'
]);

export function isBloodGroup(val) {
    return /^(O|A|B|AB)[+-]$/.test(String(val || '').trim());
}

export function formatVdrlStatus(staticData = {}, prefix = 'mae') {
    const status = staticData[`${prefix}VDRL`] || 'NR';
    if (status !== 'Reagente') return status;
    const tit = String(staticData[`${prefix}VDRLTitulacao`] || '').trim() || 'Titulação pendente';
    const rawDate = String(staticData[`${prefix}VDRLData`] || '').trim();
    const dateStr = rawDate ? formatShortDateBR(rawDate) : 'Data pendente';
    return `Reagente (Titulação: ${tit}, Data: ${dateStr})`;
}

export function sanitizeLabsList(rawLabs) {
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

export function collectPendingWorkups(staticData = {}, clinicalData = {}) {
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

    const sifEval = evaluateClientSyphilis(s, sif);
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

export function evaluateClientPerinatalProtocols(staticData = {}, clinicalData = {}, hvInfo = {}, weightMetrics = {}) {
    const prot = clinicalData.protocolos || staticData.protocolos || {};
    const autoConduta = [];
    const autoAlerts = [];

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

    const hasHepBExposure = hasAnyTrPositive(staticData, 'hepb');
    if (hasHepBExposure) {
        autoAlerts.push('Exposição perinatal à Hepatite B');
        if (!prot.hepbVacinaFeita || !prot.hepbIghahbFeita) {
            autoConduta.push('URGENTE (<12h de vida): aplicar Vacina Hepatite B + Imunoglobulina Anti-HB (IGHAHB) em sítios musculares distintos');
        }
    }

    if (hasAnyTrPositive(staticData, 'hepc')) {
        autoAlerts.push('Exposição perinatal à Hepatite C');
        autoConduta.push('Encaminhar para seguimento ambulatorial (anti-HCV aos 18 meses / pesquisa RNA conforme protocolo)');
    }

    const hasHtlvExposure = hasAnyTrPositive(staticData, 'htlv');
    if (hasHtlvExposure) {
        autoAlerts.push('Exposição perinatal ao HTLV');
        autoConduta.push('CONTRAINDICAR aleitamento materno por HTLV (fornecer fórmula infantil + inibição de lactação) e encaminhar para seguimento especializado');
    }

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

    const pn = Number(staticData.pn);
    const hasHypoRisk =
        staticData.hdPeso === 'PIG' ||
        staticData.hdPeso === 'GIG' ||
        staticData.hdIdade === 'RNPT' ||
        (pn > 0 && (pn < 2500 || pn >= 4000)) ||
        Boolean(staticData.maeDiabetica || prot.maeDiabetica);

    if (hasHypoRisk) {
        autoAlerts.push('Risco de Hipoglicemia Neonatal');
        const dextro = prot.menorDextro ? Number(prot.menorDextro) : null;
        if (dextro !== null && dextro < 45) {
            autoAlerts.push(`Hipoglicemia registrada (Dextro ${dextro} mg/dL)`);
            autoConduta.push(`Manejar hipoglicemia (Dextro ${dextro} mg/dL): oferta enteral imediata ou SG 10% IV conforme protocolo + controle seriado`);
        } else if (prot.dextroStatus !== 'Normalizado') {
            autoConduta.push('Controle seriado de glicemia capilar (Dextro) + estímulo precoce ao aleitamento');
        }
    }

    const riscInf = prot.riscosInfecciosos || staticData.riscosInfecciosos || {};
    const infFactors = [];
    if (riscInf.bolsaRota18h) infFactors.push('BR ≥ 18h');
    if (riscInf.febreMaterna) infFactors.push('Febre/Corioamnionite');
    if (riscInf.egbSemProfilaxia) infFactors.push('EGB sem profilaxia ≥ 4h');
    if (riscInf.ituNaoTratada) infFactors.push('ITU materna não tratada');
    if (infFactors.length > 0) {
        autoAlerts.push(`Risco de Sepse Precoce (${infFactors.join(', ')})`);
        autoConduta.push('Vigilância infecciosa 48h (curva térmica/SSVV) e avaliar Hemograma, PCR e Hemocultura conforme protocolo');
    }

    const apgar = parseApgar(staticData.apgar);
    if (apgar.apgar5 !== null && apgar.apgar5 < 7) {
        autoAlerts.push(`Apgar 5º min < 7 (${staticData.apgar}) — avaliar asfixia perinatal`);
        if (hvInfo.hours !== null && hvInfo.hours <= 6) {
            autoConduta.push('Janela < 6h: avaliar critérios de Encefalopatia Hipóxico-Isquêmica / Hipotermia Terapêutica (gasometria de cordão + Sarnat)');
        }
    }

    const msd = prot.coracaozinhoMsd ? Number(prot.coracaozinhoMsd) : null;
    const mi = prot.coracaozinhoMi ? Number(prot.coracaozinhoMi) : null;
    let coracaozinhoCheck = null;
    if (msd && mi) {
        const diff = Math.abs(msd - mi);
        const alterado = msd < 95 || mi < 95 || diff >= 3;
        coracaozinhoCheck = { alterado, diff, msd, mi };
        if (alterado) {
            autoAlerts.push(`Coraçãozinho alterado (MSD ${msd}% / MI ${mi}%)`);
            autoConduta.push('Repetir oximetria de pulso (Teste do Coraçãozinho) em 1 hora; se persistir alterado, solicitar Ecocardiograma');
        }
    }

    if (clinicalData.fototerapia && clinicalData.fototerapia.startsWith('Sim')) {
        autoConduta.push('Manter fototerapia com proteção ocular, controle térmico e reavaliação seriada de Bilirrubina');
    }

    const diureseCalc = calculateDiuresisRate({
        diureseMl: clinicalData.diureseMl,
        horas: clinicalData.diureseHoras || 24,
        pesoG: weightMetrics.pesoHoje || pn
    });
    if (diureseCalc && diureseCalc.mlKgH < 1.0 && (hvInfo.hours === null || hvInfo.hours >= 24)) {
        autoAlerts.push(`Oligúria (${diureseCalc.mlKgH} mL/kg/h)`);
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
        coracaozinhoCheck,
        diureseCalc,
        autoAlerts,
        autoConduta
    };
}

export function evaluateClientTemporalWindows(hvInfo = {}, triagens = {}, prot = {}) {
    const hv = hvInfo.hours;
    if (hv === null || hv < 0) return [];
    const reminders = [];

    if (hv <= 12) {
        if (triagens.vacinas && triagens.vacinas !== 'Realizados') {
            reminders.push('0–12h: Aplicar Vacinas BCG/Hep B (e Vitamina K / Credé se sala de parto)');
        }
    }
    if (hv >= 24 && hv <= 48) {
        if (triagens.coracaozinho === 'Não Realizado') reminders.push('Janela 24–48h: Realizar Teste do Coraçãozinho (MSD + MI)');
        if (triagens.olhinho === 'Não Realizado') reminders.push('Realizar Teste do Olhinho antes da alta');
        if (triagens.linguinha === 'Não Realizado') reminders.push('Realizar Teste da Linguinha');
    }
    if (hv >= 48) {
        if (triagens.pezinho === 'Não Realizado') reminders.push('≥ 48h de vida: Coletar Teste do Pezinho');
        if (triagens.orelhinha === 'Não Realizado') reminders.push('Agendar/realizar Teste da Orelhinha');
    }
    if (prot.hasHepBExposure && (!prot.hepbVacinaFeita || !prot.hepbIghahbFeita)) {
        reminders.unshift('URGENTE (< 12h): Vacina Hep B + Imunoglobulina IGHAHB pendentes!');
    }
    return reminders;
}

export function getPreDischargeWarnings(triagens = {}, weightMetrics = {}) {
    const pending = [];
    if (triagens.coracaozinho === 'Não Realizado') pending.push('Teste do Coraçãozinho');
    if (triagens.olhinho === 'Não Realizado') pending.push('Teste do Olhinho');
    if (triagens.linguinha === 'Não Realizado') pending.push('Teste da Linguinha');
    if (triagens.vacinas !== 'Realizados') pending.push('Vacinas BCG/Hep B');
    if (weightMetrics.variacaoPnPct !== null && weightMetrics.variacaoPnPct < -10) {
        pending.push('Perda ponderal > 10% (avaliar segurança da alta)');
    }
    return pending;
}

export function applySmartExamTag(currentText, tagId) {
    let text = currentText || '';
    if (tagId === 'Icterícia Zona I' || tagId === 'Icterícia Zona II-III') {
        const label = tagId === 'Icterícia Zona I' ? 'ictérico (Zona I de Kramer)' : 'ictérico (Zona II-III de Kramer)';
        if (/\banictérico\b/i.test(text)) {
            return text.replace(/\banictérico\b/i, label);
        }
        return `${tagId}. ${text}`;
    }
    if (tagId === 'Desconforto respiratório leve') {
        if (/\beupneico\b/i.test(text)) {
            return text.replace(/\beupneico\b/i, 'com desconforto respiratório leve');
        }
        return `${tagId}. ${text}`;
    }
    if (tagId === 'Sopro sistólico pancardíaco') {
        if (/sem sopros/i.test(text)) {
            return text.replace(/sem sopros/i, 'com sopro sistólico pancardíaco');
        }
        return `${tagId}. ${text}`;
    }
    if (tagId === 'Coto umbilical com secreção') {
        if (/sem sinais flogísticos/i.test(text)) {
            return text.replace(/sem sinais flogísticos/i, 'com secreção e sinais flogísticos');
        }
        return `${tagId}. ${text}`;
    }
    return `${tagId}. ${text}`;
}

export function adjustEvolutionTextForHiv(text, hasHivExposure, hasHtlvExposure = false) {
    if ((!hasHivExposure && !hasHtlvExposure) || !text) return text;
    if (/aleitamento materno exclusivo/i.test(text)) {
        const causa = hasHivExposure && hasHtlvExposure
            ? 'HIV/HTLV'
            : hasHivExposure
                ? 'HIV'
                : 'HTLV';
        return text.replace(
            /em aleitamento materno exclusivo[^.]*\./i,
            `em uso de fórmula infantil de partida (aleitamento materno contraindicado por exposição perinatal ao ${causa}), com adequada aceitação.`
        );
    }
    return text;
}

export function buildWeightChartSvg(weightHistory = [], pn = null) {
    const points = [];
    if (pn && Number(pn) > 0) {
        points.push({ label: 'PN', pesoG: Number(pn) });
    }
    for (const item of weightHistory) {
        if (item.pesoG) {
            points.push({
                label: item.hvLabel ? item.hvLabel.split(' ')[0] : formatShortDateBR(item.shiftDate),
                pesoG: Number(item.pesoG)
            });
        }
    }
    if (points.length < 2) {
        return '<p class="muted" style="margin:0;">Registre pelo menos uma pesagem diária para visualizar a curva ponderal em relação ao peso de nascimento.</p>';
    }

    const w = 560;
    const h = 150;
    const padX = 42;
    const padY = 24;
    const weights = points.map((p) => p.pesoG);
    const minW = Math.min(...weights) - 60;
    const maxW = Math.max(...weights) + 60;
    const spanW = Math.max(100, maxW - minW);

    const coords = points.map((p, idx) => {
        const x = padX + (idx / (points.length - 1)) * (w - padX * 2);
        const y = h - padY - ((p.pesoG - minW) / spanW) * (h - padY * 2);
        return { ...p, x: Math.round(x), y: Math.round(y) };
    });

    const polyline = coords.map((c) => `${c.x},${c.y}`).join(' ');
    const circles = coords.map((c) => `
        <g>
            <circle cx="${c.x}" cy="${c.y}" r="4.5" fill="var(--primary)" stroke="var(--bg-panel)" stroke-width="2" />
            <text x="${c.x}" y="${c.y - 9}" text-anchor="middle" font-size="10" font-weight="700" fill="var(--text-main)">${c.pesoG}g</text>
            <text x="${c.x}" y="${h - 6}" text-anchor="middle" font-size="9.5" fill="var(--text-muted)">${escapeHtml(c.label)}</text>
        </g>
    `).join('');

    return `
        <svg viewBox="0 0 ${w} ${h}" style="width:100%;max-width:${w}px;height:auto;display:block;margin:0 auto;">
            <polyline fill="none" stroke="var(--primary)" stroke-width="2.5" stroke-linejoin="round" points="${polyline}" />
            ${circles}
        </svg>
    `;
}

export function copyPlainText(text) {
    if (!text) return Promise.reject(new Error('Texto vazio'));
    if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text);
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    return Promise.resolve();
}

export function printReportText(text, title = 'TomPED - Evolução Clínica') {
    const win = window.open('', '', 'width=820,height=640');
    if (!win) return;
    win.document.write(`
        <!DOCTYPE html>
        <html lang="pt-BR">
            <head>
                <meta charset="UTF-8" />
                <title>${escapeHtml(title)}</title>
                <style>
                    body { font-family: 'Courier New', Courier, monospace; padding: 24px; line-height: 1.5; white-space: pre-wrap; font-size: 13.5px; color: #000; background: #fff; }
                </style>
            </head>
            <body>${escapeHtml(text)}</body>
        </html>
    `);
    win.document.close();
    win.focus();
    setTimeout(() => {
        win.print();
        win.close();
    }, 250);
}

export function computeClientAlerts(staticData = {}, weightMetrics = {}, clinicalData = {}, hvInfo = {}) {
    const alertas = [];
    const maeTS = staticData.maeTS || '';
    const rnTS = staticData.rnTS || '';
    if (isBloodGroup(maeTS) && isBloodGroup(rnTS) && maeTS.startsWith('O') && (rnTS.startsWith('A') || rnTS.startsWith('B'))) alertas.push('Incompatibilidade ABO');
    if (isBloodGroup(maeTS) && isBloodGroup(rnTS) && maeTS.endsWith('-') && rnTS.endsWith('+')) alertas.push('Incompatibilidade Rh');

    const pn = Number(staticData.pn);
    const estatura = Number(staticData.estatura);
    const pc = Number(staticData.pc);
    const pt = Number(staticData.pt);
    const ig = Number(clinicalData.igSemanas || staticData.igSemanas);

    if (pn) {
        if (pn < 2500) alertas.push('Baixo Peso');
        if (pn >= 4000) alertas.push('Macrossomia');
    }
    if (weightMetrics.variacaoPnPct !== null) {
        if (weightMetrics.variacaoPnPct < -10) alertas.push('Perda Ponderal > 10%');
        else if (weightMetrics.variacaoPnPct <= -7) alertas.push('Perda Ponderal 7–10% (revisar mamada)');
    }
    if (estatura) {
        if (estatura < 45) alertas.push('Comprimento Baixo');
        if (estatura > 55) alertas.push('Comprimento Alto');
    }
    if (pc) {
        if (ig) {
            const c = classifyBirthIgWeight({ igSemanas: ig, sexo: staticData.hdSexo, pn, pc });
            if (c?.pcStatus && c.pcStatus !== 'PC adequado para IG') alertas.push(c.pcStatus);
        } else {
            if (pc < 33) alertas.push('PC Baixo');
            if (pc > 37) alertas.push('PC Alto');
        }
    }
    if (pt) {
        if (pt < 30) alertas.push('PT Baixo');
        if (pt > 36) alertas.push('PT Alto');
    }

    const protEval = evaluateClientPerinatalProtocols(staticData, clinicalData, hvInfo, weightMetrics);
    for (const a of protEval.autoAlerts) {
        if (!alertas.includes(a)) alertas.push(a);
    }

    const bt = Number(clinicalData.bilirrubinaTotal);
    if (bt > 0 && hvInfo.hours > 0) {
        const bh = evaluateClientBhutani({
            hvHours: hvInfo.hours,
            btMgDl: bt,
            gestationalWeeks: ig || 38,
            hasRiskFactors: Boolean(clinicalData.fatorNeurotoxicidade || protEval.hasAbo || protEval.hasRh)
        });
        if (bh?.earlyJaundice) alertas.push(`Icterícia Precoce (<24h • BT ${bt} mg/dL)`);
        else if (bh?.indicatesPhoto) alertas.push(`Hiperbilirrubinemia (BT ${bt} mg/dL — avaliar fototerapia)`);
    }

    return alertas;
}

export function updateGenitaliaInExamText(texto, sexo = 'FEMININO', modelo = 'RNT') {
    if (!texto) return texto;
    let novaGenitalia = '-  GENITURINÁRIO: Genitália típica. Ânus pérvio.';
    if (modelo === 'RNT') {
        if (sexo === 'FEMININO') novaGenitalia = '-  GENITURINÁRIO: Genitália feminina tópica, sem alterações. Ânus pérvio.';
        else if (sexo === 'MASCULINO') novaGenitalia = '-  GENITURINÁRIO: Genitália masculina tópica, testículos tópicos bilateralmente em bolsa escrotal, sem alterações. Ânus pérvio.';
    } else {
        if (sexo === 'FEMININO') novaGenitalia = '-  GENITURINÁRIO: Genitália típica feminina. Ânus pérvio.';
        else if (sexo === 'MASCULINO') novaGenitalia = '-  GENITURINÁRIO: Genitália típica masculina. Ânus pérvio.';
    }

    const regex = /-\s*GENITURINÁRIO:\s*[^\n]*/i;
    if (regex.test(texto)) {
        return texto.replace(regex, novaGenitalia);
    }
    return texto;
}

export function generateClientClinicalReportText({
    leito = '___',
    nome = '___',
    staticData = {},
    clinicalData = {},
    hv = {},
    weightMetrics = {},
    alerts = [],
    syphilisResult = null,
    protEval = null,
    authorLine = '--'
}) {
    const s = staticData || {};
    const c = clinicalData || {};
    const prot = c.protocolos || s.protocolos || {};
    const tri = c.triagens || s;
    const getS = (k, fallback = '___') => (s[k] !== undefined && s[k] !== '' && s[k] !== null ? s[k] : fallback);
    const getT = (k) => tri[k] || s[k] || 'Não Realizado';

    let tipoPartoStr = getS('tipoParto');
    if (tipoPartoStr === 'PC' && s.motivoPC) tipoPartoStr += ` (Motivo: ${s.motivoPC})`;

    const maeVdrlStr = formatVdrlStatus(s, 'mae');
    const rnVdrlStr = formatVdrlStatus(s, 'rn');
    const maeTrStr = formatTrStatus(s, 'mae');
    const rnTrStr = formatTrStatus(s, 'rn');

    const sif = syphilisResult || evaluateClientSyphilis(s, c.sifilis || s.sifilis || {});
    const pEval = protEval || evaluateClientPerinatalProtocols(s, c, hv, weightMetrics);

    let coracaozinhoStr = getT('coracaozinho');
    if (prot.coracaozinhoMsd && prot.coracaozinhoMi) {
        coracaozinhoStr += ` (MSD ${prot.coracaozinhoMsd}% | MI ${prot.coracaozinhoMi}%)`;
    }

    let linguinhaStr = getT('linguinha');
    if (linguinhaStr === 'Alterado') {
        const proc = tri.linguinhaProcedimento || s.linguinhaProcedimento || 'Não realizado';
        const dataProc = tri.linguinhaProcedimentoData || s.linguinhaProcedimentoData || '';
        linguinhaStr += proc === 'Não realizado'
            ? ' (Não realizado)'
            : ` (${proc} em ${formatShortDateBR(dataProc)})`;
    }

    let condutaFinal = String(c.conduta || '');
    const autoItems = [...(sif.active ? sif.conduta : []), ...pEval.autoConduta];
    if (autoItems.length > 0) {
        let nextNum = 1;
        const regex = /^(\d+)[\-\.\)]/gm;
        let m;
        while ((m = regex.exec(condutaFinal)) !== null) nextNum = parseInt(m[1], 10) + 1;
        if (nextNum === 1 && condutaFinal.trim().length > 0) nextNum = 2;
        if (condutaFinal.trim().length > 0 && !condutaFinal.endsWith('\n')) condutaFinal += '\n';
        const lowerExisting = condutaFinal.toLowerCase();
        for (const item of autoItems) {
            if (!lowerExisting.includes(item.slice(0, 24).toLowerCase())) {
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
        if (weightMetrics.gPerKgDay !== null && weightMetrics.gPerKgDay !== undefined) {
            parts.push(`(${weightMetrics.gPerKgDay > 0 ? '+' : ''}${weightMetrics.gPerKgDay} g/kg/dia)`);
        }
        pesoLines.push(parts.join(' | '));
    } else {
        pesoLines.push('PESO DE HOJE: ___g');
    }

    const evoDisplay = adjustEvolutionTextForHiv(c.evolucao || '', pEval.hasHivExposure, pEval.hasHtlvExposure);

    const extraClinica = [];
    const sv = c.sinaisVitais || {};
    const svParts = [];
    if (sv.fc) svParts.push(`FC: ${sv.fc} bpm`);
    if (sv.fr) svParts.push(`FR: ${sv.fr} irpm`);
    if (sv.tax) svParts.push(`Tax: ${sv.tax} °C`);
    if (sv.sat) svParts.push(`SatO2: ${sv.sat}%`);
    if (svParts.length > 0) extraClinica.push(`SINAIS VITAIS: ${svParts.join(' | ')}`);

    if (c.dieta) extraClinica.push(`DIETA / NUTRIÇÃO: ${c.dieta}`);
    if (c.diurese || c.evacuacoes || pEval.diureseCalc) {
        const diureseExtra = pEval.diureseCalc ? ` (${pEval.diureseCalc.mlKgH} mL/kg/h)` : '';
        extraClinica.push(`ELIMINAÇÕES: Diurese: ${c.diurese || '--'}${diureseExtra} | Evacuações: ${c.evacuacoes || '--'}`);
    }
    if (c.bilirrubinaTotal || (c.fototerapia && c.fototerapia !== 'Não')) {
        extraClinica.push(`ICTERÍCIA / BILIRRUBINA: BT ${c.bilirrubinaTotal || '--'} mg/dL | Fototerapia: ${c.fototerapia || 'Não'}`);
    }
    if (prot.menorDextro) {
        extraClinica.push(`GLICEMIA CAPILAR (DEXTRO): Menor registro ${prot.menorDextro} mg/dL (${prot.dextroStatus || 'Em controle'})`);
    }
    if (c.silvermanResumo) extraClinica.push(c.silvermanResumo);
    if (Array.isArray(c.antibioticos) && c.antibioticos.length > 0) {
        extraClinica.push(`ANTIBIÓTICOS: ${c.antibioticos.map((a) => `${a.nome} (D${a.dia}${a.duracao ? '/' + a.duracao : ''})`).join(', ')}`);
    }
    if (Array.isArray(c.dispositivos) && c.dispositivos.length > 0) {
        extraClinica.push(`DISPOSITIVOS / SUPORTE: ${c.dispositivos.map((d) => `${d.nome}${d.dia ? ` (D${d.dia})` : ''}`).join(', ')}`);
    }
    if (c.tigResumo) extraClinica.push(`HIDRATAÇÃO VENOSA / TIG: ${c.tigResumo}`);

    const labsList = sanitizeLabsList(c.labs !== undefined ? c.labs : s.labs);
    if (labsList.length > 0) {
        const labsFormatted = labsList.map((l) => `${l.exame} [${l.status}]${l.resultado ? `: ${l.resultado}` : ''}`);
        extraClinica.push(`EXAMES LABORATORIAIS / COMPLEMENTARES:\n- ${labsFormatted.join('\n- ')}`);
    }

    const pendingWorkups = collectPendingWorkups(s, c);
    if (pendingWorkups.length > 0) {
        extraClinica.push(`PENDÊNCIAS / AGUARDANDO RESULTADO: ${pendingWorkups.join(' | ')}`);
    }

    const examesSifilisStr = sif.active && sif.examesReq
        ? `\n\nEXAMES SOLICITADOS (MS):\n- ${sif.examesReq}`
        : '';

    return [
        `LEITO ${leito || '___'} - ${nome || '___'}`,
        '',
        `RN nascido de ${tipoPartoStr} ${formatShortDateBR(getS('dataNasc', ''))}, às ${getS('horaNasc')}H - HV: ${hv.label || '___'}`,
        `Apgar: ${getS('apgar')} | Capurro: ${getS('capurro')} | Comp: ${getS('estatura')} cm`,
        `PN: ${getS('pn')}g | PC: ${getS('pc')} cm | PT: ${getS('pt')} cm`,
        `Mãe - TS: ${getS('maeTS')} / VDRL: ${maeVdrlStr} / Teste rápido: ${maeTrStr}`,
        `RN - TS: ${getS('rnTS')} / VDRL: ${rnVdrlStr} / Teste rápido: ${rnTrStr}`,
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
        `EVOLUÇÃO: ${evoDisplay}`,
        ...pesoLines,
        ...(extraClinica.length > 0 ? ['', ...extraClinica] : []),
        '',
        'EXAME FÍSICO:',
        `${c.exameFisico || ''}${examesSifilisStr}`,
        '',
        'CONDUTA:',
        condutaFinal || '1- Aguardo tempo hábil',
        '',
        '---',
        `Autor: ${authorLine}`
    ].join('\n');
}
