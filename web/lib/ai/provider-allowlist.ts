import { logger } from "@/lib/logger";

/**
 * AI 模型 / 端点白名单（G3 / 2B 模型适配层）—— fail-closed。
 *
 * 规格：`docs/private-delivery/W3-模型适配层规格-G3-20261231.md`（§5、§7）。
 *
 * 设计要点：
 *  - 默认（`AI_PROVIDER_ALLOWLIST` 未设置或空白）使用内置规则：只放行
 *    DeepSeek 官方与 OpenAI 官方的默认端点与默认模型，保持现有部署行为不变。
 *  - `AI_PROVIDER_ALLOWLIST` 非空即**整体替换**内置规则（不与内置合并）——
 *    避免"以为收紧了、其实官方端点仍被放行"的隐式宽放。
 *  - 非法 JSON / 非数组 / 任一条目结构非法（未知字段、空 models、裸 `*`、模型名
 *    中间带 `*` 等）→ 整份配置判为非法 → deny-all（fail-closed）。
 *  - 本模块**不在模块加载期抛错**：所有解析在 `checkProviderAllowed` 调用时完成，
 *    每次读取 `process.env.AI_PROVIDER_ALLOWLIST`（便于 `vi.stubEnv` 测试与收紧
 *    立即生效）。非法配置只记 logger.error，不抛异常。
 *  - 日志脱敏：只记录 { slot, host, modelId, reason }，绝不记录 API key、Authorization
 *    头、完整 baseURL（含查询串）或提示词内容。
 */

export type ProviderSlot = "deepseek" | "openai";
export type ProviderKind = "chat" | "reasoner";

export interface AllowlistRule {
  /** URL hostname，小写；仅精确匹配（不支持通配 / CIDR / 后缀匹配） */
  readonly host: string;
  /** 精确模型名，或末尾单个 `*` 的前缀匹配（如 `qwen-*`） */
  readonly models: readonly string[];
  /** 可选，仅用于日志可读 */
  readonly name?: string;
}

export type AllowlistRejectReason =
  "invalid-allowlist" | "host-not-allowed" | "model-not-allowed" | "invalid-base-url";

export type AllowlistDecision =
  { allowed: true; rule: AllowlistRule } | { allowed: false; reason: AllowlistRejectReason };

/** 内置默认规则：现有四个默认模型 + 两个官方 host，保证不配置白名单时行为不变 */
export const BUILTIN_PROVIDER_ALLOWLIST: readonly AllowlistRule[] = [
  {
    name: "deepseek-official",
    host: "api.deepseek.com",
    models: ["deepseek-chat", "deepseek-reasoner"],
  },
  {
    name: "openai-official",
    host: "api.openai.com",
    models: ["gpt-4o-mini", "o3-mini"],
  },
];

/** 槽位 → 环境变量名与默认值（与 deepseek.ts 的客户端/模型构造保持同一来源） */
const SLOT_ENV: Record<
  ProviderSlot,
  {
    baseUrlEnv: string;
    baseUrlDefault: string;
    chatModelEnv: string;
    chatModelDefault: string;
    reasonerModelEnv: string;
    reasonerModelDefault: string;
  }
> = {
  deepseek: {
    baseUrlEnv: "DEEPSEEK_BASE_URL",
    baseUrlDefault: "https://api.deepseek.com/v1",
    chatModelEnv: "DEEPSEEK_CHAT_MODEL",
    chatModelDefault: "deepseek-chat",
    reasonerModelEnv: "DEEPSEEK_REASONER_MODEL",
    reasonerModelDefault: "deepseek-reasoner",
  },
  openai: {
    baseUrlEnv: "OPENAI_BASE_URL",
    baseUrlDefault: "https://api.openai.com/v1",
    chatModelEnv: "OPENAI_CHAT_MODEL",
    chatModelDefault: "gpt-4o-mini",
    reasonerModelEnv: "OPENAI_REASONER_MODEL",
    reasonerModelDefault: "o3-mini",
  },
};

/** 槽位生效的 baseURL（与 deepseek.ts 同口径：空串 `||` 回落默认端点） */
export function getProviderBaseUrl(slot: ProviderSlot): string {
  const cfg = SLOT_ENV[slot];
  return process.env[cfg.baseUrlEnv] || cfg.baseUrlDefault;
}

/** 槽位生效的模型 ID（与 deepseek.ts 同口径：空串 `||` 回落默认模型） */
export function getProviderModelId(slot: ProviderSlot, kind: ProviderKind): string {
  const cfg = SLOT_ENV[slot];
  return kind === "chat"
    ? process.env[cfg.chatModelEnv] || cfg.chatModelDefault
    : process.env[cfg.reasonerModelEnv] || cfg.reasonerModelDefault;
}

/**
 * 槽位生效端点解析：baseUrl / host（小写、IPv6 去方括号；无法解析为 null）/ modelId。
 * host 仅用于白名单匹配与日志，不参与请求。
 */
export function getProviderEndpoint(
  slot: ProviderSlot,
  kind: ProviderKind,
): { baseUrl: string; host: string | null; modelId: string } {
  const baseUrl = getProviderBaseUrl(slot);
  const modelId = getProviderModelId(slot, kind);
  let host: string | null = null;
  try {
    const parsed = new URL(baseUrl);
    host = parsed.hostname.toLowerCase();
    if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  } catch {
    // baseURL 无法解析 → host 保持 null（调用方按 invalid-base-url 拒绝）
  }
  return { baseUrl, host, modelId };
}

