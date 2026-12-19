const crypto = require('crypto');
const express = require('express');
const { query, withTransaction, getDbMode } = require('../db');
const {
    DUMMY_PASSWORD_HASH,
    hashPassword,
    verifyPassword,
    signToken,
    verifyToken,
    sanitizeUser,
    validateProfessionalFields
} = require('../auth');
const { blindHash, encryptText, decryptText } = require('../cryptoStore');
const { getAllPlans, normalizePlanTier, isPaidPlanTier } = require('../plans');
const { recordBackupSnapshot, sanitizeSnapshotUser } = require('../backupService');
const { syncExpiredSubscriptionForUser } = require('../planLifecycle');

const OFFICIAL_PACKAGE_NAME = 'com.scoraped.pro';
const DEVICE_SWITCH_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const CHALLENGE_TTL_SECONDS = 180;

let testSecretOverride = null;

function setScorapedTestSecrets(cfg) {
    testSecretOverride = cfg || null;
}

function getScorapedSecrets() {
    if (testSecretOverride) {
        return testSecretOverride;
    }

    const packHex = String(process.env.SCORAPED_PACK_KEY || '').trim().toLowerCase();
    const privPemRaw = String(process.env.SCORAPED_LICENSE_ED25519_PRIV || '').trim();
    const attestHex = String(process.env.SCORAPED_ATTEST_HMAC_SECRET || '').trim().toLowerCase();
    const certsRaw = String(process.env.SCORAPED_APK_CERT_SHA256 || '').trim().toLowerCase();

    const isTestDb = process.env.PGLITE_DATA_DIR === 'memory://' || process.env.DATABASE_URL === 'pglite://memory';
    const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);

    if (packHex && privPemRaw && attestHex && certsRaw) {
        if (!/^[0-9a-f]{64}$/.test(packHex)) {
            throw new Error('SCORAPED_PACK_KEY inválida (esperado 64 chars hex).');
        }
        if (!/^[0-9a-f]{64}$/.test(attestHex)) {
            throw new Error('SCORAPED_ATTEST_HMAC_SECRET inválido (esperado 64 chars hex).');
        }
        const allowedCerts = certsRaw
            .split(',')
            .map((s) => s.trim())
            .filter((s) => /^[0-9a-f]{64}$/.test(s));
        if (allowedCerts.length === 0) {
            throw new Error('SCORAPED_APK_CERT_SHA256 inválida.');
        }
        const privPem = privPemRaw.replace(/\\n/g, '\n');
        return {
            packKey: Buffer.from(packHex, 'hex'),
            attestHmacKey: Buffer.from(attestHex, 'hex'),
            licensePrivKey: crypto.createPrivateKey(privPem),
            allowedCertSha256: allowedCerts
        };
    }

    if (!isProd && isTestDb) {
        if (!getScorapedSecrets._memTestCache) {
            const { privateKey } = crypto.generateKeyPairSync('ed25519');
            getScorapedSecrets._memTestCache = {
                packKey: crypto.createHash('sha256').update('scoraped-test-pack-key').digest(),
                attestHmacKey: crypto.createHash('sha256').update('scoraped-test-attest-key').digest(),
                licensePrivKey: privateKey,
                allowedCertSha256: ['0'.repeat(64)]
            };
        }
        return getScorapedSecrets._memTestCache;
    }

    const err = new Error('Configuração de segurança do ScoraPED ausente no servidor.');
    err.statusCode = 503;
    err.code = 'SCORAPED_SERVER_UNCONFIGURED';
    throw err;
}

