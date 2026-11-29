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

function showAuthNotice(message = '', type = 'info') {
    const banner = $('authNoticeBanner');
    if (!banner) return;
    banner.classList.remove('banner-info', 'banner-success', 'banner-warning', 'banner-danger');
    if (!message) {
        banner.textContent = '';
        banner.classList.add('hidden');
        return;
    }
    banner.classList.add(`banner-${type}`);
    banner.textContent = message;
    banner.classList.remove('hidden');
}

function selectAuthTab(tab, preserveNotice = false) {
    const isLogin = tab === 'login';
    $('authTabLogin')?.classList.toggle('active', isLogin);
    $('authTabRegister')?.classList.toggle('active', !isLogin);
    $('loginForm')?.classList.toggle('hidden', !isLogin);
    $('registerForm')?.classList.toggle('hidden', isLogin);
    $('verifyEmailPanel')?.classList.add('hidden');
    if (!preserveNotice) {
        showAuthNotice('');
    }
}

function showVerifyPanel(email = '', noticeMsg = '', noticeType = 'info') {
    $('authTabLogin')?.classList.remove('active');
    $('authTabRegister')?.classList.remove('active');
    $('loginForm')?.classList.add('hidden');
    $('registerForm')?.classList.add('hidden');
    $('verifyEmailPanel')?.classList.remove('hidden');
    if (email && $('verifyEmailInput')) {
        $('verifyEmailInput').value = email;
    }
    if ($('verifyCodeInput')) {
        $('verifyCodeInput').value = '';
        $('verifyCodeInput').focus();
    }
    showAuthNotice(noticeMsg, noticeType);
}

function detectVerificationTokenFromUrl() {
    const params = new URLSearchParams(window.location.search);
    const isActivatePath = /^\/ativar(?:\/.*)?$/.test(window.location.pathname);
    const token = isActivatePath ? (params.get('token') || '') : (params.get('verify_token') || '');
    return token.trim() || null;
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
        const tplRes = await fetch('/api/app-shell/template', { credentials: 'same-origin' });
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
            autoAcceptInvite: Boolean(bootPayload.autoAcceptInvite)
        };

        await new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = `/api/app-shell/bundle.js?v=${encodeURIComponent(bootPayload.bundleVersion || Date.now())}`;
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
    showAuthNotice('');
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
        if (err.code === 'EMAIL_NOT_VERIFIED') {
            showVerifyPanel(err.data?.email || $('loginEmail').value, err.message, 'warning');
        }
        showPublicToast(`❌ ${err.message}`);
    }
}

