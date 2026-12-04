const crypto = require('crypto');
const { safeEqualHex } = require('./cryptoStore');

const MP_API_BASE = 'https://api.mercadopago.com';
let testMercadoPagoTransport = null;

function getPublicBaseUrl(req = null) {
    const explicit = (process.env.APP_BASE_URL || '').trim().replace(/\/+$/, '');
    if (explicit) return explicit;

    if (process.env.VERCEL) {
        if (process.env.VERCEL_ENV === 'preview' && process.env.VERCEL_URL) {
            return `https://${process.env.VERCEL_URL}`;
        }
        if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
            return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
        }
        return 'https://tomped.vercel.app';
    }

    if (process.env.NODE_ENV === 'production') {
        return 'https://tomped.vercel.app';
    }

    const rawHost = req?.get ? String(req.get('host') || '').trim() : '';
    if (/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(rawHost)) {
        const proto = req?.secure || String(req?.headers?.['x-forwarded-proto'] || '').includes('https')
            ? 'https'
            : 'http';
        return `${proto}://${rawHost}`;
    }

    return `http://localhost:${process.env.PORT || 3000}`;
}

function getMercadoPagoConfig() {
    const accessToken = (process.env.MERCADO_PAGO_ACCESS_TOKEN || '').trim();
    const webhookSecret = (process.env.MERCADO_PAGO_WEBHOOK_SECRET || '').trim();
    const isSandbox = accessToken.startsWith('TEST-') || process.env.MERCADO_PAGO_SANDBOX === 'true';
    return {
        accessToken,
        webhookSecret,
        isSandbox,
        configured: Boolean(accessToken),
        hasWebhookSecret: Boolean(webhookSecret)
    };
}

function setMercadoPagoTransportForTests(fn) {
    if (process.env.NODE_ENV === 'production' || process.env.VERCEL) {
        throw new Error('Test transport cannot be set in production.');
    }
    testMercadoPagoTransport = typeof fn === 'function' ? fn : null;
}

async function mpRequest(method, endpointPath, { accessToken, body = null, idempotencyKey = null, extraHeaders = {} } = {}) {
    if (!accessToken) {
        const err = new Error('Gateway Mercado Pago não configurado no servidor (MERCADO_PAGO_ACCESS_TOKEN).');
        err.statusCode = 503;
        err.code = 'BILLING_GATEWAY_REQUIRED';
        err.expose = true;
        throw err;
    }

    if (testMercadoPagoTransport) {
        return testMercadoPagoTransport({ method, path: endpointPath, accessToken, body, idempotencyKey, extraHeaders });
    }

    const headers = {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        ...extraHeaders
    };
    if (body !== null) {
        headers['Content-Type'] = 'application/json';
    }
    if (idempotencyKey) {
        headers['X-Idempotency-Key'] = String(idempotencyKey);
    }

    const response = await fetch(`${MP_API_BASE}${endpointPath}`, {
        method,
        headers,
        body: body !== null ? JSON.stringify(body) : undefined
    });

    const rawText = await response.text();
    let data = {};
    try {
        data = rawText ? JSON.parse(rawText) : {};
    } catch {
        data = { rawText };
    }

    if (!response.ok) {
        const detail = data?.message || data?.error || `HTTP ${response.status}`;
        const err = new Error(`Erro na API do Mercado Pago: ${detail}`);
        err.statusCode = response.status >= 400 && response.status < 500 ? 502 : 503;
        err.code = 'MERCADOPAGO_API_ERROR';
        err.mpStatus = response.status;
        err.mpData = data;
        throw err;
    }

    return data;
}

/**
 * Valida cabeçalho x-signature (HMAC-SHA256) oficial de Webhooks do Mercado Pago.
 * Manifesto: id:[data.id];request-id:[x-request-id];ts:[ts]; (omitindo campos ausentes).
 */
function verifyMercadoPagoWebhookSignature({
    xSignature,
    xRequestId = '',
    dataId = '',
    secret,
    nowMs = Date.now(),
    maxSkewSeconds = 1800
}) {
    if (!secret) {
        return { valid: false, reason: 'missing_secret' };
    }
    const header = String(xSignature || '').trim();
    if (!header) {
        return { valid: false, reason: 'missing_x_signature' };
    }

    let ts = '';
    let v1 = '';
    for (const part of header.split(',')) {
        const eqIdx = part.indexOf('=');
        if (eqIdx === -1) continue;
        const k = part.slice(0, eqIdx).trim().toLowerCase();
        const v = part.slice(eqIdx + 1).trim();
        if (k === 'ts') ts = v;
        if (k === 'v1') v1 = v.toLowerCase();
    }

    if (!ts || !v1) {
        return { valid: false, reason: 'malformed_x_signature' };
    }

    if (maxSkewSeconds !== null && Number.isFinite(Number(ts))) {
        const tsNum = Number(ts);
        const tsMs = tsNum < 1e12 ? tsNum * 1000 : tsNum;
        if (Math.abs(nowMs - tsMs) > maxSkewSeconds * 1000) {
            return { valid: false, reason: 'expired_timestamp' };
        }
    }

    const parts = [];
    const normalizedDataId = String(dataId || '').trim().toLowerCase();
    if (normalizedDataId) {
        parts.push(`id:${normalizedDataId}`);
    }
    const reqId = String(xRequestId || '').trim();
    if (reqId) {
        parts.push(`request-id:${reqId}`);
    }
    parts.push(`ts:${ts}`);

    const manifest = `${parts.join(';')};`;
    const expectedHex = crypto
        .createHmac('sha256', String(secret))
        .update(manifest)
        .digest('hex');

    if (!safeEqualHex(expectedHex, v1)) {
        return { valid: false, reason: 'invalid_hmac' };
    }
    return { valid: true, reason: 'ok', ts };
}

