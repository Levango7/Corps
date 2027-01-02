import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";

import { prisma, withDbRetry } from "./prisma";
import { verifyAccessToken, type JWTPayload } from "./jwt";
import { sendResetPasswordEmail, sendVerificationEmail } from "./email";
import { resolveUserEmailLocale } from "./user-locale";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { randomUUID } from "crypto";
import { envFlag } from "./env";
import { decideWorkspaceWrite, parseWritePolicyMode } from "./write-policy";

/**
 * 邮箱验证开关（2026-10-08，审计 P2：关闭验证 + 按 email 直加成员构成
 * 抢注受邀邮箱的社会工程面）。
 *
 * 语义：REQUIRE_EMAIL_VERIFICATION=1 时注册不发会话凭据、需点击邮件链接
 * 完成验证后才能登录（register 路由读同一开关保持门控一致）。
 *
 * 代码默认关（flag 缺省），deploy/.env.prod.example 默认也改为 0（2027-01-02）：
 * 多数环境未配置 Resend（lib/email.ts），邮件发不出去会把新用户全部锁死在验证页。
 * 开启前必须先配好 RESEND_API_KEY + EMAIL_FROM；deploy/scripts/preflight.sh 第 8c 段
 * 会对「REQUIRE_EMAIL_VERIFICATION=1 但邮件通道缺失」直接阻断部署。
 */
export function requireEmailVerificationEnabled(): boolean {
  return envFlag("REQUIRE_EMAIL_VERIFICATION");
}

/**
 * Better Auth 服务端实例（Spec §4：认证 = Better Auth）。
 * 负责：用户身份 + 会话（sessions/accounts/verifications 由 Better Auth 托管）。
 * 工作区上下文（wid 令牌 + RLS）由下方中间件单独处理（ADR-002）。
 */
export const auth = betterAuth({
  database: prismaAdapter(prisma, { provider: "postgresql" }),
  baseURL: process.env.NEXT_PUBLIC_APP_URL,
  emailAndPassword: {
    enabled: true,
    autoSignIn: true,
    requireEmailVerification: requireEmailVerificationEnabled(),
    // 忘记密码：better-auth 负责 token 生成/校验（/api/auth/request-password-reset、
    // /api/auth/reset-password），本回调只负责把一次性链接发出去。
    // 自建链接指向 /auth/reset-password（站内页），不用 better-auth 默认的 /reset-password 路径
    // 语言按**收件人**定，不按发请求的人：这两个回调由 Better Auth 内部触发，
    // 拿不到 request，唯一能读到的信号就是收件人自己 User 行上的 locale
    // （注册时由请求协商结果写入，见 app/api/v1/auth/register/route.ts）。
    // 典型分叉场景：中文界面的管理员邀请英文同事后，同事点"忘记密码"收到的
    // 重置邮件应是英文——按操作者语言发就错了。
    sendResetPassword: async ({ user, token }) => {
      const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";
      const locale = await resolveUserEmailLocale(user.id);
      await sendResetPasswordEmail({
        to: user.email,
        resetUrl: `${appUrl}/auth/reset-password?token=${token}`,
        locale,
      });
    },
    resetPasswordTokenExpiresIn: 60 * 60, // 1 小时
  },
  // 邮箱验证：回调只负责发信；发信时机由 register 路由显式调用
  // auth.api.sendVerificationEmail 触发（不依赖 BA 的 sendOnSignUp 选项名，
  // 避免版本间改名导致的静默不发）。
  emailVerification: {
    expiresIn: 60 * 60 * 24, // 24 小时
    // 语言同上，按收件人 User.locale 取。注册流程里 User.locale 已由 register 路由
    // 在调用本回调之前写入，所以这里读到的是注册者当时的语言。
    sendVerificationEmail: async ({ user, url }) => {
      const locale = await resolveUserEmailLocale(user.id);
      await sendVerificationEmail({ to: user.email, verifyUrl: url, locale });
    },
  },
  session: {
    expiresIn: 60 * 60 * 24 * 7,
    updateAge: 60 * 60 * 24,
  },
  advanced: {
    useSecureCookies: process.env.NODE_ENV === "production",
    // Better Auth 1.7.1 从 advanced.database.generateId 读取 ID 生成器（非 advanced.generateId）。
    // 默认 nanoid 格式 ID 与 Prisma @db.Uuid 不兼容（P2023 invalid UUID），
    // 强制生成 PostgreSQL 兼容的 UUID v4。
    database: {
      generateId: () => randomUUID(),
    },
  },
  // T2.5：Better Auth 内置限流（login/register/refresh 等端点）
  rateLimit: {
    enabled: !envFlag("RATE_LIMIT_DISABLED"),
    window: 60, // 60 秒窗口
    max: 10, // 每窗口最多 10 次请求
  },
});

