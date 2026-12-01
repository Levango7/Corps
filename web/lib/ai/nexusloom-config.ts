/**
 * Nexusloom 环境契约（issue #401）。
 *
 * 三种部署形态共用一份变量集，但 URL 约束不同：
 *  - local：sidecar 跑在本机回环。
 *  - private：sidecar 跑在私网 IP 或 compose 服务名。
 *  - public：sidecar 是公网可达 HTTPS 服务（Vercel Serverless 无法访问回环/私网）。
 *
 * 校验器是纯函数，便于单测；CLI 只负责加载环境变量、打印结果和可选连通性探测。
 */

export type NexusloomDeploymentMode = "local" | "private" | "public";
export type NexusloomUrlClass = NexusloomDeploymentMode | "invalid";

export interface NexusloomConfigIssue {
  level: "error" | "warning";
  code: string;
  variable: string;
  message: string;
}

export interface NexusloomConfigResult {
  ok: boolean;
  mode: NexusloomDeploymentMode | "unknown";
  deliveryEnabled: boolean;
  dailyReportEnabled: boolean;
  errors: NexusloomConfigIssue[];
  warnings: NexusloomConfigIssue[];
}

const VALID_MODES = new Set<NexusloomDeploymentMode>(["local", "private", "public"]);
const COMPOSE_SERVICE_HOSTS = new Set(["nexusloom-admin", "nexusloom"]);
const MIN_SECRET_LENGTH = 32;

function isPlaceholderSecret(value: string): boolean {
  return /^(example|changeme|change-me|test|dummy|your|placeholder|secret)/i.test(value);
}

function secretIssues(name: string, value: string): NexusloomConfigIssue[] {
  const issues: NexusloomConfigIssue[] = [];
  if (value.length < MIN_SECRET_LENGTH) {
    issues.push({
      level: "error",
      code: "secret-too-short",
      variable: name,
      message: `${name} 长度不足 ${MIN_SECRET_LENGTH} 字符；用 openssl rand -hex 32 生成`,
    });
  }
  if (isPlaceholderSecret(value)) {
    issues.push({
      level: "error",
      code: "weak-secret",
      variable: name,
      message: `${name} 看起来是示例/弱默认值；必须替换为真实强随机值`,
    });
  }
  return issues;
}

function hostnameClass(hostname: string): NexusloomUrlClass {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "ip6-localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1"
  ) {
    return "local";
  }
  if (COMPOSE_SERVICE_HOSTS.has(host)) return "private";
  if (/^10\./.test(host) || /^192\.168\./.test(host)) return "private";
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return "private";
  if (
    host === "0.0.0.0" ||
    host === "::" ||
    host === "169.254.169.254" ||
    /^169\.254\./.test(host) ||
    /^192\.0\.2\./.test(host) ||
    /^198\.51\.100\./.test(host) ||
    /^203\.0\.113\./.test(host) ||
    /^224\./.test(host) ||
    /^240\./.test(host) ||
    /^fc/.test(host) ||
    /^fd/.test(host) ||
    /^fe8/.test(host) ||
    /^fe9/.test(host) ||
    /^fea/.test(host) ||
    /^feb/.test(host)
  ) {
    return "invalid";
  }
  return host.includes(".") ? "public" : "invalid";
}

export function classifyNexusloomUrl(raw: string): NexusloomUrlClass {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "invalid";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "invalid";
  if (url.username || url.password) return "invalid";
  return hostnameClass(url.hostname);
}

export function assertNexusloomUrl(raw: string, mode: NexusloomDeploymentMode): string {
  const cls = classifyNexusloomUrl(raw);
  if (cls === "invalid") {
    throw new Error(
      "NEXUSLOOM_URL 不是合法 URL：必须为 http(s)://host[:port]，不含用户名/密码，且主机为回环、私网 IP、compose 服务名 nexusloom-admin 或公网域名",
    );
  }
  if (cls !== mode) {
    throw new Error(
      `NEXUSLOOM_URL 与 NEXUSLOOM_DEPLOYMENT_MODE=${mode} 不匹配：本形态只接受 ${mode} 地址（当前地址分类为 ${cls}）`,
    );
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("NEXUSLOOM_URL 不是合法 URL");
  }
  if (mode === "public" && url.protocol !== "https:") {
    throw new Error("public 形态的 NEXUSLOOM_URL 必须使用 https");
  }
  return url.toString().replace(/\/$/, "");
}

export function inferNexusloomMode(raw: string): NexusloomDeploymentMode | "invalid" {
  const cls = classifyNexusloomUrl(raw);
  return cls === "invalid" ? "invalid" : cls;
}

function parseMode(raw: string | undefined): {
  mode: NexusloomDeploymentMode | "unknown";
  issue?: NexusloomConfigIssue;
} {
  const value = (raw ?? "").trim();
  if (!value) return { mode: "unknown" };
  if (!VALID_MODES.has(value as NexusloomDeploymentMode)) {
    return {
      mode: "unknown",
      issue: {
        level: "error",
        code: "invalid-mode",
        variable: "NEXUSLOOM_DEPLOYMENT_MODE",
        message: "NEXUSLOOM_DEPLOYMENT_MODE 必须是 local、private 或 public",
      },
    };
  }
  return { mode: value as NexusloomDeploymentMode };
}

