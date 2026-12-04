import { apiRequest } from './api.js';
import {
    RNT_EXAM_TEMPLATE,
    RNPT_EXAM_TEMPLATE,
    DEFAULT_EVOLUTION_TEXT,
    HIV_EVOLUTION_TEXT,
    CONDUTA_TEMPLATES,
    escapeHtml,
    formatDateTimeBR,
    formatShortDateBR,
    calculateClientHV,
    parseApgar,
    classifyBirthIgWeight,
    calculateClientWeightMetrics,
    calculateDiuresisRate,
    evaluateClientBhutani,
    evaluateClientSyphilis,
    evaluateClientPerinatalProtocols,
    evaluateClientTemporalWindows,
    getPreDischargeWarnings,
    applySmartExamTag,
    adjustEvolutionTextForHiv,
    formatTrStatus,
    formatVdrlStatus,
    collectPendingWorkups,
    generateClientClinicalReportText,
    buildWeightChartSvg,
    computeClientAlerts,
    updateGenitaliaInExamText,
    copyPlainText,
    printReportText
} from './clinical-client.js';

const BRAZIL_UFS = [
    'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG',
    'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO'
];

const STORCH_FIELD_PAIRS = [
    ['hiv', 'Hiv'],
    ['hepb', 'Hepb'],
    ['sifilis', 'Sif'],
    ['hepc', 'Hepc'],
    ['toxo', 'Toxo'],
    ['cmv', 'Cmv'],
    ['rubeola', 'Rubeola'],
    ['herpes', 'Herpes'],
    ['htlv', 'Htlv'],
    ['chagas', 'Chagas'],
    ['outros', 'Outros']
];

function applySerologyFields(prefix, domPrefix, staticData = {}) {
    for (const [key, suffix] of STORCH_FIELD_PAIRS) {
        $(`${domPrefix}${suffix}`).checked = Boolean(staticData[`${prefix}TR_${key}`]);
    }
    $(`${domPrefix}OutrosTexto`).value = staticData[`${prefix}TR_outrosTexto`] || '';
}

function collectSerologyFields(prefix, domPrefix) {
    const out = {};
    for (const [key, suffix] of STORCH_FIELD_PAIRS) {
        out[`${prefix}TR_${key}`] = $(`${domPrefix}${suffix}`).checked;
    }
    out[`${prefix}TR_outrosTexto`] = $(`${domPrefix}OutrosTexto`).value.trim();
    return out;
}

const state = {
    user: null,
    dbMode: 'neon_postgres',
    plans: [],
    groups: [],
    activeGroupId: null,
    activeGroupDetail: null,
    patients: [],
    activePatientData: null,
    pendingInviteToken: null,
    pendingInviteInfo: null,
    evoAntibioticos: [],
    evoDispositivos: [],
    evoLabs: [],
    admAntibioticos: [],
    admDispositivos: [],
    admLabs: [],
    admissionReturnTo: 'dashboard',
    currentView: 'dashboard',
    profileReturnTo: 'dashboard',
    patientViewMode: localStorage.getItem('tomped_patient_view_mode') === 'table' ? 'table' : 'grid',
    patientSortKey: localStorage.getItem('tomped_patient_sort_key') || 'leito',
    patientSortDir: localStorage.getItem('tomped_patient_sort_dir') === 'desc' ? 'desc' : 'asc',
    lastTigText: '',
    lastSilvermanText: '',
    lastEnteralText: '',
    lastAdmIgClass: null
};

const $ = (id) => document.getElementById(id);

const CUSTOM_SELECT_PAIRS = [
    ['evoDieta', 'evoDietaOutro'],
    ['evoDiurese', 'evoDiureseOutro'],
    ['evoEvacuacoes', 'evoEvacuacoesOutro'],
    ['newAtbName', 'newAtbOutro'],
    ['newDispName', 'newDispOutro'],
    ['newLabName', 'newLabOutro'],
    ['pmMotivoPC', 'pmMotivoPCOutro'],
    ['pmDieta', 'pmDietaOutro'],
    ['pmDiurese', 'pmDiureseOutro'],
    ['pmEvacuacoes', 'pmEvacuacoesOutro'],
    ['admNewAtbName', 'admNewAtbOutro'],
    ['admNewDispName', 'admNewDispOutro'],
    ['admNewLabName', 'admNewLabOutro']
];

const LAB_STATUS_OPTIONS = [
    'Aguardando resultado',
    'Parcial (em andamento)',
    'Solicitado / A coletar',
    'Normal / Negativo',
    'Alterado / Positivo',
    'Não realizado / Sem indicação'
];

function renderLabsList(list, containerId, onChange) {
    const wrap = $(containerId);
    if (!wrap) return;
    wrap.innerHTML = list.map((lab, idx) => `
        <div class="list-row" style="padding:6px 8px;gap:6px;flex-wrap:wrap;align-items:center;">
            <strong style="font-size:0.82rem;min-width:130px;flex:1;">${escapeHtml(lab.exame)}</strong>
            <select data-lab-status="${idx}" style="width:auto;min-width:165px;padding:4px 6px;font-size:0.78rem;">
                ${LAB_STATUS_OPTIONS.map((opt) => `<option value="${escapeHtml(opt)}" ${lab.status === opt ? 'selected' : ''}>${escapeHtml(opt)}</option>`).join('')}
            </select>
            <input type="text" data-lab-res="${idx}" value="${escapeHtml(lab.resultado || '')}" placeholder="Resultado / obs..." style="flex:1.4;min-width:140px;padding:4px 8px;font-size:0.78rem;">
            <button type="button" class="btn-danger btn-sm" data-lab-del="${idx}">✕</button>
        </div>
    `).join('');

    wrap.querySelectorAll('[data-lab-status]').forEach((sel) => sel.addEventListener('change', () => {
        list[Number(sel.dataset.labStatus)].status = sel.value;
        onChange();
    }));
    wrap.querySelectorAll('[data-lab-res]').forEach((inp) => inp.addEventListener('input', () => {
        list[Number(inp.dataset.labRes)].resultado = inp.value;
        onChange();
    }));
    wrap.querySelectorAll('[data-lab-del]').forEach((btn) => btn.addEventListener('click', () => {
        list.splice(Number(btn.dataset.labDel), 1);
        renderLabsList(list, containerId, onChange);
        onChange();
    }));
}

function syncCustomSelectVisibility(selectId, customId) {
    const sel = $(selectId);
    const custom = $(customId);
    if (!sel || !custom) return;
    custom.classList.toggle('hidden', sel.value !== 'OUTRO');
}

function setSelectOrCustom(selectId, customId, rawValue) {
    const sel = $(selectId);
    const custom = $(customId);
    if (!sel) return;
    const val = String(rawValue || '').trim();
    if (!val) {
        sel.value = '';
        if (custom) {
            custom.value = '';
            custom.classList.add('hidden');
        }
        return;
    }
    const exact = Array.from(sel.options).find(
        (o) => o.value && o.value !== 'OUTRO' && o.value.toLowerCase() === val.toLowerCase()
    );
    if (exact) {
        sel.value = exact.value;
        if (custom) {
            custom.value = '';
            custom.classList.add('hidden');
        }
    } else {
        sel.value = 'OUTRO';
        if (custom) {
            custom.value = val;
            custom.classList.remove('hidden');
        }
    }
}

function getSelectOrCustom(selectId, customId) {
    const sel = $(selectId);
    const custom = $(customId);
    if (!sel) return '';
    if (sel.value === 'OUTRO') return custom ? custom.value.trim() : '';
    return sel.value.trim();
}

function showToast(msg) {
    const toast = $('toast');
    toast.textContent = msg;
    toast.classList.remove('show');
    void toast.offsetWidth;
    toast.classList.add('show');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => toast.classList.remove('show'), 3400);
}

function populateProfileUfSelects() {
    for (const id of ['profCrmUf', 'profCorenUf']) {
        const el = $(id);
        if (!el) continue;
        el.innerHTML = BRAZIL_UFS.map((uf) => `<option value="${uf}">${uf}</option>`).join('');
        el.value = 'CE';
    }
}

function formatRoleCredentials(user) {
    if (!user) return '';
    if (user.roleType === 'doctor') {
        return `CRM/${user.crmUf} ${user.crm}${user.rqe ? ` • RQE ${user.rqe}` : ''}`;
    }
    if (user.roleType === 'student') {
        return `Matrícula ${user.matricula}${user.institution ? ` • ${user.institution}` : ''}`;
    }
    if (user.roleType === 'nurse') {
        return `COREN/${user.corenUf} ${user.coren}`;
    }
    return '';
}

function setActiveView(viewName) {
    state.currentView = viewName;
    $('viewAuth')?.classList.toggle('hidden', viewName !== 'auth');
    $('viewDashboard')?.classList.toggle('hidden', viewName !== 'dashboard');
    $('viewPatient')?.classList.toggle('hidden', viewName !== 'patient');
    $('viewAdmission')?.classList.toggle('hidden', viewName !== 'admission');
    $('viewProfile')?.classList.toggle('hidden', viewName !== 'profile');
}

function getInitials(name = '') {
    const words = String(name).trim().split(/\s+/).filter((w) => w && !/^(dr|dra|acad|enf)\.?$/i.test(w));
    if (words.length === 0) return 'TP';
    if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
    return `${words[0][0]}${words[words.length - 1][0]}`.toUpperCase();
}

async function acceptInviteToken(token) {
    try {
        const data = await apiRequest(`/api/invites/${encodeURIComponent(token)}/accept`, { method: 'POST' });
        state.pendingInviteToken = null;
        state.pendingInviteInfo = null;
        $('inviteBanner')?.classList.add('hidden');
        if (window.location.pathname.startsWith('/convite/')) {
            window.history.replaceState({}, '', '/');
        }
        if (data.status === 'pending') {
            showToast(`⏳ Solicitação enviada para "${data.groupName}". Aguarde aprovação do médico.`);
        } else {
            showToast(`✅ Você entrou no grupo "${data.groupName}"!`);
        }
        await loadGroups(data.groupId);
    } catch (err) {
        showToast(`❌ ${err.message}`);
    }
}

function updateTopbarUser() {
    const user = state.user;
    const loggedIn = Boolean(user);

    $('userControls')?.classList.toggle('hidden', !loggedIn);
    $('btnOpenPlans')?.classList.toggle('hidden', !loggedIn);
    $('btnOpenProfile')?.classList.toggle('hidden', !loggedIn);
    $('btnLogout')?.classList.toggle('hidden', !loggedIn);

    if (!loggedIn) return;

    if ($('userAvatarInitials')) $('userAvatarInitials').textContent = getInitials(user.name);
    $('userPillName').textContent = user.name;
    $('userPillCreds').textContent = formatRoleCredentials(user);

    const planNames = { free: 'Gratuito', pro: 'Médico Pro', ward: 'Centro Neo' };
    $('userPlanLabel').textContent = planNames[user.planTier] || 'Gratuito';
    $('btnOpenNewGroup')?.classList.toggle('hidden', user.roleType !== 'doctor');
}

function checkLegacyLocalStorage() {
    try {
        const raw = localStorage.getItem('plantaoPediatria');
        const dismissed = sessionStorage.getItem('tomped_legacy_dismissed');
        if (!raw || dismissed || !state.activeGroupId) {
            $('legacyImportBanner').classList.add('hidden');
            return;
        }
        const arr = JSON.parse(raw);
        if (Array.isArray(arr) && arr.length > 0) {
            $('legacyImportCount').textContent = `Encontramos ${arr.length} paciente(s) salvo(s) no navegador da versão anterior. Deseja importar para este grupo?`;
            $('legacyImportBanner').classList.remove('hidden');
        } else {
            $('legacyImportBanner').classList.add('hidden');
        }
    } catch {
        $('legacyImportBanner').classList.add('hidden');
    }
}

function purgeClinicalLocalDrafts() {
    try {
        for (let i = localStorage.length - 1; i >= 0; i -= 1) {
            const k = localStorage.key(i);
            if (k && k.startsWith('tomped_draft_')) {
                localStorage.removeItem(k);
            }
        }
    } catch {
        // ignore storage access issues
    }
}

async function bootstrapWorkspace() {
    purgeClinicalLocalDrafts();
    const boot = window.__TOMPED_BOOT || {};
    delete window.__TOMPED_BOOT;

    populateProfileUfSelects();

    if (!boot.user) {
        const me = await apiRequest('/api/auth/me');
        if (!me.user) {
            window.location.href = '/';
            return;
        }
        state.user = me.user;
        state.dbMode = me.dbMode;
        state.plans = me.plans || [];
    } else {
        state.user = boot.user;
        state.dbMode = boot.dbMode;
        state.plans = boot.plans || [];
        state.pendingInviteToken = boot.pendingInviteToken || null;
        state.pendingInviteInfo = boot.pendingInviteInfo || null;
    }

    updateTopbarUser();
    setActiveView('dashboard');
    if (boot.toastMsg) showToast(boot.toastMsg);
    await handleBillingReturnFromUrl();

    if (boot.autoAcceptInvite && state.pendingInviteToken) {
        await acceptInviteToken(state.pendingInviteToken);
    } else {
        if (state.pendingInviteToken && $('btnAcceptInviteBanner')) {
            $('btnAcceptInviteBanner').textContent = 'Aceitar Convite Agora';
        }
        await loadGroups();
    }
}

async function handleLogout() {
    try {
        await apiRequest('/api/auth/logout', { method: 'POST' });
    } finally {
        state.user = null;
        state.groups = [];
        state.activeGroupId = null;
        state.activePatientData = null;
        window.location.href = '/';
    }
}

// --- GROUPS & TEAM --- //
async function loadGroups(preferGroupId = null) {
    const data = await apiRequest('/api/groups');
    state.groups = data.groups || [];
    const strip = $('groupsStrip');

    if (state.groups.length === 0) {
        strip.innerHTML = `<p class="muted" style="margin:6px 0;">Você ainda não participa de nenhum grupo. ${
            state.user.roleType === 'doctor'
                ? 'Clique em <strong>+ Criar Grupo / Setor</strong> para começar sua enfermaria.'
                : 'Peça o link de convite ao médico responsável e clique em <strong>Entrar via Convite</strong>.'
        }</p>`;
        $('activeGroupPanel').classList.add('hidden');
        state.activeGroupId = null;
        checkLegacyLocalStorage();
        return;
    }

    const activeList = state.groups.filter((g) => g.membershipStatus === 'active');
    const chosenId = preferGroupId && activeList.some((g) => g.id === preferGroupId)
        ? preferGroupId
        : (state.activeGroupId && activeList.some((g) => g.id === state.activeGroupId)
            ? state.activeGroupId
            : (activeList[0]?.id || null));

    strip.innerHTML = state.groups.map((g) => {
        const isPending = g.membershipStatus === 'pending';
        const isActive = g.id === chosenId;
        return `
            <button type="button" class="group-chip ${isActive ? 'active' : ''}" data-select-group="${escapeHtml(g.id)}" ${isPending ? 'disabled' : ''}>
                <strong>${escapeHtml(g.name)} ${isPending ? '⏳' : ''}</strong>
                <span class="muted" style="font-size:0.74rem;">
                    ${isPending ? 'Aguardando aprovação do médico' : `${g.activePatientsCount} paciente(s) • ${g.membersCount} membro(s)`}
                </span>
            </button>
        `;
    }).join('');

    strip.querySelectorAll('[data-select-group]').forEach((btn) => {
        btn.addEventListener('click', () => selectGroup(btn.dataset.selectGroup));
    });

    if (chosenId) {
        await selectGroup(chosenId);
    } else {
        $('activeGroupPanel').classList.add('hidden');
    }
}

async function selectGroup(groupId) {
    state.activeGroupId = groupId;
    document.querySelectorAll('#groupsStrip .group-chip').forEach((el) => {
        el.classList.toggle('active', el.dataset.selectGroup === groupId);
    });

    const detail = await apiRequest(`/api/groups/${encodeURIComponent(groupId)}`);
    state.activeGroupDetail = detail;
    const g = detail.group;

    $('activeGroupPanel').classList.remove('hidden');
    $('activeGroupName').textContent = g.name;
    $('activeGroupSector').textContent = g.sectorType.replace('_', ' ').toUpperCase();
    $('activeGroupRoleBadge').textContent = g.memberRole === 'owner' ? 'Médico Criador' : g.memberRole;
    const lim = g.limits || {};
    const bedsLimitLabel = lim.maxActivePatientsPerGroup !== null && lim.maxActivePatientsPerGroup !== undefined
        ? `${lim.maxActivePatientsPerGroup} leitos ativos`
        : 'leitos ilimitados';
    const membersLimitLabel = lim.maxMembersPerGroup !== null && lim.maxMembersPerGroup !== undefined
        ? `${lim.maxMembersPerGroup} pessoas`
        : 'pessoas ilimitadas';
    const evoLimitLabel = g.myClinicalLimits?.hasUnlimitedClinical
        ? (g.planTier === 'pro' && g.proSeatUsage ? `evoluções ilimitadas (${g.proSeatUsage.used}/${g.proSeatUsage.max} membros Pro)` : 'evoluções ilimitadas')
        : (g.planTier === 'pro' ? 'seu acesso: 2 evol./paciente (Pro parcial)' : '2 evol./paciente');
    $('activeGroupMeta').textContent = `${g.hospitalName ? g.hospitalName + ' • ' : ''}Fuso: ${g.timezone} • Limite: ${bedsLimitLabel} • ${membersLimitLabel} • ${evoLimitLabel}`;

    $('inviteGeneratorBox').classList.toggle('hidden', !g.canManage);
    const isOwner = Boolean(g.isOwner || (state.user && g.ownerId === state.user.id));
    $('btnOpenDeleteGroup')?.classList.toggle('hidden', !isOwner);
    $('btnOpenLeaveGroup')?.classList.toggle('hidden', isOwner);
    syncPatientViewToggleButtons();
    renderTeamAndInvites(detail);
    checkLegacyLocalStorage();
    await loadGroupPatients();
}