// ─── 工作区上下文中间件（读取 wid 访问令牌，驱动 RLS）──

export async function authenticate(req: NextRequest): Promise<JWTPayload | null> {
  // 优先从 httpOnly cookie 读取 access token（Web 端主路径，XSS 无法窃取）
  const cookieToken = req.cookies.get("access_token")?.value;
  if (cookieToken) {
    return verifyAccessToken(cookieToken);
  }
  // 回退到 Authorization Bearer header（保持 API 客户端兼容性）
  const authHeader = req.headers.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return verifyAccessToken(authHeader.slice(7));
  }
  return null;
}

export async function getWorkspaceContext(
  req: NextRequest,
  wid: string,
): Promise<{
  payload: JWTPayload;
  member: { role: string; workspaceId: string };
  permissions?: Map<string, string>;
  temporaryGrant?: {
    tempRole: string;
    originalRole: string;
    expiresAt: Date;
  } | null;
} | null> {
  const payload = await authenticate(req);
  if (!payload) return null;

  // wid 守卫：token 签发时绑定了工作区（login 后的 access token 均带 wid），
  // URL wid 与之不一致即拒绝（防 token 被拿去访问另一工作区的端点——成员
  // 查询本身会被 RLS 拦，但这里在打开任何事务前短路，零 DB 副作用）。
  // 旧 token / Bearer 场景可能不带 wid，跳过守卫走正常成员资格校验。
  if (payload.wid && payload.wid !== wid) return null;

  // 成员资格查询同样走 RLS 事务（注入 app.workspace_id / app.user_id）：
  // 即使未来对 members 表启用行级安全，这条路径也不会被策略误杀。
  const member = await runWithWorkspace(
    wid,
    (tx) =>
      tx.member.findFirst({
        where: { userId: payload.sub, workspaceId: wid },
        select: { role: true, workspaceId: true },
      }),
    payload.sub,
  );
  if (!member) return null;

  // F2（任务 156）：为 member/viewer 角色一次性加载该工作区的权限覆盖。
  // owner/admin 短路不查权限表（checkPermission 中 owner 永远 true，admin 走默认矩阵）。
  // DB MemberPermission.actions 存完整动作名 ["read","create",...]，此处转为
  // 单字符代码 "rc" 存入 Map，与 permissions.ts 的 DEFAULT_PERMISSIONS 格式一致。
  let permissions: Map<string, string> | undefined;
  if (member.role === "member" || member.role === "viewer") {
    const actionToCode: Record<string, string> = {
      create: "c",
      read: "r",
      update: "u",
      delete: "d",
    };
    const perms = await runWithWorkspace(
      wid,
      (tx) =>
        tx.memberPermission.findMany({
          where: { workspaceId: wid, role: member.role },
          select: { role: true, module: true, actions: true },
        }),
      payload.sub,
    );
    permissions = new Map<string, string>();
    for (const p of perms) {
      permissions.set(
        `${p.role}:${p.module}`,
        p.actions
          .map((a) => actionToCode[a] ?? "")
          .filter(Boolean)
          .join(""),
      );
    }
  }

  // F2（任务 186）：加载临时授权（若存在）。临时授权对非 owner 角色生效，
  // 用于限时角色提升（如临时 admin）。owner 不需要临时授权（已全权）。
  // 查询走 RLS 事务，按 (userId, workspaceId) 唯一索引最多返回一条。
  // 过期判定在 permissions.ts 的 checkPermission 中完成（expiresAt > now）。
  let temporaryGrant: {
    tempRole: string;
    originalRole: string;
    expiresAt: Date;
  } | null = null;
  if (member.role !== "owner") {
    const grant = await runWithWorkspace(
      wid,
      (tx) =>
        tx.temporaryGrant.findUnique({
          where: { userId_workspaceId: { userId: payload.sub, workspaceId: wid } },
          select: { tempRole: true, originalRole: true, expiresAt: true },
        }),
      payload.sub,
    );
    if (grant) {
      temporaryGrant = {
        tempRole: grant.tempRole,
        originalRole: grant.originalRole,
        expiresAt: grant.expiresAt,
      };
    }
  }

  const writeMode = parseWritePolicyMode(process.env.WRITE_POLICY_MODE);
  if (writeMode !== "off") {
    // 折算临时授权：过期不看.permanent semantics 同 checkPermission（expiresAt > now）
    const tempRole =
      temporaryGrant && temporaryGrant.expiresAt.getTime() > Date.now()
        ? temporaryGrant.tempRole
        : null;
    const decision = decideWorkspaceWrite(
      {
        method: req.method,
        pathname: new URL(req.url).pathname,
        role: tempRole ?? member.role,
        // MemberPermission 行级覆盖（key `${role}:${module}`，value 动作代码串）。
        // 只在角色本会被拒时才被查询，覆盖只放宽——与 permissions.ts
        // 「默认矩阵 ∪ 覆盖」的语义一致。
        overrides: permissions ?? null,
      },
      writeMode,
    );
    if (!decision.allowed) {
      console.error(
        `[write-policy] denied method=${req.method} role=${member.role}` +
          `${tempRole ? ` tempRole=${tempRole}` : ""} path=${new URL(req.url).pathname}` +
          ` reason=${decision.reason}`,
      );
      // fail-closed：返回 null，由各 handler 走既有的 401 分支。
      // 这里不返回专门的 403 是为了让 157 个 handler 零改动即受保护；
      // 精确 403 与「登记式 allowlist」见 scripts/write-access-registry.txt 的下一步。
      return null;
    }
    if (decision.shadowDenied) {
      console.error(
        `[write-policy] shadow-deny method=${req.method} role=${member.role}` +
          ` path=${new URL(req.url).pathname} reason=${decision.reason}`,
      );
    }
  }

  return { payload, member, permissions, temporaryGrant };
}