async function handleRegister(e) {
    e.preventDefault();
    showAuthNotice('');
    const roleType = $('regRoleType').value;
    const typedEmail = $('regEmail').value;
    try {
        const res = await apiRequest('/api/auth/register', {
            method: 'POST',
            body: {
                roleType,
                name: $('regName').value,
                email: typedEmail,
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
        if (res.requiresEmailVerification) {
            showVerifyPanel(
                res.email || typedEmail,
                res.message || 'Enviamos um link e código de 6 dígitos para o seu e-mail (válido por 1 hora).',
                'success'
            );
            showPublicToast('📧 Verifique seu e-mail para ativar a conta.');
            return;
        }
        await enterAuthenticatedWorkspace({
            user: res.user,
            dbMode: res.dbMode,
            plans: res.plans || [],
            bundleVersion: res.bundleVersion,
            toastMsg: '✅ Conta criada com sucesso!',
            autoAcceptInvite: Boolean(authState.pendingInviteToken)
        });
    } catch (err) {
        if (err.code === 'EMAIL_VERIFICATION_REQUIRED') {
            showVerifyPanel(err.data?.email || typedEmail, err.message, 'warning');
        }
        showPublicToast(`❌ ${err.message}`);
    }
}

async function handleVerifyCode(e) {
    e.preventDefault();
    const email = $('verifyEmailInput')?.value || '';
    const code = $('verifyCodeInput')?.value || '';
    try {
        const res = await apiRequest('/api/auth/verify-email', {
            method: 'POST',
            body: { email, code }
        });
        if ($('loginEmail') && (res.activatedEmail || email)) {
            $('loginEmail').value = res.activatedEmail || email;
        }
        if ($('loginPassword')) $('loginPassword').value = '';
        selectAuthTab('login', true);
        showAuthNotice(`✅ ${res.message}`, 'success');
        showPublicToast('✅ Conta ativada! Faça login para entrar.');
    } catch (err) {
        showAuthNotice(`❌ ${err.message}`, 'danger');
        showPublicToast(`❌ ${err.message}`);
    }
}

async function handleResendVerification() {
    const email = ($('verifyEmailInput')?.value || '').trim();
    if (!email) {
        showAuthNotice('Informe o e-mail cadastrado antes de clicar em reenviar.', 'warning');
        $('verifyEmailInput')?.focus();
        return;
    }
    const btn = $('btnResendVerification');
    if (btn) btn.disabled = true;
    try {
        const res = await apiRequest('/api/auth/resend-verification', {
            method: 'POST',
            body: { email }
        });
        showAuthNotice(`📧 ${res.message}`, 'info');
        showPublicToast('📧 E-mail de ativação reenviado!');
    } catch (err) {
        showAuthNotice(`❌ ${err.message}`, 'danger');
        showPublicToast(`❌ ${err.message}`);
    } finally {
        if (btn) btn.disabled = false;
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
    $('verifyCodeForm')?.addEventListener('submit', handleVerifyCode);
    $('btnResendVerification')?.addEventListener('click', handleResendVerification);
    $('btnOpenVerifyFromLogin')?.addEventListener('click', () => {
        showVerifyPanel($('loginEmail')?.value || '', 'Digite o e-mail cadastrado e o código de 6 dígitos recebido.', 'info');
    });
    $('btnBackToLogin')?.addEventListener('click', () => {
        if ($('loginEmail') && $('verifyEmailInput')?.value) {
            $('loginEmail').value = $('verifyEmailInput').value;
        }
        selectAuthTab('login');
    });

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

    const verifyToken = detectVerificationTokenFromUrl();
    if (verifyToken && window.history?.replaceState) {
        window.history.replaceState({}, '', '/');
    }

    const urlToken = detectInviteTokenFromUrl();
    if (urlToken) {
        await loadInvitePreview(urlToken);
    }

    let pendingVerificationResult = null;
    if (verifyToken) {
        try {
            const verifyRes = await apiRequest('/api/auth/verify-email', {
                method: 'POST',
                body: { token: verifyToken }
            });
            pendingVerificationResult = { ok: true, res: verifyRes };
        } catch (err) {
            pendingVerificationResult = { ok: false, error: err };
        }
    }

    try {
        const me = await apiRequest('/api/auth/me');
        if (!me.user) {
            showAuthView();
            if (pendingVerificationResult) {
                if (pendingVerificationResult.ok) {
                    const { res } = pendingVerificationResult;
                    if ($('loginEmail') && res.activatedEmail) {
                        $('loginEmail').value = res.activatedEmail;
                    }
                    selectAuthTab('login', true);
                    showAuthNotice(`✅ ${res.message}`, 'success');
                    showPublicToast('✅ Conta ativada com sucesso!');
                } else {
                    showVerifyPanel('', `❌ ${pendingVerificationResult.error.message}`, 'danger');
                    showPublicToast(`❌ ${pendingVerificationResult.error.message}`);
                }
            }
            return;
        }
        if (authState.pendingInviteToken && $('btnAcceptInviteBanner')) {
            $('btnAcceptInviteBanner').textContent = 'Aceitar Convite Agora';
        }
        await enterAuthenticatedWorkspace({
            user: me.user,
            dbMode: me.dbMode,
            plans: me.plans || [],
            bundleVersion: me.bundleVersion,
            toastMsg: pendingVerificationResult?.ok ? `✅ ${pendingVerificationResult.res.message}` : ''
        });
    } catch (err) {
        showAuthView();
        showPublicToast(`Erro ao conectar ao servidor: ${err.message}`);
    }
}

if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
}

bootstrapPublic();
