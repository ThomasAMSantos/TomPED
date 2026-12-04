const crypto = require('crypto');
const express = require('express');
const { query, withTransaction } = require('../db');
const { requireAuth, formatActorCredentials } = require('../auth');
const { getPlan, hasReachedLimit, getEffectiveMemberClinicalLimits } = require('../plans');
const { safeTimezone } = require('../clinical');
const { decryptText } = require('../cryptoStore');
const { recordBackupSnapshot } = require('../backupService');
const { syncExpiredSubscriptionForUser } = require('../planLifecycle');

const router = express.Router();

async function getOwnerProSeatUsers(executor, ownerId) {
    const { rows } = await executor.query(
        `SELECT gm.user_id, gm.group_id, g.name AS group_name
         FROM group_memberships gm
         JOIN groups g ON g.id = gm.group_id
         WHERE g.owner_id = $1
           AND g.deleted_at IS NULL
           AND gm.status = 'active'
           AND gm.member_role != 'owner'
           AND gm.pro_unlimited_access = TRUE`,
        [ownerId]
    );
    const distinctUserIds = [...new Set(rows.map((r) => r.user_id))];
    return { rows, distinctUserIds, totalUsed: distinctUserIds.length };
}

async function countGroupSeatUsage(executor, groupId) {
    const res = await executor.query(
        `SELECT
            COUNT(*) FILTER (WHERE status = 'active')::int AS active_count,
            COUNT(*) FILTER (WHERE status IN ('active', 'pending'))::int AS reserved_count
         FROM group_memberships
         WHERE group_id = $1`,
        [groupId]
    );
    return res.rows[0] || { active_count: 0, reserved_count: 0 };
}

async function getActiveMembership(groupId, userId) {
    const { rows } = await query(
        `SELECT gm.*, g.name AS group_name, g.hospital_name, g.sector_type, g.owner_id,
                g.timezone, g.plan_tier, g.require_invite_approval
         FROM group_memberships gm
         JOIN groups g ON g.id = gm.group_id
         WHERE gm.group_id = $1 AND gm.user_id = $2 AND gm.status = 'active' AND g.deleted_at IS NULL
         LIMIT 1`,
        [groupId, userId]
    );
    const membership = rows[0] || null;
    if (membership && membership.plan_tier && membership.plan_tier !== 'free' && membership.owner_id) {
        const sync = await syncExpiredSubscriptionForUser(membership.owner_id);
        if (sync.expired) {
            membership.plan_tier = 'free';
            membership.pro_unlimited_access = false;
        }
    }
    return membership;
}

function canManageGroup(membership, user) {
    if (!membership) return false;
    return membership.member_role === 'owner' || (membership.member_role === 'doctor' && user.roleType === 'doctor');
}

router.get('/groups', requireAuth, async (req, res, next) => {
    try {
        const { rows } = await query(
            `SELECT g.*, gm.member_role, gm.status AS membership_status, gm.joined_at,
                    u.name AS owner_name, u.crm AS owner_crm, u.crm_uf AS owner_crm_uf, u.rqe AS owner_rqe,
                    (SELECT COUNT(*)::int FROM patients p WHERE p.group_id = g.id AND p.status = 'internado') AS active_patients_count,
                    (SELECT COUNT(*)::int FROM group_memberships m2 WHERE m2.group_id = g.id AND m2.status = 'active') AS members_count,
                    (SELECT COUNT(*)::int FROM group_memberships m3 WHERE m3.group_id = g.id AND m3.status = 'pending') AS pending_members_count,
                    (SELECT COUNT(*)::int FROM evolutions e WHERE e.group_id = g.id AND e.review_status = 'pending_review') AS pending_reviews_count
             FROM group_memberships gm
             JOIN groups g ON g.id = gm.group_id
             JOIN users u ON u.id = g.owner_id
             WHERE gm.user_id = $1 AND gm.status IN ('active', 'pending') AND g.deleted_at IS NULL
             ORDER BY g.created_at DESC`,
            [req.user.id]
        );

        const paidOwners = [...new Set(rows.filter((r) => r.plan_tier && r.plan_tier !== 'free').map((r) => r.owner_id))];
        const expiredOwners = new Set();
        for (const ownerId of paidOwners) {
            const sync = await syncExpiredSubscriptionForUser(ownerId, req);
            if (sync.expired) expiredOwners.add(ownerId);
        }

        const groups = rows.map((r) => {
            const effectivePlanTier = expiredOwners.has(r.owner_id) ? 'free' : r.plan_tier;
            return {
                id: r.id,
                name: r.name,
                hospitalName: r.hospital_name,
                sectorType: r.sector_type,
                ownerId: r.owner_id,
                ownerName: decryptText(r.owner_name),
                ownerCredentials: formatActorCredentials({
                    roleType: 'doctor',
                    crm: decryptText(r.owner_crm),
                    crmUf: r.owner_crm_uf,
                    rqe: decryptText(r.owner_rqe)
                }),
                timezone: r.timezone,
                planTier: effectivePlanTier,
                requireInviteApproval: r.require_invite_approval,
                memberRole: r.member_role,
                isOwner: r.owner_id === req.user.id,
                membershipStatus: r.membership_status,
                joinedAt: r.joined_at,
                activePatientsCount: r.active_patients_count,
                membersCount: r.members_count,
                pendingMembersCount: r.pending_members_count,
                pendingReviewsCount: r.pending_reviews_count,
                limits: getPlan(effectivePlanTier)
            };
        });

        res.json({ groups });
    } catch (err) {
        next(err);
    }
});