type Tx = Prisma.TransactionClient;

// 审计 F-C-07/T3.7：GUC key 白名单映射到固定 SQL，杜绝 $executeRawUnsafe 拼接模式
const GUC_SQL: Record<string, string> = {
  auth_op: "SELECT set_config('app.auth_op', $1, true)",
  user_id: "SELECT set_config('app.user_id', $1, true)",
  workspace_id: "SELECT set_config('app.workspace_id', $1, true)",
  public_token: "SELECT set_config('app.public_token', $1, true)",
};

async function setGucs(tx: Tx, gucs: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(gucs)) {
    if (value === undefined) continue;
    const sql = GUC_SQL[key];
    if (!sql) throw new Error(`未知的 RLS GUC key: ${key}`);
    await tx.$executeRawUnsafe(sql, value);
  }
}

/**
 * 低层助手：在单个事务内注入任意 app.* GUC（事务结束自动复位）。
 * 业务代码请优先使用 runWithWorkspace / runWithAuthOp。
 */
export async function withGuc<T>(
  gucs: Record<string, string | undefined>,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  // 交互式事务独占一个池连接。Prisma 默认 maxWait=2000ms 在并发请求
  // 集中、连接池需渐进建立新连接时会过早超时（P2028，见 __prisma_pool_conc.cjs
  // 实测：并发 8 事务约需 2.4s 才能全部拿到连接）。显式放宽 maxWait 与
  // timeout，保证高并发下事务能排队拿到连接而非直接失败。
  // S11：用 withDbRetry 包装 $transaction，在 P1001/P1002（DB 不可达/冷启动）
  // 连接级错误时自动指数退避重试，业务错误（如 P2002）不重试直接抛出。
  // 因 withGuc 是 runWithWorkspace/runWithAuthOp/runWithSeatCheck/runWithShareToken
  // 的共同底层，此处集成后所有经这些包装器的 DB 操作均自动获得重试能力。
  return withDbRetry(() =>
    prisma.$transaction(
      async (tx) => {
        await setGucs(tx, gucs);
        return fn(tx);
      },
      { maxWait: 10_000, timeout: 20_000 },
    ),
  );
}