function urlOrigin(raw: string): string | null {
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

function appUrlIssue(appUrl: string): NexusloomConfigIssue | null {
  if (!appUrl) return null;
  let url: URL;
  try {
    url = new URL(appUrl);
  } catch {
    return {
      level: "error",
      code: "invalid-app-url",
      variable: "NEXT_PUBLIC_APP_URL",
      message: "NEXT_PUBLIC_APP_URL 不是合法 URL；Webhook 回调 URL 由它拼接",
    };
  }
  if (url.protocol !== "https:") {
    return {
      level: "warning",
      code: "app-url-not-https",
      variable: "NEXT_PUBLIC_APP_URL",
      message: "NEXT_PUBLIC_APP_URL 建议使用 https；public 形态必须 https",
    };
  }
  return null;
}

export function validateNexusloomConfig(
  env: Record<string, string | undefined>,
): NexusloomConfigResult {
  const errors: NexusloomConfigIssue[] = [];
  const warnings: NexusloomConfigIssue[] = [];
  const push = (list: NexusloomConfigIssue[], issue: NexusloomConfigIssue) => list.push(issue);

  const parsedMode = parseMode(env.NEXUSLOOM_DEPLOYMENT_MODE);
  let mode: NexusloomDeploymentMode | "unknown" = parsedMode.mode;
  if (parsedMode.issue) push(errors, parsedMode.issue);

  const deliveryUrl = (env.NEXUSLOOM_URL ?? "").trim();
  const deliveryKey = (env.NEXUSLOOM_API_KEY ?? "").trim();
  const runtimeUrl = (env.LOOM_RUNTIME_URL ?? "").trim();
  const runtimeKey = (env.LOOM_RUNTIME_API_KEY ?? "").trim();
  const webhookSecret = (env.DELIVERABLE_WEBHOOK_SECRET ?? "").trim();
  const appUrl = (env.NEXT_PUBLIC_APP_URL ?? "").trim();
  const isProduction = env.NODE_ENV === "production";
  const insecureDev = ["1", "true"].includes(
    (env.DELIVERABLE_WEBHOOK_ALLOW_INSECURE_DEV ?? "").toLowerCase(),
  );

  const deliveryEnabled = deliveryUrl.length > 0;
  const dailyReportEnabled = runtimeUrl.length > 0;

  if (deliveryEnabled) {
    const urlClass = classifyNexusloomUrl(deliveryUrl);
    const inferredMode: NexusloomDeploymentMode | undefined =
      urlClass === "local" || urlClass === "private" ? urlClass : undefined;
    const effectiveMode: NexusloomDeploymentMode | "unknown" =
      mode === "unknown" ? (inferredMode ?? "unknown") : mode;
    if (urlClass === "invalid") {
      push(errors, {
        level: "error",
        code: "invalid-delivery-url",
        variable: "NEXUSLOOM_URL",
        message:
          "NEXUSLOOM_URL 不是合法 URL：必须为 http(s)://host[:port]，不含用户名/密码，且主机为回环、私网 IP、compose 服务名 nexusloom-admin 或公网域名",
      });
    } else if (effectiveMode === "unknown") {
      push(errors, {
        level: "error",
        code: "public-url-requires-mode",
        variable: "NEXUSLOOM_DEPLOYMENT_MODE",
        message:
          "公网 NEXUSLOOM_URL 必须显式设置 NEXUSLOOM_DEPLOYMENT_MODE=public，并确认使用 https",
      });
    } else {
      if (mode === "unknown") mode = effectiveMode;
      try {
        assertNexusloomUrl(deliveryUrl, effectiveMode);
      } catch (e) {
        push(errors, {
          level: "error",
          code: "invalid-delivery-url",
          variable: "NEXUSLOOM_URL",
          message: e instanceof Error ? e.message : String(e),
        });
      }
    }
    if (!deliveryKey) {
      push(errors, {
        level: "error",
        code: "missing-delivery-key",
        variable: "NEXUSLOOM_API_KEY",
        message:
          "NEXUSLOOM_API_KEY 必填：生成后同步设置 sidecar 的 ADMIN_API_KEY（compose 已透传）",
      });
    } else {
      for (const issue of secretIssues("NEXUSLOOM_API_KEY", deliveryKey)) {
        push(errors, issue);
      }
    }
  } else if (deliveryKey) {
    push(warnings, {
      level: "warning",
      code: "delivery-key-without-url",
      variable: "NEXUSLOOM_API_KEY",
      message:
        "NEXUSLOOM_API_KEY 已设置但 NEXUSLOOM_URL 为空；默认回环地址在容器或 Serverless 环境不可达",
    });
  }

  if (dailyReportEnabled) {
    const runtimeClass = classifyNexusloomUrl(runtimeUrl);
    if (runtimeClass !== "public") {
      push(errors, {
        level: "error",
        code: "invalid-runtime-url",
        variable: "LOOM_RUNTIME_URL",
        message:
          "LOOM_RUNTIME_URL 只接受公网 http/https 地址，拒绝 localhost、环回、私有或保留地址；本地/私网形态请留空并使用内置模型",
      });
    } else if (mode === "public" && !runtimeUrl.startsWith("https://")) {
      push(errors, {
        level: "error",
        code: "runtime-url-not-https",
        variable: "LOOM_RUNTIME_URL",
        message: "public 形态的 LOOM_RUNTIME_URL 必须使用 https",
      });
    }
    if (!runtimeKey) {
      push(errors, {
        level: "error",
        code: "missing-runtime-key",
        variable: "LOOM_RUNTIME_API_KEY",
        message: "LOOM_RUNTIME_API_KEY 必填：公网 sidecar 的非回环调用必须鉴权",
      });
    } else {
      for (const issue of secretIssues("LOOM_RUNTIME_API_KEY", runtimeKey)) {
        push(errors, issue);
      }
    }
  }

  if (webhookSecret) {
    for (const issue of secretIssues("DELIVERABLE_WEBHOOK_SECRET", webhookSecret)) {
      push(errors, issue);
    }
  } else if (mode === "public") {
    push(errors, {
      level: "error",
      code: "missing-webhook-secret",
      variable: "DELIVERABLE_WEBHOOK_SECRET",
      message:
        "public 形态必须设置 DELIVERABLE_WEBHOOK_SECRET，用于 sidecar 回调 Corps 时校验 X-Deliverable-Secret",
    });
  } else if (deliveryEnabled) {
    push(warnings, {
      level: "warning",
      code: "webhook-secret-unset",
      variable: "DELIVERABLE_WEBHOOK_SECRET",
      message:
        "未设置 DELIVERABLE_WEBHOOK_SECRET；sidecar 无法回调 Corps，交付状态只能靠 Corps 轮询",
    });
  }

  if (deliveryEnabled && dailyReportEnabled) {
    const deliveryOrigin = urlOrigin(deliveryUrl);
    const runtimeOrigin = urlOrigin(runtimeUrl);
    if (
      deliveryOrigin &&
      runtimeOrigin &&
      deliveryOrigin === runtimeOrigin &&
      deliveryKey &&
      runtimeKey &&
      deliveryKey !== runtimeKey
    ) {
      push(errors, {
        level: "error",
        code: "sidecar-key-mismatch",
        variable: "NEXUSLOOM_API_KEY/LOOM_RUNTIME_API_KEY",
        message:
          "NEXUSLOOM_API_KEY 与 LOOM_RUNTIME_API_KEY 指向同一 sidecar 但不一致；两者必须相同，或改用不同 sidecar 实例",
      });
    }
  }

  if (webhookSecret && deliveryKey && webhookSecret === deliveryKey) {
    push(errors, {
      level: "error",
      code: "secret-reuse",
      variable: "DELIVERABLE_WEBHOOK_SECRET",
      message: "DELIVERABLE_WEBHOOK_SECRET 不得与 NEXUSLOOM_API_KEY 复用；每个通道独立生成",
    });
  }
  if (webhookSecret && runtimeKey && webhookSecret === runtimeKey) {
    push(errors, {
      level: "error",
      code: "secret-reuse",
      variable: "DELIVERABLE_WEBHOOK_SECRET",
      message: "DELIVERABLE_WEBHOOK_SECRET 不得与 LOOM_RUNTIME_API_KEY 复用；每个通道独立生成",
    });
  }

  const appUrlIssueValue = appUrlIssue(appUrl);
  if (appUrlIssueValue) {
    push(appUrlIssueValue.level === "error" ? errors : warnings, appUrlIssueValue);
  }
  if (mode === "public" && !appUrl) {
    push(errors, {
      level: "error",
      code: "missing-app-url",
      variable: "NEXT_PUBLIC_APP_URL",
      message:
        "public 形态必须设置 NEXT_PUBLIC_APP_URL，用于拼接 sidecar 回注册的 Webhook 回调 URL",
    });
  }

  if (isProduction && insecureDev) {
    push(errors, {
      level: "error",
      code: "insecure-dev-in-production",
      variable: "DELIVERABLE_WEBHOOK_ALLOW_INSECURE_DEV",
      message: "生产环境禁止启用 DELIVERABLE_WEBHOOK_ALLOW_INSECURE_DEV",
    });
  }

  if (!deliveryEnabled && !dailyReportEnabled) {
    push(warnings, {
      level: "warning",
      code: "nexusloom-disabled",
      variable: "NEXUSLOOM_URL/LOOM_RUNTIME_URL",
      message: "未启用 Nexusloom：交付域与日报 sidecar 均为关闭状态",
    });
  }

  return {
    ok: errors.length === 0,
    mode,
    deliveryEnabled,
    dailyReportEnabled,
    errors,
    warnings,
  };
}
