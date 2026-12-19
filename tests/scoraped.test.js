const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

process.env.DATABASE_URL = '';
process.env.PGLITE_DATA_DIR = 'memory://';
process.env.APP_SECRET = 'test-secret-key-very-long-and-deterministic-12345';

const { createApp } = require('../src/server/app');
const { initDb, query, closeDb } = require('../src/server/db');
const { setScorapedTestSecrets, OFFICIAL_PACKAGE_NAME } = require('../src/server/routes/scorapedRoutes');

let server;
let baseUrl;
let packKeyBuf;
let attestHmacBuf;
let licenseEdPriv;
let licenseEdPub;
const testCertSha = 'ab'.repeat(32);

function sha256Hex(v) {
    return crypto.createHash('sha256').update(v).digest('hex');
}

function makeDevice(label) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const devicePubKeySpkiB64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    return {
        deviceId: `dev-${label}-${crypto.randomUUID()}`,
        devicePubPriv: privateKey,
        devicePubKeySpkiB64,
        brand: 'Samsung',
        model: `Galaxy ${label}`,
        osVersion: 'Android 14',
        appVersion: '2.0.0',
        appVersionCode: 1
    };
}

function buildAttestPayload(device, nonce, action, { flags = 0, certSha256 = testCertSha, pkgName = OFFICIAL_PACKAGE_NAME, ephKeyPair = null } = {}) {
    const eph = ephKeyPair || crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const ephPubDer = eph.publicKey.export({ format: 'der', type: 'spki' });
    const ephPubSpkiB64 = ephPubDer.toString('base64');
    const ephPubHashHex = sha256Hex(ephPubDer);
    const deviceIdHash = sha256Hex(device.deviceId);

    const guardDigestHex = crypto
        .createHmac('sha256', attestHmacBuf)
        .update(`${nonce}|${certSha256}|${pkgName}|${flags}|${deviceIdHash}`, 'utf8')
        .digest('hex');

    const popMsg = Buffer.from(`${nonce}|${action}|${device.deviceId}|${ephPubHashHex}`, 'utf8');
    const deviceSigB64 = crypto.sign('sha256', popMsg, device.devicePubPriv).toString('base64');

    return {
        eph,
        fields: {
            nonce,
            deviceId: device.deviceId,
            devicePubKeySpkiB64: device.devicePubKeySpkiB64,
            deviceSigB64,
            ephPubSpkiB64,
            deviceBrand: device.brand,
            deviceModel: device.model,
            osVersion: device.osVersion,
            appVersion: device.appVersion,
            appVersionCode: device.appVersionCode,
            integrity: {
                pkgName,
                certSha256,
                flags,
                guardDigestHex
            }
        }
    };
}

function unwrapPackKey(wrapped, ephPriv, nonce) {
    const srvPub = crypto.createPublicKey({
        key: Buffer.from(wrapped.serverEphPubSpkiB64, 'base64'),
        format: 'der',
        type: 'spki'
    });
    const shared = crypto.diffieHellman({ privateKey: ephPriv, publicKey: srvPub });
    const wrapKey = Buffer.from(
        crypto.hkdfSync('sha256', shared, Buffer.from('scoraped-pack-wrap-v1', 'utf8'), Buffer.from(nonce, 'utf8'), 32)
    );
    const decipher = crypto.createDecipheriv('aes-256-gcm', wrapKey, Buffer.from(wrapped.ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(wrapped.tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(wrapped.ctB64, 'base64')), decipher.final()]);
}

async function req(path, { method = 'GET', body, token, headers: extra = {} } = {}) {
    const headers = { 'Content-Type': 'application/json', ...extra };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const data = await res.json();
    return { status: res.status, data };
}