router.post('/groups', requireAuth, async (req, res, next) => {
    try {
        if (req.user.roleType !== 'doctor') {
            return res.status(403).json({
                error: 'Apenas médicos com CRM cadastrado podem criar grupos/enfermarias e gerar links de convite.'
            });
        }

        const name = String(req.body.name || '').trim();
        const hospitalName = String(req.body.hospitalName || '').trim();
        const sectorType = String(req.body.sectorType || 'alojamento_conjunto').trim();
        const timezone = safeTimezone(req.body.timezone);
        const requireInviteApproval = Boolean(req.body.requireInviteApproval);

        if (name.length < 3) {
            return res.status(400).json({ error: 'Informe um nome para o grupo/setor (mínimo 3 caracteres).' });
        }

        const plan = getPlan(req.user.planTier);
        const ownedRes = await query('SELECT COUNT(*)::int AS total FROM groups WHERE owner_id = $1 AND deleted_at IS NULL', [req.user.id]);
        const ownedTotal = ownedRes.rows[0]?.total || 0;
        if (hasReachedLimit(ownedTotal, plan.maxOwnedGroups)) {
            return res.status(402).json({
                error: `Seu plano (${plan.name}) permite até ${plan.maxOwnedGroups} grupo(s) próprios. Faça upgrade para criar mais unidades.`,
                code: 'PLAN_LIMIT_REACHED'
            });
        }

        const groupId = crypto.randomUUID();
        const membershipId = crypto.randomUUID();

        const created = await withTransaction(async (tx) => {
            const { rows } = await tx.query(
                `INSERT INTO groups (id, name, hospital_name, sector_type, owner_id, timezone, plan_tier, require_invite_approval)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                 RETURNING *`,
                [groupId, name, hospitalName, sectorType, req.user.id, timezone, req.user.planTier || 'free', requireInviteApproval]
            );
            await tx.query(
                `INSERT INTO group_memberships (id, group_id, user_id, member_role, status)
                 VALUES ($1, $2, $3, 'owner', 'active')`,
                [membershipId, groupId, req.user.id]
            );
            await recordBackupSnapshot(tx, {
                actor: req.user,
                eventCategory: 'group',
                action: 'GROUP_CREATE',
                entityType: 'group',
                entityId: groupId,
                groupId,
                groupName: name,
                snapshotData: {
                    group: rows[0],
                    ownerMembershipId: membershipId
                },
                req
            });
            return rows[0];
        });

        res.status(201).json({
            group: {
                id: created.id,
                name: created.name,
                hospitalName: created.hospital_name,
                sectorType: created.sector_type,
                timezone: created.timezone,
                planTier: created.plan_tier,
                requireInviteApproval: created.require_invite_approval,
                memberRole: 'owner',
                membershipStatus: 'active'
            }
        });
    } catch (err) {
        next(err);
    }
});