function renderTeamAndInvites(detail) {
    const canManage = detail.group.canManage;

    if (!canManage) {
        $('invitesList').innerHTML = '<p class="muted">Somente médicos responsáveis do grupo visualizam e gerenciam links de convite.</p>';
    } else if (detail.invites.length === 0) {
        $('invitesList').innerHTML = '<p class="muted">Nenhum link de convite ativo.</p>';
    } else {
        $('invitesList').innerHTML = detail.invites.map((inv) => {
            const url = `${window.location.origin}/convite/${inv.token}`;
            const roleName = inv.assignedRole === 'doctor' ? 'Médico' : inv.assignedRole === 'nurse' ? 'Enfermeiro(a)' : 'Estudante';
            return `
                <div class="list-row">
                    <div>
                        <strong>${escapeHtml(roleName)}</strong> ${inv.label ? `• ${escapeHtml(inv.label)}` : ''}
                        <div class="muted" style="font-size:0.76rem;">
                            Usos: ${inv.usesCount}${inv.maxUses ? '/' + inv.maxUses : ' (ilimitado)'}
                            ${inv.expiresAt ? ` • Expira em ${formatDateTimeBR(inv.expiresAt, detail.group.timezone)}` : ''}
                        </div>
                    </div>
                    <div style="display:flex;gap:6px;">
                        <button type="button" class="btn-outline btn-sm" data-copy-invite="${escapeHtml(url)}">📋 Copiar Link</button>
                        <button type="button" class="btn-danger btn-sm" data-revoke-invite="${escapeHtml(inv.id)}">Revogar</button>
                    </div>
                </div>
            `;
        }).join('');

        $('invitesList').querySelectorAll('[data-copy-invite]').forEach((b) => {
            b.addEventListener('click', async () => {
                await copyPlainText(b.dataset.copyInvite);
                showToast('🔗 Link de convite copiado!');
            });
        });
        $('invitesList').querySelectorAll('[data-revoke-invite]').forEach((b) => {
            b.addEventListener('click', async () => {
                await apiRequest(`/api/groups/${state.activeGroupId}/invites/${b.dataset.revokeInvite}`, { method: 'DELETE' });
                showToast('Convite revogado.');
                await selectGroup(state.activeGroupId);
            });
        });
    }

    const g = detail.group;
    const isOwner = Boolean(g.isOwner || (state.user && g.ownerId === state.user.id));
    const proSummary = $('proSeatSummaryBox');
    if (proSummary) {
        if (g.planTier === 'pro' && g.proSeatUsage) {
            const u = g.proSeatUsage;
            const otherHint = u.inOtherGroups > 0 ? ` (${u.inOtherGroups} em outro grupo seu)` : '';
            proSummary.innerHTML = `
                <span>
                    ⭐ <strong>Acessos Pro Ilimitados (contando todos os grupos do criador): ${u.used} / ${u.max}</strong>${escapeHtml(otherHint)}.<br>
                    <span class="muted">O criador sempre possui evoluções e edições ilimitadas. Escolha até ${u.max} membros ativos para liberar o mesmo acesso — ao remover um membro ou retirar o acesso, a vaga libera imediatamente para outro.</span>
                </span>
            `;
            proSummary.classList.remove('hidden');
        } else {
            proSummary.classList.add('hidden');
            proSummary.innerHTML = '';
        }
    }

    $('membersList').innerHTML = detail.members.map((m) => {
        const badgeClass = m.status === 'pending' ? 'badge-warning' : 'badge-success';
        const statusLabel = m.status === 'pending' ? 'Pendente' : m.memberRole;
        const proBadge = g.planTier === 'pro' && m.memberRole === 'owner'
            ? '<span class="badge badge-primary">⭐ Ilimitado (Dono)</span>'
            : (g.planTier === 'pro' && m.status === 'active' && m.proUnlimitedAccess
                ? '<span class="badge badge-success">⭐ Pro Ilimitado</span>'
                : '');
        const showProToggle = isOwner && g.planTier === 'pro' && m.status === 'active' && m.memberRole !== 'owner';
        return `
            <div class="list-row">
                <div>
                    <strong>${escapeHtml(m.name)}</strong>
                    <span class="badge ${badgeClass}">${escapeHtml(statusLabel)}</span>
                    ${proBadge}
                    <div class="muted" style="font-size:0.76rem;">${escapeHtml(m.credentials || m.email)}</div>
                </div>
                <div style="display:flex;flex-wrap:wrap;gap:6px;">
                    ${showProToggle
                        ? (m.proUnlimitedAccess
                            ? `<button type="button" class="btn-outline btn-sm" data-toggle-pro-seat="false" data-member-id="${escapeHtml(m.membershipId)}">Remover Ilimitado</button>`
                            : `<button type="button" class="btn-primary btn-sm" data-toggle-pro-seat="true" data-member-id="${escapeHtml(m.membershipId)}">⭐ Liberar Ilimitado</button>`)
                        : ''}
                    ${canManage && m.status === 'pending'
                        ? `<button type="button" class="btn-success btn-sm" data-member-action="active" data-member-id="${escapeHtml(m.membershipId)}">Aprovar</button>`
                        : ''}
                    ${canManage && m.memberRole !== 'owner'
                        ? `<button type="button" class="btn-outline btn-sm" data-member-action="revoked" data-member-id="${escapeHtml(m.membershipId)}">Remover</button>`
                        : ''}
                </div>
            </div>
        `;
    }).join('');

    $('membersList').querySelectorAll('[data-toggle-pro-seat]').forEach((b) => {
        b.addEventListener('click', async () => {
            const enable = b.dataset.toggleProSeat === 'true';
            try {
                await apiRequest(`/api/groups/${state.activeGroupId}/members/${b.dataset.memberId}`, {
                    method: 'PATCH',
                    body: { proUnlimitedAccess: enable }
                });
                showToast(enable
                    ? '⭐ Acesso Pro ilimitado liberado para este membro!'
                    : 'Acesso Pro ilimitado removido — vaga liberada para escolha.');
                await selectGroup(state.activeGroupId);
            } catch (err) {
                showToast(`❌ ${err.message}`);
            }
        });
    });

    $('membersList').querySelectorAll('[data-member-action]').forEach((b) => {
        b.addEventListener('click', async () => {
            try {
                await apiRequest(`/api/groups/${state.activeGroupId}/members/${b.dataset.memberId}`, {
                    method: 'PATCH',
                    body: { status: b.dataset.memberAction }
                });
                showToast(b.dataset.memberAction === 'active' ? 'Membro aprovado!' : 'Membro removido.');
                await selectGroup(state.activeGroupId);
            } catch (err) {
                if (err.code === 'PLAN_LIMIT_REACHED') openPlansModal();
                showToast(`❌ ${err.message}`);
            }
        });
    });
}

async function loadGroupPatients() {
    if (!state.activeGroupId) return;
    const status = $('patientStatusFilter').value;
    const data = await apiRequest(`/api/groups/${encodeURIComponent(state.activeGroupId)}/patients?status=${encodeURIComponent(status)}`);
    state.patients = data.patients || [];
    renderPatientsGrid();
}

function syncPatientViewToggleButtons() {
    const isTable = state.patientViewMode === 'table';
    $('btnViewGrid')?.classList.toggle('active', !isTable);
    $('btnViewTable')?.classList.toggle('active', isTable);
}

function setPatientViewMode(mode) {
    state.patientViewMode = mode === 'table' ? 'table' : 'grid';
    localStorage.setItem('tomped_patient_view_mode', state.patientViewMode);
    syncPatientViewToggleButtons();
    renderPatientsGrid();
}

function getPatientDisplayMeta(p) {
    const last = p.lastEvolution;
    const evoStatusBadge = p.evolvedToday
        ? '<span class="badge badge-success">✅ Evoluído hoje</span>'
        : '<span class="badge badge-warning">⏳ Aguardando hoje</span>';
    const reviewBadge = last?.reviewStatus === 'pending_review'
        ? '<span class="badge badge-danger">🩺 Revisão Preceptor</span>'
        : '';
    const alertsHtml = (p.alerts || []).slice(0, 3).map((a) => `<span class="badge badge-danger">⚠️ ${escapeHtml(a)}</span>`).join('');
    const weightLine = last?.pesoAtualG
        ? `Último peso: <strong>${last.pesoAtualG}g</strong>${last.variacaoPnPct !== null ? ` (${last.variacaoPnPct >= 0 ? '+' : ''}${last.variacaoPnPct}% vs PN)` : ''}`
        : (p.staticData?.pn ? `PN: <strong>${escapeHtml(p.staticData.pn)}g</strong> (sem pesagem posterior)` : 'Sem peso cadastrado');
    const authorLine = last
        ? `Última por ${escapeHtml(last.authorName)} (${escapeHtml(last.authorCredentials)})`
        : 'Nenhuma evolução registrada ainda.';

    return { evoStatusBadge, reviewBadge, alertsHtml, weightLine, authorLine };
}

const PATIENT_TABLE_COLUMNS = [
    { key: 'leito', label: 'Leito' },
    { key: 'hv', label: 'HV / Idade' },
    { key: 'nome', label: 'Recém-Nascido' },
    { key: 'today', label: 'Evolução Hoje' },
    { key: 'alerts', label: 'Alertas Clínicos' },
    { key: 'peso', label: 'Peso / Variação' },
    { key: 'last', label: 'Último Registro' }
];

function togglePatientSort(sortKey) {
    if (!PATIENT_TABLE_COLUMNS.some((c) => c.key === sortKey)) return;
    if (state.patientSortKey === sortKey) {
        state.patientSortDir = state.patientSortDir === 'asc' ? 'desc' : 'asc';
    } else {
        state.patientSortKey = sortKey;
        state.patientSortDir = 'asc';
    }
    localStorage.setItem('tomped_patient_sort_key', state.patientSortKey);
    localStorage.setItem('tomped_patient_sort_dir', state.patientSortDir);
    renderPatientsGrid();
}

function compareNullableNumber(na, nb, dirSign) {
    if (na === null && nb === null) return 0;
    if (na === null) return 1;
    if (nb === null) return -1;
    return (na - nb) * dirSign;
}

function getPatientWeightSortValue(p) {
    const latest = p.lastEvolution?.pesoAtualG;
    if (latest !== null && latest !== undefined && Number.isFinite(Number(latest))) {
        return Number(latest);
    }
    const pn = Number(p.staticData?.pn);
    return Number.isFinite(pn) && pn > 0 ? pn : null;
}

function getPatientLastTimestamp(p) {
    const raw = p.lastEvolution?.createdAt || p.updatedAt;
    if (!raw) return null;
    const ms = new Date(raw).getTime();
    return Number.isFinite(ms) ? ms : null;
}

function comparePatients(a, b, sortKey, sortDir) {
    const dirSign = sortDir === 'desc' ? -1 : 1;
    const tieBreak = () => String(a.leito || '').localeCompare(String(b.leito || ''), 'pt-BR', { numeric: true, sensitivity: 'base' });
    let cmp = 0;

    switch (sortKey) {
    case 'hv':
        cmp = compareNullableNumber(a.hvInfo?.hours ?? null, b.hvInfo?.hours ?? null, dirSign);
        break;
    case 'nome':
        cmp = String(a.nome || '').localeCompare(String(b.nome || ''), 'pt-BR', { sensitivity: 'base' }) * dirSign;
        break;
    case 'today': {
        const rank = (p) => (p.evolvedToday ? (p.lastEvolution?.reviewStatus === 'pending_review' ? 1 : 2) : 0);
        cmp = (rank(a) - rank(b)) * dirSign;
        break;
    }
    case 'alerts': {
        const ca = a.alerts?.length || 0;
        const cb = b.alerts?.length || 0;
        cmp = (ca - cb) * dirSign;
        if (cmp === 0) {
            cmp = String(a.alerts?.[0] || '').localeCompare(String(b.alerts?.[0] || ''), 'pt-BR', { sensitivity: 'base' }) * dirSign;
        }
        break;
    }
    case 'peso':
        cmp = compareNullableNumber(getPatientWeightSortValue(a), getPatientWeightSortValue(b), dirSign);
        break;
    case 'last':
        cmp = compareNullableNumber(getPatientLastTimestamp(a), getPatientLastTimestamp(b), dirSign);
        if (cmp === 0) {
            cmp = String(a.lastEvolution?.authorName || '').localeCompare(String(b.lastEvolution?.authorName || ''), 'pt-BR', { sensitivity: 'base' }) * dirSign;
        }
        break;
    case 'leito':
    default:
        cmp = tieBreak() * dirSign;
        break;
    }

    return cmp !== 0 ? cmp : tieBreak();
}

function renderPatientsGrid() {
    syncPatientViewToggleButtons();
    const search = $('patientSearchInput').value.trim().toLowerCase();
    const quick = $('patientQuickFilter').value;
    const sortKey = PATIENT_TABLE_COLUMNS.some((c) => c.key === state.patientSortKey) ? state.patientSortKey : 'leito';
    const sortDir = state.patientSortDir === 'desc' ? 'desc' : 'asc';

    const filtered = state.patients.filter((p) => {
        if (search) {
            const hay = `${p.leito} ${p.nome}`.toLowerCase();
            if (!hay.includes(search)) return false;
        }
        if (quick === 'pending_today' && p.evolvedToday) return false;
        if (quick === 'alerts' && (!p.alerts || p.alerts.length === 0)) return false;
        if (quick === 'pending_review' && p.lastEvolution?.reviewStatus !== 'pending_review') return false;
        return true;
    }).sort((a, b) => comparePatients(a, b, sortKey, sortDir));

    const grid = $('patientsGrid');
    if (filtered.length === 0) {
        grid.className = 'patients-grid';
        grid.innerHTML = '<p class="muted">Nenhum paciente encontrado com os filtros atuais.</p>';
        return;
    }

    if (state.patientViewMode === 'table') {
        grid.className = 'patients-table-wrap';
        const headersHtml = PATIENT_TABLE_COLUMNS.map((col) => {
            const isActive = col.key === sortKey;
            const ariaSort = isActive ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none';
            return `
                <th class="th-sortable" aria-sort="${ariaSort}">
                    <button type="button" class="th-sort-btn ${isActive ? 'active' : ''}" data-sort-key="${col.key}" title="Ordenar por ${escapeHtml(col.label)}">
                        <span>${escapeHtml(col.label)}</span>
                        <span class="sort-arrows" aria-hidden="true">
                            <span class="sort-arrow ${isActive && sortDir === 'asc' ? 'on' : ''}">▲</span>
                            <span class="sort-arrow ${isActive && sortDir === 'desc' ? 'on' : ''}">▼</span>
                        </span>
                    </button>
                </th>
            `;
        }).join('');

        grid.innerHTML = `
            <table class="patients-table">
                <thead>
                    <tr>
                        ${headersHtml}
                        <th style="text-align:right;">Ação</th>
                    </tr>
                </thead>
                <tbody>
                    ${filtered.map((p) => {
                        const meta = getPatientDisplayMeta(p);
                        const pnInfo = p.staticData?.pn ? `PN: ${escapeHtml(p.staticData.pn)}g` : '';
                        const igInfo = p.staticData?.igSemanas ? `IG: ${escapeHtml(p.staticData.igSemanas)}s` : '';
                        const subInfo = [pnInfo, igInfo].filter(Boolean).join(' • ');
                        return `
                            <tr>
                                <td>
                                    <div class="patient-bed">Leito ${escapeHtml(p.leito || '--')}</div>
                                    <div style="margin-top:3px;">
                                        <span class="badge ${p.status === 'internado' ? 'badge-primary' : 'badge-muted'}">${escapeHtml(p.status.toUpperCase())}</span>
                                    </div>
                                </td>
                                <td style="white-space:nowrap;">
                                    <strong>${escapeHtml(p.hvInfo?.label || '--')}</strong>
                                </td>
                                <td>
                                    <strong>${escapeHtml(p.nome)}</strong>
                                    ${subInfo ? `<div class="muted" style="font-size:0.74rem;margin-top:2px;">${subInfo}</div>` : ''}
                                </td>
                                <td><div class="table-badges">${meta.evoStatusBadge}${meta.reviewBadge}</div></td>
                                <td><div class="table-badges">${meta.alertsHtml || '<span class="muted" style="font-size:0.76rem;">Sem alertas</span>'}</div></td>
                                <td>${meta.weightLine}</td>
                                <td><div class="muted" style="font-size:0.76rem;max-width:230px;">${meta.authorLine}</div></td>
                                <td style="text-align:right;white-space:nowrap;">
                                    <button type="button" class="btn-primary btn-sm" data-open-patient="${escapeHtml(p.id)}">Abrir / Evoluir</button>
                                </td>
                            </tr>
                        `;
                    }).join('')}
                </tbody>
            </table>
        `;
    } else {
        grid.className = 'patients-grid';
        grid.innerHTML = filtered.map((p) => {
            const meta = getPatientDisplayMeta(p);
            return `
                <div class="patient-card">
                    <div class="patient-card-head">
                        <div>
                            <div class="patient-bed">Leito ${escapeHtml(p.leito || '--')} • ${escapeHtml(p.hvInfo?.label || 'HV --')}</div>
                            <div class="patient-name">${escapeHtml(p.nome)}</div>
                        </div>
                        <span class="badge ${p.status === 'internado' ? 'badge-primary' : 'badge-muted'}">${escapeHtml(p.status.toUpperCase())}</span>
                    </div>
                    <div class="patient-meta">
                        ${meta.evoStatusBadge}
                        ${meta.reviewBadge}
                        ${meta.alertsHtml}
                    </div>
                    <div class="muted" style="font-size:0.8rem;">
                        ${meta.weightLine}<br>
                        ${meta.authorLine}
                    </div>
                    <div style="display:flex;gap:8px;margin-top:auto;">
                        <button type="button" class="btn-primary btn-sm" style="flex:1;" data-open-patient="${escapeHtml(p.id)}">Abrir Prontuário / Evoluir</button>
                    </div>
                </div>
            `;
        }).join('');
    }

    grid.querySelectorAll('[data-sort-key]').forEach((btn) => {
        btn.addEventListener('click', () => togglePatientSort(btn.dataset.sortKey));
    });

    grid.querySelectorAll('[data-open-patient]').forEach((btn) => {
        btn.addEventListener('click', () => openPatientChart(btn.dataset.openPatient));
    });
}

// --- PATIENT CHART & SMART EVOLUTION --- //
async function openPatientChart(patientId, preferredTab = 'form') {
    const data = await apiRequest(`/api/patients/${encodeURIComponent(patientId)}`);
    state.activePatientData = data;
    setActiveView('patient');
    renderPatientHeader();
    renderEvolutionsTimeline();
    renderAuditTimeline();
    resetEvolutionFormToNew();
    selectPatientTab(preferredTab);
}

function selectPatientTab(tab) {
    document.querySelectorAll('[data-patient-tab]').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.patientTab === tab);
    });
    $('patientTabForm').classList.toggle('hidden', tab !== 'form');
    $('patientTabList').classList.toggle('hidden', tab !== 'list');
    $('patientTabAudit').classList.toggle('hidden', tab !== 'audit');
}