/**
 * 认证/系统作业专用逃逸通道（login / provision / webhook / invite / cron / calendar）。
 * 对应 db/rls-activate.sql 中各 RLS 策略的 `app.auth_op` 逃生口：
 * 这些流程发生在用户身份或工作区上下文建立之前/之外，策略按 op 白名单放行。
 * cron/calendar 仅供跨工作区只读扫描类系统作业（截止日提醒 / 日历同步）。
 */
export function runWithAuthOp<T>(
  op: "login" | "provision" | "webhook" | "invite" | "cron" | "calendar",
  fn: (tx: Tx) => Promise<T>,
  userId?: string,
): Promise<T> {
  return withGuc({ auth_op: op, user_id: userId }, fn);
}

/**
 * runWithAuthOp 的事务内变体：在已开启的交互式事务 tx 上注入 auth_op GUC 后执行 fn，
 * 不创建新事务。用于需要将幂等占位与业务处理合并到同一事务的场景（如 webhook 原子化，
 * DL-1）：外层 prisma.$transaction 包裹占位插入 + 本函数执行的业务落库，任一失败整体回滚。
 *
 * 与 runWithAuthOp 的区别：runWithAuthOp 自建 prisma.$transaction（Prisma 交互式事务
 * 不可嵌套），本函数复用调用方传入的 tx。GUC 通过 SET LOCAL 设置，随外层事务结束复位。
 */
export async function runWithAuthOpTx<T>(
  tx: Tx,
  op: "login" | "provision" | "webhook" | "invite" | "cron" | "calendar",
  fn: (tx: Tx) => Promise<T>,
  userId?: string,
): Promise<T> {
  await setGucs(tx, { auth_op: op, user_id: userId });
  return fn(tx);
}

/**
 * 席位记账专用上下文（审计 T1.2）：workspace_id + user_id + auth_op='seat' 三 GUC 齐备，
 * 允许对工作区行执行 SELECT ... FOR UPDATE（串行化并发邀请/接受，防席位超卖），
 * 同时保持其余表的常规租户隔离。仅用于邀请/接受流程的席位保护段。
 */
export function runWithSeatCheck<T>(
  wid: string,
  userId: string,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return withGuc({ workspace_id: wid, user_id: userId, auth_op: "seat" }, fn);
}

/**
 * 在事务内注入 RLS 上下文：`SET LOCAL app.workspace_id = <wid>`，
 * 保证同一连接上的查询受行级安全策略约束（Spec §10 / AC-04）。
 * 所有工作区读写应经此 helper 包裹；能拿到 userId 时务必传入——
 * workspaces 表的策略按成员资格子查询 app.user_id 判定可见性。
 */
export async function runWithWorkspace<T>(
  wid: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  userId?: string,
): Promise<T> {
  return withGuc({ workspace_id: wid, user_id: userId }, fn);
}

