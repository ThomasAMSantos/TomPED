import { apiRequest } from './api.js';

if (window.location.protocol === 'file:') {
    document.body.innerHTML = '<main style="max-width:540px;margin:48px auto;padding:24px;font-family:system-ui,sans-serif;border:1px solid #cbd5e1;border-radius:12px;"><h2>TomPED Neonatologia</h2><p>Esta plataforma opera exclusivamente conectada ao servidor oficial TomPED. Cópias locais offline não são executáveis.</p></main>';
    throw new Error('Offline execution blocked.');
}

const BRAZIL_UFS = [
    'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG',
    'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO'
];

const $ = (id) => document.getElementById(id);

const authState = {
    pendingInviteToken: null,
    pendingInviteInfo: null,
    workspaceLoaded: false
};

function showPublicToast(msg) {
    const toast = $('toast');
    if (!toast) return;
    toast.textContent = msg;
    toast.classList.remove('show');
    void toast.offsetWidth;
    toast.classList.add('show');
    clearTimeout(showPublicToast._timer);
    showPublicToast._timer = setTimeout(() => toast.classList.remove('show'), 3400);
}

function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('tomped_theme', theme);
    if ($('themeIcon')) $('themeIcon').textContent = theme === 'dark' ? '☀️' : '🌙';
    if ($('themeText')) $('themeText').textContent = theme === 'dark' ? 'Claro' : 'Escuro';
}

function initTheme() {
    const saved = localStorage.getItem('tomped_theme');
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    applyTheme(saved || (prefersDark ? 'dark' : 'light'));
}

function populateRegUfs() {
    for (const id of ['regCrmUf', 'regCorenUf']) {
        const el = $(id);
        if (!el) continue;
        el.innerHTML = BRAZIL_UFS.map((uf) => `<option value="${uf}">${uf}</option>`).join('');
        el.value = 'CE';
    }
}

function detectInviteTokenFromUrl() {
    const pathMatch = window.location.pathname.match(/^\/convite\/([^/]+)$/);
    if (pathMatch) return decodeURIComponent(pathMatch[1]);
    const params = new URLSearchParams(window.location.search);
    return params.get('invite') || null;
}

async function loadInvitePreview(token) {
    if (!token) {
        $('inviteBanner')?.classList.add('hidden');
        return;
    }
    try {
        const { invite } = await apiRequest(`/api/invites/${encodeURIComponent(token)}`);
        authState.pendingInviteToken = token;
        authState.pendingInviteInfo = invite;
        const roleLabel = invite.assignedRole === 'doctor' ? 'Médico' : invite.assignedRole === 'nurse' ? 'Enfermeiro(a)' : 'Estudante';
        $('inviteBannerTitle').textContent = invite.valid
            ? `Convite para "${invite.groupName}" (${roleLabel})`
            : `Convite indisponível (${invite.reason})`;
        $('inviteBannerDesc').textContent = `${invite.hospitalName ? invite.hospitalName + ' • ' : ''}Convidado por ${invite.creatorName} (${invite.creatorCredentials})${invite.label ? ' — ' + invite.label : ''}`;
        $('btnAcceptInviteBanner').disabled = !invite.valid;
        $('btnAcceptInviteBanner').textContent = 'Entre ou Cadastre-se para Aceitar';
        $('inviteBanner').classList.remove('hidden');
    } catch (err) {
        $('inviteBannerTitle').textContent = 'Convite inválido';
        $('inviteBannerDesc').textContent = err.message;
        $('btnAcceptInviteBanner').disabled = true;
        $('inviteBanner').classList.remove('hidden');
    }
}

function selectAuthTab(tab) {
    const isLogin = tab === 'login';
    $('authTabLogin')?.classList.toggle('active', isLogin);
    $('authTabRegister')?.classList.toggle('active', !isLogin);
    $('loginForm')?.classList.toggle('hidden', !isLogin);
    $('registerForm')?.classList.toggle('hidden', isLogin);
}