/**
 * Cria preferência Checkout Pro no Mercado Pago (PIX, Cartão de Crédito/Débito, Boleto).
 */
async function createCheckoutPreference({
    accessToken,
    isSandbox = false,
    user,
    plan,
    baseUrl,
    checkoutId
}) {
    const cleanBaseUrl = String(baseUrl || '').replace(/\/+$/, '');
    const unitPrice = Number((plan.priceCents / 100).toFixed(2));
    const durationDays = Number(plan.durationDays || 30);
    const backUrls = {
        success: `${cleanBaseUrl}/?billing=success&plan=${encodeURIComponent(plan.id)}&checkout_id=${encodeURIComponent(checkoutId)}`,
        pending: `${cleanBaseUrl}/?billing=pending&plan=${encodeURIComponent(plan.id)}&checkout_id=${encodeURIComponent(checkoutId)}`,
        failure: `${cleanBaseUrl}/?billing=failure&plan=${encodeURIComponent(plan.id)}&checkout_id=${encodeURIComponent(checkoutId)}`
    };

    const payload = {
        items: [
            {
                id: `tomped_${plan.id}`,
                title: `TomPED Neonatologia - Plano ${plan.name} (${durationDays} dias)`,
                description: plan.billingSummary || `Acesso ao plano ${plan.name} na plataforma TomPED`,
                category_id: 'services',
                quantity: 1,
                currency_id: 'BRL',
                unit_price: unitPrice
            }
        ],
        payer: {
            name: String(user.name || '').trim() || undefined,
            email: String(user.email || '').trim() || undefined
        },
        external_reference: checkoutId,
        metadata: {
            user_id: user.id,
            plan_tier: plan.id,
            checkout_id: checkoutId,
            expected_cents: plan.priceCents
        },
        back_urls: backUrls,
        statement_descriptor: 'TOMPED NEO',
        expires: true,
        expiration_date_from: new Date().toISOString(),
        expiration_date_to: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
    };

    if (cleanBaseUrl.startsWith('https://')) {
        payload.auto_return = 'approved';
        payload.notification_url = `${cleanBaseUrl}/api/billing/webhook?source_news=webhooks`;
    }

    const pref = await mpRequest('POST', '/checkout/preferences', {
        accessToken,
        body: payload,
        idempotencyKey: checkoutId
    });

    const checkoutUrl = isSandbox && pref.sandbox_init_point
        ? pref.sandbox_init_point
        : (pref.init_point || pref.sandbox_init_point);

    if (!checkoutUrl) {
        const err = new Error('Mercado Pago não retornou URL de checkout.');
        err.statusCode = 502;
        err.code = 'MERCADOPAGO_INVALID_RESPONSE';
        throw err;
    }

    return {
        preferenceId: String(pref.id || ''),
        checkoutUrl,
        initPoint: pref.init_point || null,
        sandboxInitPoint: pref.sandbox_init_point || null
    };
}

async function fetchMercadoPagoPayment({ accessToken, paymentId }) {
    const cleanId = String(paymentId || '').trim();
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(cleanId)) {
        const err = new Error('Identificador de pagamento inválido.');
        err.statusCode = 400;
        err.code = 'INVALID_PAYMENT_ID';
        throw err;
    }
    return mpRequest('GET', `/v1/payments/${encodeURIComponent(cleanId)}`, { accessToken });
}

async function searchMercadoPagoPaymentsByExternalRef({ accessToken, externalReference }) {
    const cleanRef = String(externalReference || '').trim();
    if (!cleanRef) return [];
    const data = await mpRequest(
        'GET',
        `/v1/payments/search?external_reference=${encodeURIComponent(cleanRef)}&sort=date_created&criteria=desc&limit=5`,
        { accessToken }
    );
    return Array.isArray(data?.results) ? data.results : [];
}

/**
 * Solicita estorno integral oficial no Mercado Pago (Art. 49 do CDC - 7 dias).
 */