function renderPatientHeader() {
    const { patient, weightHistory } = state.activePatientData;
    const s = patient.staticData || {};

    $('patientHeaderBed').textContent = `Leito ${patient.leito || '--'}`;
    $('patientHeaderName').textContent = patient.nome;
    $('patientHeaderHv').textContent = patient.hvInfo?.label || 'HV --';
    $('patientHeaderStatus').textContent = patient.status.toUpperCase();
    $('patientHeaderStatus').className = `badge ${patient.status === 'internado' ? 'badge-success' : 'badge-muted'}`;

    const maeVdrl = formatVdrlStatus(s, 'mae');
    const rnVdrl = formatVdrlStatus(s, 'rn');
    const maeTr = formatTrStatus(s, 'mae');
    const rnTr = formatTrStatus(s, 'rn');

    $('patientHeaderSummary').textContent =
        `${s.hdIdade || 'RNT'} • ${s.hdPeso || 'AIG'} • ${s.hdSexo || '--'} | Parto ${s.tipoParto || '--'} (${formatShortDateBR(s.dataNasc)} ${s.horaNasc || ''}) | PN: ${s.pn || '--'}g | Mãe TS: ${s.maeTS || '--'} • VDRL: ${maeVdrl} • TR: ${maeTr} | RN TS: ${s.rnTS || '--'} • VDRL: ${rnVdrl} • TR: ${rnTr}`;

    if (patient.alerts && patient.alerts.length > 0) {
        $('patientAlertsBox').innerHTML = `<strong>⚠️ Alertas Clínicos:</strong> ${patient.alerts.map(escapeHtml).join(' • ')}`;
        $('patientAlertsBox').classList.remove('hidden');
    } else {
        $('patientAlertsBox').classList.add('hidden');
    }

    if (patient.pendingScreenings && patient.pendingScreenings.length > 0) {
        $('patientPendingScreenings').innerHTML =
            `<span class="muted" style="font-size:0.78rem;font-weight:600;">Pendências de Triagem/Vacina:</span> ` +
            patient.pendingScreenings.map((t) => `<span class="badge badge-warning">⏳ ${escapeHtml(t)}</span>`).join('');
    } else {
        $('patientPendingScreenings').innerHTML = '<span class="badge badge-success">✅ Todas as triagens e vacinas concluídas</span>';
    }

    const pendingExams = patient.pendingExams || collectPendingWorkups(s, state.activePatientData?.prefillForNewEvolution?.lastClinicalData || {});
    if (pendingExams.length > 0) {
        $('patientPendingExams').innerHTML =
            `<span class="muted" style="font-size:0.78rem;font-weight:600;">Pendências de Exames / Sorologias:</span> ` +
            pendingExams.map((ex) => `<span class="badge badge-warning">🧪 ${escapeHtml(ex)}</span>`).join('');
        $('patientPendingExams').classList.remove('hidden');
    } else {
        $('patientPendingExams').classList.add('hidden');
        $('patientPendingExams').innerHTML = '';
    }

    $('weightChartContainer').innerHTML = buildWeightChartSvg(weightHistory, s.pn);
    $('weightCurveMeta').textContent = weightHistory.length > 0
        ? `${weightHistory.length} pesagem(ns) registrada(s)`
        : 'Aguardando primeira pesagem na evolução';

    $('evoCountBadge').textContent = state.activePatientData.evolutions.length;
    $('auditCountBadge').textContent = state.activePatientData.auditLogs.length;
}

function saveLocalDraft() {
    // Dados clínicos não são persistidos localmente no navegador; todo salvamento ocorre apenas no Neon PostgreSQL.
}

function clearLocalDraft() {
    purgeClinicalLocalDrafts();
}

function restoreLocalDraftIfAny() {
    purgeClinicalLocalDrafts();
}

function resetEvolutionFormToNew() {
    const { patient, prefillForNewEvolution } = state.activePatientData;
    const s = patient.staticData || {};
    const tri = prefillForNewEvolution.triagens || {};

    $('evoEditId').value = '';
    $('editingEvolutionBanner').classList.add('hidden');
    $('btnSaveEvolution').textContent = '💾 Salvar Evolução no Servidor';

    $('evoLeito').value = patient.leito || '';
    $('evoPesoHoje').value = '';
    $('evoIgSemanas').value = s.igSemanas || '';

    $('evoPnDisplay').textContent = prefillForNewEvolution.pn ? `${prefillForNewEvolution.pn}g` : 'Não informado';
    if (prefillForNewEvolution.pesoAnteriorG) {
        $('evoPrevWeightDisplay').textContent = `${prefillForNewEvolution.pesoAnteriorG}g`;
        $('evoPrevWeightMeta').textContent =
            `Último peso em ${formatDateTimeBR(prefillForNewEvolution.pesoAnteriorAt, prefillForNewEvolution.timezone)} (${prefillForNewEvolution.pesoAnteriorAuthor || ''})`;
    } else {
        $('evoPrevWeightDisplay').textContent = 'Sem pesagem anterior';
        $('evoPrevWeightMeta').textContent = 'Esta será a 1ª pesagem evolutiva.';
    }

    $('evoFc').value = '';
    $('evoFr').value = '';
    $('evoTax').value = '';
    $('evoSat').value = '';
    setSelectOrCustom('evoDieta', 'evoDietaOutro', prefillForNewEvolution.lastClinicalData?.dieta || '');
    setSelectOrCustom('evoDiurese', 'evoDiureseOutro', '');
    $('evoDiureseMl').value = '';
    $('evoDiureseHoras').value = '24';
    setSelectOrCustom('evoEvacuacoes', 'evoEvacuacoesOutro', '');
    setSelectOrCustom('newAtbName', 'newAtbOutro', '');
    setSelectOrCustom('newDispName', 'newDispOutro', '');
    setSelectOrCustom('newLabName', 'newLabOutro', '');
    if ($('newLabStatus')) $('newLabStatus').value = 'Aguardando resultado';
    if ($('newLabResult')) $('newLabResult').value = '';
    applyStaticSerologyToEvolutionForm(s);
    $('evoSerologyEditor').classList.add('hidden');
    $('evoBt').value = '';
    $('evoFatorNeuro').checked = Boolean(prefillForNewEvolution.lastClinicalData?.fatorNeurotoxicidade);
    $('evoFototerapia').value = prefillForNewEvolution.lastClinicalData?.fototerapia || 'Não';
    $('evoTigResumo').value = '';

    const prot = prefillForNewEvolution.protocolos || {};
    const riscInf = prot.riscosInfecciosos || s.riscosInfecciosos || {};
    $('evoHivTarv').value = prot.hivTarvAdequada || 'DESCONHECIDO';
    $('evoHepbVacina').checked = Boolean(prot.hepbVacinaFeita);
    $('evoHepbIghahb').checked = Boolean(prot.hepbIghahbFeita);
    $('evoCoombsDireto').value = prot.coombsDireto || 'Pendente';
    $('evoReticulocitos').value = prot.reticulocitos || '';
    $('evoAntiDMaterna').value = prot.antiDMaterna || 'Pendente';
    $('evoMenorDextro').value = '';
    $('evoDextroStatus').value = prot.dextroStatus || 'Em controle';
    $('evoMaeDiabetica').checked = Boolean(prot.maeDiabetica ?? s.maeDiabetica);
    $('evoRiscBr18').checked = Boolean(riscInf.bolsaRota18h);
    $('evoRiscFebre').checked = Boolean(riscInf.febreMaterna);
    $('evoRiscEgb').checked = Boolean(riscInf.egbSemProfilaxia);
    $('evoRiscItu').checked = Boolean(riscInf.ituNaoTratada);
    $('evoCoracaozinhoMsd').value = prot.coracaozinhoMsd || '';
    $('evoCoracaozinhoMi').value = prot.coracaozinhoMi || '';

    state.evoAntibioticos = JSON.parse(JSON.stringify(prefillForNewEvolution.antibioticos || []));
    state.evoDispositivos = JSON.parse(JSON.stringify(prefillForNewEvolution.dispositivos || []));
    state.evoLabs = JSON.parse(JSON.stringify(prefillForNewEvolution.labs || []));
    renderAtbAndDispLists();
    renderLabsList(state.evoLabs, 'evoLabsListContainer', () => {
        updateWeightStatsAndPreview();
        saveLocalDraft();
    });

    $('evoCoracaozinho').value = tri.coracaozinho || 'Não Realizado';
    $('evoOrelhinha').value = tri.orelhinha || 'Não Realizado';
    $('evoOlhinho').value = tri.olhinho || 'Não Realizado';
    $('evoLinguinha').value = tri.linguinha || 'Não Realizado';
    $('evoLinguinhaProc').value = tri.linguinhaProcedimento || 'Frenotomia realizada';
    $('evoLinguinhaProcData').value = tri.linguinhaProcedimentoData || '';
    $('evoPezinho').value = tri.pezinho || 'Não Realizado';
    $('evoVacinas').value = tri.vacinas || 'Não Realizados';
    toggleEvoLinguinhaDetails();

    const sif = prefillForNewEvolution.sifilis || {};
    $('evoSifTratMae').value = sif.sifTratMae || 'NA';
    $('evoSifVdrlMaior').value = sif.sifVdrlMaior || '';
    $('evoSifExFisico').value = sif.sifExFisico || '';
    $('evoSifVdrlNR').value = sif.sifVdrlNR || '';
    $('evoSifTodosNormais').value = sif.sifTodosNormais || 'AGUARDANDO';
    $('evoSifLiquorNormal').value = sif.sifLiquorNormal || 'AGUARDANDO';
    updateSyphilisPanel();

    const protInit = evaluateClientPerinatalProtocols(s);
    $('evoTextoEvolucao').value = adjustEvolutionTextForHiv(DEFAULT_EVOLUTION_TEXT, protInit.hasHivExposure, protInit.hasHtlvExposure);
    $('evoModeloExame').value = s.hdIdade === 'RNPT' ? 'RNPT' : 'RNT';
    applyExamTemplate();
    $('evoModeloConduta').value = 'HABIL';
    $('evoConduta').value = CONDUTA_TEMPLATES.HABIL;

    restoreLocalDraftIfAny();
    updateWeightStatsAndPreview();
}

function applyPayloadToEvolutionForm(c) {
    if (c.leito !== undefined) $('evoLeito').value = c.leito;
    if (c.pesoHoje !== undefined && c.pesoHoje !== null) $('evoPesoHoje').value = c.pesoHoje;
    if (c.igSemanas !== undefined) $('evoIgSemanas').value = c.igSemanas;

    const sv = c.sinaisVitais || {};
    $('evoFc').value = sv.fc || '';
    $('evoFr').value = sv.fr || '';
    $('evoTax').value = sv.tax || '';
    $('evoSat').value = sv.sat || '';

    setSelectOrCustom('evoDieta', 'evoDietaOutro', c.dieta || '');
    setSelectOrCustom('evoDiurese', 'evoDiureseOutro', c.diurese || '');
    $('evoDiureseMl').value = c.diureseMl || '';
    $('evoDiureseHoras').value = c.diureseHoras || '24';
    setSelectOrCustom('evoEvacuacoes', 'evoEvacuacoesOutro', c.evacuacoes || '');
    $('evoBt').value = c.bilirrubinaTotal || '';
    $('evoFatorNeuro').checked = Boolean(c.fatorNeurotoxicidade);
    $('evoFototerapia').value = c.fototerapia || 'Não';
    $('evoTigResumo').value = c.tigResumo || '';

    if (c.protocolos) {
        const p = c.protocolos;
        const r = p.riscosInfecciosos || {};
        $('evoHivTarv').value = p.hivTarvAdequada || 'DESCONHECIDO';
        $('evoHepbVacina').checked = Boolean(p.hepbVacinaFeita);
        $('evoHepbIghahb').checked = Boolean(p.hepbIghahbFeita);
        $('evoCoombsDireto').value = p.coombsDireto || 'Pendente';
        $('evoReticulocitos').value = p.reticulocitos || '';
        $('evoAntiDMaterna').value = p.antiDMaterna || 'Pendente';
        $('evoMenorDextro').value = p.menorDextro || '';
        $('evoDextroStatus').value = p.dextroStatus || 'Em controle';
        $('evoMaeDiabetica').checked = Boolean(p.maeDiabetica);
        $('evoRiscBr18').checked = Boolean(r.bolsaRota18h);
        $('evoRiscFebre').checked = Boolean(r.febreMaterna);
        $('evoRiscEgb').checked = Boolean(r.egbSemProfilaxia);
        $('evoRiscItu').checked = Boolean(r.ituNaoTratada);
        $('evoCoracaozinhoMsd').value = p.coracaozinhoMsd || '';
        $('evoCoracaozinhoMi').value = p.coracaozinhoMi || '';
    }

    if (Array.isArray(c.antibioticos)) state.evoAntibioticos = JSON.parse(JSON.stringify(c.antibioticos));
    if (Array.isArray(c.dispositivos)) state.evoDispositivos = JSON.parse(JSON.stringify(c.dispositivos));
    if (Array.isArray(c.labs)) state.evoLabs = JSON.parse(JSON.stringify(c.labs));
    if (c.staticUpdates) applyStaticSerologyToEvolutionForm(c.staticUpdates);
    renderAtbAndDispLists();
    renderLabsList(state.evoLabs, 'evoLabsListContainer', () => {
        updateWeightStatsAndPreview();
        saveLocalDraft();
    });

    if (c.triagens) {
        $('evoCoracaozinho').value = c.triagens.coracaozinho || 'Não Realizado';
        $('evoOrelhinha').value = c.triagens.orelhinha || 'Não Realizado';
        $('evoOlhinho').value = c.triagens.olhinho || 'Não Realizado';
        $('evoLinguinha').value = c.triagens.linguinha || 'Não Realizado';
        $('evoLinguinhaProc').value = c.triagens.linguinhaProcedimento || 'Frenotomia realizada';
        $('evoLinguinhaProcData').value = c.triagens.linguinhaProcedimentoData || '';
        $('evoPezinho').value = c.triagens.pezinho || 'Não Realizado';
        $('evoVacinas').value = c.triagens.vacinas || 'Não Realizados';
        toggleEvoLinguinhaDetails();
    }

    if (c.sifilis) {
        $('evoSifTratMae').value = c.sifilis.sifTratMae || 'NA';
        $('evoSifVdrlMaior').value = c.sifilis.sifVdrlMaior || '';
        $('evoSifExFisico').value = c.sifilis.sifExFisico || '';
        $('evoSifVdrlNR').value = c.sifilis.sifVdrlNR || '';
        $('evoSifTodosNormais').value = c.sifilis.sifTodosNormais || 'AGUARDANDO';
        $('evoSifLiquorNormal').value = c.sifilis.sifLiquorNormal || 'AGUARDANDO';
        updateSyphilisPanel();
    }

    if (c.evolucao !== undefined) $('evoTextoEvolucao').value = c.evolucao;
    if (c.modeloExameFisico) $('evoModeloExame').value = c.modeloExameFisico;
    if (c.exameFisico !== undefined) $('evoExameFisico').value = c.exameFisico;
    if (c.modeloConduta) $('evoModeloConduta').value = c.modeloConduta;
    if (c.conduta !== undefined) $('evoConduta').value = c.conduta;
}

function startEditingEvolution(evoId) {
    const evo = state.activePatientData.evolutions.find((e) => e.id === evoId);
    if (!evo) return;
    if (!evo.canEditToday) {
        showToast(`⚠️ ${evo.editBlockedReason}`);
        return;
    }

    $('evoEditId').value = evo.id;
    $('editingEvolutionBanner').classList.remove('hidden');
    $('editingEvolutionInfo').textContent = `Registrada hoje às ${formatDateTimeBR(evo.createdAt, state.activePatientData.prefillForNewEvolution.timezone)}. Ao salvar, as alterações ficarão no histórico.`;
    $('btnSaveEvolution').textContent = '✏️ Atualizar Evolução (Mesmo Dia)';

    $('evoPrevWeightDisplay').textContent = evo.pesoAnteriorG ? `${evo.pesoAnteriorG}g` : 'Sem pesagem anterior';
    $('evoPrevWeightMeta').textContent = evo.pesoAnteriorAt
        ? `Peso anterior em ${formatDateTimeBR(evo.pesoAnteriorAt, state.activePatientData.prefillForNewEvolution.timezone)}`
        : '1ª pesagem evolutiva';

    applyPayloadToEvolutionForm({
        ...evo.clinicalData,
        pesoHoje: evo.pesoAtualG ?? ''
    });

    selectPatientTab('form');
    updateWeightStatsAndPreview();
}

function renderAtbAndDispLists() {
    const atbWrap = $('atbListContainer');
    atbWrap.innerHTML = state.evoAntibioticos.map((a, idx) => `
        <div class="list-row" style="padding:6px 8px;">
            <span style="font-size:0.82rem;"><strong>${escapeHtml(a.nome)}</strong> • D${escapeHtml(a.dia)}${a.duracao ? '/' + escapeHtml(a.duracao) : ''}</span>
            <span style="display:flex;gap:4px;">
                <button type="button" class="btn-outline btn-sm" data-inc-atb="${idx}" title="Avançar +1 dia">+1d</button>
                <button type="button" class="btn-danger btn-sm" data-del-atb="${idx}">✕</button>
            </span>
        </div>
    `).join('');
    atbWrap.querySelectorAll('[data-inc-atb]').forEach((b) => b.addEventListener('click', () => {
        state.evoAntibioticos[Number(b.dataset.incAtb)].dia = Number(state.evoAntibioticos[Number(b.dataset.incAtb)].dia || 1) + 1;
        renderAtbAndDispLists();
        updateWeightStatsAndPreview();
    }));
    atbWrap.querySelectorAll('[data-del-atb]').forEach((b) => b.addEventListener('click', () => {
        state.evoAntibioticos.splice(Number(b.dataset.delAtb), 1);
        renderAtbAndDispLists();
        updateWeightStatsAndPreview();
    }));

    const dispWrap = $('dispListContainer');
    dispWrap.innerHTML = state.evoDispositivos.map((d, idx) => `
        <div class="list-row" style="padding:6px 8px;">
            <span style="font-size:0.82rem;"><strong>${escapeHtml(d.nome)}</strong>${d.dia ? ` • D${escapeHtml(d.dia)}` : ''}</span>
            <span style="display:flex;gap:4px;">
                <button type="button" class="btn-outline btn-sm" data-inc-disp="${idx}">+1d</button>
                <button type="button" class="btn-danger btn-sm" data-del-disp="${idx}">✕</button>
            </span>
        </div>
    `).join('');
    dispWrap.querySelectorAll('[data-inc-disp]').forEach((b) => b.addEventListener('click', () => {
        state.evoDispositivos[Number(b.dataset.incDisp)].dia = Number(state.evoDispositivos[Number(b.dataset.incDisp)].dia || 1) + 1;
        renderAtbAndDispLists();
        updateWeightStatsAndPreview();
    }));
    dispWrap.querySelectorAll('[data-del-disp]').forEach((b) => b.addEventListener('click', () => {
        state.evoDispositivos.splice(Number(b.dataset.delDisp), 1);
        renderAtbAndDispLists();
        updateWeightStatsAndPreview();
    }));
}

function toggleEvoLinguinhaDetails() {
    $('evoLinguinhaDetalhes').classList.toggle('hidden', $('evoLinguinha').value !== 'Alterado');
    $('evoCoracaozinhoDetalhes').classList.toggle('hidden', $('evoCoracaozinho').value === 'Não Realizado');
}

function applyExamTemplate() {
    const sexo = state.activePatientData?.patient?.staticData?.hdSexo || 'FEMININO';
    const modelo = $('evoModeloExame').value;
    if (modelo === 'RNT') $('evoExameFisico').value = RNT_EXAM_TEMPLATE(sexo);
    else if (modelo === 'RNPT') $('evoExameFisico').value = RNPT_EXAM_TEMPLATE(sexo);
    else $('evoExameFisico').value = '';
}