function selectRegisterRole(role) {
    $('regRoleType').value = role;
    document.querySelectorAll('.role-card').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.role === role);
    });
    $('regDoctorFields').classList.toggle('hidden', role !== 'doctor');
    $('regStudentFields').classList.toggle('hidden', role !== 'student');
    $('regNurseFields').classList.toggle('hidden', role !== 'nurse');
}

function showAuthView() {
    $('authBootLoader')?.classList.add('hidden');
    $('workspaceRoot')?.classList.add('hidden');
    $('viewAuth')?.classList.remove('hidden');
    if (authState.pendingInviteInfo?.assignedRole && ['doctor', 'student', 'nurse'].includes(authState.pendingInviteInfo.assignedRole)) {
        selectRegisterRole(authState.pendingInviteInfo.assignedRole);
    }
}

async function enterAuthenticatedWorkspace(bootPayload) {
    if (authState.workspaceLoaded) return;
    authState.workspaceLoaded = true;

    try {
        const ver = bootPayload.bundleVersion ? `?v=${encodeURIComponent(bootPayload.bundleVersion)}` : '';
        const bundleUrl = `/api/app-shell/bundle.js${ver || `?v=${Date.now()}`}`;

        if (!document.querySelector(`link[rel="preload"][href="${bundleUrl}"]`)) {
            const preload = document.createElement('link');
            preload.rel = 'preload';
            preload.as = 'script';
            preload.href = bundleUrl;
            document.head.appendChild(preload);
        }

        const hasBillingParams = /[?&](billing|payment|preapproval_id|collection_status|status)=/.test(window.location.search);
        const groupsPromise = !bootPayload.autoAcceptInvite && !hasBillingParams
            ? apiRequest('/api/groups').catch(() => null)
            : null;

        const [tplRes] = await Promise.all([
            fetch(`/api/app-shell/template${ver}`, { credentials: 'same-origin' })
        ]);
        if (!tplRes.ok) {
            throw new Error('Sessão inválida ou expirada ao carregar o painel.');
        }
        const workspaceHtml = await tplRes.text();

        const root = $('workspaceRoot');
        root.innerHTML = workspaceHtml;
        root.classList.remove('hidden');
        $('viewAuth')?.classList.add('hidden');
        $('authBootLoader')?.classList.add('hidden');

        window.__TOMPED_BOOT = {
            user: bootPayload.user,
            dbMode: bootPayload.dbMode,
            plans: bootPayload.plans || [],
            pendingInviteToken: authState.pendingInviteToken,
            pendingInviteInfo: authState.pendingInviteInfo,
            toastMsg: bootPayload.toastMsg || '',
            autoAcceptInvite: Boolean(bootPayload.autoAcceptInvite),
            groupsPromise
        };

        await new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = bundleUrl;
            script.defer = true;
            script.onload = resolve;
            script.onerror = () => reject(new Error('Não foi possível carregar o módulo clínico autenticado.'));
            document.body.appendChild(script);
        });
    } catch (err) {
        authState.workspaceLoaded = false;
        delete window.__TOMPED_BOOT;
        if ($('workspaceRoot')) {
            $('workspaceRoot').innerHTML = '';
            $('workspaceRoot').classList.add('hidden');
        }
        showAuthView();
        showPublicToast(`❌ ${err.message}`);
    }
}

async function handleLogin(e) {
    e.preventDefault();
    try {
        const res = await apiRequest('/api/auth/login', {
            method: 'POST',
            body: {
                email: $('loginEmail').value,
                password: $('loginPassword').value
            }
        });
        await enterAuthenticatedWorkspace({
            user: res.user,
            dbMode: res.dbMode,
            plans: res.plans || [],
            bundleVersion: res.bundleVersion,
            toastMsg: `👋 Bem-vindo(a), ${res.user.name}!`,
            autoAcceptInvite: Boolean(authState.pendingInviteToken)
        });
    } catch (err) {
        showPublicToast(`❌ ${err.message}`);
    }
}

