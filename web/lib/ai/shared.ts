import { NextRequest, NextResponse } from "next/server";
import { auth, authenticate } from "@/lib/auth";
import { apiMsg } from "@/lib/api-messages";
import { AiQuotaExceededError } from "@/lib/ai/usage-limit";
import { isDeepSeekConfigured, isOpenAIConfigured, isSlotAllowed } from "@/lib/ai/deepseek";

/**
 * AI 路由共享认证与响应辅助。
 *
 * 认证策略与 /api/v1/users/me 同源：优先 Better Auth session（浏览器 cookie），
 * 回退到 JWT access_token（API 客户端 Bearer），保证两种调用方式均可访问。
 */

/**
 * 获取当前用户 ID：优先 Better Auth session，回退到 JWT access_token。
 */
export async function getUserId(req: NextRequest): Promise<string | null> {
  // 1) 先尝试 Better Auth session（浏览器端主路径）
  try {
    const session = await auth.api.getSession({ headers: req.headers });
    if (session?.user?.id) return session.user.id;
  } catch {
    // session 不存在或已过期，回退到 JWT
  }
  // 2) 回退到 JWT access_token（API 客户端 / curl 测试）
  const payload = await authenticate(req);
  return payload?.sub ?? null;
}

/** 未认证响应（401） */
export function unauthorizedResponse(req: NextRequest): NextResponse {
  return NextResponse.json(
    { code: 401, message: apiMsg(req, "unauthorized"), data: null },
    { status: 401 },
  );
}

/** AI 服务未配置响应（503）
 *
 * code 对齐统一数字模式（原 "AI_NOT_CONFIGURED" 字符串违反 { code, data, message } 信封约定）。
 * message 走 api-messages.ts 的 aiNotConfigured 键（此前硬编码英文，中文用户拿到英文）。
 */
export function aiNotConfiguredResponse(req: NextRequest): NextResponse {
  return NextResponse.json(
    { code: 503, message: apiMsg(req, "aiNotConfigured"), data: null },
    { status: 503 },
  );
}

/**
 * 检查 AI 服务是否已配置：任一槽位「API key 非空**且**白名单放行（chat 档）」即为 true。
 *
 * 与旧口径（只看 key 非空）的区别：`AI_PROVIDER_ALLOWLIST` 非法或端点/模型未命中时
 * 返回 false（fail-closed），路由统一 503 + aiNotConfigured 文案；不会向未授权端点发请求。
 */
export function isAiConfigured(): boolean {
  return (
    (isDeepSeekConfigured() && isSlotAllowed("deepseek", "chat")) ||
    (isOpenAIConfigured() && isSlotAllowed("openai", "chat"))
  );
}

/**
 * AI 配额超限的统一错误出口（2026-10-08：限额从"提示不阻断"改为真拦截）。
 *
 * 路由 catch 块顶部调用：非配额错误返回 null（继续走原有 500 处理），
 * 配额错误返回 429 + 超限原因。判定与响应映射集中在此，路由侧不复制分支。
 */
export function aiQuotaExceededResponse(req: NextRequest, error: unknown): NextResponse | null {
  if (error instanceof AiQuotaExceededError) {
    return NextResponse.json(
      {
        code: 429,
        message: apiMsg(req, "aiQuotaExceeded"),
        data: { reason: error.reason, usagePercent: error.usagePercent ?? null },
      },
      { status: 429 },
    );
  }
  return null;
}

/**
 * AI 输出格式异常的统一错误出口（2026-11-22：解析失败不再伪装成 500）。
 *
 * LLM 偶发返回不合规 JSON（截断 / 前后闲话 / 围栏残缺）是常态风险；此前这类失败
 * 在各路由 catch 里统一落 500「服务器内部错误」——语义误导（像本服务坏了），
 * 且用户不知道「重试可能就好」。判定集中在此（与 aiQuotaExceededResponse 同款
 * 模式，路由侧不复制分支）：error 是 JSON.parse 的 SyntaxError → 返回 502 +
 * 明确可重试文案；其余错误返回 null 继续走原 500 处理。
 */
export function aiOutputFormatResponse(req: NextRequest, error: unknown): NextResponse | null {
  if (error instanceof SyntaxError) {
    return NextResponse.json(
      { code: 502, message: apiMsg(req, "aiOutputFormatError"), data: null },
      { status: 502 },
    );
  }
  return null;
}
/**
 * 获取当前用户 ID + 工作区 ID（用于 AI 使用量跟踪）。
 *
 * userId 优先 Better Auth session，回退到 JWT access_token（与 getUserId 一致）。
 * workspaceId 仅从 JWT payload.wid 获取（Better Auth session 不含 wid）；
 * 若 JWT 不存在（纯 Better Auth session 场景），workspaceId 为 null，
 * 调用方应跳过 usage tracking（AiUsageLog.workspaceId 为必填外键）。
 *
 * @returns { userId, workspaceId } 或 null（未认证）
 */
export async function getUserIdAndWorkspaceId(
  req: NextRequest,
): Promise<{ userId: string; workspaceId: string | null } | null> {
  const userId = await getUserId(req);
  if (!userId) return null;
  const payload = await authenticate(req);
  return { userId, workspaceId: payload?.wid ?? null };
}