function syncEvolutionSerologyConditionals() {
    $('evoMaeVdrlDet').classList.toggle('hidden', $('evoMaeVDRL').value !== 'Reagente');
    $('evoMaeTrChecks').classList.toggle('hidden', $('evoMaeTR').value !== 'Reagente');
    $('evoMaeTrOutrosTexto').classList.toggle('hidden', !$('evoMaeTrOutros').checked);
    $('evoRnVdrlDet').classList.toggle('hidden', $('evoRnVDRL').value !== 'Reagente');
    $('evoRnTrChecks').classList.toggle('hidden', $('evoRnTR').value !== 'Reagente');
    $('evoRnTrOutrosTexto').classList.toggle('hidden', !$('evoRnTrOutros').checked);
}

function applyStaticSerologyToEvolutionForm(s = {}) {
    $('evoMaeTS').value = s.maeTS || 'O+';
    $('evoMaeVDRL').value = s.maeVDRL || 'NR';
    $('evoMaeVdrlTit').value = s.maeVDRLTitulacao || '';
    $('evoMaeVdrlData').value = s.maeVDRLData || '';
    $('evoMaeTR').value = s.maeTR_status || 'NR';
    applySerologyFields('mae', 'evoMaeTr', s);

    $('evoRnTS').value = s.rnTS || 'O+';
    $('evoRnVDRL').value = s.rnVDRL || 'NR';
    $('evoRnVdrlTit').value = s.rnVDRLTitulacao || '';
    $('evoRnVdrlData').value = s.rnVDRLData || '';
    $('evoRnTR').value = s.rnTR_status || 'NR';
    applySerologyFields('rn', 'evoRnTr', s);
    syncEvolutionSerologyConditionals();
}

function collectEvolutionStaticUpdates() {
    return {
        maeTS: $('evoMaeTS').value,
        maeVDRL: $('evoMaeVDRL').value,
        maeVDRLTitulacao: $('evoMaeVdrlTit').value.trim(),
        maeVDRLData: $('evoMaeVdrlData').value,
        maeTR_status: $('evoMaeTR').value,
        ...collectSerologyFields('mae', 'evoMaeTr'),
        rnTS: $('evoRnTS').value,
        rnVDRL: $('evoRnVDRL').value,
        rnVDRLTitulacao: $('evoRnVdrlTit').value.trim(),
        rnVDRLData: $('evoRnVdrlData').value,
        rnTR_status: $('evoRnTR').value,
        ...collectSerologyFields('rn', 'evoRnTr')
    };
}

function getMergedEvolutionStatic() {
    return {
        ...(state.activePatientData?.patient?.staticData || {}),
        ...collectEvolutionStaticUpdates()
    };
}

function renderEvolutionSerologySummary(mergedStatic, payload) {
    const trBadge = (status, label) => {
        const cls = status === 'Reagente' ? 'badge-danger' : (status === 'Aguardando resultado' ? 'badge-warning' : 'badge-muted');
        return `<span class="badge ${cls}">${escapeHtml(label)}</span>`;
    };
    const maeVdrl = formatVdrlStatus(mergedStatic, 'mae');
    const rnVdrl = formatVdrlStatus(mergedStatic, 'rn');
    const maeTr = formatTrStatus(mergedStatic, 'mae');
    const rnTr = formatTrStatus(mergedStatic, 'rn');

    $('evoSerologySummary').innerHTML = `
        <div><strong>Mãe:</strong> TS <strong>${escapeHtml(mergedStatic.maeTS || '--')}</strong> • VDRL ${trBadge(mergedStatic.maeVDRL, maeVdrl)} • TR/STORCH ${trBadge(mergedStatic.maeTR_status, maeTr)}</div>
        <div><strong>RN:</strong> TS <strong>${escapeHtml(mergedStatic.rnTS || '--')}</strong> • VDRL ${trBadge(mergedStatic.rnVDRL, rnVdrl)} • TR/STORCH ${trBadge(mergedStatic.rnTR_status, rnTr)}</div>
    `;

    const pending = collectPendingWorkups(mergedStatic, payload);
    if (pending.length > 0) {
        $('evoPendingBanner').innerHTML = `<div><strong>⏳ Aguardando / Incompletos neste paciente:</strong> ${pending.map(escapeHtml).join(' • ')}</div>`;
        $('evoPendingBanner').classList.remove('hidden');
    } else {
        $('evoPendingBanner').classList.add('hidden');
    }
}

function updateSyphilisPanel() {
    if (!state.activePatientData) return null;
    const s = getMergedEvolutionStatic();
    const sifState = {
        sifTratMae: $('evoSifTratMae').value,
        sifVdrlMaior: $('evoSifVdrlMaior').value,
        sifExFisico: $('evoSifExFisico').value,
        sifVdrlNR: $('evoSifVdrlNR').value,
        sifTodosNormais: $('evoSifTodosNormais').value,
        sifLiquorNormal: $('evoSifLiquorNormal').value
    };
    const res = evaluateClientSyphilis(s, sifState);
    $('evoModuloSifilis').classList.toggle('hidden', !res.active);

    const trat = sifState.sifTratMae;
    $('divEvoSifVdrlMaior').classList.toggle('hidden', trat !== 'SIM');
    $('divEvoSifExFisico').classList.toggle('hidden', !(trat === 'SIM' && sifState.sifVdrlMaior === 'NAO'));
    $('divEvoSifVdrlNR').classList.toggle('hidden', !(trat === 'SIM' && sifState.sifVdrlMaior === 'NAO' && sifState.sifExFisico === 'NAO'));

    const isCong = trat === 'NAO'
        || (trat === 'SIM' && sifState.sifVdrlMaior === 'SIM')
        || (trat === 'SIM' && sifState.sifVdrlMaior === 'NAO' && sifState.sifExFisico === 'NAO' && sifState.sifVdrlNR === 'NAO');
    $('divEvoSifExames').classList.toggle('hidden', !isCong);
    $('divEvoSifLiquorNormal').classList.toggle('hidden', !(isCong && sifState.sifTodosNormais === 'NAO'));

    if (res.active && res.hd) {
        $('evoResSifilis').innerHTML = `<div><strong>HD:</strong> ${escapeHtml(res.hd)}<br>${res.examesReq ? `<strong>Exames:</strong> ${escapeHtml(res.examesReq)}<br>` : ''}<strong>Conduta MS:</strong> ${escapeHtml(res.conduta.join('. '))}.</div>`;
        $('evoResSifilis').classList.remove('hidden');
    } else {
        $('evoResSifilis').classList.add('hidden');
    }
    return res;
}

function collectEvolutionFormPayload() {
    return {
        leito: $('evoLeito').value.trim(),
        pesoHoje: $('evoPesoHoje').value ? Number($('evoPesoHoje').value) : null,
        igSemanas: $('evoIgSemanas').value,
        sinaisVitais: {
            fc: $('evoFc').value.trim(),
            fr: $('evoFr').value.trim(),
            tax: $('evoTax').value.trim(),
            sat: $('evoSat').value.trim()
        },
        dieta: getSelectOrCustom('evoDieta', 'evoDietaOutro'),
        diurese: getSelectOrCustom('evoDiurese', 'evoDiureseOutro'),
        diureseMl: $('evoDiureseMl').value,
        diureseHoras: $('evoDiureseHoras').value || '24',
        evacuacoes: getSelectOrCustom('evoEvacuacoes', 'evoEvacuacoesOutro'),
        bilirrubinaTotal: $('evoBt').value,
        fatorNeurotoxicidade: $('evoFatorNeuro').checked,
        fototerapia: $('evoFototerapia').value,
        tigResumo: $('evoTigResumo').value.trim(),
        triagens: {
            coracaozinho: $('evoCoracaozinho').value,
            orelhinha: $('evoOrelhinha').value,
            olhinho: $('evoOlhinho').value,
            linguinha: $('evoLinguinha').value,
            linguinhaProcedimento: $('evoLinguinhaProc').value,
            linguinhaProcedimentoData: $('evoLinguinhaProcData').value,
            pezinho: $('evoPezinho').value,
            vacinas: $('evoVacinas').value
        },
        sifilis: {
            sifTratMae: $('evoSifTratMae').value,
            sifVdrlMaior: $('evoSifVdrlMaior').value,
            sifExFisico: $('evoSifExFisico').value,
            sifVdrlNR: $('evoSifVdrlNR').value,
            sifTodosNormais: $('evoSifTodosNormais').value,
            sifLiquorNormal: $('evoSifLiquorNormal').value
        },
        protocolos: {
            hivTarvAdequada: $('evoHivTarv').value,
            hepbVacinaFeita: $('evoHepbVacina').checked,
            hepbIghahbFeita: $('evoHepbIghahb').checked,
            coombsDireto: $('evoCoombsDireto').value,
            reticulocitos: $('evoReticulocitos').value.trim(),
            antiDMaterna: $('evoAntiDMaterna').value,
            maeDiabetica: $('evoMaeDiabetica').checked,
            menorDextro: $('evoMenorDextro').value,
            dextroStatus: $('evoDextroStatus').value,
            coracaozinhoMsd: $('evoCoracaozinhoMsd').value,
            coracaozinhoMi: $('evoCoracaozinhoMi').value,
            riscosInfecciosos: {
                bolsaRota18h: $('evoRiscBr18').checked,
                febreMaterna: $('evoRiscFebre').checked,
                egbSemProfilaxia: $('evoRiscEgb').checked,
                ituNaoTratada: $('evoRiscItu').checked
            }
        },
        antibioticos: state.evoAntibioticos,
        dispositivos: state.evoDispositivos,
        labs: state.evoLabs,
        staticUpdates: collectEvolutionStaticUpdates(),
        evolucao: $('evoTextoEvolucao').value,
        modeloExameFisico: $('evoModeloExame').value,
        exameFisico: $('evoExameFisico').value,
        modeloConduta: $('evoModeloConduta').value,
        conduta: $('evoConduta').value
    };
}

function updateWeightStatsAndPreview() {
    if (!state.activePatientData) return;
    const { patient, prefillForNewEvolution, evolutions } = state.activePatientData;
    const s = getMergedEvolutionStatic();
    const editId = $('evoEditId').value;
    const editingEvo = editId ? evolutions.find((e) => e.id === editId) : null;

    const prevWeight = editingEvo ? editingEvo.pesoAnteriorG : prefillForNewEvolution.pesoAnteriorG;
    const prevWeightAt = editingEvo ? editingEvo.pesoAnteriorAt : prefillForNewEvolution.pesoAnteriorAt;
    const payload = collectEvolutionFormPayload();
    renderEvolutionSerologySummary(s, payload);

    const wm = calculateClientWeightMetrics({
        pn: s.pn,
        pesoAnterior: prevWeight,
        pesoAnteriorAt: prevWeightAt,
        pesoHoje: payload.pesoHoje
    });

    $('evoVarPnDisplay').textContent = wm.variacaoPnLabel || '--';
    $('evoVarPnDisplay').style.color = wm.variacaoPnPct !== null && wm.variacaoPnPct < 0 ? 'var(--danger)' : 'var(--success)';

    $('evoVarDailyDisplay').textContent = wm.variacaoDiariaLabel
        ? `${wm.variacaoDiariaLabel}${wm.gPerKgDay !== null ? ` • ${wm.gPerKgDay > 0 ? '+' : ''}${wm.gPerKgDay} g/kg/d` : ''}`
        : '--';
    $('evoVarDailyDisplay').style.color = wm.variacaoDiariaG !== null && wm.variacaoDiariaG < 0 ? 'var(--danger)' : 'var(--success)';

    const sifRes = updateSyphilisPanel();
    const hv = calculateClientHV(s.dataNasc, s.horaNasc);
    const protEval = evaluateClientPerinatalProtocols(s, payload, hv, wm);
    const alerts = computeClientAlerts(s, wm, payload, hv);

    $('evoProtHiv').classList.toggle('hidden', !protEval.hasHivExposure);
    $('evoProtHepb').classList.toggle('hidden', !protEval.hasHepBExposure);
    $('evoProtHemolise').classList.toggle('hidden', !(protEval.hasAbo || protEval.hasRh));
    $('evoAntiDWrap').classList.toggle('hidden', !protEval.hasRh);
    $('evoProtHipoglicemia').classList.toggle('hidden', !protEval.hasHypoRisk);

    if (protEval.diureseCalc) {
        $('evoDiureseCalcDisplay').value = `${protEval.diureseCalc.mlKgH} mL/kg/h (${protEval.diureseCalc.status})`;
        $('evoDiureseCalcDisplay').style.color = protEval.diureseCalc.mlKgH < 1.0 ? 'var(--danger)' : 'var(--primary)';
    } else {
        $('evoDiureseCalcDisplay').value = '';
    }

    if (protEval.coracaozinhoCheck) {
        $('evoCoracaozinhoCalc').value = protEval.coracaozinhoCheck.alterado
            ? `Alterado (Dif ${protEval.coracaozinhoCheck.diff}%) — Repetir 1h!`
            : `Normal (Dif ${protEval.coracaozinhoCheck.diff}%)`;
        $('evoCoracaozinhoCalc').style.color = protEval.coracaozinhoCheck.alterado ? 'var(--danger)' : 'var(--success)';
    } else {
        $('evoCoracaozinhoCalc').value = '';
    }

    const btNum = Number(payload.bilirrubinaTotal);
    if (btNum > 0 && hv.hours > 0) {
        const bh = evaluateClientBhutani({
            hvHours: hv.hours,
            btMgDl: btNum,
            gestationalWeeks: Number(payload.igSemanas || s.igSemanas) || 38,
            hasRiskFactors: Boolean(payload.fatorNeurotoxicidade || protEval.hasAbo || protEval.hasRh)
        });
        if (bh) {
            $('evoBhutaniInline').innerHTML = `<div><strong>☀️ Bhutani (${hv.hours}H):</strong> ${escapeHtml(bh.zone)} • Limiar fototerapia: <strong>${bh.photoThreshold} mg/dL</strong> ${bh.earlyJaundice ? '• <strong>⚠️ ICTERÍCIA PRECOCE (&lt;24h)!</strong>' : bh.indicatesPhoto ? '• <strong>⚠️ Acima do limiar de fototerapia</strong>' : '• Abaixo do limiar'}</div>`;
            $('evoBhutaniInline').classList.remove('hidden');
        }
    } else {
        $('evoBhutaniInline').classList.add('hidden');
    }

    const temporal = evaluateClientTemporalWindows(hv, payload.triagens, {
        hasHepBExposure: protEval.hasHepBExposure,
        hepbVacinaFeita: payload.protocolos.hepbVacinaFeita,
        hepbIghahbFeita: payload.protocolos.hepbIghahbFeita
    });
    if (temporal.length > 0) {
        $('evoTemporalReminders').innerHTML = `<div><strong>⏰ Lembretes para ${escapeHtml(hv.label || 'este plantão')}:</strong> ${temporal.map(escapeHtml).join(' • ')}</div>`;
        $('evoTemporalReminders').classList.remove('hidden');
    } else {
        $('evoTemporalReminders').classList.add('hidden');
    }

    if (payload.modeloConduta === 'ALTA' || /alta hospitalar/i.test(payload.conduta)) {
        const preWarn = getPreDischargeWarnings(payload.triagens, wm);
        if (preWarn.length > 0) {
            $('evoPreDischargeWarning').innerHTML = `<strong>⚠️ Checklist Pré-Alta:</strong> Pendente antes de liberar alta — ${preWarn.map(escapeHtml).join(', ')}.`;
            $('evoPreDischargeWarning').classList.remove('hidden');
        } else {
            $('evoPreDischargeWarning').classList.add('hidden');
        }
    } else {
        $('evoPreDischargeWarning').classList.add('hidden');
    }

    const preview = generateClientClinicalReportText({
        leito: payload.leito || patient.leito || '___',
        nome: patient.nome,
        staticData: s,
        clinicalData: payload,
        hv,
        weightMetrics: { ...wm, pesoAnterior: prevWeight },
        alerts,
        syphilisResult: sifRes,
        protEval,
        authorLine: `${state.user.name} (${formatRoleCredentials(state.user)})`
    });

    $('outputPreview').textContent = preview;
}

async function handleSaveEvolution(e) {
    e.preventDefault();
    const { patient } = state.activePatientData;
    const editId = $('evoEditId').value;
    const payload = collectEvolutionFormPayload();

    try {
        if (editId) {
            await apiRequest(`/api/evolutions/${encodeURIComponent(editId)}`, {
                method: 'PATCH',
                body: payload
            });
            showToast('✅ Evolução atualizada e alteração gravada na auditoria!');
        } else {
            await apiRequest(`/api/patients/${encodeURIComponent(patient.id)}/evolutions`, {
                method: 'POST',
                body: payload
            });
            clearLocalDraft();
            showToast('✅ Nova evolução salva no servidor!');
        }
        await openPatientChart(patient.id, 'list');
    } catch (err) {
        if (err.code === 'PLAN_LIMIT_REACHED') openPlansModal();
        showToast(`❌ ${err.message}`);
    }
}

function renderEvolutionsTimeline() {
    const { evolutions, prefillForNewEvolution } = state.activePatientData;
    const tz = prefillForNewEvolution.timezone;
    const wrap = $('evolutionsTimeline');

    if (evolutions.length === 0) {
        wrap.innerHTML = '<p class="muted">Nenhuma evolução registrada ainda. Use a aba <strong>Evolução de Hoje</strong> para criar a primeira.</p>';
        return;
    }

    wrap.innerHTML = evolutions.map((evo) => {
        const statusBadge = evo.reviewStatus === 'pending_review'
            ? '<span class="badge badge-warning">🩺 Aguardando Preceptor</span>'
            : evo.reviewStatus === 'reviewed'
                ? '<span class="badge badge-success">✅ Validada por Preceptor</span>'
                : '<span class="badge badge-primary">Publicada</span>';

        const pesoBadges = evo.pesoAtualG
            ? `<span class="badge badge-muted">Peso: ${evo.pesoAtualG}g</span>` +
              (evo.variacaoDiariaG !== null ? `<span class="badge badge-muted">Δ anterior: ${evo.variacaoDiariaG >= 0 ? '+' : ''}${evo.variacaoDiariaG}g</span>` : '')
            : '';

        return `
            <div class="timeline-card">
                <div class="timeline-head">
                    <div>
                        <strong>${escapeHtml(evo.authorName)}</strong>
                        <span class="muted" style="font-size:0.78rem;">(${escapeHtml(evo.authorCredentials)})</span>
                        <div class="muted" style="font-size:0.76rem;">
                            Registrado em ${formatDateTimeBR(evo.createdAt, tz)} • HV: ${escapeHtml(evo.hvLabel || '--')}
                            ${evo.updatedAt && evo.updatedAt !== evo.createdAt ? ` • Editado em ${formatDateTimeBR(evo.updatedAt, tz)}` : ''}
                        </div>
                    </div>
                    <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
                        ${pesoBadges}
                        ${statusBadge}
                    </div>
                </div>
                <pre class="report-text-box" style="margin:8px 0;max-height:240px;">${escapeHtml(evo.generatedText)}</pre>
                <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
                    <button type="button" class="btn-outline btn-sm" data-copy-evo="${escapeHtml(evo.id)}">📋 Copiar</button>
                    <button type="button" class="btn-outline btn-sm" data-print-evo="${escapeHtml(evo.id)}">🖨️ Imprimir</button>
                    ${evo.canEditToday
                        ? `<button type="button" class="btn-primary btn-sm" data-edit-evo="${escapeHtml(evo.id)}">✏️ Editar (Mesmo Dia${evo.maxEditsPerEvolution !== null && evo.maxEditsPerEvolution !== undefined ? ` • ${evo.editCount}/${evo.maxEditsPerEvolution}` : ''})</button>`
                        : `<span class="muted" style="font-size:0.74rem;">🔒 ${escapeHtml(evo.editBlockedReason)}</span>`}
                    ${evo.canCoSign
                        ? `<button type="button" class="btn-success btn-sm" data-cosign-evo="${escapeHtml(evo.id)}">🩺 Validar / Coassinar</button>`
                        : ''}
                </div>
            </div>
        `;
    }).join('');

    wrap.querySelectorAll('[data-copy-evo]').forEach((b) => {
        b.addEventListener('click', async () => {
            const evo = evolutions.find((x) => x.id === b.dataset.copyEvo);
            await copyPlainText(evo.generatedText);
            showToast('✅ Texto da evolução copiado!');
        });
    });
    wrap.querySelectorAll('[data-print-evo]').forEach((b) => {
        b.addEventListener('click', () => {
            const evo = evolutions.find((x) => x.id === b.dataset.printEvo);
            printReportText(evo.generatedText, `${state.activePatientData.patient.nome}`);
        });
    });
    wrap.querySelectorAll('[data-edit-evo]').forEach((b) => {
        b.addEventListener('click', () => startEditingEvolution(b.dataset.editEvo));
    });
    wrap.querySelectorAll('[data-cosign-evo]').forEach((b) => {
        b.addEventListener('click', async () => {
            await apiRequest(`/api/evolutions/${encodeURIComponent(b.dataset.cosignEvo)}/co-sign`, { method: 'POST' });
            showToast('✅ Evolução validada e coassinada!');
            await openPatientChart(state.activePatientData.patient.id, 'list');
        });
    });
}

