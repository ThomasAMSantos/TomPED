const fs = require('fs');
const path = require('path');
const express = require('express');
const { initDb, getDbMode } = require('./db');
const { requireAuth } = require('./auth');
const authRoutes = require('./routes/authRoutes');
const { router: groupRoutes } = require('./routes/groupRoutes');
const { router: patientRoutes } = require('./routes/patientRoutes');
const evolutionRoutes = require('./routes/evolutionRoutes');
const billingRoutes = require('./routes/billingRoutes');
const { router: scorapedRoutes } = require('./routes/scorapedRoutes');

function createRateLimiter({ windowMs, max, message }) {
    const hits = new Map();
    return (req, res, next) => {
        const now = Date.now();
        const key = req.ip || req.socket?.remoteAddress || 'unknown';
        const entry = hits.get(key);
        if (!entry || entry.resetAt <= now) {
            hits.set(key, { count: 1, resetAt: now + windowMs });
            return next();
        }
        entry.count += 1;
        if (entry.count > max) {
            return res.status(429).json({
                error: message || 'Muitas requisições em sequência. Aguarde alguns minutos e tente novamente.'
            });
        }
        if (hits.size > 5000) {
            for (const [k, v] of hits.entries()) {
                if (v.resetAt <= now) hits.delete(k);
            }
        }
        return next();
    };
}

function getLatestMtimeMs(dirPath) {
    if (!fs.existsSync(dirPath)) return 0;
    let max = 0;
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const full = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
            max = Math.max(max, getLatestMtimeMs(full));
        } else {
            max = Math.max(max, fs.statSync(full).mtimeMs);
        }
    }
    return max;
}

function resolveFrontendPaths() {
    const publicDir = path.join(process.cwd(), 'public');
    const distDir = path.join(process.cwd(), 'dist');
    const privateDir = path.join(process.cwd(), 'build-private');
    const distIndex = path.join(distDir, 'index.html');
    const privMetaPath = path.join(privateDir, 'meta.json');
    const privWorkspace = path.join(privateDir, 'workspace.html');

    if (process.env.TOMPED_DEV_PUBLIC === 'true') {
        return { publicRoot: publicDir, privateDir: publicDir, isDist: false };
    }
    const hasPrebuiltShell = fs.existsSync(distIndex) && fs.existsSync(privWorkspace) && fs.existsSync(privMetaPath);
    const isProductionRuntime = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
    if (
        hasPrebuiltShell
        && (isProductionRuntime || fs.statSync(distIndex).mtimeMs >= getLatestMtimeMs(publicDir))
    ) {
        const meta = JSON.parse(fs.readFileSync(privMetaPath, 'utf8'));
        return {
            publicRoot: distDir,
            privateDir,
            bundleVersion: meta.bundleVersion || '',
            workspaceJsFile: meta.workspaceJsFile,
            isDist: true
        };
    }
    return { publicRoot: publicDir, privateDir: publicDir, isDist: false };
}

