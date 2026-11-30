/**
 * Nexusloom 环境契约自检（issue #401）。
 *
 * 用法（web 包内）：
 *   pnpm exec tsx scripts/check-nexusloom-config.ts [--mode local|private|public]
 *     [--env-file ../.env] [--probe] [--json]
 *
 * --probe 会以 NEXUSLOOM_API_KEY 调用 /health 与 /tasks：
 *  - /health 失败 = URL/网络不可达；
 *  - /tasks 401 = NEXUSLOOM_API_KEY 与 sidecar ADMIN_API_KEY 不一致。
 * 探测只发读请求，不写 sidecar 状态。
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  assertNexusloomUrl,
  classifyNexusloomUrl,
  validateNexusloomConfig,
} from "../lib/ai/nexusloom-config";

interface Args {
  mode?: string;
  envFile?: string;
  probe: boolean;
  json: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { probe: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--mode") {
      args.mode = argv[i + 1];
      i += 1;
    } else if (arg === "--env-file") {
      args.envFile = argv[i + 1];
      i += 1;
    } else if (arg === "--probe") {
      args.probe = true;
    } else if (arg === "--json") {
      args.json = true;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return args;
}

function loadEnvFile(path: string): void {
  if (!existsSync(path)) return;
  try {
    process.loadEnvFile(path);
  } catch (e) {
    console.error(`无法加载 ${path}: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  }
}

async function probe(): Promise<{ ok: boolean; message: string } | undefined> {
  const url = (process.env.NEXUSLOOM_URL ?? "").trim();
  if (!url) return undefined;
  const key = process.env.NEXUSLOOM_API_KEY ?? "";
  if (!key) return { ok: false, message: "NEXUSLOOM_API_KEY 未设置，无法探测" };

  let base: string;
  try {
    base = assertNexusloomUrl(
      url,
      (process.env.NEXUSLOOM_DEPLOYMENT_MODE ?? classifyNexusloomUrl(url)) as
        "local" | "private" | "public",
    );
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }

  const health = await fetch(`${base}/health`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!health.ok) {
    return {
      ok: false,
      message: `健康检查失败：HTTP ${health.status} ${base}/health`,
    };
  }

  const tasks = await fetch(`${base}/tasks`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(5_000),
  });
  if (tasks.status === 401) {
    return {
      ok: false,
      message: "NEXUSLOOM_API_KEY 与 sidecar ADMIN_API_KEY 不一致；请同步两侧后重试",
    };
  }
  if (!tasks.ok) {
    return {
      ok: false,
      message: `任务列表检查失败：HTTP ${tasks.status} ${base}/tasks`,
    };
  }
  return { ok: true, message: `连通性正常：${base}/health 与 /tasks 均返回 2xx` };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  loadEnvFile(args.envFile ? resolve(args.envFile) : resolve("../.env"));

  if (args.mode) {
    process.env.NEXUSLOOM_DEPLOYMENT_MODE = args.mode;
  }

  const result = validateNexusloomConfig(process.env as Record<string, string | undefined>);
  const probeResult = args.probe ? await probe() : undefined;

  if (args.json) {
    console.info(
      JSON.stringify(
        {
          ok: result.ok && (!args.probe || (probeResult?.ok ?? false)),
          mode: result.mode,
          deliveryEnabled: result.deliveryEnabled,
          dailyReportEnabled: result.dailyReportEnabled,
          errors: result.errors,
          warnings: result.warnings,
          probe: probeResult,
        },
        null,
        2,
      ),
    );
  } else {
    if (result.deliveryEnabled) {
      console.info(`交付域: ${result.mode === "unknown" ? "未显式声明" : result.mode} 形态`);
    }
    if (result.dailyReportEnabled) {
      console.info("日报 sidecar: 启用");
    }
    for (const warning of result.warnings) {
      console.warn(`WARN [${warning.code}] ${warning.variable}: ${warning.message}`);
    }
    for (const error of result.errors) {
      console.error(`ERROR [${error.code}] ${error.variable}: ${error.message}`);
    }
    if (probeResult) {
      if (probeResult.ok) {
        console.info(`PROBE OK: ${probeResult.message}`);
      } else {
        console.error(`PROBE FAIL: ${probeResult.message}`);
      }
    }
  }

  if (!result.ok || (args.probe && !probeResult?.ok)) {
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(2);
});