function renderAuditTimeline() {
    const { auditLogs, prefillForNewEvolution } = state.activePatientData;
    const tz = prefillForNewEvolution.timezone;
    const wrap = $('auditTimeline');

    if (auditLogs.length === 0) {
        wrap.innerHTML = '<p class="muted">Nenhum evento de auditoria encontrado.</p>';
        return;
    }

    const actionLabels = {
        CREATE: 'Criação',
        UPDATE: 'Edição',
        CO_SIGN: 'Coassinatura Médica',
        DISCHARGE: 'Alta / Saída',
        REOPEN: 'Reabertura'
    };

    wrap.innerHTML = auditLogs.map((log) => {
        const entries = Object.values(log.changedFields || {});
        const diffHtml = entries.length > 0
            ? `<table class="diff-table">
                <thead><tr><th>Campo</th><th>Antes</th><th>Depois</th></tr></thead>
                <tbody>
                    ${entries.map((d) => `
                        <tr>
                            <td><strong>${escapeHtml(d.label || '')}</strong></td>
                            <td class="diff-before">${escapeHtml(d.before)}</td>
                            <td class="diff-after">${escapeHtml(d.after)}</td>
                        </tr>
                    `).join('')}
                </tbody>
               </table>`
            : '<p class="muted" style="margin:4px 0 0 0;">Registro sem alterações de campos.</p>';

        return `
            <div class="timeline-card">
                <div class="timeline-head">
                    <div>
                        <span class="badge badge-primary">${escapeHtml(actionLabels[log.action] || log.action)}</span>
                        <strong style="margin-left:6px;">${escapeHtml(log.actorName)}</strong>
                        <span class="muted" style="font-size:0.78rem;">(${escapeHtml(log.actorCredentials)})</span>
                    </div>
                    <span class="muted" style="font-size:0.76rem;">${formatDateTimeBR(log.occurredAt, tz)}</span>
                </div>
                ${diffHtml}
            </div>
        `;
    }).join('');
}