async function handleRegister(e) {
    e.preventDefault();
    const roleType = $('regRoleType').value;
    try {
        const res = await apiRequest('/api/auth/register', {
            method: 'POST',
            body: {
                roleType,
                name: $('regName').value,
                email: $('regEmail').value,
                phone: $('regPhone')?.value || '',
                password: $('regPassword').value,
                crm: $('regCrm').value,
                crmUf: $('regCrmUf').value,
                rqe: $('regRqe').value,
                matricula: $('regMatricula').value,
                institution: $('regInstitution').value,
                coren: $('regCoren').value,
                corenUf: $('regCorenUf').value,
                lgpdAccepted: $('regLgpdAccepted').checked
            }
        });
        await enterAuthenticatedWorkspace({
            user: res.user,
            dbMode: res.dbMode,
            plans: res.plans || [],
            bundleVersion: res.bundleVersion,
            toastMsg: '✅ Conta criada com sucesso!',
            autoAcceptInvite: Boolean(authState.pendingInviteToken)
        });
    } catch (err) {
        showPublicToast(`❌ ${err.message}`);
    }
}

function bindPublicEvents() {
    $('themeToggle')?.addEventListener('click', () => {
        const cur = document.documentElement.getAttribute('data-theme');
        applyTheme(cur === 'dark' ? 'light' : 'dark');
    });

    $('btnOpenOnion')?.addEventListener('click', () => $('onionModal')?.showModal());
    $('onionModal')?.querySelectorAll('[data-close-dialog="onionModal"]').forEach((btn) => {
        btn.addEventListener('click', () => $('onionModal').close());
    });

    $('authTabLogin')?.addEventListener('click', () => selectAuthTab('login'));
    $('authTabRegister')?.addEventListener('click', () => selectAuthTab('register'));
    document.querySelectorAll('.role-card').forEach((btn) => {
        btn.addEventListener('click', () => selectRegisterRole(btn.dataset.role));
    });

    [
        ['btnToggleLoginPass', 'loginPassword'],
        ['btnToggleRegPass', 'regPassword']
    ].forEach(([btnId, inputId]) => {
        const btn = $(btnId);
        const inp = $(inputId);
        if (btn && inp) {
            btn.addEventListener('click', () => {
                const show = inp.type === 'password';
                inp.type = show ? 'text' : 'password';
                btn.textContent = show ? '🙈' : '👁️';
            });
        }
    });

    $('loginForm')?.addEventListener('submit', handleLogin);
    $('registerForm')?.addEventListener('submit', handleRegister);

    $('btnAcceptInviteBanner')?.addEventListener('click', () => {
        if (authState.workspaceLoaded) return;
        selectAuthTab('register');
        showPublicToast('Entre na sua conta ou crie um cadastro para aceitar o convite.');
    });
    $('btnDismissInviteBanner')?.addEventListener('click', () => {
        $('inviteBanner')?.classList.add('hidden');
    });
}

async function bootstrapPublic() {
    populateRegUfs();
    initTheme();
    bindPublicEvents();

    const urlToken = detectInviteTokenFromUrl();
    if (urlToken) {
        await loadInvitePreview(urlToken);
    }

    try {
        const me = await apiRequest('/api/auth/me');
        if (!me.user) {
            showAuthView();
            return;
        }
        if (authState.pendingInviteToken && $('btnAcceptInviteBanner')) {
            $('btnAcceptInviteBanner').textContent = 'Aceitar Convite Agora';
        }
        await enterAuthenticatedWorkspace({
            user: me.user,
            dbMode: me.dbMode,
            plans: me.plans || [],
            bundleVersion: me.bundleVersion
        });
    } catch (err) {
        showAuthView();
        showPublicToast(`Erro ao conectar ao servidor: ${err.message}`);
    }
}

const fontsLink = document.getElementById('googleFontsCss');
if (fontsLink) {
    fontsLink.media = 'all';
}

if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
}

bootstrapPublic();
