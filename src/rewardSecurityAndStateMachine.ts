/**
 * Server-Side Authentication, RBAC, PDPA Data Minimization, and 12/19-Step State Machine
 * for Med NU Research Reward System (iram-reward-system) on Cloudflare Workers + D1.
 */

export type RewardRole = 'researcher' | 'dept_secretary' | 'coordinator' | 'finance' | 'executive' | 'admin';

export type ApplicationStatus =
  | 'draft'
  | 'trash'
  | 'submitted'
  | 'staff_verified'
  | 'researcher_signed'
  | 'admin_review'
  | 'budget_verified'
  | 'dean_approved'
  | 'finance_processing'
  | 'paid'
  | 'closed'
  | 'rejected';

export interface VerifiedUserActor {
  id: string;
  name: string;
  email: string;
  department: string;
  primaryRole: RewardRole;
  roles: RewardRole[];
  status: 'active' | 'suspended';
}

export interface RewardAuthContext {
  realActor: VerifiedUserActor;
  effectiveUser: VerifiedUserActor;
  effectiveRole: RewardRole;
  isImpersonating: boolean;
}

export type AuthResolutionResult =
  | { authenticated: true; context: RewardAuthContext }
  | { authenticated: false; status: 401 | 403; error: string };

const FIREBASE_PROJECT_ID = 'iram-services';
const FIREBASE_ISSUER = `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`;
const GOOGLE_SECURETOKEN_JWK_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

interface CachedJwks {
  keys: JsonWebKey[];
  expiresAt: number;
}

let jwksCache: CachedJwks | null = null;