// --- FULL-PAGE PATIENT ADMISSION & STATIC EDIT --- //
function openAdmissionPage(patient = null) {
    const isEdit = Boolean(patient);
    state.admissionReturnTo = isEdit ? 'patient' : 'dashboard';

    $('admissionPageTitle').textContent = isEdit
        ? `Editar Cadastro / Alta — ${patient.nome}`
        : 'Admitir Novo Paciente e Registrar 1ª Evolução';
    $('admissionPageSubtitle').textContent = isEdit
        ? 'Atualize os dados do nascimento, sorologias ou dê alta ao paciente (registrado na auditoria).'
        : 'Preencha os dados do nascimento, triagens e a evolução inicial completa em uma única página.';

    $('pmPatientId').value = isEdit ? patient.id : '';
    $('pmStatusWrapper').classList.toggle('hidden', !isEdit);
    $('admissionInitialEvolutionSection').classList.toggle('hidden', isEdit);
    $('admissionPreviewPanel').classList.toggle('hidden', isEdit);
    $('admWeightTodayRow').classList.toggle('hidden', isEdit);
    $('admissionLayout').style.gridTemplateColumns = isEdit ? '1fr' : '';
    $('pmSubmitBtn').textContent = isEdit
        ? '💾 Salvar Alterações Cadastrais'
        : '💾 Admitir Paciente e Salvar 1ª Evolução';

    const s = isEdit ? (patient.staticData || {}) : {};
    $('pmLeito').value = isEdit ? (patient.leito || '') : '';
    $('pmNome').value = isEdit ? (patient.nome || '') : '';
    $('pmStatus').value = isEdit ? (patient.status || 'internado') : 'internado';
    $('pmTipoParto').value = s.tipoParto || 'PC';
    setSelectOrCustom('pmMotivoPC', 'pmMotivoPCOutro', s.motivoPC || '');
    $('pmDataNasc').value = s.dataNasc || new Date().toISOString().split('T')[0];
    $('pmHoraNasc').value = s.horaNasc || '';
    $('pmApgar').value = s.apgar || '';
    $('pmCapurro').value = s.capurro || '';
    $('pmEstatura').value = s.estatura || '';
    $('pmPn').value = s.pn || '';
    $('pmPc').value = s.pc || '';
    $('pmPt').value = s.pt || '';
    $('pmPesoHoje').value = '';
    $('pmHdIdade').value = s.hdIdade || 'RNT';
    $('pmHdPeso').value = s.hdPeso || 'AIG';
    $('pmHdSexo').value = s.hdSexo || 'FEMININO';
    $('pmIgSemanas').value = s.igSemanas || '';

    $('pmMaeTS').value = s.maeTS || 'O+';
    $('pmMaeVDRL').value = s.maeVDRL || 'NR';
    $('pmMaeVdrlTit').value = s.maeVDRLTitulacao || '';
    $('pmMaeVdrlData').value = s.maeVDRLData || '';
    $('pmMaeTR').value = s.maeTR_status || 'NR';
    applySerologyFields('mae', 'pmMaeTr', s);

    $('pmRnTS').value = s.rnTS || 'O+';
    $('pmRnVDRL').value = s.rnVDRL || 'NR';
    $('pmRnVdrlTit').value = s.rnVDRLTitulacao || '';
    $('pmRnVdrlData').value = s.rnVDRLData || '';
    $('pmRnTR').value = s.rnTR_status || 'NR';
    applySerologyFields('rn', 'pmRnTr', s);

    $('pmCoracaozinho').value = s.coracaozinho || 'Não Realizado';
    $('pmOrelhinha').value = s.orelhinha || 'Não Realizado';
    $('pmOlhinho').value = s.olhinho || 'Não Realizado';
    $('pmLinguinha').value = s.linguinha || 'Não Realizado';
    $('pmLinguinhaProc').value = s.linguinhaProcedimento || 'Frenotomia realizada';
    $('pmLinguinhaProcData').value = s.linguinhaProcedimentoData || '';
    $('pmPezinho').value = s.pezinho || 'Não Realizado';
    $('pmVacinas').value = s.vacinas || 'Não Realizados';

    const prot = s.protocolos || {};
    const riscInf = prot.riscosInfecciosos || s.riscosInfecciosos || {};
    $('pmMaeDiabetica').checked = Boolean(prot.maeDiabetica ?? s.maeDiabetica);
    $('pmRiscBr18').checked = Boolean(riscInf.bolsaRota18h);
    $('pmRiscFebre').checked = Boolean(riscInf.febreMaterna);
    $('pmRiscEgb').checked = Boolean(riscInf.egbSemProfilaxia);
    $('pmRiscItu').checked = Boolean(riscInf.ituNaoTratada);

    $('pmHivTarv').value = prot.hivTarvAdequada || 'DESCONHECIDO';
    $('pmHepbVacina').checked = Boolean(prot.hepbVacinaFeita);
    $('pmHepbIghahb').checked = Boolean(prot.hepbIghahbFeita);
    $('pmCoombsDireto').value = prot.coombsDireto || 'Pendente';
    $('pmReticulocitos').value = prot.reticulocitos || '';
    $('pmAntiDMaterna').value = prot.antiDMaterna || 'Pendente';
    $('pmMenorDextro').value = prot.menorDextro || '';
    $('pmDextroStatus').value = prot.dextroStatus || 'Em controle';
    $('pmCoracaozinhoMsd').value = prot.coracaozinhoMsd || '';
    $('pmCoracaozinhoMi').value = prot.coracaozinhoMi || '';

    const reanimArr = Array.isArray(prot.reanimacao) ? prot.reanimacao : [];
    document.querySelectorAll('.pm-reanim-check').forEach((chk) => {
        chk.checked = reanimArr.includes(chk.value);
    });

    const sif = s.sifilis || {};
    $('pmSifTratMae').value = sif.sifTratMae || 'NA';
    $('pmSifVdrlMaior').value = sif.sifVdrlMaior || '';
    $('pmSifExFisico').value = sif.sifExFisico || '';
    $('pmSifVdrlNR').value = sif.sifVdrlNR || '';
    $('pmSifTodosNormais').value = sif.sifTodosNormais || 'AGUARDANDO';
    $('pmSifLiquorNormal').value = sif.sifLiquorNormal || 'AGUARDANDO';

    state.admAntibioticos = JSON.parse(JSON.stringify(isEdit ? (s.antibioticos || []) : []));
    state.admDispositivos = JSON.parse(JSON.stringify(isEdit ? (s.dispositivos || []) : []));
    state.admLabs = JSON.parse(JSON.stringify(isEdit ? (s.labs || []) : []));

    if (!isEdit) {
        $('pmFc').value = '';
        $('pmFr').value = '';
        $('pmTax').value = '';
        $('pmSat').value = '';
        setSelectOrCustom('pmDieta', 'pmDietaOutro', '');
        setSelectOrCustom('pmDiurese', 'pmDiureseOutro', '');
        $('pmDiureseMl').value = '';
        $('pmDiureseHoras').value = '24';
        setSelectOrCustom('pmEvacuacoes', 'pmEvacuacoesOutro', '');
        setSelectOrCustom('admNewAtbName', 'admNewAtbOutro', '');
        setSelectOrCustom('admNewDispName', 'admNewDispOutro', '');
        setSelectOrCustom('admNewLabName', 'admNewLabOutro', '');
        if ($('admNewLabStatus')) $('admNewLabStatus').value = 'Aguardando resultado';
        if ($('admNewLabResult')) $('admNewLabResult').value = '';
        renderAdmissionAtbAndDisp();
        renderLabsList(state.admLabs, 'admLabsListContainer', updateAdmissionCalculationsAndPreview);

        $('pmTextoEvolucao').value = DEFAULT_EVOLUTION_TEXT;
        $('pmModeloExame').value = 'RNT';
        applyAdmissionExamTemplate();
        $('pmModeloConduta').value = 'HABIL';
        $('pmConduta').value = CONDUTA_TEMPLATES.HABIL;
    }

    setActiveView('admission');
    syncAdmissionConditionals();
    updateAdmissionCalculationsAndPreview();
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

function syncAdmissionConditionals() {
    $('pmMotivoPcWrap').classList.toggle('hidden', $('pmTipoParto').value !== 'PC');
    $('pmMaeVdrlDet').classList.toggle('hidden', $('pmMaeVDRL').value !== 'Reagente');
    $('pmMaeTrChecks').classList.toggle('hidden', $('pmMaeTR').value !== 'Reagente');
    $('pmMaeTrOutrosTexto').classList.toggle('hidden', !$('pmMaeTrOutros').checked);
    $('pmRnVdrlDet').classList.toggle('hidden', $('pmRnVDRL').value !== 'Reagente');
    $('pmRnTrChecks').classList.toggle('hidden', $('pmRnTR').value !== 'Reagente');
    $('pmRnTrOutrosTexto').classList.toggle('hidden', !$('pmRnTrOutros').checked);
    $('pmLinguinhaDetalhes').classList.toggle('hidden', $('pmLinguinha').value !== 'Alterado');
    $('pmCoracaozinhoDetalhes').classList.toggle('hidden', $('pmCoracaozinho').value === 'Não Realizado');
}

function applyAdmissionExamTemplate() {
    const sexo = $('pmHdSexo').value || 'FEMININO';
    const modelo = $('pmModeloExame').value;
    if (modelo === 'RNT') $('pmExameFisico').value = RNT_EXAM_TEMPLATE(sexo);
    else if (modelo === 'RNPT') $('pmExameFisico').value = RNPT_EXAM_TEMPLATE(sexo);
    else $('pmExameFisico').value = '';
}

function renderAdmissionAtbAndDisp() {
    const atbWrap = $('admAtbListContainer');
    atbWrap.innerHTML = state.admAntibioticos.map((a, idx) => `
        <div class="list-row" style="padding:6px 8px;">
            <span style="font-size:0.82rem;"><strong>${escapeHtml(a.nome)}</strong> • D${escapeHtml(a.dia)}${a.duracao ? '/' + escapeHtml(a.duracao) : ''}</span>
            <button type="button" class="btn-danger btn-sm" data-adm-del-atb="${idx}">✕</button>
        </div>
    `).join('');
    atbWrap.querySelectorAll('[data-adm-del-atb]').forEach((b) => b.addEventListener('click', () => {
        state.admAntibioticos.splice(Number(b.dataset.admDelAtb), 1);
        renderAdmissionAtbAndDisp();
        updateAdmissionCalculationsAndPreview();
    }));

    const dispWrap = $('admDispListContainer');
    dispWrap.innerHTML = state.admDispositivos.map((d, idx) => `
        <div class="list-row" style="padding:6px 8px;">
            <span style="font-size:0.82rem;"><strong>${escapeHtml(d.nome)}</strong>${d.dia ? ` • D${escapeHtml(d.dia)}` : ''}</span>
            <button type="button" class="btn-danger btn-sm" data-adm-del-disp="${idx}">✕</button>
        </div>
    `).join('');
    dispWrap.querySelectorAll('[data-adm-del-disp]').forEach((b) => b.addEventListener('click', () => {
        state.admDispositivos.splice(Number(b.dataset.admDelDisp), 1);
        renderAdmissionAtbAndDisp();
        updateAdmissionCalculationsAndPreview();
    }));
}

function collectAdmissionStaticData() {
    const reanim = [];
    document.querySelectorAll('.pm-reanim-check:checked').forEach((chk) => reanim.push(chk.value));
    const riscosInfecciosos = {
        bolsaRota18h: $('pmRiscBr18').checked,
        febreMaterna: $('pmRiscFebre').checked,
        egbSemProfilaxia: $('pmRiscEgb').checked,
        ituNaoTratada: $('pmRiscItu').checked
    };
    const maeDiabetica = $('pmMaeDiabetica').checked;

    return {
        tipoParto: $('pmTipoParto').value,
        motivoPC: getSelectOrCustom('pmMotivoPC', 'pmMotivoPCOutro'),
        dataNasc: $('pmDataNasc').value,
        horaNasc: $('pmHoraNasc').value,
        apgar: $('pmApgar').value.trim(),
        capurro: $('pmCapurro').value.trim(),
        estatura: $('pmEstatura').value,
        pn: $('pmPn').value,
        pc: $('pmPc').value,
        pt: $('pmPt').value,
        hdIdade: $('pmHdIdade').value,
        hdPeso: $('pmHdPeso').value,
        hdSexo: $('pmHdSexo').value,
        igSemanas: $('pmIgSemanas').value,
        maeTS: $('pmMaeTS').value,
        maeVDRL: $('pmMaeVDRL').value,
        maeVDRLTitulacao: $('pmMaeVdrlTit').value.trim(),
        maeVDRLData: $('pmMaeVdrlData').value,
        maeTR_status: $('pmMaeTR').value,
        ...collectSerologyFields('mae', 'pmMaeTr'),
        rnTS: $('pmRnTS').value,
        rnVDRL: $('pmRnVDRL').value,
        rnVDRLTitulacao: $('pmRnVdrlTit').value.trim(),
        rnVDRLData: $('pmRnVdrlData').value,
        rnTR_status: $('pmRnTR').value,
        ...collectSerologyFields('rn', 'pmRnTr'),
        coracaozinho: $('pmCoracaozinho').value,
        orelhinha: $('pmOrelhinha').value,
        olhinho: $('pmOlhinho').value,
        linguinha: $('pmLinguinha').value,
        linguinhaProcedimento: $('pmLinguinhaProc').value,
        linguinhaProcedimentoData: $('pmLinguinhaProcData').value,
        pezinho: $('pmPezinho').value,
        vacinas: $('pmVacinas').value,
        maeDiabetica,
        riscosInfecciosos,
        sifilis: {
            sifTratMae: $('pmSifTratMae').value,
            sifVdrlMaior: $('pmSifVdrlMaior').value,
            sifExFisico: $('pmSifExFisico').value,
            sifVdrlNR: $('pmSifVdrlNR').value,
            sifTodosNormais: $('pmSifTodosNormais').value,
            sifLiquorNormal: $('pmSifLiquorNormal').value
        },
        protocolos: {
            hivTarvAdequada: $('pmHivTarv').value,
            hepbVacinaFeita: $('pmHepbVacina').checked,
            hepbIghahbFeita: $('pmHepbIghahb').checked,
            coombsDireto: $('pmCoombsDireto').value,
            reticulocitos: $('pmReticulocitos').value.trim(),
            antiDMaterna: $('pmAntiDMaterna').value,
            maeDiabetica,
            menorDextro: $('pmMenorDextro').value,
            dextroStatus: $('pmDextroStatus').value,
            coracaozinhoMsd: $('pmCoracaozinhoMsd').value,
            coracaozinhoMi: $('pmCoracaozinhoMi').value,
            reanimacao: reanim,
            riscosInfecciosos
        },
        antibioticos: state.admAntibioticos,
        dispositivos: state.admDispositivos,
        labs: state.admLabs
    };
}

function updateAdmissionSyphilisPanel(staticData) {
    const sifState = staticData.sifilis || {};
    const res = evaluateClientSyphilis(staticData, sifState);
    $('admModuloSifilis').classList.toggle('hidden', !res.active);

    const trat = sifState.sifTratMae;
    $('divAdmSifVdrlMaior').classList.toggle('hidden', trat !== 'SIM');
    $('divAdmSifExFisico').classList.toggle('hidden', !(trat === 'SIM' && sifState.sifVdrlMaior === 'NAO'));
    $('divAdmSifVdrlNR').classList.toggle('hidden', !(trat === 'SIM' && sifState.sifVdrlMaior === 'NAO' && sifState.sifExFisico === 'NAO'));

    const isCong = trat === 'NAO'
        || (trat === 'SIM' && sifState.sifVdrlMaior === 'SIM')
        || (trat === 'SIM' && sifState.sifVdrlMaior === 'NAO' && sifState.sifExFisico === 'NAO' && sifState.sifVdrlNR === 'NAO');
    $('divAdmSifExames').classList.toggle('hidden', !isCong);
    $('divAdmSifLiquorNormal').classList.toggle('hidden', !(isCong && sifState.sifTodosNormais === 'NAO'));

    if (res.active && res.hd) {
        $('admResSifilis').innerHTML = `<div><strong>HD:</strong> ${escapeHtml(res.hd)}<br>${res.examesReq ? `<strong>Exames:</strong> ${escapeHtml(res.examesReq)}<br>` : ''}<strong>Conduta MS:</strong> ${escapeHtml(res.conduta.join('. '))}.</div>`;
        $('admResSifilis').classList.remove('hidden');
    } else {
        $('admResSifilis').classList.add('hidden');
    }
    return res;
}

function updateAdmissionCalculationsAndPreview() {
    const s = collectAdmissionStaticData();
    const hv = calculateClientHV(s.dataNasc, s.horaNasc);
    $('pmHvAuto').value = hv.label || '';
    $('pmHvAuto').style.color = hv.hours < 0 ? 'var(--danger)' : 'var(--primary)';

    const igClass = classifyBirthIgWeight({
        igSemanas: s.igSemanas,
        sexo: s.hdSexo,
        pn: s.pn,
        pc: s.pc,
        dvDays: hv.daysOfLife || 1
    });
    state.lastAdmIgClass = igClass;
    if (igClass && (igClass.hdPeso || igClass.pcStatus)) {
        const parts = [`Classificação sugerida (IG ${igClass.igSemanas}s): <strong>${igClass.hdIdade}</strong>`];
        if (igClass.hdPeso) parts.push(`<strong>${igClass.hdPeso}</strong> (p10: ${igClass.p10G}g – p90: ${igClass.p90G}g)`);
        if (igClass.pcStatus) parts.push(igClass.pcStatus);
        $('admIgPercentilText').innerHTML = parts.join(' • ');
        $('admIgPercentilBox').classList.remove('hidden');
    } else {
        $('admIgPercentilBox').classList.add('hidden');
    }

    const apgar = parseApgar(s.apgar);
    $('admProtReanimacao').classList.toggle('hidden', !(apgar.apgar5 !== null && apgar.apgar5 < 7));

    const pesoHoje = $('pmPesoHoje').value ? Number($('pmPesoHoje').value) : null;
    const wm = calculateClientWeightMetrics({ pn: s.pn, pesoHoje });
    $('pmPerdaPesoAuto').value = wm.variacaoPnLabel || '';
    $('pmPerdaPesoAuto').style.color = wm.variacaoPnPct !== null && wm.variacaoPnPct < 0 ? 'var(--danger)' : 'var(--success)';

    const admClinical = {
        igSemanas: s.igSemanas,
        sinaisVitais: {
            fc: $('pmFc').value.trim(),
            fr: $('pmFr').value.trim(),
            tax: $('pmTax').value.trim(),
            sat: $('pmSat').value.trim()
        },
        dieta: getSelectOrCustom('pmDieta', 'pmDietaOutro'),
        diurese: getSelectOrCustom('pmDiurese', 'pmDiureseOutro'),
        diureseMl: $('pmDiureseMl')?.value || '',
        diureseHoras: $('pmDiureseHoras')?.value || '24',
        evacuacoes: getSelectOrCustom('pmEvacuacoes', 'pmEvacuacoesOutro'),
        triagens: {
            coracaozinho: s.coracaozinho,
            orelhinha: s.orelhinha,
            olhinho: s.olhinho,
            linguinha: s.linguinha,
            linguinhaProcedimento: s.linguinhaProcedimento,
            linguinhaProcedimentoData: s.linguinhaProcedimentoData,
            pezinho: s.pezinho,
            vacinas: s.vacinas
        },
        sifilis: s.sifilis,
        protocolos: s.protocolos,
        antibioticos: state.admAntibioticos,
        dispositivos: state.admDispositivos,
        labs: state.admLabs,
        evolucao: $('pmTextoEvolucao').value,
        exameFisico: $('pmExameFisico').value,
        conduta: $('pmConduta').value
    };
    const protEval = evaluateClientPerinatalProtocols(s, admClinical, hv, wm);
    const alerts = computeClientAlerts(s, wm, admClinical, hv);

    $('admProtHiv').classList.toggle('hidden', !protEval.hasHivExposure);
    $('admProtHepb').classList.toggle('hidden', !protEval.hasHepBExposure);
    $('admProtHemolise').classList.toggle('hidden', !(protEval.hasAbo || protEval.hasRh));
    $('pmAntiDWrap').classList.toggle('hidden', !protEval.hasRh);
    $('admProtHipoglicemia').classList.toggle('hidden', !protEval.hasHypoRisk);

    if (protEval.diureseCalc) {
        $('pmDiureseCalcDisplay').value = `${protEval.diureseCalc.mlKgH} mL/kg/h (${protEval.diureseCalc.status})`;
        $('pmDiureseCalcDisplay').style.color = protEval.diureseCalc.mlKgH < 1.0 ? 'var(--danger)' : 'var(--primary)';
    } else if ($('pmDiureseCalcDisplay')) {
        $('pmDiureseCalcDisplay').value = '';
    }

    if (protEval.coracaozinhoCheck) {
        $('pmCoracaozinhoCalc').value = protEval.coracaozinhoCheck.alterado
            ? `Alterado (Dif ${protEval.coracaozinhoCheck.diff}%) — Repetir 1h!`
            : `Normal (Dif ${protEval.coracaozinhoCheck.diff}%)`;
        $('pmCoracaozinhoCalc').style.color = protEval.coracaozinhoCheck.alterado ? 'var(--danger)' : 'var(--success)';
    } else if ($('pmCoracaozinhoCalc')) {
        $('pmCoracaozinhoCalc').value = '';
    }

    if (alerts.length > 0) {
        $('admAlertasBox').innerHTML = `📝 <strong>Diagnósticos adicionais mapeados:</strong> ${alerts.map(escapeHtml).join(', ')}`;
        $('admAlertasBox').classList.remove('hidden');
    } else {
        $('admAlertasBox').classList.add('hidden');
    }

    const sifRes = updateAdmissionSyphilisPanel(s);
    if ($('pmPatientId').value) return;

    if ($('pmModeloConduta').value === 'ALTA' || /alta hospitalar/i.test($('pmConduta').value)) {
        const preWarn = getPreDischargeWarnings(s, wm);
        if (preWarn.length > 0) {
            $('admPreDischargeWarning').innerHTML = `<strong>⚠️ Checklist Pré-Alta:</strong> Pendente antes da alta — ${preWarn.map(escapeHtml).join(', ')}.`;
            $('admPreDischargeWarning').classList.remove('hidden');
        } else {
            $('admPreDischargeWarning').classList.add('hidden');
        }
    } else {
        $('admPreDischargeWarning').classList.add('hidden');
    }

    const preview = generateClientClinicalReportText({
        leito: $('pmLeito').value.trim() || '___',
        nome: $('pmNome').value.trim() || '___',
        staticData: s,
        clinicalData: admClinical,
        hv,
        weightMetrics: wm,
        alerts,
        syphilisResult: sifRes,
        protEval,
        authorLine: state.user ? `${state.user.name} (${formatRoleCredentials(state.user)})` : '--'
    });

    $('admOutputPreview').textContent = preview;
}

async function handleSavePatientStatic(e) {
    e.preventDefault();
    const patientId = $('pmPatientId').value;
    const staticData = collectAdmissionStaticData();
    const leito = $('pmLeito').value.trim();
    const nome = $('pmNome').value.trim();

    try {
        if (patientId) {
            await apiRequest(`/api/patients/${encodeURIComponent(patientId)}`, {
                method: 'PATCH',
                body: { leito, nome, status: $('pmStatus').value, staticData }
            });
            showToast('✅ Cadastro do paciente atualizado!');
            await openPatientChart(patientId, 'form');
        } else {
            const initialEvolution = {
                leito,
                pesoHoje: $('pmPesoHoje').value ? Number($('pmPesoHoje').value) : null,
                igSemanas: staticData.igSemanas,
                sinaisVitais: {
                    fc: $('pmFc').value.trim(),
                    fr: $('pmFr').value.trim(),
                    tax: $('pmTax').value.trim(),
                    sat: $('pmSat').value.trim()
                },
                dieta: getSelectOrCustom('pmDieta', 'pmDietaOutro'),
                diurese: getSelectOrCustom('pmDiurese', 'pmDiureseOutro'),
                diureseMl: $('pmDiureseMl').value,
                diureseHoras: $('pmDiureseHoras').value || '24',
                evacuacoes: getSelectOrCustom('pmEvacuacoes', 'pmEvacuacoesOutro'),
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
                sifilis: staticData.sifilis,
                protocolos: staticData.protocolos,
                antibioticos: state.admAntibioticos,
                dispositivos: state.admDispositivos,
                labs: state.admLabs,
                evolucao: $('pmTextoEvolucao').value,
                modeloExameFisico: $('pmModeloExame').value,
                exameFisico: $('pmExameFisico').value,
                modeloConduta: $('pmModeloConduta').value,
                conduta: $('pmConduta').value
            };

            const res = await apiRequest(`/api/groups/${encodeURIComponent(state.activeGroupId)}/patients`, {
                method: 'POST',
                body: { leito, nome, staticData, initialEvolution }
            });
            showToast('✅ Paciente admitido e 1ª evolução registrada!');
            await loadGroups(state.activeGroupId);
            await openPatientChart(res.patient.id, 'list');
        }
    } catch (err) {
        if (err.code === 'PLAN_LIMIT_REACHED') {
            openPlansModal();
        }
        showToast(`❌ ${err.message}`);
    }
}

// --- CALCULATORS MODAL --- //
function switchCalculatorTab(tab) {
    document.querySelectorAll('[data-calc-tab]').forEach((b) => {
        b.classList.toggle('active', b.dataset.calcTab === tab);
    });
    $('calcPaneBhutani').classList.toggle('hidden', tab !== 'bhutani');
    $('calcPaneTig').classList.toggle('hidden', tab !== 'tig');
    $('calcPanePercentile').classList.toggle('hidden', tab !== 'percentile');
    $('calcPaneSilverman').classList.toggle('hidden', tab !== 'silverman');
    $('calcPaneDrugs').classList.toggle('hidden', tab !== 'drugs');
    $('calcPaneEnteral').classList.toggle('hidden', tab !== 'enteral');
}

function openCalculatorsModal(tab = 'bhutani') {
    const p = state.activePatientData?.patient;
    const s = p?.staticData || {};
    const evoPeso = $('evoPesoHoje')?.value || state.activePatientData?.prefillForNewEvolution?.pesoAnteriorG || s.pn || '';
    const hv = p ? calculateClientHV(s.dataNasc, s.horaNasc) : {};

    if (hv.hours > 0) $('calcBhHv').value = hv.hours;
    if ($('evoBt')?.value) $('calcBhBt').value = $('evoBt').value;
    if (s.igSemanas || $('evoIgSemanas')?.value) {
        const ig = $('evoIgSemanas').value || s.igSemanas;
        $('calcBhIg').value = ig;
        $('calcPercIg').value = ig;
        $('calcDrugIg').value = ig;
    }
    if (evoPeso) {
        $('calcTigPeso').value = evoPeso;
        $('calcDrugPeso').value = evoPeso;
        $('calcEntPeso').value = evoPeso;
    }
    if (s.pn) $('calcPercPn').value = s.pn;
    if (s.pc) $('calcPercPc').value = s.pc;
    if (s.hdSexo && (s.hdSexo === 'FEMININO' || s.hdSexo === 'MASCULINO')) $('calcPercSexo').value = s.hdSexo;
    if (hv.daysOfLife) {
        $('calcPercDv').value = hv.daysOfLife;
        $('calcDrugDv').value = hv.daysOfLife;
    }

    switchCalculatorTab(tab);
    $('calculatorsModal').showModal();
}

async function handleBillingReturnFromUrl() {
    try {
        const params = new URLSearchParams(window.location.search);
        const billing = params.get('billing');
        const paymentId = params.get('payment_id') || params.get('collection_id');
        const preapprovalId = params.get('preapproval_id');
        const checkoutId = params.get('checkout_id') || params.get('external_reference');
        const statusParam = params.get('collection_status') || params.get('status');

        if (!billing && !paymentId && !preapprovalId && !checkoutId) return;

        if (window.history?.replaceState) {
            window.history.replaceState({}, '', window.location.pathname || '/');
        }

        if (billing === 'failure' || statusParam === 'rejected' || statusParam === 'cancelled') {
            showToast('❌ Pagamento não concluído no Mercado Pago.');
            return;
        }

        const res = await apiRequest('/api/billing/confirm', {
            method: 'POST',
            body: {
                paymentId: paymentId || null,
                preapprovalId: preapprovalId || null,
                checkoutId: checkoutId || null
            }
        });

        if (res.activated) {
            state.user.planTier = res.planTier;
            state.user.subscriptionStatus = 'active';
            updateTopbarUser();
            const untilHint = res.currentPeriodEnd
                ? ` Válido até ${formatShortDateBR(res.currentPeriodEnd)}.`
                : '';
            const msg = res.preapprovalId
                ? `⭐ Assinatura mensal automática ativada! Plano ${res.plan?.name || res.planTier} liberado.${untilHint}`
                : `⭐ Pagamento aprovado! Plano ${res.plan?.name || res.planTier} liberado.${untilHint}`;
            showToast(msg);
        } else if (res.pending) {
            showToast('⏳ Pagamento aguardando confirmação do Mercado Pago (PIX/Boleto). Assim que compensar, seu plano será liberado.');
        } else if (res.rejected) {
            showToast('❌ Pagamento recusado ou cancelado no Mercado Pago.');
        }
    } catch (err) {
        showToast(`⚠️ Não foi possível confirmar o pagamento agora: ${err.message}`);
    }
}

function openConfirmBillingDialog({ title, message, confirmLabel = 'Confirmar', onConfirm }) {
    const dialog = $('confirmBillingModal');
    const titleEl = $('confirmBillingTitle');
    const msgEl = $('confirmBillingMessage');
    const proceedBtn = $('btnConfirmBillingProceed');
    if (!dialog || !proceedBtn) return;

    if (titleEl) titleEl.textContent = title;
    if (msgEl) msgEl.textContent = message;
    proceedBtn.textContent = confirmLabel;
    proceedBtn.disabled = false;
    proceedBtn.onclick = async () => {
        const origLabel = proceedBtn.textContent;
        proceedBtn.disabled = true;
        proceedBtn.textContent = '⏳ Processando...';
        try {
            await onConfirm();
            dialog.close();
        } catch (err) {
            showToast(`❌ ${err.message}`);
        } finally {
            proceedBtn.disabled = false;
            proceedBtn.textContent = origLabel;
        }
    };
    dialog.showModal();
}

// --- PLANS & PROFILE MODALS --- //
async function openPlansModal() {
    const data = await apiRequest('/api/billing/plans');
    state.plans = data.plans;
    const currentId = data.currentPlan.id;
    state.user.planTier = currentId;
    state.user.subscriptionStatus = data.subscriptionStatus || state.user.subscriptionStatus;
    updateTopbarUser();

    const mpConfigured = Boolean(data.paymentProvider?.configured);
    const mpSandbox = Boolean(data.paymentProvider?.sandbox);
    const banner = $('plansSandboxBanner');
    const pendingBar = $('plansPendingBar');
    const recurringBar = $('plansRecurringBar');
    const refundBar = $('plansRefundBar');

    if (banner) {
        let validUntilText = '';
        if (data.subscription?.current_period_end && currentId !== 'free') {
            validUntilText = ` Válido até ${formatShortDateBR(data.subscription.current_period_end)}.`;
        }
        if (mpConfigured) {
            banner.innerHTML = `<span><strong>Checkout Seguro via Mercado Pago${mpSandbox ? ' (Sandbox)' : ''}:</strong> Escolha <strong>Assinatura Automática Mensal</strong> ou pagamento de <strong>30 dias avulso (PIX com liberação imediata, Cartão ou Boleto)</strong>. Pagando antes de vencer, os +30 dias somam ao prazo restante.${escapeHtml(validUntilText)}</span>`;
        } else if (data.sandboxMode) {
            banner.innerHTML = '<span><strong>Modo Sandbox Ativo:</strong> Em ambiente de testes você pode alternar entre os planos para validar permissões e limites.</span>';
        } else {
            banner.innerHTML = '<span><strong>Planos e Segurança:</strong> Alterações para planos pagos exigem confirmação no Mercado Pago (bloqueado contra upgrades não autorizados).</span>';
        }
    }

    if (pendingBar) {
        const pendText = $('plansPendingText');
        const pendBtn = $('btnVerifyPendingMpPayment');
        if (mpConfigured && data.pendingCheckout) {
            const pendPlan = data.plans.find((p) => p.id === data.pendingCheckout.plan_tier);
            const isRecurringPend = data.pendingCheckout.billing_mode === 'recurring';
            if (pendText) {
                pendText.innerHTML = isRecurringPend
                    ? `⏳ Há uma assinatura mensal automática iniciada para <strong>${escapeHtml(pendPlan?.name || data.pendingCheckout.plan_tier)}</strong> aguardando autorização no Mercado Pago.`
                    : `⏳ Há um pagamento iniciado para <strong>${escapeHtml(pendPlan?.name || data.pendingCheckout.plan_tier)}</strong> aguardando confirmação (PIX/Boleto).`;
            }
            if (pendBtn) {
                pendBtn.dataset.checkoutId = data.pendingCheckout.id;
                pendBtn.onclick = async () => {
                    pendBtn.disabled = true;
                    try {
                        const confirmRes = await apiRequest('/api/billing/confirm', {
                            method: 'POST',
                            body: { checkoutId: pendBtn.dataset.checkoutId }
                        });
                        if (confirmRes.activated) {
                            state.user.planTier = confirmRes.planTier;
                            state.user.subscriptionStatus = 'active';
                            updateTopbarUser();
                            showToast(`⭐ Pagamento confirmado! Plano ${confirmRes.plan?.name || confirmRes.planTier} liberado.`);
                            await openPlansModal();
                            if (state.activeGroupId) await loadGroups(state.activeGroupId);
                        } else if (confirmRes.pending) {
                            showToast('⏳ Pagamento ainda pendente no Mercado Pago. Tente novamente em instantes após concluir.');
                        } else {
                            showToast('ℹ️ Checkout anterior foi encerrado ou recusado. Você pode iniciar um novo pagamento.');
                            await openPlansModal();
                        }
                    } catch (err) {
                        showToast(`❌ ${err.message}`);
                    } finally {
                        pendBtn.disabled = false;
                    }
                };
            }
            pendingBar.classList.remove('hidden');
        } else {
            if (pendText) pendText.textContent = '';
            pendingBar.classList.add('hidden');
        }
    }

    if (recurringBar) {
        const recText = $('plansRecurringText');
        const recBtn = $('btnCancelRecurringPlan');
        if (mpConfigured && data.activeRecurring) {
            if (recText) {
                recText.innerHTML = `🔄 <strong>Renovação automática mensal ativa</strong> para <strong>${escapeHtml(data.activeRecurring.planName)}</strong> (próximo vencimento em ${escapeHtml(formatShortDateBR(data.activeRecurring.nextBillingAt))}).`;
            }
            if (recBtn) {
                recBtn.onclick = () => {
                    openConfirmBillingDialog({
                        title: 'Cancelar Renovação Automática',
                        message: `Deseja cancelar a cobrança mensal automática do plano ${data.activeRecurring.planName}? Você continuará com acesso completo até ${formatShortDateBR(data.activeRecurring.nextBillingAt)}.`,
                        confirmLabel: 'Cancelar Renovação',
                        onConfirm: async () => {
                            const res = await apiRequest('/api/billing/cancel-recurring', { method: 'POST' });
                            showToast(`ℹ️ ${res.message}`);
                            await openPlansModal();
                        }
                    });
                };
            }
            recurringBar.classList.remove('hidden');
        } else {
            if (recText) recText.textContent = '';
            recurringBar.classList.add('hidden');
        }
    }

    if (refundBar) {
        const refText = $('plansRefundText');
        const refBtn = $('btnRefundWithin7Days');
        const refundSub = data.refundableSubscription;
        if (mpConfigured && refundSub) {
            const amountBRL = (Number(refundSub.priceCents || 0) / 100).toLocaleString('pt-BR', {
                style: 'currency',
                currency: 'BRL'
            });
            if (refText) {
                refText.innerHTML = `🛡️ <strong>Direito de Arrependimento (Art. 49 CDC - 7 dias):</strong> estorno integral de <strong>${escapeHtml(amountBRL)}</strong> (${escapeHtml(refundSub.planName)}) disponível até ${escapeHtml(formatShortDateBR(refundSub.refundDeadline))}.`;
            }
            if (refBtn) {
                refBtn.onclick = () => {
                    openConfirmBillingDialog({
                        title: 'Solicitar Estorno Integral (CDC - 7 dias)',
                        message: `Confirmar o estorno integral de ${amountBRL} referente ao plano ${refundSub.planName}? A devolução será enviada automaticamente pelo Mercado Pago e seu acesso voltará ao plano Gratuito (ou período anterior válido).`,
                        confirmLabel: 'Confirmar Estorno Integral',
                        onConfirm: async () => {
                            const res = await apiRequest('/api/billing/refund', {
                                method: 'POST',
                                body: { subscriptionId: refundSub.subscriptionId }
                            });
                            state.user.planTier = res.planTier;
                            state.user.subscriptionStatus = 'active';
                            updateTopbarUser();
                            showToast(`✅ ${res.message}`);
                            await openPlansModal();
                            if (state.activeGroupId) await loadGroups(state.activeGroupId);
                        }
                    });
                };
            }
            refundBar.classList.remove('hidden');
        } else {
            if (refText) refText.textContent = '';
            refundBar.classList.add('hidden');
        }
    }

    $('plansGrid').innerHTML = data.plans.map((p) => {
        const isCurrent = p.id === currentId;
        const blockedPaid = !mpConfigured && !data.sandboxMode && !isCurrent && p.id !== 'free';
        const isRecurringOnPlan = Boolean(data.activeRecurring && data.activeRecurring.planTier === p.id);

        let actionsHtml = '';
        if (mpConfigured && p.id !== 'free') {
            const recurringBtnLabel = isRecurringOnPlan
                ? '✅ Assinatura Automática Ativa'
                : '🔄 Assinar Automático (Mensal)';
            const oneTimeBtnLabel = isCurrent
                ? '➕ Renovar +30 dias (PIX / Avulso)'
                : '💳 Pagar 30 dias (PIX / Avulso)';
            actionsHtml = `
                <div style="display:flex;flex-direction:column;gap:6px;">
                    <button type="button" class="btn-primary btn-sm" data-choose-plan="${escapeHtml(p.id)}" data-billing-mode="recurring" ${isRecurringOnPlan ? 'disabled' : ''}>
                        ${recurringBtnLabel}
                    </button>
                    <button type="button" class="btn-outline btn-sm" data-choose-plan="${escapeHtml(p.id)}" data-billing-mode="one_time">
                        ${oneTimeBtnLabel}
                    </button>
                </div>
            `;
        } else {
            const btnLabel = isCurrent
                ? 'Ativo'
                : (blockedPaid
                    ? 'Pagamento em ativação'
                    : (data.sandboxMode ? 'Testar este Plano (Sandbox)' : 'Voltar para Gratuito'));
            actionsHtml = `
                <button type="button" class="${isCurrent ? 'btn-outline' : 'btn-primary'} btn-sm" data-choose-plan="${escapeHtml(p.id)}" data-billing-mode="one_time" ${isCurrent || blockedPaid ? 'disabled' : ''}>
                    ${btnLabel}
                </button>
            `;
        }

        return `
            <div class="plan-card ${isCurrent ? 'current' : ''}">
                <div>
                    <span class="badge ${isCurrent ? 'badge-success' : 'badge-primary'}">${isCurrent ? 'Plano Atual' : escapeHtml(p.badge)}</span>
                    <h3 style="margin:8px 0 4px 0;border:none;padding:0;">${escapeHtml(p.name)}</h3>
                    <div style="font-size:1.35rem;font-weight:800;margin-bottom:10px;">${escapeHtml(p.priceLabel)}</div>
                    <ul>${p.features.map((f) => `<li>${escapeHtml(f)}</li>`).join('')}</ul>
                </div>
                ${actionsHtml}
            </div>
        `;
    }).join('');

    const allBtns = Array.from($('plansGrid').querySelectorAll('[data-choose-plan]'));
    const origDisabledMap = new Map(allBtns.map((b) => [b, b.disabled]));

    allBtns.forEach((btn) => {
        btn.addEventListener('click', async () => {
            if (btn.disabled) return;
            const origText = btn.textContent;
            const billingMode = btn.dataset.billingMode === 'recurring' ? 'recurring' : 'one_time';
            allBtns.forEach((b) => { b.disabled = true; });
            btn.textContent = billingMode === 'recurring'
                ? '⏳ Preparando assinatura...'
                : '⏳ Preparando pagamento...';

            try {
                const res = await apiRequest('/api/billing/checkout', {
                    method: 'POST',
                    body: {
                        planTier: btn.dataset.choosePlan,
                        billingMode
                    }
                });
                if (res.mode === 'mercadopago' && res.checkoutUrl) {
                    showToast(billingMode === 'recurring'
                        ? '🔄 Abrindo assinatura mensal no Mercado Pago...'
                        : '💳 Abrindo checkout seguro do Mercado Pago...');
                    window.location.href = res.checkoutUrl;
                    return;
                }
                state.user.planTier = btn.dataset.choosePlan;
                updateTopbarUser();
                showToast(`⭐ ${res.message}`);
                $('plansModal').close();
                if (state.activeGroupId) await loadGroups(state.activeGroupId);
            } catch (err) {
                showToast(`❌ ${err.message}`);
                allBtns.forEach((b) => {
                    b.disabled = Boolean(origDisabledMap.get(b));
                });
                btn.textContent = origText;
            }
        });
    });

    $('plansModal').showModal();
}

function openProfilePage() {
    const u = state.user;
    if (!u) return;
    if (state.currentView !== 'profile') {
        state.profileReturnTo = state.currentView || 'dashboard';
    }

    const roleTitles = {
        doctor: '🩺 Médico(a)',
        student: '🎓 Estudante / Interno(a)',
        nurse: '💉 Enfermeiro(a)'
    };
    const planNames = { free: 'Gratuito', pro: 'Médico Pro', ward: 'Centro Neo' };

    $('profRoleBadge').textContent = roleTitles[u.roleType] || u.roleType;
    $('profDbBadge').textContent = state.dbMode === 'neon_postgres' ? '🟢 Neon PostgreSQL' : '🧪 Memória (Testes)';
    $('profPlanName').textContent = planNames[u.planTier] || 'Gratuito';

    $('profName').value = u.name || '';
    $('profEmail').value = u.email || '';
    $('profPhone').value = u.phone || '';

    $('profDoctorFields').classList.toggle('hidden', u.roleType !== 'doctor');
    $('profStudentFields').classList.toggle('hidden', u.roleType !== 'student');
    $('profNurseFields').classList.toggle('hidden', u.roleType !== 'nurse');

    $('profCrm').value = u.crm || '';
    $('profCrmUf').value = u.crmUf || 'CE';
    $('profRqe').value = u.rqe || '';
    $('profMatricula').value = u.matricula || '';
    $('profInstitution').value = u.institution || '';
    $('profCoren').value = u.coren || '';
    $('profCorenUf').value = u.corenUf || 'CE';

    const prefix = u.roleType === 'doctor' ? 'Dr(a).' : u.roleType === 'student' ? 'Acad.' : 'Enf.';
    const displayName = /^(dr|dra|acad|enf)\b\.?/i.test(u.name || '') ? u.name : `${prefix} ${u.name}`;
    $('profStampPreview').textContent = `${displayName} (${formatRoleCredentials(u)})`;
    $('profAccountMeta').textContent = u.createdAt
        ? `Conta criada em ${formatDateTimeBR(u.createdAt, 'America/Sao_Paulo')}`
        : 'Conta verificada';

    $('profilePasswordForm').reset();
    $('profilePasswordForm').classList.add('hidden');
    $('btnToggleProfilePassword').classList.remove('hidden');
    setActiveView('profile');
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

// --- EVENT WIRING (AUTHENTICATED WORKSPACE) --- //
function bindEvents() {
    $('brandHomeBtn')?.addEventListener('click', () => {
        if (!state.user) return;
        setActiveView('dashboard');
        loadGroups(state.activeGroupId);
    });

    $('workspaceRoot')?.querySelectorAll('[data-close-dialog]').forEach((btn) => {
        btn.addEventListener('click', () => $(btn.dataset.closeDialog).close());
    });

    $('btnLogout')?.addEventListener('click', handleLogout);

    $('btnAcceptInviteBanner')?.addEventListener('click', () => {
        if (state.user && state.pendingInviteToken) acceptInviteToken(state.pendingInviteToken);
    });

    $('btnOpenNewGroup').addEventListener('click', () => $('groupModal').showModal());
    $('newGroupForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
            const res = await apiRequest('/api/groups', {
                method: 'POST',
                body: {
                    name: $('ngName').value,
                    hospitalName: $('ngHospital').value,
                    sectorType: $('ngSector').value,
                    timezone: $('ngTimezone').value,
                    requireInviteApproval: $('ngRequireApproval').checked
                }
            });
            $('groupModal').close();
            $('newGroupForm').reset();
            showToast('✅ Grupo criado!');
            await loadGroups(res.group.id);
        } catch (err) {
            if (err.code === 'PLAN_LIMIT_REACHED') openPlansModal();
            showToast(`❌ ${err.message}`);
        }
    });

    $('btnOpenJoinInvite').addEventListener('click', () => $('joinInviteModal').showModal());
    $('joinInviteForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const raw = $('joinInviteInput').value.trim();
        const match = raw.match(/\/convite\/([^/?#]+)/);
        const token = match ? match[1] : raw;
        $('joinInviteModal').close();
        $('joinInviteInput').value = '';
        await acceptInviteToken(token);
    });

    document.querySelectorAll('[data-group-tab]').forEach((btn) => {
        btn.addEventListener('click', () => {
            const tab = btn.dataset.groupTab;
            document.querySelectorAll('[data-group-tab]').forEach((b) => b.classList.toggle('active', b.dataset.groupTab === tab));
            $('groupTabPatients').classList.toggle('hidden', tab !== 'patients');
            $('groupTabTeam').classList.toggle('hidden', tab !== 'team');
            $('groupTabAudit').classList.toggle('hidden', tab !== 'audit');
        });
    });

    $('patientSearchInput').addEventListener('input', renderPatientsGrid);
    $('patientQuickFilter').addEventListener('change', renderPatientsGrid);
    $('patientStatusFilter').addEventListener('change', loadGroupPatients);
    $('btnViewGrid')?.addEventListener('click', () => setPatientViewMode('grid'));
    $('btnViewTable')?.addEventListener('click', () => setPatientViewMode('table'));

    $('btnOpenDeleteGroup')?.addEventListener('click', () => {
        const groupName = state.activeGroupDetail?.group?.name || 'este grupo';
        $('delGroupNameDisplay').textContent = groupName;
        $('deleteGroupModal').showModal();
    });

    $('deleteGroupForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!state.activeGroupId) return;
        try {
            const res = await apiRequest(`/api/groups/${encodeURIComponent(state.activeGroupId)}`, {
                method: 'DELETE'
            });
            $('deleteGroupModal').close();
            state.activeGroupId = null;
            state.activeGroupDetail = null;
            state.patients = [];
            showToast(`✅ ${res.message || 'Grupo excluído mantendo histórico LGPD.'}`);
            await loadGroups();
        } catch (err) {
            showToast(`❌ ${err.message}`);
        }
    });

    $('btnOpenLeaveGroup')?.addEventListener('click', () => {
        const groupName = state.activeGroupDetail?.group?.name || 'este grupo';
        $('leaveGroupNameDisplay').textContent = groupName;
        $('leaveGroupModal').showModal();
    });

    $('leaveGroupForm')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!state.activeGroupId) return;
        try {
            const res = await apiRequest(`/api/groups/${encodeURIComponent(state.activeGroupId)}/leave`, {
                method: 'POST'
            });
            $('leaveGroupModal').close();
            state.activeGroupId = null;
            state.activeGroupDetail = null;
            state.patients = [];
            showToast(`✅ ${res.message || 'Você saiu do grupo.'}`);
            await loadGroups();
        } catch (err) {
            showToast(`❌ ${err.message}`);
        }
    });

    $('btnCreateInvite').addEventListener('click', async () => {
        try {
            const res = await apiRequest(`/api/groups/${encodeURIComponent(state.activeGroupId)}/invites`, {
                method: 'POST',
                body: {
                    assignedRole: $('inviteRole').value,
                    label: $('inviteLabel').value,
                    expiresInDays: Number($('inviteExpiresDays').value || 7),
                    maxUses: $('inviteMaxUses').value ? Number($('inviteMaxUses').value) : null
                }
            });
            const url = `${window.location.origin}/convite/${res.invite.token}`;
            $('generatedInviteUrl').value = url;
            $('generatedInviteResult').classList.remove('hidden');
            showToast('🔗 Link de convite gerado!');
            await selectGroup(state.activeGroupId);
        } catch (err) {
            if (err.code === 'PLAN_LIMIT_REACHED') openPlansModal();
            showToast(`❌ ${err.message}`);
        }
    });

    $('btnCopyGeneratedInvite').addEventListener('click', async () => {
        await copyPlainText($('generatedInviteUrl').value);
        showToast('✅ Link copiado!');
    });

    $('btnExportAuditCsv').addEventListener('click', () => {
        window.open(`/api/groups/${encodeURIComponent(state.activeGroupId)}/audit-export?format=csv`, '_blank');
    });
    $('btnExportAuditJson').addEventListener('click', () => {
        window.open(`/api/groups/${encodeURIComponent(state.activeGroupId)}/audit-export?format=json&download=1`, '_blank');
    });

    $('btnImportLegacy').addEventListener('click', async () => {
        try {
            const items = JSON.parse(localStorage.getItem('plantaoPediatria') || '[]');
            const res = await apiRequest(`/api/groups/${encodeURIComponent(state.activeGroupId)}/patients/import-legacy`, {
                method: 'POST',
                body: { items }
            });
            localStorage.removeItem('plantaoPediatria');
            $('legacyImportBanner').classList.add('hidden');
            sessionStorage.setItem('tomped_legacy_dismissed', '1');
            showToast(`✅ ${res.importedCount} paciente(s) importado(s)!`);
            await loadGroups(state.activeGroupId);
        } catch (err) {
            if (err.code === 'PLAN_LIMIT_REACHED') openPlansModal();
            showToast(`❌ ${err.message}`);
        }
    });
    $('btnDismissLegacy').addEventListener('click', () => {
        sessionStorage.setItem('tomped_legacy_dismissed', '1');
        $('legacyImportBanner').classList.add('hidden');
    });

    $('btnNewPatient').addEventListener('click', () => openAdmissionPage(null));
    $('btnEditPatientStatic').addEventListener('click', () => openAdmissionPage(state.activePatientData.patient));

    const goBackFromAdmission = () => {
        if (state.admissionReturnTo === 'patient' && state.activePatientData) {
            setActiveView('patient');
        } else {
            setActiveView('dashboard');
            loadGroups(state.activeGroupId);
        }
    };
    $('btnAdmissionBack').addEventListener('click', goBackFromAdmission);
    $('btnAdmissionCancel').addEventListener('click', goBackFromAdmission);

    ['pmTipoParto', 'pmMaeVDRL', 'pmMaeTR', 'pmMaeTrOutros', 'pmRnVDRL', 'pmRnTR', 'pmRnTrOutros', 'pmLinguinha', 'pmCoracaozinho'].forEach((id) => {
        $(id).addEventListener('change', () => {
            syncAdmissionConditionals();
            updateAdmissionCalculationsAndPreview();
        });
    });

    $('btnApplyIgClass').addEventListener('click', () => {
        if (!state.lastAdmIgClass) return;
        $('pmHdIdade').value = state.lastAdmIgClass.hdIdade;
        if (state.lastAdmIgClass.hdPeso) $('pmHdPeso').value = state.lastAdmIgClass.hdPeso;
        if (state.lastAdmIgClass.hdIdade === 'RNPT' && $('pmModeloExame').value === 'RNT') {
            $('pmModeloExame').value = 'RNPT';
            applyAdmissionExamTemplate();
        }
        updateAdmissionCalculationsAndPreview();
        showToast(`✅ HD atualizada: ${state.lastAdmIgClass.hdIdade} ${state.lastAdmIgClass.hdPeso || ''}`);
    });

    $('pmHdSexo').addEventListener('change', () => {
        $('pmExameFisico').value = updateGenitaliaInExamText(
            $('pmExameFisico').value,
            $('pmHdSexo').value,
            $('pmModeloExame').value
        );
        updateAdmissionCalculationsAndPreview();
    });

    $('pmModeloExame').addEventListener('change', () => {
        applyAdmissionExamTemplate();
        updateAdmissionCalculationsAndPreview();
    });

    $('pmModeloConduta').addEventListener('change', () => {
        $('pmConduta').value = CONDUTA_TEMPLATES[$('pmModeloConduta').value] || '';
        updateAdmissionCalculationsAndPreview();
    });

    document.querySelectorAll('[data-adm-tag]').forEach((btn) => {
        btn.addEventListener('click', () => {
            $('pmExameFisico').value = applySmartExamTag($('pmExameFisico').value, btn.dataset.admTag);
            updateAdmissionCalculationsAndPreview();
        });
    });

    CUSTOM_SELECT_PAIRS.forEach(([selId, customId]) => {
        const sel = $(selId);
        if (sel) {
            sel.addEventListener('change', () => syncCustomSelectVisibility(selId, customId));
        }
    });

    $('btnAdmAddAtb').addEventListener('click', () => {
        const nome = getSelectOrCustom('admNewAtbName', 'admNewAtbOutro');
        if (!nome) return;
        state.admAntibioticos.push({
            nome,
            dia: Number($('admNewAtbDay').value || 1),
            duracao: $('admNewAtbTotal').value ? Number($('admNewAtbTotal').value) : null
        });
        setSelectOrCustom('admNewAtbName', 'admNewAtbOutro', '');
        renderAdmissionAtbAndDisp();
        updateAdmissionCalculationsAndPreview();
    });

    $('btnAdmAddDisp').addEventListener('click', () => {
        const nome = getSelectOrCustom('admNewDispName', 'admNewDispOutro');
        if (!nome) return;
        state.admDispositivos.push({ nome, dia: Number($('admNewDispDay').value || 1) });
        setSelectOrCustom('admNewDispName', 'admNewDispOutro', '');
        renderAdmissionAtbAndDisp();
        updateAdmissionCalculationsAndPreview();
    });

    $('btnAdmAddLab').addEventListener('click', () => {
        const exame = getSelectOrCustom('admNewLabName', 'admNewLabOutro');
        if (!exame) return;
        state.admLabs.push({
            exame,
            status: $('admNewLabStatus').value || 'Aguardando resultado',
            resultado: $('admNewLabResult').value.trim()
        });
        setSelectOrCustom('admNewLabName', 'admNewLabOutro', '');
        $('admNewLabResult').value = '';
        renderLabsList(state.admLabs, 'admLabsListContainer', updateAdmissionCalculationsAndPreview);
        updateAdmissionCalculationsAndPreview();
    });

    $('patientStaticForm').addEventListener('input', updateAdmissionCalculationsAndPreview);
    $('patientStaticForm').addEventListener('change', updateAdmissionCalculationsAndPreview);
    $('patientStaticForm').addEventListener('submit', handleSavePatientStatic);

    $('btnAdmCopyPreview').addEventListener('click', async () => {
        await copyPlainText($('admOutputPreview').textContent);
        showToast('✅ Documento de admissão copiado!');
    });
    $('btnAdmPrintPreview').addEventListener('click', () => {
        printReportText($('admOutputPreview').textContent, $('pmNome').value.trim() || 'TomPED - Admissão');
    });

    $('btnBackToWard').addEventListener('click', () => {
        setActiveView('dashboard');
        loadGroups(state.activeGroupId);
    });
    $('btnStartNewEvolution').addEventListener('click', () => {
        resetEvolutionFormToNew();
        selectPatientTab('form');
    });
    $('btnCancelEditEvolution').addEventListener('click', resetEvolutionFormToNew);

    document.querySelectorAll('[data-patient-tab]').forEach((btn) => {
        btn.addEventListener('click', () => selectPatientTab(btn.dataset.patientTab));
    });

    $('btnAddAtb').addEventListener('click', () => {
        const nome = getSelectOrCustom('newAtbName', 'newAtbOutro');
        if (!nome) return;
        state.evoAntibioticos.push({
            nome,
            dia: Number($('newAtbDay').value || 1),
            duracao: $('newAtbTotal').value ? Number($('newAtbTotal').value) : null
        });
        setSelectOrCustom('newAtbName', 'newAtbOutro', '');
        renderAtbAndDispLists();
        updateWeightStatsAndPreview();
        saveLocalDraft();
    });

    $('btnAddDisp').addEventListener('click', () => {
        const nome = getSelectOrCustom('newDispName', 'newDispOutro');
        if (!nome) return;
        state.evoDispositivos.push({ nome, dia: Number($('newDispDay').value || 1) });
        setSelectOrCustom('newDispName', 'newDispOutro', '');
        renderAtbAndDispLists();
        updateWeightStatsAndPreview();
        saveLocalDraft();
    });

    $('btnAddLab').addEventListener('click', () => {
        const exame = getSelectOrCustom('newLabName', 'newLabOutro');
        if (!exame) return;
        state.evoLabs.push({
            exame,
            status: $('newLabStatus').value || 'Aguardando resultado',
            resultado: $('newLabResult').value.trim()
        });
        setSelectOrCustom('newLabName', 'newLabOutro', '');
        $('newLabResult').value = '';
        renderLabsList(state.evoLabs, 'evoLabsListContainer', () => {
            updateWeightStatsAndPreview();
            saveLocalDraft();
        });
        updateWeightStatsAndPreview();
        saveLocalDraft();
    });

    $('btnToggleEvoSerology').addEventListener('click', () => {
        $('evoSerologyEditor').classList.toggle('hidden');
    });

    ['evoMaeTS', 'evoMaeVDRL', 'evoMaeTR', 'evoMaeTrOutros', 'evoRnTS', 'evoRnVDRL', 'evoRnTR', 'evoRnTrOutros'].forEach((id) => {
        $(id).addEventListener('change', () => {
            syncEvolutionSerologyConditionals();
            updateWeightStatsAndPreview();
            saveLocalDraft();
        });
    });

    $('btnCopyPrevEvolution').addEventListener('click', () => {
        const prev = state.activePatientData?.prefillForNewEvolution?.lastClinicalData;
        if (!prev || (!prev.evolucao && !prev.exameFisico)) {
            showToast('Este paciente ainda não possui evolução anterior.');
            return;
        }
        if (prev.evolucao) $('evoTextoEvolucao').value = prev.evolucao;
        if (prev.exameFisico) $('evoExameFisico').value = prev.exameFisico;
        if (prev.conduta) $('evoConduta').value = prev.conduta;
        if (prev.dieta) setSelectOrCustom('evoDieta', 'evoDietaOutro', prev.dieta);
        updateWeightStatsAndPreview();
        saveLocalDraft();
        showToast('📋 Textos da evolução anterior carregados — revise antes de salvar!');
    });

    $('evoLinguinha').addEventListener('change', () => { toggleEvoLinguinhaDetails(); updateWeightStatsAndPreview(); });
    $('evoCoracaozinho').addEventListener('change', () => { toggleEvoLinguinhaDetails(); updateWeightStatsAndPreview(); });
    $('evoModeloExame').addEventListener('change', () => { applyExamTemplate(); updateWeightStatsAndPreview(); });
    $('evoModeloConduta').addEventListener('change', () => {
        $('evoConduta').value = CONDUTA_TEMPLATES[$('evoModeloConduta').value] || '';
        updateWeightStatsAndPreview();
    });
    document.querySelectorAll('[data-tag]').forEach((btn) => {
        btn.addEventListener('click', () => {
            $('evoExameFisico').value = applySmartExamTag($('evoExameFisico').value, btn.dataset.tag);
            updateWeightStatsAndPreview();
            saveLocalDraft();
        });
    });

    $('evolutionForm').addEventListener('input', () => {
        updateWeightStatsAndPreview();
        saveLocalDraft();
    });
    $('evolutionForm').addEventListener('change', () => {
        updateWeightStatsAndPreview();
        saveLocalDraft();
    });
    $('evolutionForm').addEventListener('submit', handleSaveEvolution);

    $('btnCopyPreview').addEventListener('click', async () => {
        await copyPlainText($('outputPreview').textContent);
        showToast('✅ Pré-visualização copiada!');
    });
    $('btnPrintPreview').addEventListener('click', () => {
        printReportText($('outputPreview').textContent, state.activePatientData?.patient?.nome || 'TomPED');
    });

    $('btnOpenBhutani').addEventListener('click', () => openCalculatorsModal('bhutani'));
    $('btnOpenTig').addEventListener('click', () => openCalculatorsModal('tig'));
    document.querySelectorAll('[data-calc-tab]').forEach((btn) => {
        btn.addEventListener('click', () => switchCalculatorTab(btn.dataset.calcTab));
    });

    $('btnCalcBhutani').addEventListener('click', async () => {
        try {
            const { result } = await apiRequest('/api/clinical/bhutani', {
                method: 'POST',
                body: {
                    hvHours: $('calcBhHv').value,
                    btMgDl: $('calcBhBt').value,
                    gestationalWeeks: $('calcBhIg').value,
                    hasRiskFactors: $('calcBhRisk').checked
                }
            });
            $('calcBhResult').innerHTML = `<div><strong>${escapeHtml(result.zone)}</strong><br>Limiar orientador de fototerapia: ${result.photoThreshold} mg/dL.<br>${escapeHtml(result.guidance)}</div>`;
            $('calcBhResult').classList.remove('hidden');
        } catch (err) {
            showToast(`❌ ${err.message}`);
        }
    });

    $('btnCalcTig').addEventListener('click', async () => {
        try {
            const { result } = await apiRequest('/api/clinical/tig', {
                method: 'POST',
                body: {
                    pesoG: $('calcTigPeso').value,
                    ofertaMlKgDia: $('calcTigOferta').value,
                    vigMgKgMin: $('calcTigVig').value,
                    naMeqKgDia: $('calcTigNa').value,
                    kMeqKgDia: $('calcTigK').value,
                    caMeqKgDia: $('calcTigCa').value
                }
            });
            state.lastTigText = `Vol ${result.volumeTotalMl}mL/dia (${result.vazaoMlH}mL/h) | Concentração glicose ${result.concentracaoGlicosePct || '--'}% (SG5% ${result.sg5Ml ?? '--'}mL + SG50% ${result.sg50Ml ?? '--'}mL)`;
            $('calcTigResult').innerHTML = `<div><strong>Volume Total:</strong> ${result.volumeTotalMl} mL/dia (<strong>${result.vazaoMlH} mL/h</strong>)<br><strong>Glicose:</strong> ${result.glicoseGDia ?? '--'} g/dia (${result.concentracaoGlicosePct ?? '--'}%)<br><strong>Sugestão base:</strong> SG 5% ${result.sg5Ml ?? '--'} mL + SG 50% ${result.sg50Ml ?? '--'} mL</div>`;
            $('calcTigResult').classList.remove('hidden');
            $('btnApplyTigToEvo').classList.remove('hidden');
        } catch (err) {
            showToast(`❌ ${err.message}`);
        }
    });

    $('btnApplyTigToEvo').addEventListener('click', () => {
        if (state.lastTigText && $('evoTigResumo')) {
            $('evoTigResumo').value = state.lastTigText;
            updateWeightStatsAndPreview();
            $('calculatorsModal').close();
            showToast('✅ Cálculo inserido na evolução!');
        }
    });

    $('btnCalcPercentile').addEventListener('click', async () => {
        try {
            const { result } = await apiRequest('/api/clinical/percentile', {
                method: 'POST',
                body: {
                    igSemanas: $('calcPercIg').value,
                    sexo: $('calcPercSexo').value,
                    pn: $('calcPercPn').value,
                    pc: $('calcPercPc').value,
                    dvDays: $('calcPercDv').value
                }
            });
            $('calcPercResult').innerHTML = `<div><strong>Classificação:</strong> ${escapeHtml(result.hdIdade)} ${result.hdPeso ? '• ' + escapeHtml(result.hdPeso) : ''} (p10: ${result.p10G}g – p90: ${result.p90G}g)<br>${result.pcStatus ? `<strong>PC:</strong> ${escapeHtml(result.pcStatus)} (ref: ${result.pcMinCm}–${result.pcMaxCm} cm)<br>` : ''}${result.correctedIgLabel ? `<strong>IG Corrigida:</strong> ${escapeHtml(result.correctedIgLabel)}` : ''}</div>`;
            $('calcPercResult').classList.remove('hidden');
        } catch (err) {
            showToast(`❌ ${err.message}`);
        }
    });

    $('btnCalcSilverman').addEventListener('click', async () => {
        try {
            const { result } = await apiRequest('/api/clinical/silverman', {
                method: 'POST',
                body: {
                    ban: $('calcSilBan').value,
                    gemido: $('calcSilGemido').value,
                    retracaoEsternal: $('calcSilEst').value,
                    tiragemIntercostal: $('calcSilTir').value,
                    balancoToracoAbdominal: $('calcSilBal').value
                }
            });
            state.lastSilvermanText = result.summary;
            $('calcSilResult').innerHTML = `<div><strong>Pontuação:</strong> ${result.total}/10<br>${escapeHtml(result.classification)}</div>`;
            $('calcSilResult').classList.remove('hidden');
            $('btnApplySilvermanToEvo').classList.remove('hidden');
        } catch (err) {
            showToast(`❌ ${err.message}`);
        }
    });

    $('btnApplySilvermanToEvo').addEventListener('click', () => {
        if (state.lastSilvermanText && $('evoExameFisico')) {
            $('evoExameFisico').value = `${$('evoExameFisico').value}\n-  ${state.lastSilvermanText}`;
            updateWeightStatsAndPreview();
            $('calculatorsModal').close();
            showToast('✅ Boletim de Silverman inserido no Exame Físico!');
        }
    });

    $('btnCalcDrug').addEventListener('click', async () => {
        try {
            const { result } = await apiRequest('/api/clinical/drug-dose', {
                method: 'POST',
                body: {
                    drugId: $('calcDrugId').value,
                    pesoG: $('calcDrugPeso').value,
                    dvDays: $('calcDrugDv').value,
                    igSemanas: $('calcDrugIg').value
                }
            });
            $('calcDrugResult').innerHTML = `<div><strong>${escapeHtml(result.drugName)}</strong><br>Dose calculada (${result.doseMgKg} mg/kg): <strong>${result.doseMg} mg/dose</strong><br>Posologia orientadora: ${escapeHtml(result.schedule)}<br><small class="muted">${escapeHtml(result.disclaimer)}</small></div>`;
            $('calcDrugResult').classList.remove('hidden');
        } catch (err) {
            showToast(`❌ ${err.message}`);
        }
    });

    $('btnCalcEnteral').addEventListener('click', async () => {
        try {
            const { result } = await apiRequest('/api/clinical/enteral', {
                method: 'POST',
                body: {
                    pesoG: $('calcEntPeso').value,
                    volumePorMamadaMl: $('calcEntVol').value,
                    mamadasDia: $('calcEntMamadas').value,
                    kcalPer100Ml: $('calcEntKcal').value
                }
            });
            state.lastEnteralText = `Dieta enteral ${$('calcEntVol').value}mL ${$('calcEntMamadas').value}x/dia (${result.ofertaMlKgDia} mL/kg/dia • ${result.ofertaKcalKgDia} kcal/kg/dia)`;
            $('calcEntResult').innerHTML = `<div><strong>Volume Total:</strong> ${result.volumeTotalMl} mL/dia (<strong>${result.ofertaMlKgDia} mL/kg/dia</strong>)<br><strong>Oferta Calórica:</strong> <strong>${result.ofertaKcalKgDia} kcal/kg/dia</strong> — ${escapeHtml(result.adequacy)}</div>`;
            $('calcEntResult').classList.remove('hidden');
            $('btnApplyEnteralToEvo').classList.remove('hidden');
        } catch (err) {
            showToast(`❌ ${err.message}`);
        }
    });

    $('btnApplyEnteralToEvo').addEventListener('click', () => {
        if (state.lastEnteralText && $('evoDieta')) {
            setSelectOrCustom('evoDieta', 'evoDietaOutro', state.lastEnteralText);
            updateWeightStatsAndPreview();
            $('calculatorsModal').close();
            showToast('✅ Oferta enteral inserida na Dieta!');
        }
    });

    $('btnOpenPlans').addEventListener('click', openPlansModal);
    $('btnOpenProfile').addEventListener('click', openProfilePage);
    $('btnProfileOpenPlans').addEventListener('click', openPlansModal);
    $('btnProfileBack').addEventListener('click', () => {
        if (state.profileReturnTo === 'patient' && state.activePatientData) {
            setActiveView('patient');
        } else {
            setActiveView('dashboard');
            loadGroups(state.activeGroupId);
        }
    });

    $('profileForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
            const body = {
                email: $('profEmail').value.trim(),
                phone: $('profPhone').value.trim()
            };
            if (state.user?.roleType === 'doctor') {
                body.rqe = $('profRqe').value.trim();
            } else if (state.user?.roleType === 'student') {
                body.institution = $('profInstitution').value.trim();
            }

            const res = await apiRequest('/api/auth/profile', {
                method: 'PATCH',
                body
            });
            state.user = res.user;
            updateTopbarUser();
            openProfilePage();
            showToast('✅ Perfil salvo com sucesso!');
        } catch (err) {
            showToast(`❌ ${err.message}`);
        }
    });

    $('btnToggleProfilePassword').addEventListener('click', () => {
        $('profilePasswordForm').classList.remove('hidden');
        $('btnToggleProfilePassword').classList.add('hidden');
        $('profCurrentPass').focus();
    });

    $('btnCancelProfilePassword').addEventListener('click', () => {
        $('profilePasswordForm').reset();
        $('profilePasswordForm').classList.add('hidden');
        $('btnToggleProfilePassword').classList.remove('hidden');
    });

    $('profilePasswordForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const curPass = $('profCurrentPass').value;
        const newPass = $('profNewPass').value;
        const confirmPass = $('profConfirmPass').value;
        if (newPass !== confirmPass) {
            showToast('❌ A confirmação da nova senha não confere.');
            return;
        }
        try {
            await apiRequest('/api/auth/profile', {
                method: 'PATCH',
                body: { currentPassword: curPass, newPassword: newPass }
            });
            $('profilePasswordForm').reset();
            $('profilePasswordForm').classList.add('hidden');
            $('btnToggleProfilePassword').classList.remove('hidden');
            showToast('✅ Senha alterada com sucesso!');
        } catch (err) {
            showToast(`❌ ${err.message}`);
        }
    });

    $('btnDownloadMyBackup')?.addEventListener('click', () => {
        window.open('/api/backup/my-history?download=1', '_blank');
    });
}

if (window.location.protocol === 'file:') {
    document.body.innerHTML = '<main style="max-width:540px;margin:48px auto;padding:24px;font-family:system-ui,sans-serif;border:1px solid #cbd5e1;border-radius:12px;"><h2>TomPED Neonatologia</h2><p>Esta plataforma opera exclusivamente conectada ao servidor oficial TomPED. Cópias locais offline não são executáveis.</p></main>';
    throw new Error('Offline execution blocked.');
}

bindEvents();
bootstrapWorkspace();