router.get('/groups/:groupId', requireAuth, async (req, res, next) => {
    try {
        const membership = await getActiveMembership(req.params.groupId, req.user.id);
        if (!membership) {
            return res.status(403).json({ error: 'Você não tem acesso ativo a este grupo.' });
        }

        const membersRes = await query(
            `SELECT gm.id, gm.member_role, gm.status, gm.pro_unlimited_access, gm.joined_at,
                    u.id AS user_id, u.name, u.email, u.role_type,
                    u.crm, u.crm_uf, u.rqe, u.matricula, u.institution, u.coren, u.coren_uf
             FROM group_memberships gm
             JOIN users u ON u.id = gm.user_id
             WHERE gm.group_id = $1 AND gm.status != 'revoked'
             ORDER BY
                CASE gm.member_role WHEN 'owner' THEN 1 WHEN 'doctor' THEN 2 WHEN 'nurse' THEN 3 ELSE 4 END,
                gm.joined_at ASC`,
            [req.params.groupId]
        );

        const members = membersRes.rows.map((m) => ({
            membershipId: m.id,
            userId: m.user_id,
            name: decryptText(m.name),
            email: decryptText(m.email),
            roleType: m.role_type,
            memberRole: m.member_role,
            status: m.status,
            proUnlimitedAccess: Boolean(m.pro_unlimited_access),
            joinedAt: m.joined_at,
            credentials: formatActorCredentials({
                roleType: m.role_type,
                crm: decryptText(m.crm),
                crmUf: m.crm_uf,
                rqe: decryptText(m.rqe),
                matricula: decryptText(m.matricula),
                institution: decryptText(m.institution),
                coren: decryptText(m.coren),
                corenUf: m.coren_uf
            })
        }));

        let invites = [];
        if (canManageGroup(membership, req.user)) {
            const invitesRes = await query(
                `SELECT i.*, u.name AS created_by_name
                 FROM group_invites i
                 JOIN users u ON u.id = i.created_by
                 WHERE i.group_id = $1 AND i.is_active = TRUE
                 ORDER BY i.created_at DESC`,
                [req.params.groupId]
            );
            invites = invitesRes.rows.map((i) => ({
                id: i.id,
                token: i.token,
                assignedRole: i.assigned_role,
                label: i.label,
                maxUses: i.max_uses,
                usesCount: i.uses_count,
                expiresAt: i.expires_at,
                createdByName: decryptText(i.created_by_name),
                createdAt: i.created_at
            }));
        }

        const groupPlan = getPlan(membership.plan_tier);
        let proSeatUsage = null;
        if (membership.plan_tier === 'pro') {
            const seatInfo = await getOwnerProSeatUsers({ query }, membership.owner_id);
            const inThisGroup = new Set(members.filter((m) => m.status === 'active' && m.proUnlimitedAccess).map((m) => m.userId));
            const inOtherGroups = seatInfo.distinctUserIds.filter((uid) => !inThisGroup.has(uid)).length;
            proSeatUsage = {
                used: seatInfo.totalUsed,
                max: groupPlan.maxProUnlimitedMembers,
                inOtherGroups
            };
        }

        res.json({
            group: {
                id: membership.group_id,
                name: membership.group_name,
                hospitalName: membership.hospital_name,
                sectorType: membership.sector_type,
                ownerId: membership.owner_id,
                timezone: membership.timezone,
                planTier: membership.plan_tier,
                requireInviteApproval: membership.require_invite_approval,
                memberRole: membership.member_role,
                isOwner: membership.owner_id === req.user.id,
                canManage: canManageGroup(membership, req.user),
                myClinicalLimits: getEffectiveMemberClinicalLimits(membership),
                proSeatUsage,
                limits: groupPlan
            },
            members,
            invites
        });
    } catch (err) {
        next(err);
    }
});

