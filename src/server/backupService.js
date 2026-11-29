const crypto = require('crypto');
const { buildActorSnapshot, formatActorCredentials } = require('./auth');
const { encryptText, decryptText, encryptJson } = require('./cryptoStore');

function sanitizeSnapshotUser(user = {}) {
    return {
        id: user.id || null,
        name: decryptText(user.name) || '',
        email: decryptText(user.email) || '',
        phone: decryptText(user.phone) || '',
        roleType: user.roleType || user.role_type || '',
        crm: decryptText(user.crm) || null,
        crmUf: user.crmUf || user.crm_uf || null,
        rqe: decryptText(user.rqe) || null,
        matricula: decryptText(user.matricula) || null,
        institution: decryptText(user.institution) || null,
        coren: decryptText(user.coren) || null,
        corenUf: user.corenUf || user.coren_uf || null,
        planTier: user.planTier || user.plan_tier || 'free'
    };
}

/**
 * Grava cópia imutável (append-only) de toda ação e estado completo no banco Neon.
 * Nunca armazena senha ou password_hash.
 */
async function recordBackupSnapshot(executor, {
    actor,
    eventCategory,
    action,
    entityType,
    entityId,
    groupId = null,
    groupName = '',
    patientId = null,
    patientName = '',
    leito = '',
    snapshotData = {},
    req = null,
    occurredAt = null
}) {
    const cleanActor = sanitizeSnapshotUser(actor);
    const actorSnapshot = {
        ...buildActorSnapshot(cleanActor),
        email: cleanActor.email,
        phone: cleanActor.phone,
        planTier: cleanActor.planTier
    };
    const credentials = formatActorCredentials(cleanActor);
    const clientIp = req?.ip || null;
    const userAgent = req?.get ? String(req.get('user-agent') || '').slice(0, 300) : null;
    const ts = occurredAt ? new Date(occurredAt).toISOString() : new Date().toISOString();

    await executor.query(
        `INSERT INTO activity_backups (
            id, actor_user_id, actor_name, actor_email, actor_phone, actor_credentials, actor_snapshot,
            event_category, action, entity_type, entity_id,
            group_id, group_name, patient_id, patient_name, leito,
            snapshot_data, client_ip, user_agent, occurred_at
         ) VALUES (
            $1, $2, $3, $4, $5, $6, $7::jsonb,
            $8, $9, $10, $11,
            $12, $13, $14, $15, $16,
            $17::jsonb, $18, $19, $20
         )`,
        [
            crypto.randomUUID(),
            cleanActor.id || String(entityId),
            encryptText(cleanActor.name || ''),
            encryptText(cleanActor.email || ''),
            encryptText(cleanActor.phone || ''),
            encryptText(credentials || ''),
            encryptJson(actorSnapshot),
            eventCategory,
            action,
            entityType,
            String(entityId),
            groupId || null,
            encryptText(groupName || ''),
            patientId || null,
            encryptText(patientName || ''),
            encryptText(leito || ''),
            encryptJson(snapshotData || {}),
            clientIp,
            userAgent,
            ts
        ]
    );
}

module.exports = {
    sanitizeSnapshotUser,
    recordBackupSnapshot
};