/**
 * 在已开启的 GUC 事务内追加注入 GUC（事务结束自动复位）。
 * 用于上下文取决于事务内先读出的数据行的场景——如公开分享流：先凭 token 读出
 * 文档行，再按行上的 workspace_id 放行工作区行的读取。key 仍受 GUC_SQL 白名单约束。
 */
export async function setTxGuc(tx: Tx, key: string, value: string): Promise<void> {
  const sql = GUC_SQL[key];
  if (!sql) throw new Error(`未知的 RLS GUC key: ${key}`);
  await tx.$executeRawUnsafe(sql, value);
}

/**
 * 公开分享文档只读上下文：把 URL 中的 share_token 注入 app.public_token，
 * documents 表的 p_documents_share_select 策略仅放行 token 相等的行
 * （FORCE RLS 不绕过，NULL token 永不匹配）。仅限 /api/documents/share/[token]
 * 公开读路径使用，无写入能力。
 */
export function runWithShareToken<T>(
  token: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return withGuc({ public_token: token }, fn);
}

/**
 * 用户级上下文（2026-10-09，存量裸查收编）：仅注入 app.user_id GUC。
 *
 * 用于无 workspaceId、按用户隔离的表（push_subscriptions / push_tokens），
 * 以及"公开行（workspace_id IS NULL）+ 成员工作区行"混合读取的表
 *（ai_workflow_templates：策略按成员资格子查询放行）。其余表保持常规隔离。
 */
export function runWithUserContext<T>(
  userId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return withGuc({ user_id: userId }, fn);
}

// ─── 401/403 统一出口（W2 · 只新增，不动既有 getWorkspaceContext）──

/**
 * 拒绝原因。既有 `getWorkspaceContext` 对全部四种情形一律 `return null`，
 * handler 只能统一回 401，于是「身份有效但无权」也被说成「未授权」——
 * 前端 api.ts 会在 401 上做一次无意义的 token refresh 往返，用户最后看到
 * 「未授权」而不是「无权限」。本枚举把两者分开。
 */
export type DenialReason =
  | "unauthenticated" // 无有效凭据 —— 真 401
  | "workspace_mismatch" // token 绑定的 wid 与 URL wid 不符
  | "not_a_member" // 身份有效，但不是该工作区成员
  | "write_policy"; // 成员，但写策略拒绝（如 viewer 写工作区数据）

/** 拒绝结果：带语义化的 HTTP 状态与原因，供 authFailure 直接构造响应。 */
export interface AuthDenial {
  ok: false;
  /** 401 仅代表「没有身份」；403 代表「有身份但无权」 */
  status: 401 | 403;
  reason: DenialReason;
}

/** 通过结果：与既有 getWorkspaceContext 的成功形态逐字段一致。 */
export interface AuthGranted {
  ok: true;
  payload: JWTPayload;
  member: { role: string; workspaceId: string };
  permissions?: Map<string, string>;
  temporaryGrant?: {
    tempRole: string;
    originalRole: string;
    expiresAt: Date;
  } | null;
}

/**
 * getWorkspaceContextV2 的返回值。
 *
 * `null` 只是为了与 v1 的调用形态保持一致，便于后续机械化迁移
 * （既有 handler 写的 `if (!ctx)` 能同时接住 null 与 denial）；
 * V2 本身**从不返回 null**——四个拒绝分支全部有明确语义，
 * 返回 null 会把 403 伪装成 401，那正是本函数要修的问题。
 * 调用方遇到 null 应按 500 处理（fail-closed，不可当作 401 重试）。
 */
export type WorkspaceContextV2 = AuthGranted | AuthDenial | null;

/**
 * getWorkspaceContext 的判别联合版本（W2 新增）。
 *
 * 刻意**复制**既有函数的逻辑体而非重构它：`web/lib/auth.ts` 属并行会话占区，
 * 本批不允许修改既有函数的任何一行（Spec §0.3）。两个函数因此暂时并存，
 * 语义必须一致——既有 25 处 `expect([401,403])` 断言依赖 v1 行为不变。
 *
 * 与 v1 的唯一差异是四个拒绝分支改为返回 `AuthDenial`：
 *  - :88  `if (!payload) return null`                 → unauthenticated / 401
 *  - :94  `payload.wid !== wid`                       → workspace_mismatch / 403
 *  - :107 `if (!member) return null`                  → not_a_member / 403
 *  - :198 `!decision.allowed`（写策略拒绝）           → write_policy / 403
 */
