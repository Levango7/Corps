/**
 * 演示工作区一键登录的开关、凭据与目标工作区。
 *
 * 安全口径（2026-12-14 独立安全审查后收紧）：
 * - 凭据只从环境变量读取，源码里不落任何演示密码；
 * - 所有环境都必须显式 `DEMO_LOGIN_ENABLED=true`（不再「非生产默认开启」，
 *   避免 NODE_ENV=test 的 staging 意外公开）；
 * - 同时必须配置 `DEMO_EMAIL` / `DEMO_PASSWORD` / `DEMO_WORKSPACE_ID` 才开放；
 * - `DEMO_WORKSPACE_ID` 是强制边界：登录后只允许进入这一个工作区，防止把
 *   DEMO_EMAIL 误指到真实员工账号后，访客拿到该账号其他工作区的会话。
 */

export interface DemoCredentials {
  email: string;
  password: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function demoCredentials(): DemoCredentials | null {
  const email = process.env.DEMO_EMAIL;
  const password = process.env.DEMO_PASSWORD;
  if (!email || !password) return null;
  return { email, password };
}

export function demoWorkspaceId(): string | null {
  const wid = process.env.DEMO_WORKSPACE_ID?.trim();
  if (!wid || !UUID_RE.test(wid)) return null;
  return wid;
}

export function isDemoLoginEnabled(): boolean {
  if (process.env.DEMO_LOGIN_ENABLED !== "true") return false;
  return Boolean(demoCredentials()) && Boolean(demoWorkspaceId());
}