test.before(async () => {
    packKeyBuf = crypto.randomBytes(32);
    attestHmacBuf = crypto.randomBytes(32);
    const ed = crypto.generateKeyPairSync('ed25519');
    licenseEdPriv = ed.privateKey;
    licenseEdPub = ed.publicKey;
    setScorapedTestSecrets({
        packKey: packKeyBuf,
        attestHmacKey: attestHmacBuf,
        licensePrivKey: licenseEdPriv,
        allowedCertSha256: [testCertSha]
    });

    await initDb();
    const app = createApp();
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
    setScorapedTestSecrets(null);
    if (server) {
        await new Promise((resolve) => server.close(resolve));
    }
    await closeDb();
});

test('ScoraPED apk-1 auth + TomPED interop + 1 device + 48h Ed25519 + ECDH + server billing switch + anti-tamper', async () => {
    // 1. Register via ScoraPED apk-1 -> works on TomPED web (/api/auth/login)
    const phone1 = makeDevice('P1');
    const chl1 = await req('/api/scoraped/challenge', { method: 'POST', body: { action: 'register' } });
    assert.equal(chl1.status, 200);
    assert.ok(chl1.data.nonce);

    const att1 = buildAttestPayload(phone1, chl1.data.nonce, 'register');
    const regSc = await req('/api/scoraped/register', {
        method: 'POST',
        body: {
            ...att1.fields,
            roleType: 'doctor',
            name: 'Dra. Camila Neonatologia',
            email: 'camila.scora@test.local',
            phone: '(85) 99988-7766',
            password: 'senhaSegura123',
            crm: '12345',
            crmUf: 'CE',
            rqe: '4455',
            lgpdAccepted: true
        }
    });
    assert.equal(regSc.status, 201, JSON.stringify(regSc.data));
    assert.equal(regSc.data.billing.requirePaid, false);
    assert.equal(regSc.data.billing.accessAllowed, true);
    assert.equal(regSc.data.device.unlimited, true);
    assert.equal(regSc.data.device.offlineHours, 0);
    assert.equal(regSc.data.device.switchCooldownHours, 48);

    // Verify ECDH-wrapped K_pack & Ed25519 unlimited license
    const recoveredKey = unwrapPackKey(regSc.data.wrappedPackKey, att1.eph.privateKey, chl1.data.nonce);
    assert.deepEqual(recoveredKey, packKeyBuf);
    const sigOk = crypto.verify(
        null,
        Buffer.from(regSc.data.licensePayloadB64, 'utf8'),
        licenseEdPub,
        Buffer.from(regSc.data.licenseSigB64, 'base64url')
    );
    assert.equal(sigOk, true);
    const licJson = JSON.parse(Buffer.from(regSc.data.licensePayloadB64, 'base64url').toString('utf8'));
    assert.equal(licJson.unl, true);
    assert.equal(licJson.exp, null);
    assert.equal(licJson.ttlH, 0);
    assert.equal(licJson.sv, 1);

    // Login on TomPED web with account created in ScoraPED!
    const webLogin = await req('/api/auth/login', {
        method: 'POST',
        body: { email: 'camila.scora@test.local', password: 'senhaSegura123' }
    });
    assert.equal(webLogin.status, 200);
    assert.equal(webLogin.data.user.crm, '12345');

    // 2. Register via TomPED web (/api/auth/register) -> works on ScoraPED apk-1!
    const webReg = await req('/api/auth/register', {
        method: 'POST',
        body: {
            roleType: 'student',
            name: 'Acad. Joao Ped',
            email: 'joao.web@test.local',
            phone: '(85) 98888-1122',
            password: 'senhaSegura123',
            matricula: '20240011',
            institution: 'UFC',
            lgpdAccepted: true
        }
    });
    assert.equal(webReg.status, 201);

    const chlWebUser = await req('/api/scoraped/challenge', { method: 'POST', body: { action: 'login' } });
    const attWebUser = buildAttestPayload(makeDevice('P_WEB'), chlWebUser.data.nonce, 'login');
    const scWebLogin = await req('/api/scoraped/login', {
        method: 'POST',
        body: {
            ...attWebUser.fields,
            email: 'joao.web@test.local',
            password: 'senhaSegura123'
        }
    });
    assert.equal(scWebLogin.status, 200);
    assert.equal(scWebLogin.data.user.roleType, 'student');

    // 3. Anti-tamper checks: emulator/Frida flags != 0, re-signed cert, wrong HMAC, replay nonce
    const chlBad1 = await req('/api/scoraped/challenge', { method: 'POST', body: { action: 'login' } });
    const attFlags = buildAttestPayload(phone1, chlBad1.data.nonce, 'login', { flags: 4 });
    const resFlags = await req('/api/scoraped/login', {
        method: 'POST',
        body: { ...attFlags.fields, email: 'camila.scora@test.local', password: 'senhaSegura123' }
    });
    assert.equal(resFlags.status, 403);
    assert.equal(resFlags.data.code, 'APP_INTEGRITY_FAILED');

    // Nonce replay blocked!
    const resReplay = await req('/api/scoraped/login', {
        method: 'POST',
        body: { ...attFlags.fields, email: 'camila.scora@test.local', password: 'senhaSegura123' }
    });
    assert.equal(resReplay.status, 400);
    assert.equal(resReplay.data.code, 'CHALLENGE_EXPIRED');

    // Wrong signing certificate rejected!
    const chlBad2 = await req('/api/scoraped/challenge', { method: 'POST', body: { action: 'login' } });
    const attCert = buildAttestPayload(phone1, chlBad2.data.nonce, 'login', { certSha256: 'ff'.repeat(32) });
    const resCert = await req('/api/scoraped/login', {
        method: 'POST',
        body: { ...attCert.fields, email: 'camila.scora@test.local', password: 'senhaSegura123' }
    });
    assert.equal(resCert.status, 403);
    assert.equal(resCert.data.code, 'APP_SIGNATURE_MISMATCH');

    // 4. Strict 1-device rule + eviction + switch quota
    const phone2 = makeDevice('P2');
    const chlP2 = await req('/api/scoraped/challenge', { method: 'POST', body: { action: 'login' } });
    const attP2 = buildAttestPayload(phone2, chlP2.data.nonce, 'login');
    const p2Deny = await req('/api/scoraped/login', {
        method: 'POST',
        body: { ...attP2.fields, email: 'camila.scora@test.local', password: 'senhaSegura123', forceSwitch: false }
    });
    assert.equal(p2Deny.status, 409);
    assert.equal(p2Deny.data.code, 'DEVICE_LIMIT_REACHED');

    // Switch confirmed -> P2 takes over, P1 session immediately revoked!
    const chlP2Switch = await req('/api/scoraped/challenge', { method: 'POST', body: { action: 'login' } });
    const attP2Switch = buildAttestPayload(phone2, chlP2Switch.data.nonce, 'login');
    const p2Allow = await req('/api/scoraped/login', {
        method: 'POST',
        body: { ...attP2Switch.fields, email: 'camila.scora@test.local', password: 'senhaSegura123', forceSwitch: true }
    });
    assert.equal(p2Allow.status, 200);
    assert.equal(p2Allow.data.switchedDevice, true);
    assert.equal(p2Allow.data.device.sessionVersion, 2);

    // P1 refreshes -> gets 401 DEVICE_REVOKED!
    const chlP1Ref = await req('/api/scoraped/challenge', { method: 'POST', body: { action: 'refresh' } });
    const attP1Ref = buildAttestPayload(phone1, chlP1Ref.data.nonce, 'refresh');
    const p1Revoked = await req('/api/scoraped/refresh', {
        method: 'POST',
        token: regSc.data.token,
        body: attP1Ref.fields
    });
    assert.equal(p1Revoked.status, 401);
    assert.equal(p1Revoked.data.code, 'DEVICE_REVOKED');

    // Immediate switch to P3 within 48h is blocked by 48h cooldown!
    const phone3 = makeDevice('P3');
    const chlP3Cooldown = await req('/api/scoraped/challenge', { method: 'POST', body: { action: 'login' } });
    const attP3Cooldown = buildAttestPayload(phone3, chlP3Cooldown.data.nonce, 'login');
    const p3Blocked = await req('/api/scoraped/login', {
        method: 'POST',
        body: { ...attP3Cooldown.fields, email: 'camila.scora@test.local', password: 'senhaSegura123', forceSwitch: true }
    });
    assert.equal(p3Blocked.status, 429);
    assert.equal(p3Blocked.data.code, 'DEVICE_SWITCH_COOLDOWN');
    assert.ok(p3Blocked.data.retryAfterSeconds > 47 * 3600);

    // After 48h elapse, switching again is permitted!
    await query(`UPDATE scoraped_devices SET last_switch_at = NOW() - INTERVAL '49 hours' WHERE user_id = $1`, [regSc.data.user.id]);
    const chlP3Ok = await req('/api/scoraped/challenge', { method: 'POST', body: { action: 'login' } });
    const attP3Ok = buildAttestPayload(phone3, chlP3Ok.data.nonce, 'login');
    const p3Allow = await req('/api/scoraped/login', {
        method: 'POST',
        body: { ...attP3Ok.fields, email: 'camila.scora@test.local', password: 'senhaSegura123', forceSwitch: true }
    });
    assert.equal(p3Allow.status, 200);
    assert.equal(p3Allow.data.device.sessionVersion, 3);

    // 5. Server-controlled billing switch (free unlimited now -> paid later without APK edit, bidirectional!)
    await query(`UPDATE scoraped_config SET require_paid = TRUE, offline_hours = 48 WHERE id = 'default'`);

    // Unpaid user gets 402 PAYMENT_REQUIRED with NO pack key & NO license
    const chlUnpaid = await req('/api/scoraped/challenge', { method: 'POST', body: { action: 'refresh' } });
    const attUnpaid = buildAttestPayload(phone3, chlUnpaid.data.nonce, 'refresh');
    const resUnpaid = await req('/api/scoraped/refresh', {
        method: 'POST',
        token: p3Allow.data.token,
        body: attUnpaid.fields
    });
    assert.equal(resUnpaid.status, 402);
    assert.equal(resUnpaid.data.code, 'PAYMENT_REQUIRED');
    assert.equal(resUnpaid.data.wrappedPackKey, undefined);

    // User pays TomPED -> immediately unlocks ScoraPED apk-1 (and obeys server offline_hours=48 when configured)!
    await query(`UPDATE users SET plan_tier = 'monthly', subscription_status = 'active' WHERE id = $1`, [regSc.data.user.id]);
    const chlPaid = await req('/api/scoraped/challenge', { method: 'POST', body: { action: 'refresh' } });
    const attPaid = buildAttestPayload(phone3, chlPaid.data.nonce, 'refresh');
    const resPaid = await req('/api/scoraped/refresh', {
        method: 'POST',
        token: p3Allow.data.token,
        body: attPaid.fields
    });
    assert.equal(resPaid.status, 200);
    assert.equal(resPaid.data.billing.requirePaid, true);
    assert.equal(resPaid.data.billing.hasPaidAccess, true);
    assert.equal(resPaid.data.device.unlimited, false);
    assert.equal(resPaid.data.device.offlineHours, 48);
    assert.ok(resPaid.data.wrappedPackKey.ctB64);

    // Reset default cleanly
    await query(`UPDATE scoraped_config SET require_paid = FALSE, offline_hours = 0 WHERE id = 'default'`);

    // User with scoraped_subscriptions (joao) -> immediately unlocks BOTH ScoraPED AND TomPED web!
    await query(
        `INSERT INTO scoraped_subscriptions (id, user_id, plan_tier, status, current_period_end)
         VALUES ($1, $2, 'annual', 'active', NOW() + INTERVAL '30 days')`,
        [crypto.randomUUID(), scWebLogin.data.user.id]
    );
    const webAfterScoraPay = await req('/api/auth/me', { token: webReg.data.token });
    assert.equal(webAfterScoraPay.status, 200);
    assert.equal(webAfterScoraPay.data.user.planTier, 'annual');

    // Reset default require_paid = FALSE cleanly
    await query(`UPDATE scoraped_config SET require_paid = FALSE WHERE id = 'default'`);
});