router.post('/groups/:groupId/invites', requireAuth, async (req, res, next) => {
    try {
        const membership = await getActiveMembership(req.params.groupId, req.user.id);
        if (!canManageGroup(membership, req.user)) {
            return res.status(403).json({ error: 'Apenas médicos responsáveis pelo grupo podem gerar links de convite.' });
        }

        const plan = getPlan(membership.plan_tier);
        const seats = await countGroupSeatUsage({ query }, req.params.groupId);
        if (hasReachedLimit(seats.active_count, plan.maxMembersPerGroup)) {
            return res.status(402).json({
                error: `Este grupo atingiu o limite de ${plan.maxMembersPerGroup} pessoas do plano ${plan.name}. Remova membros inativos ou faça upgrade.`,
                code: 'PLAN_LIMIT_REACHED'
            });
        }

        const assignedRole = String(req.body.assignedRole || 'student').trim();
        if (!['student', 'doctor', 'nurse'].includes(assignedRole)) {
            return res.status(400).json({ error: 'Papel do convite inválido.' });
        }

        const label = String(req.body.label || '').trim();
        const expiresInDays = Number(req.body.expiresInDays || 7);
        const maxUses = req.body.maxUses ? Number(req.body.maxUses) : null;

        if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) {
            return res.status(400).json({ error: 'Limite de usos deve ser um número inteiro positivo.' });
        }

        const expiresAt = expiresInDays > 0
            ? new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000).toISOString()
            : null;
        const token = crypto.randomBytes(16).toString('base64url');
        const inviteId = crypto.randomUUID();

        const { rows } = await query(
            `INSERT INTO group_invites (id, group_id, token, created_by, assigned_role, label, max_uses, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING *`,
            [inviteId, req.params.groupId, token, req.user.id, assignedRole, label, maxUses, expiresAt]
        );

        const inv = rows[0];
        await recordBackupSnapshot({ query }, {
            actor: req.user,
            eventCategory: 'team',
            action: 'INVITE_CREATE',
            entityType: 'invite',
            entityId: inv.id,
            groupId: membership.group_id,
            groupName: membership.group_name,
            snapshotData: {
                assignedRole,
                label,
                maxUses,
                expiresAt
            },
            req
        });
        res.status(201).json({
            invite: {
                id: inv.id,
                token: inv.token,
                assignedRole: inv.assigned_role,
                label: inv.label,
                maxUses: inv.max_uses,
                usesCount: inv.uses_count,
                expiresAt: inv.expires_at,
                createdAt: inv.created_at
            }
        });
    } catch (err) {
        next(err);
    }
});

router.delete('/groups/:groupId/invites/:inviteId', requireAuth, async (req, res, next) => {
    try {
        const membership = await getActiveMembership(req.params.groupId, req.user.id);
        if (!canManageGroup(membership, req.user)) {
            return res.status(403).json({ error: 'Sem permissão para revogar convites.' });
        }

        await query(
            'UPDATE group_invites SET is_active = FALSE WHERE id = $1 AND group_id = $2',
            [req.params.inviteId, req.params.groupId]
        );
        await recordBackupSnapshot({ query }, {
            actor: req.user,
            eventCategory: 'team',
            action: 'INVITE_REVOKE',
            entityType: 'invite',
            entityId: req.params.inviteId,
            groupId: membership.group_id,
            groupName: membership.group_name,
            snapshotData: { inviteId: req.params.inviteId },
            req
        });
        res.json({ ok: true });
    } catch (err) {
        next(err);
    }
});

router.get('/invites/:token', async (req, res, next) => {
    try {
        const { rows } = await query(
            `SELECT i.*, g.name AS group_name, g.hospital_name, g.sector_type, g.require_invite_approval, g.plan_tier AS group_plan_tier, g.deleted_at AS group_deleted_at,
                    u.name AS creator_name, u.crm AS creator_crm, u.crm_uf AS creator_crm_uf, u.rqe AS creator_rqe
             FROM group_invites i
             JOIN groups g ON g.id = i.group_id
             JOIN users u ON u.id = i.created_by
             WHERE i.token = $1
             LIMIT 1`,
            [req.params.token]
        );

        if (rows.length === 0) {
            return res.status(404).json({ error: 'Link de convite não encontrado.' });
        }

        const inv = rows[0];
        const plan = getPlan(inv.group_plan_tier);
        const seats = await countGroupSeatUsage({ query }, inv.group_id);
        const membersLimitReached = hasReachedLimit(seats.reserved_count, plan.maxMembersPerGroup);
        const groupDeleted = Boolean(inv.group_deleted_at);
        const expired = inv.expires_at && new Date(inv.expires_at) <= new Date();
        const limitReached = inv.max_uses !== null && inv.uses_count >= inv.max_uses;
        const valid = !groupDeleted && Boolean(inv.is_active) && !expired && !limitReached && !membersLimitReached;

        res.json({
            invite: {
                token: inv.token,
                groupId: inv.group_id,
                groupName: inv.group_name,
                hospitalName: inv.hospital_name,
                sectorType: inv.sector_type,
                assignedRole: inv.assigned_role,
                label: inv.label,
                requiresApproval: inv.require_invite_approval,
                creatorName: decryptText(inv.creator_name),
                creatorCredentials: formatActorCredentials({
                    roleType: 'doctor',
                    crm: decryptText(inv.creator_crm),
                    crmUf: inv.creator_crm_uf,
                    rqe: decryptText(inv.creator_rqe)
                }),
                valid,
                reason: groupDeleted
                    ? 'Este grupo foi excluído pelo responsável.'
                    : !inv.is_active
                        ? 'Convite revogado.'
                        : expired
                            ? 'Convite expirado.'
                            : limitReached
                                ? 'Limite de usos atingido.'
                                : membersLimitReached
                                    ? `Este grupo atingiu o limite de ${plan.maxMembersPerGroup} pessoas do plano ${plan.name}.`
                                    : null
            }
        });
    } catch (err) {
        next(err);
    }
});

