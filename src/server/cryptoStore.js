const crypto = require('crypto');

const ENC_PREFIX = 'enc:v1:';
let ephemeralLocalSecret = null;

function getAppSecret() {
    const envSecret = (process.env.APP_SECRET || '').trim();
    if (envSecret.length >= 16) {
        return envSecret;
    }
    if (process.env.NODE_ENV === 'production' || process.env.VERCEL) {
        throw new Error('APP_SECRET obrigatório em produção (mínimo 16 caracteres).');
    }
    if (!ephemeralLocalSecret) {
        ephemeralLocalSecret = crypto.randomBytes(32).toString('hex');
    }
    return ephemeralLocalSecret;
}

function deriveKey(purpose) {
    const base = (process.env.DATA_ENCRYPTION_KEY || '').trim() || getAppSecret();
    return crypto.hkdfSync(
        'sha256',
        Buffer.from(base, 'utf8'),
        Buffer.from('tomped-neon-crypto-salt-v1', 'utf8'),
        Buffer.from(purpose, 'utf8'),
        32
    );
}

function blindHash(value) {
    const normalized = String(value || '').trim().toLowerCase();
    if (!normalized) return null;
    return crypto
        .createHmac('sha256', deriveKey('blind-index-v1'))
        .update(normalized)
        .digest('hex');
}

function encryptText(value) {
    if (value === null || value === undefined) return value;
    const text = String(value);
    if (!text) return '';
    if (text.startsWith(ENC_PREFIX)) return text;

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey('field-aes256gcm-v1'), iv);
    const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    return `${ENC_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

function decryptText(value) {
    if (value === null || value === undefined) return value;
    const str = String(value);
    if (!str.startsWith(ENC_PREFIX)) return str;

    const rest = str.slice(ENC_PREFIX.length);
    const parts = rest.split(':');
    if (parts.length !== 3) {
        throw new Error('Formato de dado criptografado inválido.');
    }
    const [ivB64, tagB64, dataB64] = parts;
    const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        deriveKey('field-aes256gcm-v1'),
        Buffer.from(ivB64, 'base64url')
    );
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    const decrypted = Buffer.concat([
        decipher.update(Buffer.from(dataB64, 'base64url')),
        decipher.final()
    ]);
    return decrypted.toString('utf8');
}

function encryptJson(obj) {
    const serialized = JSON.stringify(obj === undefined ? {} : obj);
    return JSON.stringify({ _enc: encryptText(serialized) });
}

function decryptJson(val, fallback = {}) {
    if (val === null || val === undefined) return fallback;
    let parsed = val;
    if (typeof val === 'string') {
        try {
            parsed = JSON.parse(val);
        } catch {
            return fallback;
        }
    }
    if (parsed && typeof parsed === 'object' && typeof parsed._enc === 'string') {
        try {
            const plain = decryptText(parsed._enc);
            return JSON.parse(plain);
        } catch {
            return fallback;
        }
    }
    return parsed;
}

module.exports = {
    getAppSecret,
    blindHash,
    encryptText,
    decryptText,
    encryptJson,
    decryptJson
};