/** 允许的条目字段；出现 protocol / sdk / api 等额外字段即视为非 OpenAI 兼容声明 → 整份非法 */
const ALLOWED_RULE_KEYS = new Set(["host", "models", "name"]);

/**
 * 解析并校验 `AI_PROVIDER_ALLOWLIST`。
 * @returns 规则数组；`null` 表示整份配置非法（调用方按 deny-all 处理）
 */
function parseAllowlist(raw: string): AllowlistRule[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;

  const rules: AllowlistRule[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    if (Object.keys(record).some((key) => !ALLOWED_RULE_KEYS.has(key))) return null;

    const rawHost = record.host;
    if (typeof rawHost !== "string") return null;
    const host = rawHost.trim().toLowerCase();
    if (host === "" || host.includes("/") || host.includes("://") || /\s/.test(host)) return null;

    const rawModels = record.models;
    if (!Array.isArray(rawModels) || rawModels.length === 0) return null;
    const models: string[] = [];
    for (const rawModel of rawModels) {
      if (typeof rawModel !== "string") return null;
      if (rawModel === "" || rawModel === "*") return null;
      const starIndex = rawModel.indexOf("*");
      // 只允许末尾单个 `*` 作为前缀匹配；中间/多个 `*` 一律判非法
      if (starIndex !== -1 && !(starIndex === rawModel.length - 1 && rawModel.length > 1)) {
        return null;
      }
      models.push(rawModel);
    }

    const rawName = record.name;
    if (rawName !== undefined && typeof rawName !== "string") return null;
    rules.push(rawName === undefined ? { host, models } : { host, models, name: rawName });
  }
  return rules;
}

/** 模型名是否被该规则允许（精确或末尾单个 `*` 前缀；区分大小写） */
function ruleAllowsModel(rule: AllowlistRule, modelId: string): boolean {
  for (const pattern of rule.models) {
    if (pattern === modelId) return true;
    if (pattern.endsWith("*") && pattern.length > 1 && modelId.startsWith(pattern.slice(0, -1))) {
      return true;
    }
  }
  return false;
}

/** 放行路径首次求值日志去重键（避免每次调用刷 info） */
let lastAllowedLogKey: string | null = null;
/** 配置非法 error 日志去重键（同一个非法值只报一次；换值立即再报） */
let lastInvalidLogKey: string | null = null;

function logFirstAllowed(source: "builtin" | "env", rules: readonly AllowlistRule[]): void {
  const key = `${source}:${JSON.stringify(rules)}`;
  if (lastAllowedLogKey === key) return;
  lastAllowedLogKey = key;
  logger.info("[ai-allowlist] 生效的模型/端点白名单", {
    source,
    ruleCount: rules.length,
    rules: rules.map((rule) => ({ host: rule.host, models: [...rule.models] })),
  });
}

function logInvalidOnce(raw: string): void {
  if (lastInvalidLogKey === raw) return;
  lastInvalidLogKey = raw;
  logger.error("[ai-allowlist] AI_PROVIDER_ALLOWLIST 配置非法，已按 deny-all 处理", {
    reason: "invalid-allowlist",
  });
}

/** 拒绝调用时的来源模型错误（fail-closed） */
export class AiProviderNotAllowedError extends Error {
  readonly code = "AI_PROVIDER_NOT_ALLOWED";
  readonly slot: ProviderSlot;
  readonly host: string | null;
  readonly modelId: string;
  readonly reason: AllowlistRejectReason;

  constructor(init: {
    slot: ProviderSlot;
    host: string | null;
    modelId: string;
    reason: AllowlistRejectReason;
    message?: string;
  }) {
    super(
      init.message ??
        `AI provider not allowed (slot=${init.slot}, host=${init.host ?? "unknown"}, model=${init.modelId}, reason=${init.reason})`,
    );
    this.name = "AiProviderNotAllowedError";
    this.slot = init.slot;
    this.host = init.host;
    this.modelId = init.modelId;
    this.reason = init.reason;
  }
}

/**
 * 判定某槽位某档位是否被白名单放行。
 *
 * 每次调用读取 `process.env.AI_PROVIDER_ALLOWLIST`（收紧立即生效）；拒绝路径
 * 记录 logger.warn（非法配置为 logger.error），字段固定 { slot, host, modelId, reason }。
 */
export function checkProviderAllowed(slot: ProviderSlot, kind: ProviderKind): AllowlistDecision {
  const { host, modelId } = getProviderEndpoint(slot, kind);
  const raw = process.env.AI_PROVIDER_ALLOWLIST;
  const useBuiltin = typeof raw !== "string" || raw.trim() === "";
  const rules = useBuiltin ? BUILTIN_PROVIDER_ALLOWLIST : parseAllowlist(raw);

  if (rules === null) {
    logInvalidOnce(raw ?? "");
    return { allowed: false, reason: "invalid-allowlist" };
  }
  if (host === null) {
    const reason: AllowlistRejectReason = "invalid-base-url";
    logger.warn("[ai-allowlist] 拒绝模型调用：baseURL 无法解析", {
      slot,
      host: null,
      modelId,
      reason,
    });
    return { allowed: false, reason };
  }

  for (const rule of rules) {
    if (rule.host !== host) continue;
    if (ruleAllowsModel(rule, modelId)) {
      logFirstAllowed(useBuiltin ? "builtin" : "env", rules);
      return { allowed: true, rule };
    }
  }

  const hostMatched = rules.some((rule) => rule.host === host);
  const reason: AllowlistRejectReason = hostMatched ? "model-not-allowed" : "host-not-allowed";
  logger.warn("[ai-allowlist] 拒绝模型调用", { slot, host, modelId, reason });
  return { allowed: false, reason };
}