export async function getWorkspaceContextV2(
  req: NextRequest,
  wid: string,
): Promise<WorkspaceContextV2> {
  const payload = await authenticate(req);
  if (!payload) return { ok: false, status: 401, reason: "unauthenticated" };

  // wid 守卫（口径同 v1）：旧 token / Bearer 场景可能不带 wid，跳过守卫走成员资格校验。
  if (payload.wid && payload.wid !== wid) {
    return { ok: false, status: 403, reason: "workspace_mismatch" };
  }

  const member = await runWithWorkspace(
    wid,
    (tx) =>
      tx.member.findFirst({
        where: { userId: payload.sub, workspaceId: wid },
        select: { role: true, workspaceId: true },
      }),
    payload.sub,
  );
  if (!member) return { ok: false, status: 403, reason: "not_a_member" };

  // F2（任务 156）：为 member/viewer 角色一次性加载该工作区的权限覆盖。
  let permissions: Map<string, string> | undefined;
  if (member.role === "member" || member.role === "viewer") {
    const actionToCode: Record<string, string> = {
      create: "c",
      read: "r",
      update: "u",
      delete: "d",
    };
    const perms = await runWithWorkspace(
      wid,
      (tx) =>
        tx.memberPermission.findMany({
          where: { workspaceId: wid, role: member.role },
          select: { role: true, module: true, actions: true },
        }),
      payload.sub,
    );
    permissions = new Map<string, string>();
    for (const p of perms) {
      permissions.set(
        `${p.role}:${p.module}`,
        p.actions
          .map((a) => actionToCode[a] ?? "")
          .filter(Boolean)
          .join(""),
      );
    }
  }

  // F2（任务 186）：加载临时授权（若存在）。
  let temporaryGrant: {
    tempRole: string;
    originalRole: string;
    expiresAt: Date;
  } | null = null;
  if (member.role !== "owner") {
    const grant = await runWithWorkspace(
      wid,
      (tx) =>
        tx.temporaryGrant.findUnique({
          where: { userId_workspaceId: { userId: payload.sub, workspaceId: wid } },
          select: { tempRole: true, originalRole: true, expiresAt: true },
        }),
      payload.sub,
    );
    if (grant) {
      temporaryGrant = {
        tempRole: grant.tempRole,
        originalRole: grant.originalRole,
        expiresAt: grant.expiresAt,
      };
    }
  }

  const writeMode = parseWritePolicyMode(process.env.WRITE_POLICY_MODE);
  if (writeMode !== "off") {
    const tempRole =
      temporaryGrant && temporaryGrant.expiresAt.getTime() > Date.now()
        ? temporaryGrant.tempRole
        : null;
    const decision = decideWorkspaceWrite(
      {
        method: req.method,
        pathname: new URL(req.url).pathname,
        role: tempRole ?? member.role,
        overrides: permissions ?? null,
      },
      writeMode,
    );
    if (!decision.allowed) {
      console.error(
        `[write-policy] denied method=${req.method} role=${member.role}` +
          `${tempRole ? ` tempRole=${tempRole}` : ""} path=${new URL(req.url).pathname}` +
          ` reason=${decision.reason}`,
      );
      return { ok: false, status: 403, reason: "write_policy" };
    }
    if (decision.shadowDenied) {
      console.error(
        `[write-policy] shadow-deny method=${req.method} role=${member.role}` +
          ` path=${new URL(req.url).pathname} reason=${decision.reason}`,
      );
    }
  }

  return { ok: true, payload, member, permissions, temporaryGrant };
}