async function refundMercadoPagoPayment({ accessToken, paymentId, idempotencyKey }) {
    const cleanId = String(paymentId || '').trim();
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(cleanId)) {
        const err = new Error('Identificador de pagamento inválido para estorno.');
        err.statusCode = 400;
        err.code = 'INVALID_PAYMENT_ID';
        throw err;
    }
    return mpRequest('POST', `/v1/payments/${encodeURIComponent(cleanId)}/refunds`, {
        accessToken,
        body: {},
        idempotencyKey: idempotencyKey || `refund-${cleanId}`,
        extraHeaders: { 'X-Render-In-Process-Refunds': 'true' }
    });
}

/**
 * Cria assinatura recorrente mensal automática (/preapproval) no Mercado Pago.
 */
async function createPreapprovalSubscription({
    accessToken,
    isSandbox = false,
    user,
    plan,
    baseUrl,
    checkoutId,
    payerEmail = null
}) {
    const cleanBaseUrl = String(baseUrl || '').replace(/\/+$/, '');
    const unitPrice = Number((plan.priceCents / 100).toFixed(2));
    const resolvedEmail = String(
        payerEmail
        || (isSandbox ? process.env.MERCADO_PAGO_SANDBOX_PAYER_EMAIL : '')
        || user?.email
        || ''
    ).trim().toLowerCase();

    const payload = {
        reason: `TomPED Neonatologia - Plano ${plan.name} (Renovação Automática)`,
        external_reference: checkoutId,
        payer_email: resolvedEmail,
        auto_recurring: {
            frequency: Number(plan.mpFrequency || 1),
            frequency_type: plan.mpFrequencyType || 'months',
            transaction_amount: unitPrice,
            currency_id: 'BRL'
        },
        back_url: `${cleanBaseUrl}/?billing=recurring&plan=${encodeURIComponent(plan.id)}&checkout_id=${encodeURIComponent(checkoutId)}`,
        status: 'pending'
    };

    const pre = await mpRequest('POST', '/preapproval', {
        accessToken,
        body: payload,
        idempotencyKey: `pre-${checkoutId}`
    });

    const checkoutUrl = isSandbox && pre.sandbox_init_point
        ? pre.sandbox_init_point
        : (pre.init_point || pre.sandbox_init_point);

    if (!checkoutUrl) {
        const err = new Error('Mercado Pago não retornou URL de assinatura recorrente.');
        err.statusCode = 502;
        err.code = 'MERCADOPAGO_INVALID_RESPONSE';
        throw err;
    }

    return {
        preapprovalId: String(pre.id || ''),
        checkoutUrl,
        initPoint: pre.init_point || null,
        sandboxInitPoint: pre.sandbox_init_point || null
    };
}

async function fetchPreapprovalSubscription({ accessToken, preapprovalId }) {
    const cleanId = String(preapprovalId || '').trim();
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(cleanId)) {
        const err = new Error('Identificador de assinatura inválido.');
        err.statusCode = 400;
        err.code = 'INVALID_PREAPPROVAL_ID';
        throw err;
    }
    return mpRequest('GET', `/preapproval/${encodeURIComponent(cleanId)}`, { accessToken });
}

async function searchPreapprovalsByExternalRef({ accessToken, externalReference }) {
    const cleanRef = String(externalReference || '').trim();
    if (!cleanRef) return [];
    const data = await mpRequest(
        'GET',
        `/preapproval/search?external_reference=${encodeURIComponent(cleanRef)}&sort=date_created&criteria=desc&limit=5`,
        { accessToken }
    );
    return Array.isArray(data?.results) ? data.results : [];
}

async function cancelPreapprovalSubscription({ accessToken, preapprovalId }) {
    const cleanId = String(preapprovalId || '').trim();
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(cleanId)) {
        const err = new Error('Identificador de assinatura inválido.');
        err.statusCode = 400;
        err.code = 'INVALID_PREAPPROVAL_ID';
        throw err;
    }
    return mpRequest('PUT', `/preapproval/${encodeURIComponent(cleanId)}`, {
        accessToken,
        body: { status: 'cancelled' }
    });
}

async function fetchAuthorizedPayment({ accessToken, authorizedPaymentId }) {
    const cleanId = String(authorizedPaymentId || '').trim();
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(cleanId)) {
        const err = new Error('Identificador de cobrança recorrente inválido.');
        err.statusCode = 400;
        err.code = 'INVALID_AUTHORIZED_PAYMENT_ID';
        throw err;
    }
    return mpRequest('GET', `/authorized_payments/${encodeURIComponent(cleanId)}`, { accessToken });
}

module.exports = {
    getPublicBaseUrl,
    getMercadoPagoConfig,
    setMercadoPagoTransportForTests,
    verifyMercadoPagoWebhookSignature,
    createCheckoutPreference,
    fetchMercadoPagoPayment,
    searchMercadoPagoPaymentsByExternalRef,
    refundMercadoPagoPayment,
    createPreapprovalSubscription,
    fetchPreapprovalSubscription,
    searchPreapprovalsByExternalRef,
    cancelPreapprovalSubscription,
    fetchAuthorizedPayment
};
