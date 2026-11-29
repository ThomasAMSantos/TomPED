let testEmailTransport = null;

function escapeHtml(value) {
    return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getEmailProviderConfig() {
    const apiKey = (process.env.BREVO_API_KEY || '').trim();
    const senderEmail = (process.env.MAIL_FROM_EMAIL || process.env.BREVO_SENDER_EMAIL || '').trim();
    const senderName = (process.env.MAIL_FROM_NAME || 'TomPED Neonatologia').trim();
    return {
        apiKey,
        senderEmail,
        senderName,
        configured: Boolean(apiKey && senderEmail)
    };
}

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

function setEmailTransportForTests(fn) {
    if (process.env.NODE_ENV === 'production' || process.env.VERCEL) {
        throw new Error('Test transport cannot be set in production.');
    }
    testEmailTransport = typeof fn === 'function' ? fn : null;
}

async function sendActivationEmail({ toEmail, toName, activationUrl, code, expiresMinutes = 60 }) {
    const subject = `Ative sua conta no TomPED Neonatologia (válido por ${expiresMinutes} min)`;
    const firstName = String(toName || 'Profissional').trim().split(/\s+/)[0];

    const htmlContent = `
<!DOCTYPE html>
<html lang="pt-BR">
<body style="margin:0;padding:24px;background:#f1f5f9;font-family:Inter,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;overflow:hidden;">
    <tr>
      <td style="padding:24px 28px;background:linear-gradient(135deg,#2563eb,#1d4ed8);color:#ffffff;">
        <div style="font-size:12px;font-weight:700;letter-spacing:0.06em;opacity:0.9;">TOMPED NEONATOLOGIA</div>
        <h1 style="margin:6px 0 0 0;font-size:20px;line-height:1.3;">Confirme seu e-mail para ativar sua conta</h1>
      </td>
    </tr>
    <tr>
      <td style="padding:24px 28px;font-size:15px;line-height:1.6;">
        <p style="margin:0 0 14px 0;">Olá, <strong>${escapeHtml(firstName)}</strong>.</p>
        <p style="margin:0 0 18px 0;">Seu cadastro no <strong>TomPED Neonatologia</strong> foi recebido. Para liberar o acesso à plataforma, clique no botão abaixo ou informe o código de 6 dígitos na tela de ativação.</p>
        <p style="margin:0 0 20px 0;text-align:center;">
          <a href="${escapeHtml(activationUrl)}" style="display:inline-block;padding:12px 24px;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:700;border-radius:10px;">Ativar Minha Conta Agora</a>
        </p>
        <div style="margin:0 0 20px 0;padding:14px 16px;background:#f8fafc;border:1px dashed #93c5fd;border-radius:10px;text-align:center;">
          <div style="font-size:12px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:0.05em;">Código de Ativação (6 dígitos)</div>
          <div style="margin-top:6px;font-size:28px;font-weight:800;letter-spacing:0.22em;color:#1d4ed8;font-family:monospace;">${escapeHtml(code)}</div>
        </div>
        <p style="margin:0 0 12px 0;font-size:13px;color:#475569;">⏳ Este link e código expiram em <strong>${expiresMinutes} minutos</strong> (1 hora).</p>
        <p style="margin:0 0 8px 0;font-size:12px;color:#64748b;word-break:break-all;">Se o botão não abrir, copie e cole este link no navegador:<br>${escapeHtml(activationUrl)}</p>
        <hr style="border:none;border-top:1px solid #e2e8f0;margin:18px 0;">
        <p style="margin:0;font-size:12px;color:#64748b;">Se você não solicitou este cadastro, basta ignorar este e-mail — nenhuma conta será ativada sem esta confirmação.</p>
      </td>
    </tr>
  </table>
</body>
</html>`.trim();

    const textContent = [
        `TomPED Neonatologia — Ativação de Conta`,
        ``,
        `Olá, ${firstName}.`,
        `Para ativar sua conta no TomPED (válido por ${expiresMinutes} minutos / 1 hora):`,
        ``,
        `1) Clique no link: ${activationUrl}`,
        `2) Ou digite o código de 6 dígitos na tela de ativação: ${code}`,
        ``,
        `Se você não solicitou este cadastro, ignore este e-mail.`
    ].join('\n');

    if (testEmailTransport && !(process.env.NODE_ENV === 'production' || process.env.VERCEL)) {
        return testEmailTransport({ toEmail, toName, activationUrl, code, expiresMinutes, subject, htmlContent, textContent });
    }

    const cfg = getEmailProviderConfig();
    if (!cfg.configured) {
        const err = new Error(
            'Envio de e-mail de ativação ainda não configurado no servidor (configure BREVO_API_KEY e MAIL_FROM_EMAIL).'
        );
        err.statusCode = 503;
        err.code = 'EMAIL_SERVICE_UNCONFIGURED';
        err.expose = true;
        throw err;
    }

    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'api-key': cfg.apiKey
        },
        body: JSON.stringify({
            sender: {
                name: cfg.senderName,
                email: cfg.senderEmail
            },
            to: [
                {
                    email: toEmail,
                    name: String(toName || '').trim() || toEmail
                }
            ],
            subject,
            htmlContent,
            textContent
        }),
        signal: AbortSignal.timeout(10000)
    });

    if (!response.ok) {
        let providerMsg = '';
        try {
            const errJson = await response.json();
            providerMsg = errJson?.message || errJson?.code || '';
        } catch {
            // ignore parse error
        }
        console.error(`[TomPED Mailer] Brevo API HTTP ${response.status}: ${providerMsg || 'request failed'}`);
        const err = new Error('Não foi possível enviar o e-mail de ativação no momento. Tente novamente em instantes.');
        err.statusCode = 502;
        err.code = 'EMAIL_DELIVERY_FAILED';
        err.expose = true;
        throw err;
    }

    const result = await response.json().catch(() => ({}));
    return {
        provider: 'brevo',
        messageId: result?.messageId || null
    };
}

module.exports = {
    getEmailProviderConfig,
    getPublicBaseUrl,
    setEmailTransportForTests,
    sendActivationEmail
};