function base64UrlToUint8Array(b64url: string): Uint8Array {
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64url.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeJwtJson(segment: string): any {
  const bytes = base64UrlToUint8Array(segment);
  const text = new TextDecoder().decode(bytes);
  return JSON.parse(text);
}

async function getFirebasePublicJwks(forceRefresh = false): Promise<JsonWebKey[]> {
  const now = Date.now();
  if (!forceRefresh && jwksCache && jwksCache.expiresAt > now && jwksCache.keys.length > 0) {
    return jwksCache.keys;
  }

  const res = await fetch(GOOGLE_SECURETOKEN_JWK_URL);
  if (!res.ok) {
    throw new Error(`Failed to fetch Firebase JWKs: ${res.status}`);
  }
  const data: any = await res.json();
  const keys: JsonWebKey[] = Array.isArray(data?.keys) ? data.keys : [];
  jwksCache = {
    keys,
    expiresAt: now + 50 * 60 * 1000, // 50 minutes
  };
  return keys;
}

/**
 * Verify Firebase RS256 ID Token or fallback Google OAuth2 Access Token.
 * Returns verified lowercase email and subject, or null if invalid/expired.
 */
export async function verifyGoogleOrFirebaseToken(
  authHeader?: string | null
): Promise<{ email: string; sub: string } | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  const parts = token.split('.');
  if (parts.length === 3) {
    try {
      const header = decodeJwtJson(parts[0]);
      const payload = decodeJwtJson(parts[1]);
      if (header?.alg !== 'RS256' || !header?.kid) return null;

      const nowSec = Math.floor(Date.now() / 1000);
      if (payload?.aud !== FIREBASE_PROJECT_ID) return null;
      if (payload?.iss !== FIREBASE_ISSUER) return null;
      if (!payload?.sub || typeof payload.sub !== 'string') return null;
      if (typeof payload?.exp !== 'number' || payload.exp < nowSec - 30) return null;
      if (typeof payload?.iat === 'number' && payload.iat > nowSec + 300) return null;
      if (!payload?.email || typeof payload.email !== 'string') return null;

      let jwks = await getFirebasePublicJwks(false);
      let jwk: any = jwks.find((k: any) => k.kid === header.kid);
      if (!jwk) {
        jwks = await getFirebasePublicJwks(true);
        jwk = jwks.find((k: any) => k.kid === header.kid);
      }
      if (!jwk) return null;

      const cryptoKey = await crypto.subtle.importKey(
        'jwk',
        jwk,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify']
      );

      const signedData = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
      const signature = base64UrlToUint8Array(parts[2]);
      const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, signature, signedData);
      if (!valid) return null;

      return {
        email: payload.email.trim().toLowerCase(),
        sub: payload.sub,
      };
    } catch {
      return null;
    }
  }

  // Fallback: Google OAuth2 Access Token verification via Google tokeninfo endpoint
  try {
    const resp = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(token)}`
    );
    if (!resp.ok) return null;
    const info: any = await resp.json();
    if (!info?.email || info?.email_verified === 'false') return null;
    return {
      email: String(info.email).trim().toLowerCase(),
      sub: String(info.sub || info.email),
    };
  } catch {
    return null;
  }
}

export function normalizeRewardRole(roleStr?: string | null): RewardRole {
  if (!roleStr) return 'researcher';
  const r = roleStr.toLowerCase().trim();
  if (r === 'admin') return 'admin';
  if (r === 'dept_secretary' || r === 'department_secretary' || r === 'dept-secretary') return 'dept_secretary';
  if (r === 'coordinator' || r === 'staff') return 'coordinator';
  if (r === 'finance') return 'finance';
  if (r === 'executive') return 'executive';
  return 'researcher';
}

export function parseRewardRoles(rolesJson?: string | null, primaryRole?: string | null): RewardRole[] {
  const normPrimary = normalizeRewardRole(primaryRole);
  const roleSet = new Set<RewardRole>([normPrimary]);
  if (rolesJson) {
    try {
      const parsed = JSON.parse(rolesJson);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          roleSet.add(normalizeRewardRole(String(item)));
        }
      }
    } catch {
      // ignore malformed JSON
    }
  }
  if (roleSet.has('dept_secretary')) {
    roleSet.add('researcher');
  }
  return Array.from(roleSet);
}

export function normalizeDepartmentNameServer(dept?: string | null): string {
  if (!dept) return '';
  return dept
    .trim()
    .replace(/^ภาควิชา/, '')
    .replace(/^หน่วยงาน/, '')
    .replace(/^สาขาวิชา/, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

export function isSameDepartmentServer(deptA?: string | null, deptB?: string | null): boolean {
  const normA = normalizeDepartmentNameServer(deptA);
  const normB = normalizeDepartmentNameServer(deptB);
  if (!normA || !normB) return false;
  return normA === normB || normA.includes(normB) || normB.includes(normA);
}

async function lookupUserByEmail(db: D1Database, email: string): Promise<VerifiedUserActor | null> {
  const cleanEmail = email.trim().toLowerCase();
  const row: any = await db
    .prepare(
      `SELECT u.id, u.name, u.email, u.role, u.rolesJson, u.isDeleted,
              COALESCE(u.department, p.department, 'คณะแพทยศาสตร์ มหาวิทยาลัยนเรศวร') as department,
              COALESCE(p.status, 'active') as status
       FROM irUser u
       LEFT JOIN irResearcherProfile p ON u.id = p.userId
       WHERE LOWER(TRIM(u.email)) = ?
       LIMIT 1`
    )
    .bind(cleanEmail)
    .first();

  if (!row) return null;
  if (row.isDeleted === 1) {
    return {
      id: row.id,
      name: row.name || cleanEmail,
      email: cleanEmail,
      department: row.department || 'คณะแพทยศาสตร์ มหาวิทยาลัยนเรศวร',
      primaryRole: 'researcher',
      roles: ['researcher'],
      status: 'suspended',
    };
  }

  const primaryRole = normalizeRewardRole(row.role);
  const roles = parseRewardRoles(row.rolesJson, primaryRole);

  return {
    id: row.id,
    name: row.name || cleanEmail,
    email: cleanEmail,
    department: row.department || 'คณะแพทยศาสตร์ มหาวิทยาลัยนเรศวร',
    primaryRole,
    roles,
    status: row.status === 'suspended' ? 'suspended' : 'active',
  };
}

/**
 * Resolve authenticated actor, verify impersonation permissions, and validate active role against D1 `irUser`.
 */
export async function resolveRewardAuthContext(
  db: D1Database,
  headers: {
    authorization?: string | null;
    impersonatedEmail?: string | null;
    activeRole?: string | null;
  }
): Promise<AuthResolutionResult> {
  const verified = await verifyGoogleOrFirebaseToken(headers.authorization);
  if (!verified) {
    return {
      authenticated: false,
      status: 401,
      error: 'ไม่ได้รับอนุญาต (Unauthorized): กรุณาเข้าสู่ระบบด้วยบัญชี Google Workspace (@nu.ac.th)',
    };
  }

  if (!verified.email.endsWith('@nu.ac.th')) {
    return {
      authenticated: false,
      status: 403,
      error: 'อนุญาตเฉพาะบุคลากรมหาวิทยาลัยนเรศวร (@nu.ac.th) เท่านั้น',
    };
  }

  let realActor = await lookupUserByEmail(db, verified.email);
  if (!realActor) {
    // First-time @nu.ac.th login before profile creation completes -> least-privilege researcher
    realActor = {
      id: `pending-${verified.sub}`,
      name: verified.email.split('@')[0],
      email: verified.email,
      department: 'คณะแพทยศาสตร์ มหาวิทยาลัยนเรศวร',
      primaryRole: 'researcher',
      roles: ['researcher'],
      status: 'active',
    };
  }

  if (realActor.status === 'suspended') {
    return {
      authenticated: false,
      status: 403,
      error: 'บัญชีผู้ใช้งานของท่านถูกระงับการใช้งานชั่วคราว',
    };
  }

  let effectiveUser = realActor;
  let isImpersonating = false;

  const impEmail = headers.impersonatedEmail?.trim().toLowerCase();
  if (impEmail && impEmail !== realActor.email) {
    const canAdminImpersonate = realActor.roles.includes('admin');
    const canSecImpersonate = realActor.roles.includes('dept_secretary');

    if (!canAdminImpersonate && !canSecImpersonate) {
      return {
        authenticated: false,
        status: 403,
        error: 'สิทธิ์ไม่เพียงพอ: ไม่อนุญาตให้ปฏิบัติหน้าที่แทนผู้ใช้งานอื่น (Impersonation Denied)',
      };
    }

    const targetActor = await lookupUserByEmail(db, impEmail);
    if (!targetActor || targetActor.status === 'suspended') {
      return {
        authenticated: false,
        status: 403,
        error: `ไม่พบบัญชีผู้ใช้เป้าหมาย (${impEmail}) หรือบัญชีถูกระงับ`,
      };
    }

    if (!canAdminImpersonate && canSecImpersonate) {
      if (!isSameDepartmentServer(realActor.department, targetActor.department)) {
        return {
          authenticated: false,
          status: 403,
          error: 'เลขาภาควิชาสามารถปฏิบัติหน้าที่แทนได้เฉพาะบุคลากรในภาควิชาเดียวกันเท่านั้น',
        };
      }
    }

    effectiveUser = targetActor;
    isImpersonating = true;
  }

  let effectiveRole: RewardRole = effectiveUser.primaryRole;
  if (effectiveUser.primaryRole === 'researcher' && effectiveUser.roles.includes('dept_secretary')) {
    effectiveRole = 'dept_secretary';
  }

  if (headers.activeRole) {
    const requestedRole = normalizeRewardRole(headers.activeRole);
    const adminPreviewAllowed = realActor.roles.includes('admin') && !isImpersonating;
    if (effectiveUser.roles.includes(requestedRole) || adminPreviewAllowed) {
      effectiveRole = requestedRole;
    }
  }

  return {
    authenticated: true,
    context: {
      realActor,
      effectiveUser,
      effectiveRole,
      isImpersonating,
    },
  };
}

// ============================================================================
// PDPA Masking & Row-Level Access Control
// ============================================================================

export function maskThaiCitizenIdServer(idCardNo?: string | null): string {
  if (!idCardNo) return '';
  const digits = String(idCardNo).replace(/\D/g, '');
  if (digits.length < 4) return '***';
  const last2 = digits.slice(-2);
  return `X-XXXX-XXXXX-X${last2[0]}-${last2[1]}`;
}

export function maskBankAccountNoServer(bankAccountNo?: string | null): string {
  if (!bankAccountNo) return '';
  const digits = String(bankAccountNo).replace(/\D/g, '');
  if (digits.length < 4) return '***';
  const last4 = digits.slice(-4);
  return `XXX-X-X${last4.slice(0, 3)}-${last4.slice(3)}`;
}

export function isApplicationOwnedByActor(actor: VerifiedUserActor, appRow: any): boolean {
  const rowEmail = String(appRow?.email || '').trim().toLowerCase();
  if (rowEmail && actor.email && rowEmail === actor.email) return true;
  const rowName = String(appRow?.applicantName || '').trim().toLowerCase();
  const actorName = String(actor.name || '').trim().toLowerCase();
  if (!rowEmail && rowName && actorName && rowName === actorName) return true;
  return false;
}

export function canActorViewApplicationRow(ctx: RewardAuthContext, appRow: any): boolean {
  const role = ctx.effectiveRole;
  const isOwner = isApplicationOwnedByActor(ctx.effectiveUser, appRow);

  if (role === 'admin' || role === 'coordinator') {
    return true;
  }
  if (role === 'finance' || role === 'executive') {
    // ซ่อนร่างส่วนตัวของผู้อื่นที่ยังไม่ยื่นออกจากมุมมองการเงิน/ผู้บริหาร (ยกเว้นของตนเอง)
    if ((appRow.status === 'draft' || appRow.status === 'trash') && !isOwner) {
      return false;
    }
    return true;
  }
  if (role === 'dept_secretary') {
    return isOwner || isSameDepartmentServer(ctx.effectiveUser.department, appRow.department);
  }
  // researcher: strictly own records only
  return isOwner;
}

export function sanitizeApplicationRowForPDPA(ctx: RewardAuthContext, appRow: any): any {
  const role = ctx.effectiveRole;
  const isOwner = isApplicationOwnedByActor(ctx.effectiveUser, appRow);
  const canSeeFullPII =
    isOwner ||
    role === 'admin' ||
    role === 'finance' ||
    role === 'coordinator' ||
    (role === 'dept_secretary' && isSameDepartmentServer(ctx.effectiveUser.department, appRow.department));

  if (canSeeFullPII) {
    return appRow;
  }

  return {
    ...appRow,
    idCardNo: maskThaiCitizenIdServer(appRow.idCardNo),
    bankAccountNo: maskBankAccountNoServer(appRow.bankAccountNo),
  };
}

export function sanitizeUserRowForPDPA(ctx: RewardAuthContext | null, userRow: any): any {
  if (ctx) {
    const role = ctx.effectiveRole;
    const isSelf =
      (userRow.email && String(userRow.email).trim().toLowerCase() === ctx.effectiveUser.email) ||
      (userRow.id && userRow.id === ctx.effectiveUser.id);
    const isStaffPrivilege =
      role === 'admin' ||
      role === 'finance' ||
      role === 'coordinator' ||
      ctx.realActor.roles.includes('admin') ||
      (role === 'dept_secretary' && isSameDepartmentServer(ctx.effectiveUser.department, userRow.department));

    if (isSelf || isStaffPrivilege) {
      return userRow;
    }
  }

  return {
    ...userRow,
    idCardNo: userRow.idCardNo ? maskThaiCitizenIdServer(userRow.idCardNo) : '',
    bankAccountNo: userRow.bankAccountNo ? maskBankAccountNoServer(userRow.bankAccountNo) : '',
  };
}

// ============================================================================
// Server-Side 12-Action-Step / 1–19 Canonical Workflow State Machine
// ============================================================================

export function clampWorkflow19Step(step: any): number {
  const num = Number(step);
  if (!Number.isFinite(num) || num < 1) return 1;
  return Math.max(1, Math.min(19, Math.round(num)));
}

export function getActionStepFrom19Server(step19: any): number {
  const s = clampWorkflow19Step(step19);
  if (s <= 2) return 1;
  if (s <= 4) return 2;
  if (s <= 6) return 3;
  if (s <= 8) return 4;
  if (s === 9) return 5;
  if (s === 10) return 6;
  if (s <= 12) return 7;
  if (s === 13) return 8;
  if (s <= 15) return 9;
  if (s === 16) return 10;
  if (s === 17) return 11;
  return 12;
}

export function getStatusFor19StepServer(step19: number, currentStatus?: string): ApplicationStatus {
  const s = clampWorkflow19Step(step19);
  if (currentStatus === 'trash') return 'trash';
  if (s <= 2) return currentStatus === 'draft' ? 'draft' : 'submitted';
  if (s >= 3 && s <= 6) return 'staff_verified';
  if (s >= 7 && s <= 12) return 'dean_approved';
  if (s >= 13 && s <= 17) return 'finance_processing';
  return 'paid';
}

export function getKanbanStageOrderServer(status?: string): number {
  switch (status) {
    case 'draft':
    case 'trash':
      return 0;
    case 'submitted':
      return 1;
    case 'staff_verified':
    case 'researcher_signed':
      return 2;
    case 'admin_review':
    case 'budget_verified':
    case 'dean_approved':
      return 3;
    case 'finance_processing':
      return 4;
    case 'paid':
    case 'closed':
      return 5;
    default:
      return 1;
  }
}

export function alignStepToStatusServer(status: string, candidateStep: number): number {
  const s = clampWorkflow19Step(candidateStep);
  if (status === 'draft' || status === 'trash') return 1;
  if (status === 'submitted') return s <= 2 ? Math.max(2, s) : 2;
  if (status === 'staff_verified' || status === 'researcher_signed') {
    return s >= 3 && s <= 6 ? s : 3;
  }
  if (status === 'admin_review' || status === 'budget_verified' || status === 'dean_approved') {
    return s >= 7 && s <= 12 ? s : 11;
  }
  if (status === 'finance_processing') {
    return s >= 13 && s <= 17 ? s : 17;
  }
  if (status === 'paid' || status === 'closed') {
    return s >= 18 ? s : 18;
  }
  return s;
}

export function normalizeTimelineArrayServer(timeline: any, targetStep: number, note?: string): any[] {
  if (!Array.isArray(timeline) || timeline.length === 0) return [];
  const today = new Date().toISOString().split('T')[0];
  return timeline.map((item: any) => {
    const stepNo = Number(item?.stepNumber) || 1;
    if (stepNo < targetStep) {
      return {
        ...item,
        status: 'completed',
        completedAt: item.completedAt || today,
      };
    }
    if (stepNo === targetStep) {
      return {
        ...item,
        status: 'in_progress',
        completedAt: undefined,
        ...(note ? { notes: note } : {}),
      };
    }
    return {
      ...item,
      status: 'pending',
      completedAt: undefined,
    };
  });
}

function isRoleAllowedForActionTransition(
  role: RewardRole,
  prevAction: number,
  nextAction: number,
  isOwner: boolean,
  isSameDept: boolean
): boolean {
  if (role === 'admin') return true;
  if (nextAction === prevAction) return true;

  const isForward = nextAction > prevAction;

  if (isForward) {
    // Moving forward from prevAction -> nextAction requires authority on prevAction
    if (role === 'finance') return prevAction === 5 || prevAction === 6 || prevAction === 11 || prevAction === 12;
    if (role === 'coordinator') return prevAction >= 2 && prevAction <= 11 && nextAction < 12;
    if (role === 'executive') return prevAction === 7 || prevAction === 10;
    if (role === 'dept_secretary') return (isSameDept || isOwner) && (prevAction === 1 || prevAction === 3 || prevAction === 8);
    if (role === 'researcher') return isOwner && (prevAction === 1 || prevAction === 3 || prevAction === 8);
    return false;
  } else {
    // Stepping backward from prevAction -> nextAction
    if (role === 'finance') {
      return prevAction === 5 || prevAction === 6 || prevAction === 7 || prevAction === 11 || prevAction === 12;
    }
    if (role === 'coordinator') {
      // Coordinator can revert steps 2..11 (never step 12 paid)
      return prevAction >= 2 && prevAction <= 11;
    }
    if (role === 'executive') {
      return prevAction === 7 || prevAction === 8 || prevAction === 10 || prevAction === 11;
    }
    if (role === 'dept_secretary') {
      return (isSameDept || isOwner) && (prevAction === 2 || prevAction === 4 || prevAction === 9);
    }
    return false;
  }
}

function isRoleAllowedForKanbanStageMove(
  role: RewardRole,
  prevStage: number,
  nextStage: number
): boolean {
  if (role === 'admin') return true;
  if (nextStage === prevStage) return true;

  if (nextStage === prevStage + 1) {
    // Forward 1 Kanban stage
    if (nextStage === 2 || nextStage === 3) return role === 'coordinator' || role === 'dept_secretary';
    if (nextStage === 4 || nextStage === 5) return role === 'finance';
    return false;
  }
  if (nextStage === prevStage - 1) {
    // Backward 1 Kanban stage
    if (prevStage === 2 || prevStage === 3) return role === 'coordinator' || role === 'dept_secretary';
    if (prevStage === 4 || prevStage === 5) return role === 'finance';
    return false;
  }
  return false;
}

/**
 * Validate and normalize incoming payload for POST /api/rewards (New or Upserted Application)
 */
export function validateAndNormalizeApplicationCreate(
  ctx: RewardAuthContext,
  body: any
): { ok: true; normalized: any } | { ok: false; status: 400 | 403; error: string } {
  const role = ctx.effectiveRole;
  const targetEmail = String(body.email || ctx.effectiveUser.email || '').trim().toLowerCase();

  if (role === 'researcher' && targetEmail && targetEmail !== ctx.effectiveUser.email) {
    return {
      ok: false,
      status: 403,
      error: 'นักวิจัยสามารถสร้างหรือยื่นคำขอของตนเองเท่านั้น',
    };
  }

  if (
    role === 'dept_secretary' &&
    targetEmail !== ctx.effectiveUser.email &&
    body.department &&
    !isSameDepartmentServer(ctx.effectiveUser.department, body.department)
  ) {
    return {
      ok: false,
      status: 403,
      error: 'เลขาภาควิชาสามารถสร้างคำขอได้เฉพาะอาจารย์ในภาควิชาที่สังกัดเท่านั้น',
    };
  }

  const rawStatus = String(body.status || 'submitted');
  // New submissions from non-admin/non-finance cannot start directly at paid
  if (rawStatus === 'paid' && role !== 'admin' && role !== 'finance') {
    return {
      ok: false,
      status: 403,
      error: 'ไม่อนุญาตให้สร้างคำขอใหม่ในสถานะโอนเงินแล้วโดยตรง',
    };
  }

  const finalStatus = rawStatus === 'draft' ? 'draft' : rawStatus;
  if (finalStatus !== 'draft' && finalStatus !== 'trash') {
    const allQualificationsOk =
      Boolean(body.within24Months) &&
      Boolean(body.notForGraduation) &&
      Boolean(body.medNuAffiliationDeclared) &&
      Boolean(body.notPreviouslyClaimed);
    const pdpaOk = Boolean(body.pdpaConsentAccepted);
    if (!allQualificationsOk || !pdpaOk) {
      return {
        ok: false,
        status: 400,
        error: 'กรุณาตรวจสอบและรับรองคุณสมบัติผู้ขอรับทุนให้ครบทั้ง 4 ข้อ รวมถึงให้ความยินยอม PDPA Consent ในหน้าแบบฟอร์มก่อนส่งคำขอ',
      };
    }
  }
  const finalStep = alignStepToStatusServer(finalStatus, body.currentStep ?? (finalStatus === 'draft' ? 1 : 2));

  let quartile = String(body.quartile || 'Q1');
  let databaseName = String(body.databaseName || body.database || 'Scopus');
  let journalScope = String(body.journalScope || 'international');
  if (quartile === 'TCI_1') {
    databaseName = 'TCI Tier 1';
    journalScope = 'national';
  } else if (quartile === 'TCI_2') {
    databaseName = 'TCI Tier 2';
    journalScope = 'national';
  }

  const claimedRewardAmount = Math.max(0, Number(body.claimedRewardAmount) || 0);
  const claimedPageChargeAmount = Math.max(0, Number(body.claimedPageChargeAmount) || 0);
  const approvedPageChargeAmount =
    body.approvedPageChargeAmount !== undefined
      ? Math.max(0, Number(body.approvedPageChargeAmount) || 0)
      : claimedPageChargeAmount;
  const totalClaimedAmount = claimedRewardAmount + approvedPageChargeAmount;

  const timeline = Array.isArray(body.timeline)
    ? normalizeTimelineArrayServer(body.timeline, finalStep)
    : [];

  return {
    ok: true,
    normalized: {
      ...body,
      email: targetEmail || ctx.effectiveUser.email,
      status: finalStatus,
      currentStep: finalStep,
      quartile,
      database: databaseName,
      databaseName,
      journalScope,
      claimedRewardAmount,
      claimedPageChargeAmount,
      approvedPageChargeAmount,
      totalClaimedAmount,
      timeline,
    },
  };
}

/**
 * Validate RBAC & State Machine rules for PUT /api/rewards/:id and synchronize all dependent fields.
 */
export function validateAndNormalizeApplicationUpdate(
  ctx: RewardAuthContext,
  existingRow: any,
  body: any
): { ok: true; normalized: any } | { ok: false; status: 400 | 403; error: string } {
  const role = ctx.effectiveRole;
  const isOwner = isApplicationOwnedByActor(ctx.effectiveUser, existingRow);
  const isSameDept = isSameDepartmentServer(ctx.effectiveUser.department, existingRow.department);

  // 1. Row-level permission check
  if (role === 'researcher' && !isOwner) {
    return {
      ok: false,
      status: 403,
      error: 'สิทธิ์ไม่เพียงพอ: นักวิจัยสามารถแก้ไขได้เฉพาะคำขอของตนเองเท่านั้น',
    };
  }

  if (role === 'dept_secretary' && !isOwner && !isSameDept) {
    return {
      ok: false,
      status: 403,
      error: 'สิทธิ์ไม่เพียงพอ: เลขาภาควิชาสามารถแก้ไขได้เฉพาะคำขอในภาควิชาที่สังกัดเท่านั้น',
    };
  }

  // Restrict researcher from modifying financial/approval fields on non-draft applications
  if (role === 'researcher' && existingRow.status !== 'draft' && existingRow.status !== 'trash') {
    if (
      body.disbursementVoucherNo !== undefined ||
      body.paymentStatus === 'transferred' ||
      body.status === 'paid' ||
      body.status === 'dean_approved' ||
      body.status === 'finance_processing'
    ) {
      return {
        ok: false,
        status: 403,
        error: 'สิทธิ์ไม่เพียงพอ: นักวิจัยไม่สามารถอนุมัติหรือเปลี่ยนสถานะการเบิกจ่ายได้ด้วยตนเอง',
      };
    }
  }

  const prevStatus = String(existingRow.status || 'submitted');
  const prevStep = clampWorkflow19Step(existingRow.currentStep || 1);
  const prevAction = getActionStepFrom19Server(prevStep);
  const prevStage = getKanbanStageOrderServer(prevStatus);
  const wasPaid = prevStatus === 'paid' || existingRow.paymentStatus === 'transferred' || prevStep >= 18;

  const hasExplicitStatus = body.status !== undefined;
  const hasExplicitStep = body.currentStep !== undefined;

  let nextStatus = hasExplicitStatus ? String(body.status) : prevStatus;
  let nextStep = hasExplicitStep ? clampWorkflow19Step(body.currentStep) : prevStep;

  // 2. Special Draft / Trash lifecycle transitions
  if (nextStatus === 'trash' || (prevStatus === 'trash' && nextStatus === 'draft')) {
    if (wasPaid && role !== 'admin') {
      return {
        ok: false,
        status: 400,
        error: 'ไม่สามารถย้ายคำขอที่โอนเงินเรียบร้อยแล้วลงถังขยะได้',
      };
    }
    nextStep = 1;
  } else if (nextStatus === 'draft' && prevStatus !== 'draft') {
    // Return to Draft
    if (wasPaid && role !== 'admin') {
      return {
        ok: false,
        status: 400,
        error: 'ไม่สามารถส่งคืนคำขอที่โอนเงินเรียบร้อยแล้วกลับเป็นฉบับร่างได้',
      };
    }
    if (role === 'finance' || role === 'executive') {
      return {
        ok: false,
        status: 403,
        error: 'บทบาทของท่านไม่มีสิทธิ์ส่งคืนคำขอกลับไปเป็นฉบับร่าง',
      };
    }
    if (role === 'researcher' && prevStatus !== 'submitted') {
      return {
        ok: false,
        status: 403,
        error: 'คำขอผ่านการตรวจสอบจากเจ้าหน้าที่แล้ว กรุณาติดต่อผู้ประสานงานวิจัยเพื่อส่งคืนแก้ไข',
      };
    }
    nextStep = 1;
  } else if (prevStatus === 'draft' && nextStatus === 'submitted') {
    // Submitting a draft -> enforce complete qualification declarations & PDPA consent
    const effWithin24 = body.within24Months !== undefined ? Boolean(body.within24Months) : Boolean(existingRow.within24Months);
    const effNotGrad = body.notForGraduation !== undefined ? Boolean(body.notForGraduation) : Boolean(existingRow.notForGraduation);
    const effMedNu = body.medNuAffiliationDeclared !== undefined ? Boolean(body.medNuAffiliationDeclared) : Boolean(existingRow.medNuAffiliationDeclared);
    const effNotPrev = body.notPreviouslyClaimed !== undefined ? Boolean(body.notPreviouslyClaimed) : Boolean(existingRow.notPreviouslyClaimed);
    const effPdpa = body.pdpaConsentAccepted !== undefined ? Boolean(body.pdpaConsentAccepted) : Boolean(existingRow.pdpaConsentAccepted);

    if (!effWithin24 || !effNotGrad || !effMedNu || !effNotPrev || !effPdpa) {
      return {
        ok: false,
        status: 400,
        error: 'ไม่สามารถส่งคำขอได้: กรุณาเปิดแบบฟอร์มเพื่อยืนยันการรับรองคุณสมบัติผู้ขอรับทุนให้ครบทั้ง 4 ข้อ และให้ความยินยอม PDPA Consent ก่อนส่งบันทึกคำขอ',
      };
    }
    nextStep = 2;
  } else if (hasExplicitStep || hasExplicitStatus) {
    // 3. Synchronize status <-> currentStep
    if (hasExplicitStep && (!hasExplicitStatus || nextStatus === getStatusFor19StepServer(nextStep, prevStatus))) {
      nextStatus = getStatusFor19StepServer(nextStep, prevStatus);
    } else if (hasExplicitStatus && nextStatus !== prevStatus) {
      nextStep = alignStepToStatusServer(nextStatus, hasExplicitStep ? nextStep : prevStep);
    }

    const nextAction = getActionStepFrom19Server(nextStep);
    const nextStage = getKanbanStageOrderServer(nextStatus);

    // Guard paid transitions strictly to finance & admin
    if ((nextStatus === 'paid' || nextAction === 12) && prevAction < 12 && role !== 'admin' && role !== 'finance') {
      return {
        ok: false,
        status: 403,
        error: 'เฉพาะเจ้าหน้าที่การเงินหรือผู้ดูแลระบบเท่านั้นที่มีสิทธิ์ยืนยันการโอนเงิน (ขั้นตอนที่ 12/12)',
      };
    }

    if (wasPaid && nextAction < 12 && role !== 'admin' && role !== 'finance') {
      return {
        ok: false,
        status: 403,
        error: 'เฉพาะเจ้าหน้าที่การเงินหรือผู้ดูแลระบบเท่านั้นที่มีสิทธิ์ย้อนกลับรายการที่โอนเงินแล้ว',
      };
    }

    // Sequential State Machine Validation for non-admin roles
    if (role !== 'admin' && (nextAction !== prevAction || nextStage !== prevStage)) {
      const actionDelta = Math.abs(nextAction - prevAction);
      const stageDelta = Math.abs(nextStage - prevStage);

      if (actionDelta > 1 && stageDelta > 1) {
        return {
          ok: false,
          status: 400,
          error: `ไม่อนุญาตให้ข้ามหรือย้อนข้ามขั้นตอนเกิน 1 ขั้น (จากขั้นที่ ${prevAction}/12 ไปยัง ${nextAction}/12)`,
        };
      }

      const validByAction = actionDelta <= 1 && isRoleAllowedForActionTransition(role, prevAction, nextAction, isOwner, isSameDept);
      const validByStage = stageDelta === 1 && isRoleAllowedForKanbanStageMove(role, prevStage, nextStage);

      if (!validByAction && !validByStage) {
        return {
          ok: false,
          status: 403,
          error: `สิทธิ์ของบทบาท "${role}" ไม่สามารถปรับขั้นตอนจากขั้นที่ ${prevAction}/12 ไปยังขั้นที่ ${nextAction}/12 ได้`,
        };
      }
    }
  }

  // 4. Enforce Payment Status & Date Invariants
  const isNowPaid = nextStatus === 'paid' || nextStatus === 'closed' || nextStep >= 18;
  let normalizedPaymentStatus: string | undefined = body.paymentStatus;
  let normalizedPaymentDate: string | undefined = body.paymentDate;

  if (isNowPaid) {
    nextStatus = 'paid';
    if (nextStep < 18) nextStep = 18;
    normalizedPaymentStatus = 'transferred';
    if (!normalizedPaymentDate && !existingRow.paymentDate) {
      normalizedPaymentDate = new Date().toLocaleDateString('th-TH', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      });
    }
  } else if (wasPaid || body.paymentStatus === 'transferred') {
    normalizedPaymentStatus = 'unpaid';
    normalizedPaymentDate = '';
  }

  // 5. Enforce Quartile/Database & Financial Sum Invariants
  const normalizedUpdates: any = { ...body };

  if (hasExplicitStatus || hasExplicitStep || isNowPaid || wasPaid) {
    normalizedUpdates.status = nextStatus;
    normalizedUpdates.currentStep = nextStep;
  }
  if (normalizedPaymentStatus !== undefined) {
    normalizedUpdates.paymentStatus = normalizedPaymentStatus;
  }
  if (normalizedPaymentDate !== undefined) {
    normalizedUpdates.paymentDate = normalizedPaymentDate;
  }

  const effectiveQuartile = body.quartile !== undefined ? String(body.quartile) : existingRow.quartile;
  if (effectiveQuartile === 'TCI_1') {
    normalizedUpdates.database = 'TCI Tier 1';
    normalizedUpdates.databaseName = 'TCI Tier 1';
    normalizedUpdates.journalScope = 'national';
  } else if (effectiveQuartile === 'TCI_2') {
    normalizedUpdates.database = 'TCI Tier 2';
    normalizedUpdates.databaseName = 'TCI Tier 2';
    normalizedUpdates.journalScope = 'national';
  }

  if (
    body.claimedRewardAmount !== undefined ||
    body.approvedPageChargeAmount !== undefined ||
    body.totalClaimedAmount !== undefined
  ) {
    const finalReward =
      body.claimedRewardAmount !== undefined
        ? Math.max(0, Number(body.claimedRewardAmount) || 0)
        : Math.max(0, Number(existingRow.claimedRewardAmount) || 0);
    const finalPageCharge =
      body.approvedPageChargeAmount !== undefined
        ? Math.max(0, Number(body.approvedPageChargeAmount) || 0)
        : Math.max(0, Number(existingRow.approvedPageChargeAmount) || 0);

    normalizedUpdates.claimedRewardAmount = finalReward;
    normalizedUpdates.approvedPageChargeAmount = finalPageCharge;
    normalizedUpdates.totalClaimedAmount = finalReward + finalPageCharge;
  }

  // Synchronize timeline array if step changed
  if (nextStep !== prevStep || body.timeline !== undefined) {
    let baseTimeline = body.timeline;
    if (!Array.isArray(baseTimeline)) {
      try {
        baseTimeline = existingRow.timelineJson ? JSON.parse(existingRow.timelineJson) : [];
      } catch {
        baseTimeline = [];
      }
    }
    if (Array.isArray(baseTimeline) && baseTimeline.length > 0) {
      normalizedUpdates.timeline = normalizeTimelineArrayServer(
        baseTimeline,
        nextStep,
        body.coordinatorNotes
      );
    }
  }

  return { ok: true, normalized: normalizedUpdates };
}
