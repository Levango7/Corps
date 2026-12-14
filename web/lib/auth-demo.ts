/**
 * 演示工作区一键登录的开关与凭据。
 *
 * 安全口径：
 * - 凭据只从环境变量读取，源码里不落任何演示密码；
 * - 生产环境默认关闭：必须显式 `DEMO_LOGIN_ENABLED=true` 且同时配置
 *   `DEMO_EMAIL` / `DEMO_PASSWORD` 才开放，避免把演示工作区变成公开写入面；
 * - `DEMO_LOGIN_ENABLED=false` 永远优先关闭（即使凭据齐全）；
 * - 未显式设置开关时：仅非生产环境且凭据已配置才开启，本地要跑演示需在
 *   未提交的 .env.local 里填 DEMO_EMAIL / DEMO_PASSWORD。
 */

export interface DemoCredentials {
  email: string;
  password: string;
}

export function demoCredentials(): DemoCredentials | null {
  const email = process.env.DEMO_EMAIL;
  const password = process.env.DEMO_PASSWORD;
  if (!email || !password) return null;
  return { email, password };
}

export function isDemoLoginEnabled(): boolean {
  if (process.env.DEMO_LOGIN_ENABLED === "false") return false;
  if (!demoCredentials()) return false;
  if (process.env.DEMO_LOGIN_ENABLED === "true") return true;
  // 未显式设置：仅非生产环境默认开启；生产必须显式启用。
  return process.env.NODE_ENV !== "production";
}