router.post('/invites/:token/accept', requireAuth, async (req, res, next) => {
    try {
        const result = await withTransaction(async (tx) => {
            const { rows } = await tx.query(
                `SELECT i.*, g.name AS group_name, g.require_invite_approval, g.plan_tier AS group_plan_tier, g.deleted_at AS group_deleted_at
                 FROM group_invites i
                 JOIN groups g ON g.id = i.group_id
                 WHERE i.token = $1
                 LIMIT 1`,
                [req.params.token]
            );

            if (rows.length === 0) {
                return { statusCode: 404, error: 'Convite não encontrado.' };
            }

            const inv = rows[0];
            if (inv.group_deleted_at) {
                return { statusCode: 410, error: 'Este grupo foi excluído pelo responsável.' };
            }
            if (!inv.is_active) {
                return { statusCode: 410, error: 'Este link de convite foi revogado pelo médico responsável.' };
            }
            if (inv.expires_at && new Date(inv.expires_at) <= new Date()) {
                return { statusCode: 410, error: 'Este link de convite expirou.' };
            }
            if (inv.max_uses !== null && inv.uses_count >= inv.max_uses) {
                return { statusCode: 410, error: 'Este link de convite atingiu o limite máximo de usos.' };
            }

            if (inv.assigned_role === 'doctor' && req.user.roleType !== 'doctor') {
                return { statusCode: 403, error: 'Este convite é exclusivo para médicos com CRM cadastrado.' };
            }
            if (inv.assigned_role === 'nurse' && req.user.roleType === 'student') {
                return { statusCode: 403, error: 'Este convite é exclusivo para enfermeiros ou médicos.' };
            }

            const existingMem = await tx.query(
                'SELECT * FROM group_memberships WHERE group_id = $1 AND user_id = $2 LIMIT 1',
                [inv.group_id, req.user.id]
            );

            if (existingMem.rows.length > 0 && existingMem.rows[0].status === 'active') {
                return {
                    statusCode: 200,
                    data: {
                        groupId: inv.group_id,
                        groupName: inv.group_name,
                        status: 'active',
                        alreadyMember: true
                    }
                };
            }

            const targetRole = req.user.roleType === 'student' ? 'student' : inv.assigned_role;
            const targetStatus = inv.require_invite_approval ? 'pending' : 'active';
            const existingStatus = existingMem.rows[0]?.status;
            const alreadyOccupiesSeat = existingStatus === 'active' || (existingStatus === 'pending' && targetStatus === 'pending');

            if (!alreadyOccupiesSeat) {
                const plan = getPlan(inv.group_plan_tier);
                const seats = await countGroupSeatUsage(tx, inv.group_id);
                if (hasReachedLimit(seats.reserved_count, plan.maxMembersPerGroup)) {
                    return {
                        statusCode: 402,
                        code: 'PLAN_LIMIT_REACHED',
                        error: `Este grupo atingiu o limite de ${plan.maxMembersPerGroup} pessoas do plano ${plan.name}. Solicite ao responsável fazer upgrade.`
                    };
                }
            }

            let membershipId;
            if (existingMem.rows.length > 0) {
                membershipId = existingMem.rows[0].id;
                await tx.query(
                    'UPDATE group_memberships SET member_role = $1, status = $2, joined_at = NOW() WHERE id = $3',
                    [targetRole, targetStatus, membershipId]
                );
            } else {
                membershipId = crypto.randomUUID();
                await tx.query(
                    `INSERT INTO group_memberships (id, group_id, user_id, member_role, status)
                     VALUES ($1, $2, $3, $4, $5)`,
                    [membershipId, inv.group_id, req.user.id, targetRole, targetStatus]
                );
            }

            await tx.query('UPDATE group_invites SET uses_count = uses_count + 1 WHERE id = $1', [inv.id]);

            await recordBackupSnapshot(tx, {
                actor: req.user,
                eventCategory: 'team',
                action: 'MEMBER_JOIN',
                entityType: 'membership',
                entityId: membershipId,
                groupId: inv.group_id,
                groupName: inv.group_name,
                snapshotData: {
                    membershipId,
                    memberRole: targetRole,
                    status: targetStatus,
                    inviteId: inv.id
                },
                req
            });

            return {
                statusCode: 200,
                data: {
                    groupId: inv.group_id,
                    groupName: inv.group_name,
                    status: targetStatus,
                    memberRole: targetRole,
                    alreadyMember: false
                }
            };
        });

        if (result.error) {
            return res.status(result.statusCode).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        res.json(result.data);
    } catch (err) {
        next(err);
    }
});

router.patch('/groups/:groupId/members/:membershipId', requireAuth, async (req, res, next) => {
    try {
        const membership = await getActiveMembership(req.params.groupId, req.user.id);
        if (!canManageGroup(membership, req.user)) {
            return res.status(403).json({ error: 'Apenas médicos responsáveis podem gerenciar membros.' });
        }

        const hasProToggle = req.body.proUnlimitedAccess !== undefined;
        if (hasProToggle && membership.owner_id !== req.user.id) {
            return res.status(403).json({ error: 'Somente o criador do grupo pode escolher quais membros têm acesso Pro ilimitado.' });
        }

        const result = await withTransaction(async (tx) => {
            const targetRes = await tx.query(
                'SELECT * FROM group_memberships WHERE id = $1 AND group_id = $2 LIMIT 1',
                [req.params.membershipId, req.params.groupId]
            );
            if (targetRes.rows.length === 0) {
                return { statusCode: 404, error: 'Membro não encontrado.' };
            }
            const target = targetRes.rows[0];
            if (target.member_role === 'owner') {
                return { statusCode: 400, error: 'O criador do grupo não pode ser alterado ou removido.' };
            }

            const nextStatus = req.body.status || target.status;
            if (!['active', 'pending', 'revoked'].includes(nextStatus)) {
                return { statusCode: 400, error: 'Status de membro inválido.' };
            }

            const plan = getPlan(membership.plan_tier);
            if (nextStatus === 'active' && target.status !== 'active') {
                const seats = await countGroupSeatUsage(tx, req.params.groupId);
                if (hasReachedLimit(seats.active_count, plan.maxMembersPerGroup)) {
                    return {
                        statusCode: 402,
                        code: 'PLAN_LIMIT_REACHED',
                        error: `Este grupo atingiu o limite de ${plan.maxMembersPerGroup} pessoas ativas no plano ${plan.name}. Faça upgrade ou remova outro membro antes de aprovar.`
                    };
                }
            }

            let nextProAccess = nextStatus === 'revoked' ? false : Boolean(target.pro_unlimited_access);
            if (hasProToggle) {
                const requestedPro = Boolean(req.body.proUnlimitedAccess);
                if (requestedPro) {
                    if (membership.plan_tier !== 'pro') {
                        return {
                            statusCode: 400,
                            error: 'A escolha de até 2 membros com acesso ilimitado é exclusiva do plano Médico / Preceptor Pro.'
                        };
                    }
                    if (nextStatus !== 'active') {
                        return {
                            statusCode: 400,
                            error: 'Apenas membros ativos podem receber o acesso Pro ilimitado.'
                        };
                    }
                    const proSeats = await getOwnerProSeatUsers(tx, membership.owner_id);
                    const alreadyHasSeat = proSeats.distinctUserIds.includes(target.user_id);
                    if (!alreadyHasSeat && hasReachedLimit(proSeats.totalUsed, plan.maxProUnlimitedMembers)) {
                        return {
                            statusCode: 402,
                            code: 'PLAN_LIMIT_REACHED',
                            error: `Limite de ${plan.maxProUnlimitedMembers} membros com acesso Pro ilimitado (contando todos os seus grupos) já atingido. Remova o acesso de alguém antes de escolher outra pessoa.`
                        };
                    }
                }
                nextProAccess = nextStatus === 'active' ? requestedPro : false;
            }

            await tx.query(
                'UPDATE group_memberships SET status = $1, pro_unlimited_access = $2 WHERE id = $3',
                [nextStatus, nextProAccess, target.id]
            );

            await recordBackupSnapshot(tx, {
                actor: req.user,
                eventCategory: 'team',
                action: hasProToggle && req.body.status === undefined ? 'MEMBER_PRO_SEAT_UPDATE' : 'MEMBER_STATUS_UPDATE',
                entityType: 'membership',
                entityId: target.id,
                groupId: membership.group_id,
                groupName: membership.group_name,
                snapshotData: {
                    targetMembershipId: target.id,
                    targetUserId: target.user_id,
                    status: { before: target.status, after: nextStatus },
                    proUnlimitedAccess: { before: Boolean(target.pro_unlimited_access), after: nextProAccess }
                },
                req
            });

            return { statusCode: 200, data: { ok: true, status: nextStatus, proUnlimitedAccess: nextProAccess } };
        });

        if (result.error) {
            return res.status(result.statusCode).json({
                error: result.error,
                ...(result.code ? { code: result.code } : {})
            });
        }
        res.json(result.data);
    } catch (err) {
        next(err);
    }
});

router.post('/groups/:groupId/leave', requireAuth, async (req, res, next) => {
    try {
        const membership = await getActiveMembership(req.params.groupId, req.user.id);
        if (!membership) {
            return res.status(403).json({ error: 'Você não tem participação ativa neste grupo.' });
        }
        if (membership.member_role === 'owner') {
            return res.status(400).json({ error: 'O criador do grupo não pode sair dele. Use "Excluir Grupo" se desejar arquivar o setor.' });
        }

        await query(
            "UPDATE group_memberships SET status = 'revoked', pro_unlimited_access = FALSE WHERE id = $1",
            [membership.id]
        );
        await recordBackupSnapshot({ query }, {
            actor: req.user,
            eventCategory: 'team',
            action: 'MEMBER_LEAVE',
            entityType: 'membership',
            entityId: membership.id,
            groupId: membership.group_id,
            groupName: membership.group_name,
            snapshotData: { previousRole: membership.member_role },
            req
        });

        res.json({ ok: true, message: 'Você saiu do grupo e liberou sua vaga na equipe.' });
    } catch (err) {
        next(err);
    }
});

router.delete('/groups/:groupId', requireAuth, async (req, res, next) => {
    try {
        const membership = await getActiveMembership(req.params.groupId, req.user.id);
        if (!membership) {
            return res.status(403).json({ error: 'Você não tem acesso ativo a este grupo.' });
        }

        if (membership.owner_id !== req.user.id) {
            return res.status(403).json({ error: 'Somente o criador do grupo pode excluí-lo.' });
        }

        await withTransaction(async (tx) => {
            await tx.query(
                `UPDATE groups
                 SET deleted_at = NOW(), deleted_by = $1, updated_at = NOW()
                 WHERE id = $2 AND deleted_at IS NULL`,
                [req.user.id, req.params.groupId]
            );
            await tx.query(
                'UPDATE group_invites SET is_active = FALSE WHERE group_id = $1 AND is_active = TRUE',
                [req.params.groupId]
            );
            await tx.query(
                'UPDATE group_memberships SET pro_unlimited_access = FALSE WHERE group_id = $1 AND pro_unlimited_access = TRUE',
                [req.params.groupId]
            );
            await recordBackupSnapshot(tx, {
                actor: req.user,
                eventCategory: 'group',
                action: 'GROUP_DELETE',
                entityType: 'group',
                entityId: membership.group_id,
                groupId: membership.group_id,
                groupName: membership.group_name,
                snapshotData: {
                    archivedForLgpd: true,
                    hospitalName: membership.hospital_name,
                    sectorType: membership.sector_type
                },
                req
            });
        });

        res.json({
            ok: true,
            preservedForLgpd: true,
            message: 'Grupo excluído da visualização ativa. Histórico mantido no servidor conforme LGPD.'
        });
    } catch (err) {
        next(err);
    }
});

module.exports = {
    router,
    getActiveMembership,
    canManageGroup
};