function sha256Hex(bufOrStr) {
    return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function safeEqualHex(a, b) {
    if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
    const cleanA = a.trim().toLowerCase();
    const cleanB = b.trim().toLowerCase();
    if (!/^[0-9a-f]+$/.test(cleanA) || !/^[0-9a-f]+$/.test(cleanB)) return false;
    if (cleanA.length !== cleanB.length) return false;
    return crypto.timingSafeEqual(Buffer.from(cleanA, 'hex'), Buffer.from(cleanB, 'hex'));
}

async function recordSecurityEvent(executor, { userId = null, eventType, reason = '', deviceIdHash = null, deviceModel = null, req = null }) {
    try {
        await executor.query(
            `INSERT INTO scoraped_security_events (id, user_id, event_type, reason, device_id_hash, device_model, client_ip)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [
                crypto.randomUUID(),
                userId,
                String(eventType || 'UNKNOWN').slice(0, 60),
                String(reason || '').slice(0, 240),
                deviceIdHash ? String(deviceIdHash).slice(0, 64) : null,
                deviceModel ? String(deviceModel).slice(0, 120) : null,
                req?.ip || null
            ]
        );
    } catch {
        // Non-blocking audit telemetry
    }
}

async function getScorapedPolicy() {
    const { rows } = await query(
        `SELECT require_paid, unlimited_when_free, max_devices_per_user, offline_hours, switch_cooldown_hours, max_switches_per_30d, min_app_version_code, billing_notice
         FROM scoraped_config
         WHERE id = 'default'
         LIMIT 1`
    );
    const cfg = rows[0] || {};
    const envRequirePaid = String(process.env.SCORAPED_REQUIRE_PAID || '').trim().toLowerCase();
    let requirePaid = Boolean(cfg.require_paid);
    if (envRequirePaid === 'true') requirePaid = true;
    else if (envRequirePaid === 'false') requirePaid = false;

    const unlimitedWhenFree = cfg.unlimited_when_free !== false;
    const offlineHours = Math.max(0, Math.min(8760, Number(cfg.offline_hours ?? 0)));
    const switchCooldownHours = Math.max(1, Math.min(720, Number(cfg.switch_cooldown_hours || 48)));
    const maxDevicesPerUser = Math.max(1, Number(cfg.max_devices_per_user || 1));
    const maxSwitchesPer30d = Math.max(1, Number(cfg.max_switches_per_30d || 15));
    const minAppVersionCode = Math.max(1, Number(cfg.min_app_version_code || 1));
    const unlimited = (!requirePaid && unlimitedWhenFree) || offlineHours <= 0;

    return {
        requirePaid,
        unlimitedWhenFree,
        unlimited,
        offlineHours,
        switchCooldownHours,
        maxDevicesPerUser,
        maxSwitchesPer30d,
        minAppVersionCode,
        billingNotice: String(cfg.billing_notice || '')
    };
}

async function checkPaidEntitlement(userRow) {
    if (!userRow || !userRow.id) return { hasPaidAccess: false, source: 'none' };
    if (isPaidPlanTier(userRow.plan_tier) && (userRow.subscription_status || 'active') === 'active') {
        return { hasPaidAccess: true, source: 'tomped_user_plan', planTier: normalizePlanTier(userRow.plan_tier) };
    }
    const subRes = await query(
        `SELECT
            EXISTS(
                SELECT 1 FROM subscriptions
                WHERE user_id = $1
                  AND plan_tier <> 'free'
                  AND status = 'active'
                  AND (current_period_end IS NULL OR current_period_end > NOW())
            ) AS tomped_sub,
            EXISTS(
                SELECT 1 FROM scoraped_subscriptions
                WHERE user_id = $1
                  AND status = 'active'
                  AND (current_period_end IS NULL OR current_period_end > NOW())
            ) AS scoraped_sub`,
        [userRow.id]
    );
    const flags = subRes.rows[0] || {};
    if (flags.tomped_sub) {
        return { hasPaidAccess: true, source: 'tomped_subscription', planTier: 'monthly' };
    }
    if (flags.scoraped_sub) {
        return { hasPaidAccess: true, source: 'scoraped_subscription', planTier: 'monthly' };
    }
    return { hasPaidAccess: false, source: 'free', planTier: 'free' };
}

function wrapPackKeyForSession(packKey, clientEphPubSpkiB64, nonce) {
    const clientDer = Buffer.from(String(clientEphPubSpkiB64 || ''), 'base64');
    const clientPub = crypto.createPublicKey({ key: clientDer, format: 'der', type: 'spki' });
    if (clientPub.asymmetricKeyType !== 'ec' || clientPub.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
        throw new Error('Chave efêmera ECDH P-256 inválida.');
    }

    const { publicKey: srvPub, privateKey: srvPriv } = crypto.generateKeyPairSync('ec', {
        namedCurve: 'prime256v1'
    });
    const sharedSecret = crypto.diffieHellman({ privateKey: srvPriv, publicKey: clientPub });
    const wrapKey = Buffer.from(
        crypto.hkdfSync(
            'sha256',
            sharedSecret,
            Buffer.from('scoraped-pack-wrap-v1', 'utf8'),
            Buffer.from(nonce, 'utf8'),
            32
        )
    );

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', wrapKey, iv);
    const ct = Buffer.concat([cipher.update(packKey), cipher.final()]);
    const tag = cipher.getAuthTag();

    return {
        serverEphPubSpkiB64: srvPub.export({ format: 'der', type: 'spki' }).toString('base64'),
        ivB64: iv.toString('base64'),
        tagB64: tag.toString('base64'),
        ctB64: ct.toString('base64')
    };
}

function signLicense({ user, deviceIdHash, devicePubKeyHash, sessionVersion, policy, paidInfo, secrets }) {
    const nowMs = Date.now();
    const isUnlimited = Boolean(policy.unlimited);
    const expMs = isUnlimited ? null : (nowMs + policy.offlineHours * 60 * 60 * 1000);
    const payloadObj = {
        v: 1,
        sub: user.id,
        did: deviceIdHash,
        dpk: devicePubKeyHash,
        sv: Number(sessionVersion),
        iat: nowMs,
        exp: expMs,
        unl: isUnlimited,
        rp: Boolean(policy.requirePaid),
        paid: Boolean(paidInfo.hasPaidAccess),
        plan: normalizePlanTier(paidInfo.planTier || user.planTier || 'free'),
        ttlH: isUnlimited ? 0 : policy.offlineHours
    };
    const licensePayloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
    const sigBuf = crypto.sign(null, Buffer.from(licensePayloadB64, 'utf8'), secrets.licensePrivKey);
    const licenseSigB64 = sigBuf.toString('base64url');
    return {
        licensePayloadB64,
        licenseSigB64,
        licenseExpiresAt: expMs ? new Date(expMs).toISOString() : null,
        issuedAtMs: nowMs,
        expiresAtMs: expMs
    };
}

async function verifyRequestAttestation(req, expectedAction, userIdForLog = null) {
    const secrets = getScorapedSecrets();
    const body = req.body || {};

    const nonce = String(body.nonce || '').trim().toLowerCase();
    const deviceId = String(body.deviceId || '').trim();
    const devicePubKeySpkiB64 = String(body.devicePubKeySpkiB64 || '').trim();
    const deviceSigB64 = String(body.deviceSigB64 || '').trim();
    const ephPubSpkiB64 = String(body.ephPubSpkiB64 || '').trim();
    const deviceBrand = String(body.deviceBrand || '').trim().slice(0, 60);
    const deviceModel = String(body.deviceModel || '').trim().slice(0, 100);
    const osVersion = String(body.osVersion || '').trim().slice(0, 40);
    const appVersion = String(body.appVersion || '').trim().slice(0, 32);
    const appVersionCode = Number(body.appVersionCode || 1);

    const integrity = body.integrity && typeof body.integrity === 'object' ? body.integrity : {};
    const pkgName = String(integrity.pkgName || '').trim();
    const certSha256 = String(integrity.certSha256 || '').trim().toLowerCase();
    const flags = Number(integrity.flags ?? -1);
    const guardDigestHex = String(integrity.guardDigestHex || '').trim().toLowerCase();

    if (!/^[0-9a-f]{32,64}$/.test(nonce) || !deviceId || !devicePubKeySpkiB64 || !deviceSigB64 || !ephPubSpkiB64) {
        return { ok: false, status: 400, code: 'INVALID_ATTESTATION_PAYLOAD', error: 'Dados de segurança do dispositivo ausentes.' };
    }

    const deviceIdHash = sha256Hex(deviceId);

    // 1. Atomic single-use challenge check
    const chlRes = await query(
        `UPDATE scoraped_challenges
         SET used_at = NOW()
         WHERE nonce = $1 AND used_at IS NULL AND expires_at > NOW()
         RETURNING nonce`,
        [nonce]
    );
    if (chlRes.rows.length === 0) {
        await recordSecurityEvent(
            { query },
            { userId: userIdForLog, eventType: 'CHALLENGE_INVALID', reason: 'missing_or_expired_nonce', deviceIdHash, deviceModel, req }
        );
        return { ok: false, status: 400, code: 'CHALLENGE_EXPIRED', error: 'Desafio de segurança expirado. Tente novamente.' };
    }

    // 2. Native C++ integrity & official signing cert verification
    if (pkgName !== OFFICIAL_PACKAGE_NAME || !Number.isInteger(flags) || flags !== 0) {
        await recordSecurityEvent(
            { query },
            { userId: userIdForLog, eventType: 'TAMPER_DETECTED', reason: `pkg=${pkgName} flags=${flags}`, deviceIdHash, deviceModel, req }
        );
        return {
            ok: false,
            status: 403,
            code: 'APP_INTEGRITY_FAILED',
            error: 'Ambiente não autorizado ou aplicativo adulterado detectado (emulador, hook, debug ou cloner).'
        };
    }

    const certMatch = secrets.allowedCertSha256.some((allowed) => safeEqualHex(certSha256, allowed));
    if (!certMatch) {
        await recordSecurityEvent(
            { query },
            { userId: userIdForLog, eventType: 'RESIGN_DETECTED', reason: `cert=${certSha256.slice(0, 16)}`, deviceIdHash, deviceModel, req }
        );
        return {
            ok: false,
            status: 403,
            code: 'APP_SIGNATURE_MISMATCH',
            error: 'Assinatura do aplicativo inválida. Instale apenas a versão oficial do ScoraPED.'
        };
    }

    const canonicalAttestMsg = `${nonce}|${certSha256}|${OFFICIAL_PACKAGE_NAME}|${flags}|${deviceIdHash}`;
    const expectedGuardHex = crypto
        .createHmac('sha256', secrets.attestHmacKey)
        .update(canonicalAttestMsg, 'utf8')
        .digest('hex');

    if (!safeEqualHex(guardDigestHex, expectedGuardHex)) {
        await recordSecurityEvent(
            { query },
            { userId: userIdForLog, eventType: 'ATTEST_HMAC_MISMATCH', reason: 'guard_digest_invalid', deviceIdHash, deviceModel, req }
        );
        return {
            ok: false,
            status: 403,
            code: 'APP_INTEGRITY_FAILED',
            error: 'Falha na verificação nativa de autenticidade do aplicativo.'
        };
    }

    // 3. Hardware KeyStore ECDSA P-256 Proof-of-Possession over challenge + ephemeral ECDH key
    let devicePubKeyDer;
    let ephPubDer;
    try {
        devicePubKeyDer = Buffer.from(devicePubKeySpkiB64, 'base64');
        ephPubDer = Buffer.from(ephPubSpkiB64, 'base64');
        const devPub = crypto.createPublicKey({ key: devicePubKeyDer, format: 'der', type: 'spki' });
        if (devPub.asymmetricKeyType !== 'ec' || devPub.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
            throw new Error('bad_dev_curve');
        }
        const ephPub = crypto.createPublicKey({ key: ephPubDer, format: 'der', type: 'spki' });
        if (ephPub.asymmetricKeyType !== 'ec' || ephPub.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
            throw new Error('bad_eph_curve');
        }
        const ephPubHashHex = sha256Hex(ephPubDer);
        const popMsg = Buffer.from(`${nonce}|${expectedAction}|${deviceId}|${ephPubHashHex}`, 'utf8');
        const sigDer = Buffer.from(deviceSigB64, 'base64');
        const sigValid = crypto.verify('sha256', popMsg, devPub, sigDer);
        if (!sigValid) {
            await recordSecurityEvent(
                { query },
                { userId: userIdForLog, eventType: 'POP_SIG_INVALID', reason: 'ecdsa_verify_false', deviceIdHash, deviceModel, req }
            );
            return {
                ok: false,
                status: 403,
                code: 'DEVICE_ATTESTATION_FAILED',
                error: 'Chave criptográfica do aparelho inválida.'
            };
        }
    } catch {
        return {
            ok: false,
            status: 403,
            code: 'DEVICE_ATTESTATION_FAILED',
            error: 'Falha ao validar a chave criptográfica do aparelho.'
        };
    }

    return {
        ok: true,
        secrets,
        nonce,
        deviceId,
        deviceIdHash,
        devicePubKeySpkiB64,
        devicePubKeyHash: sha256Hex(devicePubKeyDer),
        ephPubSpkiB64,
        deviceBrand,
        deviceModel,
        osVersion,
        appVersion,
        appVersionCode
    };
}

async function bindSingleDeviceAndIssue({ userRow, user, attest, forceSwitch, requireSameDeviceVersion = null, req }) {
    const policy = await getScorapedPolicy();
    if (attest.appVersionCode < policy.minAppVersionCode) {
        return {
            ok: false,
            status: 426,
            code: 'APP_UPDATE_REQUIRED',
            error: 'Esta versão do ScoraPED foi descontinuada. Atualize para a versão mais recente.'
        };
    }

    const paidInfo = await checkPaidEntitlement(userRow);
    const accessAllowed = (!policy.requirePaid) || paidInfo.hasPaidAccess;
    const plans = getAllPlans();

    if (!accessAllowed) {
        const payToken = signToken(
            {
                sub: user.id,
                roleType: user.roleType,
                tv: user.tokenVersion,
                did: attest.deviceIdHash,
                app: 'scoraped_billing'
            },
            60 * 60
        );
        return {
            ok: false,
            status: 402,
            code: 'PAYMENT_REQUIRED',
            error: policy.billingNotice || 'O acesso ao ScoraPED agora requer uma assinatura ativa do TomPED ou ScoraPED.',
            payload: {
                ok: false,
                code: 'PAYMENT_REQUIRED',
                error: policy.billingNotice || 'O acesso ao ScoraPED agora requer uma assinatura ativa do TomPED ou ScoraPED.',
                token: payToken,
                user,
                plans,
                billing: {
                    requirePaid: policy.requirePaid,
                    hasPaidAccess: false,
                    accessAllowed: false,
                    planTier: paidInfo.planTier,
                    source: paidInfo.source,
                    notice: policy.billingNotice || ''
                },
                serverTimeMs: Date.now()
            }
        };
    }

    const nowMs = Date.now();
    const licenseExpIso = policy.unlimited ? null : new Date(nowMs + policy.offlineHours * 60 * 60 * 1000).toISOString();
    const cooldownMs = policy.switchCooldownHours * 60 * 60 * 1000;

    const bindResult = await withTransaction(async (tx) => {
        const devRes = await tx.query(
            'SELECT * FROM scoraped_devices WHERE user_id = $1 FOR UPDATE',
            [user.id]
        );
        const existing = devRes.rows[0] || null;

        if (!existing) {
            if (requireSameDeviceVersion !== null) {
                return { ok: false, status: 401, code: 'DEVICE_REVOKED', error: 'Sessão de dispositivo não encontrada. Faça login novamente.' };
            }
            const inserted = await tx.query(
                `INSERT INTO scoraped_devices (
                    user_id, device_id_hash, device_pubkey_spki, device_pubkey_hash,
                    device_brand, device_model, os_version, app_version,
                    session_version, activated_at, last_verified_at, last_switch_at, license_expires_at, switch_timestamps
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, NOW(), NOW(), NULL, $9, '[]'::jsonb)
                 RETURNING *`,
                [
                    user.id,
                    attest.deviceIdHash,
                    attest.devicePubKeySpkiB64,
                    attest.devicePubKeyHash,
                    attest.deviceBrand,
                    attest.deviceModel,
                    attest.osVersion,
                    attest.appVersion,
                    licenseExpIso
                ]
            );
            return { ok: true, deviceRow: inserted.rows[0], switched: false };
        }

        const sameDevice =
            existing.device_id_hash === attest.deviceIdHash
            && existing.device_pubkey_hash === attest.devicePubKeyHash;

        if (sameDevice) {
            if (requireSameDeviceVersion !== null && Number(existing.session_version) !== Number(requireSameDeviceVersion)) {
                return {
                    ok: false,
                    status: 401,
                    code: 'DEVICE_REVOKED',
                    error: 'Este aparelho foi desconectado porque a conta foi ativada em outro dispositivo.'
                };
            }
            const updated = await tx.query(
                `UPDATE scoraped_devices
                 SET device_brand = $2,
                     device_model = $3,
                     os_version = $4,
                     app_version = $5,
                     last_verified_at = NOW(),
                     license_expires_at = $6
                 WHERE user_id = $1
                 RETURNING *`,
                [user.id, attest.deviceBrand, attest.deviceModel, attest.osVersion, attest.appVersion, licenseExpIso]
            );
            return { ok: true, deviceRow: updated.rows[0], switched: false };
        }

        // Different phone
        if (requireSameDeviceVersion !== null) {
            return {
                ok: false,
                status: 401,
                code: 'DEVICE_REVOKED',
                error: 'Este aparelho foi desconectado porque a conta foi ativada em outro dispositivo.'
            };
        }

        const lastSwitchMs = existing.last_switch_at ? new Date(existing.last_switch_at).getTime() : 0;
        const elapsedSinceSwitchMs = lastSwitchMs > 0 ? (nowMs - lastSwitchMs) : Infinity;
        const cooldownRemainingMs = lastSwitchMs > 0 && elapsedSinceSwitchMs < cooldownMs
            ? (cooldownMs - elapsedSinceSwitchMs)
            : 0;

        if (cooldownRemainingMs > 0) {
            const remH = Math.floor(cooldownRemainingMs / 3600000);
            const remM = Math.ceil((cooldownRemainingMs % 3600000) / 60000);
            return {
                ok: false,
                status: 429,
                code: 'DEVICE_SWITCH_COOLDOWN',
                error: `Esta conta já trocou de aparelho recentemente. Só é permitido trocar de aparelho 1 vez a cada ${policy.switchCooldownHours}h (aguarde ${remH}h ${remM}min).`,
                retryAfterSeconds: Math.ceil(cooldownRemainingMs / 1000),
                switchCooldownHours: policy.switchCooldownHours
            };
        }

        if (!forceSwitch) {
            return {
                ok: false,
                status: 409,
                code: 'DEVICE_LIMIT_REACHED',
                error: `Esta conta já está conectada em outro aparelho (${[existing.device_brand, existing.device_model].filter(Boolean).join(' ') || 'dispositivo anterior'}). O ScoraPED permite apenas 1 aparelho por usuário (troca permitida a cada ${policy.switchCooldownHours}h).`,
                activeDevice: {
                    brand: existing.device_brand,
                    model: existing.device_model,
                    activatedAt: existing.activated_at,
                    lastVerifiedAt: existing.last_verified_at
                },
                switchCooldownHours: policy.switchCooldownHours
            };
        }

        let switches = [];
        try {
            switches = Array.isArray(existing.switch_timestamps)
                ? existing.switch_timestamps
                : JSON.parse(existing.switch_timestamps || '[]');
        } catch {
            switches = [];
        }
        const cutoffMs = nowMs - DEVICE_SWITCH_WINDOW_MS;
        const recentSwitches = switches.filter((ts) => {
            const t = new Date(ts).getTime();
            return Number.isFinite(t) && t >= cutoffMs;
        });

        recentSwitches.push(new Date(nowMs).toISOString());
        const updated = await tx.query(
            `UPDATE scoraped_devices
             SET device_id_hash = $2,
                 device_pubkey_spki = $3,
                 device_pubkey_hash = $4,
                 device_brand = $5,
                 device_model = $6,
                 os_version = $7,
                 app_version = $8,
                 session_version = session_version + 1,
                 activated_at = NOW(),
                 last_verified_at = NOW(),
                 last_switch_at = NOW(),
                 license_expires_at = $9,
                 switch_timestamps = $10::jsonb
             WHERE user_id = $1
             RETURNING *`,
            [
                user.id,
                attest.deviceIdHash,
                attest.devicePubKeySpkiB64,
                attest.devicePubKeyHash,
                attest.deviceBrand,
                attest.deviceModel,
                attest.osVersion,
                attest.appVersion,
                licenseExpIso,
                JSON.stringify(recentSwitches)
            ]
        );
        await recordSecurityEvent(tx, {
            userId: user.id,
            eventType: 'DEVICE_SWITCHED',
            reason: `from=${existing.device_id_hash.slice(0, 12)} to=${attest.deviceIdHash.slice(0, 12)}`,
            deviceIdHash: attest.deviceIdHash,
            deviceModel: `${attest.deviceBrand} ${attest.deviceModel}`.trim(),
            req
        });
        return { ok: true, deviceRow: updated.rows[0], switched: true };
    });

    if (!bindResult.ok) {
        return bindResult;
    }

    const devRow = bindResult.deviceRow;
    const wrappedPackKey = wrapPackKeyForSession(attest.secrets.packKey, attest.ephPubSpkiB64, attest.nonce);
    const license = signLicense({
        user,
        deviceIdHash: attest.deviceIdHash,
        devicePubKeyHash: attest.devicePubKeyHash,
        sessionVersion: devRow.session_version,
        policy,
        paidInfo,
        secrets: attest.secrets
    });
    const sessionToken = signToken(
        {
            sub: user.id,
            roleType: user.roleType,
            tv: user.tokenVersion,
            sv: Number(devRow.session_version),
            did: attest.deviceIdHash,
            app: 'scoraped'
        },
        60 * 60 * 24 * 365
    );

    return {
        ok: true,
        payload: {
            ok: true,
            token: sessionToken,
            user,
            plans,
            switchedDevice: bindResult.switched,
            device: {
                brand: devRow.device_brand,
                model: devRow.device_model,
                sessionVersion: Number(devRow.session_version),
                unlimited: policy.unlimited,
                offlineHours: policy.unlimited ? 0 : policy.offlineHours,
                switchCooldownHours: policy.switchCooldownHours,
                maxDevices: policy.maxDevicesPerUser,
                lastVerifiedAt: devRow.last_verified_at,
                licenseExpiresAt: license.licenseExpiresAt
            },
            billing: {
                requirePaid: policy.requirePaid,
                hasPaidAccess: paidInfo.hasPaidAccess,
                accessAllowed: true,
                planTier: paidInfo.planTier,
                source: paidInfo.source,
                notice: policy.billingNotice || ''
            },
            wrappedPackKey,
            licensePayloadB64: license.licensePayloadB64,
            licenseSigB64: license.licenseSigB64,
            serverTimeMs: license.issuedAtMs
        }
    };
}

const router = express.Router();

router.get('/health', async (req, res, next) => {
    try {
        const policy = await getScorapedPolicy();
        res.json({
            ok: true,
            dbMode: getDbMode(),
            requirePaid: policy.requirePaid,
            unlimited: policy.unlimited,
            offlineHours: policy.unlimited ? 0 : policy.offlineHours,
            switchCooldownHours: policy.switchCooldownHours,
            maxDevicesPerUser: policy.maxDevicesPerUser,
            minAppVersionCode: policy.minAppVersionCode,
            serverTimeMs: Date.now()
        });
    } catch (err) {
        next(err);
    }
});

router.post('/challenge', async (req, res, next) => {
    try {
        const action = ['login', 'register', 'refresh', 'switch'].includes(String(req.body?.action || ''))
            ? String(req.body.action)
            : 'auth';
        const nonce = crypto.randomBytes(24).toString('hex');
        await query(`DELETE FROM scoraped_challenges WHERE expires_at < NOW() - INTERVAL '1 hour'`);
        await query(
            `INSERT INTO scoraped_challenges (nonce, action, expires_at)
             VALUES ($1, $2, NOW() + ($3 || ' seconds')::interval)`,
            [nonce, action, String(CHALLENGE_TTL_SECONDS)]
        );
        res.json({
            ok: true,
            nonce,
            ttlSeconds: CHALLENGE_TTL_SECONDS,
            serverTimeMs: Date.now()
        });
    } catch (err) {
        next(err);
    }
});

router.post('/register', async (req, res, next) => {
    try {
        const attest = await verifyRequestAttestation(req, 'register');
        if (!attest.ok) {
            return res.status(attest.status).json({ ok: false, code: attest.code, error: attest.error });
        }

        const name = String(req.body.name || '').trim();
        const email = String(req.body.email || '').trim().toLowerCase();
        const phone = String(req.body.phone || '').trim().slice(0, 30);
        const password = String(req.body.password || '');
        const lgpdAccepted = Boolean(req.body.lgpdAccepted);

        if (name.length < 3) {
            return res.status(400).json({ error: 'Informe o nome completo (mínimo 3 caracteres).' });
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ error: 'Informe um e-mail válido.' });
        }
        if (!phone || phone.replace(/\D/g, '').length < 8) {
            return res.status(400).json({ error: 'Informe um telefone válido com DDD (mínimo 8 dígitos).' });
        }
        if (password.length < 6) {
            return res.status(400).json({ error: 'A senha deve ter no mínimo 6 caracteres.' });
        }
        if (!lgpdAccepted) {
            return res.status(400).json({ error: 'É necessário aceitar os termos de uso e aviso LGPD.' });
        }

        const prof = validateProfessionalFields(req.body);
        if (prof.error) {
            return res.status(400).json({ error: prof.error });
        }

        const emailHash = blindHash(email);
        const existing = await query(
            'SELECT id FROM users WHERE email_hash = $1 OR email = $2 LIMIT 1',
            [emailHash, email]
        );
        if (existing.rows.length > 0) {
            return res.status(409).json({ error: 'Já existe uma conta cadastrada com este e-mail.' });
        }

        const userId = crypto.randomUUID();
        const passwordHash = hashPassword(password);
        const { roleType, crm, crmUf, rqe, matricula, institution, coren, corenUf } = prof.data;

        const userRow = await withTransaction(async (tx) => {
            const { rows } = await tx.query(
                `INSERT INTO users (
                    id, name, email, email_hash, phone, password_hash, role_type,
                    crm, crm_uf, rqe, matricula, institution, coren, coren_uf,
                    plan_tier, subscription_status, token_version, lgpd_accepted_at
                ) VALUES (
                    $1, $2, $3, $4, $5, $6, $7,
                    $8, $9, $10, $11, $12, $13, $14,
                    'free', 'active', 1, NOW()
                ) RETURNING *`,
                [
                    userId,
                    encryptText(name),
                    encryptText(email),
                    emailHash,
                    encryptText(phone),
                    passwordHash,
                    roleType,
                    encryptText(crm),
                    crmUf,
                    encryptText(rqe),
                    encryptText(matricula),
                    encryptText(institution),
                    encryptText(coren),
                    corenUf
                ]
            );
            const registered = sanitizeUser(rows[0]);
            await recordBackupSnapshot(tx, {
                actor: registered,
                eventCategory: 'auth',
                action: 'SCORAPED_REGISTER',
                entityType: 'user',
                entityId: registered.id,
                snapshotData: {
                    sourceApp: 'scoraped-apk1',
                    user: sanitizeSnapshotUser(registered),
                    lgpdAcceptedAt: registered.lgpdAcceptedAt
                },
                req
            });
            return rows[0];
        });

        const user = sanitizeUser(userRow);
        const result = await bindSingleDeviceAndIssue({
            userRow,
            user,
            attest,
            forceSwitch: false,
            req
        });
        if (!result.ok) {
            return res.status(result.status).json(
                result.payload || { ok: false, code: result.code, error: result.error }
            );
        }
        return res.status(201).json(result.payload);
    } catch (err) {
        next(err);
    }
});

router.post('/login', async (req, res, next) => {
    try {
        const attest = await verifyRequestAttestation(req, 'login');
        if (!attest.ok) {
            return res.status(attest.status).json({ ok: false, code: attest.code, error: attest.error });
        }

        const email = String(req.body.email || '').trim().toLowerCase();
        const password = String(req.body.password || '');
        const forceSwitch = Boolean(req.body.forceSwitch);

        if (!email || !password) {
            return res.status(400).json({ error: 'Informe e-mail e senha.' });
        }

        const emailHash = blindHash(email);
        const { rows } = await query(
            `SELECT u.*,
                    (
                        u.plan_tier <> 'free'
                        AND EXISTS(
                            SELECT 1 FROM subscriptions s
                            WHERE s.user_id = u.id AND s.plan_tier <> 'free'
                        )
                        AND NOT EXISTS(
                            SELECT 1 FROM subscriptions s
                            WHERE s.user_id = u.id
                              AND s.plan_tier <> 'free'
                              AND s.status = 'active'
                              AND (s.current_period_end IS NULL OR s.current_period_end > NOW())
                        )
                    ) AS needs_expiry_sync
             FROM users u
             WHERE u.email_hash = $1 OR u.email = $2
             LIMIT 1`,
            [emailHash, email]
        );

        const hashToVerify = rows[0] ? rows[0].password_hash : DUMMY_PASSWORD_HASH;
        const passwordValid = verifyPassword(password, hashToVerify);
        if (rows.length === 0 || !passwordValid) {
            return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
        }

        const userRow = rows[0];
        if (userRow.needs_expiry_sync) {
            const sync = await syncExpiredSubscriptionForUser(userRow.id, req);
            if (sync.expired) {
                userRow.plan_tier = 'free';
                userRow.subscription_status = 'active';
            }
        }

        const user = sanitizeUser(userRow);
        await recordBackupSnapshot({ query }, {
            actor: user,
            eventCategory: 'auth',
            action: 'SCORAPED_LOGIN',
            entityType: 'user',
            entityId: user.id,
            snapshotData: { sourceApp: 'scoraped-apk1', email: user.email, forceSwitch },
            req
        });

        const result = await bindSingleDeviceAndIssue({
            userRow,
            user,
            attest,
            forceSwitch,
            req
        });
        if (!result.ok) {
            return res.status(result.status).json(
                result.payload || {
                    ok: false,
                    code: result.code,
                    error: result.error,
                    activeDevice: result.activeDevice,
                    switchCooldownHours: result.switchCooldownHours,
                    retryAfterSeconds: result.retryAfterSeconds
                }
            );
        }
        return res.json(result.payload);
    } catch (err) {
        next(err);
    }
});

router.post('/refresh', async (req, res, next) => {
    try {
        const authHeader = String(req.headers.authorization || '');
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const decoded = verifyToken(token);
        if (!decoded || !decoded.sub || !['scoraped', 'scoraped_billing'].includes(decoded.app)) {
            return res.status(401).json({ ok: false, code: 'SESSION_EXPIRED', error: 'Sessão expirada. Entre novamente.' });
        }

        const attest = await verifyRequestAttestation(req, 'refresh', decoded.sub);
        if (!attest.ok) {
            return res.status(attest.status).json({ ok: false, code: attest.code, error: attest.error });
        }

        const { rows } = await query(
            `SELECT u.*,
                    (
                        u.plan_tier <> 'free'
                        AND EXISTS(
                            SELECT 1 FROM subscriptions s
                            WHERE s.user_id = u.id AND s.plan_tier <> 'free'
                        )
                        AND NOT EXISTS(
                            SELECT 1 FROM subscriptions s
                            WHERE s.user_id = u.id
                              AND s.plan_tier <> 'free'
                              AND s.status = 'active'
                              AND (s.current_period_end IS NULL OR s.current_period_end > NOW())
                        )
                    ) AS needs_expiry_sync
             FROM users u
             WHERE u.id = $1
             LIMIT 1`,
            [decoded.sub]
        );
        if (rows.length === 0) {
            return res.status(401).json({ ok: false, code: 'SESSION_EXPIRED', error: 'Conta não encontrada.' });
        }
        const userRow = rows[0];
        if (decoded.tv !== undefined && Number(userRow.token_version || 1) !== Number(decoded.tv)) {
            return res.status(401).json({ ok: false, code: 'SESSION_EXPIRED', error: 'Sessão invalidada após alteração de conta.' });
        }
        if (userRow.needs_expiry_sync) {
            const sync = await syncExpiredSubscriptionForUser(userRow.id, req);
            if (sync.expired) {
                userRow.plan_tier = 'free';
                userRow.subscription_status = 'active';
            }
        }

        const user = sanitizeUser(userRow);
        const isBillingUpgrade = decoded.app === 'scoraped_billing';
        const result = await bindSingleDeviceAndIssue({
            userRow,
            user,
            attest,
            forceSwitch: false,
            requireSameDeviceVersion: isBillingUpgrade ? null : Number(decoded.sv || 1),
            req
        });
        if (!result.ok) {
            return res.status(result.status).json(
                result.payload || {
                    ok: false,
                    code: result.code,
                    error: result.error,
                    activeDevice: result.activeDevice,
                    switchCooldownHours: result.switchCooldownHours,
                    retryAfterSeconds: result.retryAfterSeconds
                }
            );
        }
        return res.json(result.payload);
    } catch (err) {
        next(err);
    }
});

router.post('/logout', async (req, res, next) => {
    try {
        const authHeader = String(req.headers.authorization || '');
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const decoded = verifyToken(token);
        if (decoded && decoded.sub) {
            await recordSecurityEvent(
                { query },
                {
                    userId: decoded.sub,
                    eventType: 'SCORAPED_LOGOUT',
                    reason: 'user_logout',
                    deviceIdHash: decoded.did || null,
                    req
                }
            );
        }
        res.json({ ok: true });
    } catch (err) {
        next(err);
    }
});

module.exports = {
    router,
    setScorapedTestSecrets,
    getScorapedPolicy,
    OFFICIAL_PACKAGE_NAME
};