function createApp() {
    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', 1);

    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
        res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        if (process.env.NODE_ENV === 'production' || process.env.VERCEL) {
            res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
        }
        res.setHeader(
            'Content-Security-Policy',
            [
                "default-src 'self'",
                "script-src 'self'",
                "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
                "font-src 'self' https://fonts.gstatic.com data:",
                "img-src 'self' data: https://www.onionmed.com.br",
                "connect-src 'self'",
                "frame-ancestors 'none'",
                "base-uri 'self'",
                "form-action 'self'",
                "object-src 'none'"
            ].join('; ')
        );
        next();
    });

    app.use(express.json({ limit: '1mb' }));

    // Defesa CSRF em rotas mutáveis autenticadas por cookie
    app.use('/api', (req, res, next) => {
        if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.path === '/billing/webhook') {
            return next();
        }
        const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
        if (fetchSite === 'cross-site') {
            return res.status(403).json({ error: 'Requisição cross-site bloqueada por segurança (CSRF).' });
        }
        const origin = req.headers.origin;
        if (origin) {
            try {
                const originHost = new URL(origin).host;
                const expectedHost = req.headers['x-forwarded-host'] || req.headers.host;
                if (expectedHost && originHost !== expectedHost) {
                    return res.status(403).json({ error: 'Origem da requisição não autorizada (CSRF).' });
                }
            } catch {
                return res.status(403).json({ error: 'Cabeçalho Origin inválido.' });
            }
        }
        return next();
    });

    app.use('/api', (req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        next();
    });

    app.use('/api', async (req, res, next) => {
        try {
            await initDb();
            next();
        } catch (err) {
            next(err);
        }
    });

    app.get('/api/health', (req, res) => {
        res.json({
            ok: true,
            dbMode: getDbMode(),
            timestamp: new Date().toISOString()
        });
    });

    const loginLimiter = createRateLimiter({
        windowMs: 15 * 60 * 1000,
        max: 35,
        message: 'Muitas tentativas de login. Aguarde alguns minutos.'
    });
    const registerLimiter = createRateLimiter({
        windowMs: 15 * 60 * 1000,
        max: 25,
        message: 'Muitos cadastros em sequência. Aguarde alguns minutos.'
    });
    const profileLimiter = createRateLimiter({
        windowMs: 15 * 60 * 1000,
        max: 30,
        message: 'Muitas alterações de perfil em sequência. Aguarde alguns minutos.'
    });
    const inviteLimiter = createRateLimiter({
        windowMs: 15 * 60 * 1000,
        max: 45,
        message: 'Muitas consultas a convites. Aguarde alguns minutos.'
    });
    const clinicalLimiter = createRateLimiter({
        windowMs: 5 * 60 * 1000,
        max: 200,
        message: 'Limite de uso das calculadoras atingido temporariamente.'
    });

    const exportLimiter = createRateLimiter({
        windowMs: 5 * 60 * 1000,
        max: 30,
        message: 'Muitas exportações de backup em sequência. Aguarde alguns minutos.'
    });

    const billingLimiter = createRateLimiter({
        windowMs: 5 * 60 * 1000,
        max: 30,
        message: 'Muitas operações de pagamento em sequência. Aguarde alguns minutos.'
    });
    const scorapedLimiter = createRateLimiter({
        windowMs: 5 * 60 * 1000,
        max: 90,
        message: 'Muitas requisições de autenticação ScoraPED em sequência. Aguarde alguns minutos.'
    });

    app.use('/api/auth/login', loginLimiter);
    app.use('/api/auth/register', registerLimiter);
    app.use('/api/auth/profile', profileLimiter);
    app.use('/api/invites', inviteLimiter);
    app.use('/api/backup', exportLimiter);
    app.use(/^\/api\/groups\/[^/]+\/audit-export$/, exportLimiter);
    app.use('/api/billing/checkout', billingLimiter);
    app.use('/api/billing/confirm', billingLimiter);
    app.use('/api/billing/refund', billingLimiter);
    app.use('/api/billing/cancel-recurring', billingLimiter);
    app.use('/api/clinical', clinicalLimiter);
    app.use('/api/scoraped', scorapedLimiter);

    const frontend = resolveFrontendPaths();

    // Área clínica autenticada: HTML e JS só são entregues após login válido (requireAuth)
    app.get('/api/app-shell/template', requireAuth, (req, res) => {
        res.type('text/html; charset=utf-8');
        if (frontend.isDist && frontend.bundleVersion && req.query.v === frontend.bundleVersion) {
            res.setHeader('Cache-Control', 'private, max-age=86400, stale-while-revalidate=604800');
            res.setHeader('Vary', 'Cookie, Authorization');
        }
        res.sendFile(path.join(frontend.privateDir, 'workspace.html'));
    });

    app.get('/api/app-shell/bundle.js', requireAuth, (req, res) => {
        res.type('application/javascript; charset=utf-8');
        if (frontend.isDist && frontend.workspaceJsFile) {
            if (frontend.bundleVersion && req.query.v === frontend.bundleVersion) {
                res.setHeader('Cache-Control', 'private, max-age=86400, stale-while-revalidate=604800');
                res.setHeader('Vary', 'Cookie, Authorization');
            }
            return res.sendFile(path.join(frontend.privateDir, frontend.workspaceJsFile));
        }
        const { buildWorkspaceBundleRaw } = require('../../build');
        return res.send(buildWorkspaceBundleRaw(path.join(process.cwd(), 'public')));
    });

    app.use('/api/auth', authRoutes);
    app.use('/api/scoraped', scorapedRoutes);
    app.use('/api', groupRoutes);
    app.use('/api', patientRoutes);
    app.use('/api', evolutionRoutes);
    app.use('/api', billingRoutes);

    app.use('/api', (req, res) => {
        res.status(404).json({ error: 'Rota da API não encontrada.' });
    });

    // Bloqueia acesso estático direto à área autenticada, templates privados e módulos protegidos
    app.use((req, res, next) => {
        if (
            req.path === '/workspace.html'
            || req.path === '/js/app.js'
            || req.path === '/js/clinical-client.js'
            || /^\/(private|build-private)\//.test(req.path)
            || req.path.endsWith('.map')
            || (frontend.isDist && /^\/(js|css)\//.test(req.path))
        ) {
            return res.status(404).end();
        }
        return next();
    });

    app.use(express.static(frontend.publicRoot, {
        setHeaders: (res, filePath) => {
            if (filePath.includes(`${path.sep}assets${path.sep}`)) {
                res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            }
        }
    }));

    // SPA routes (ex: /convite/<token>)
    app.get(/^\/convite\/[^/]+$/, (req, res) => {
        res.sendFile(path.join(frontend.publicRoot, 'index.html'));
    });

    app.get('/', (req, res) => {
        res.sendFile(path.join(frontend.publicRoot, 'index.html'));
    });

    app.use((err, req, res, next) => {
        console.error('[TomPED API Error]', err);
        const status = err.statusCode || err.status || 500;
        const exposeDetails = status < 500 || Boolean(err.expose);
        const payload = {
            error: exposeDetails ? (err.message || 'Erro na requisição.') : 'Erro interno no servidor.'
        };
        if (err.code && exposeDetails) {
            payload.code = err.code;
        }
        res.status(status).json(payload);
    });

    return app;
}

module.exports = { createApp };
