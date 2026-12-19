import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { apiMsg } from "@/lib/api-messages";
import { logger } from "@/lib/logger";
import { withRed } from "@/lib/red-metrics";

/**
 * 真实健康检查（而非静态 200）：
 * Docker healthcheck 与 CI 启动等待（curl /api/health）都依赖本端点判断服务
 * 是否真正可用——若只返回静态 JSON，DB 未就绪时容器也会被判定 healthy，
 * 流量会被路由到一个必然报错的实例。因此这里真实执行一条 SELECT 1 探测。
 */
async function getHealth(req: NextRequest) {
  // Promise.race：DB 探测与 8 秒超时赛跑，防止 DB 挂起时 healthcheck 长时间阻塞。
  // 8s 低于 pg 池取连接超时 10s（lib/prisma.ts）与 smoke curl --max-time 10，
  // 覆盖冷启动/冷唤醒 2–8s 抖动；不接 withDbRetry 的 30s 预算（会超 curl 的 10s）。
  const TIMEOUT_MS = 8_000;
  // 提到 try 外声明：finally 也要清理，消除 DB 快速 reject 时定时器挂到超时的泄漏。
  let timer: ReturnType<typeof setTimeout> | undefined;
  // 注意：Prisma 7 的 $queryRaw/$queryRawUnsafe 签名仅 (template|Sql, ...values)，
  // 不接受 AbortSignal，也无文档化的 in-flight 查询取消 API。超时分支只是不再等待：
  // SELECT 1 会在后台继续跑到自身结束才归还连接。本端点仅由 Docker healthcheck 与
  // 低频定时 Smoke 调用，并发极低，该窗口在无流量放大下无害；不为此引入依赖或改
  // lib/prisma.ts。
  try {
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Database probe timeout")), TIMEOUT_MS);
      }),
    ]);
    return NextResponse.json({
      code: 200,
      data: {
        status: "ok",
        db: "up",
        // 进程运行秒数：供监控判断进程是否频繁重启（如 OOM/崩溃循环）
        uptimeSec: Math.round(process.uptime()),
      },
    });
  } catch (err) {
    // 脱敏硬要求：Prisma 探测失败的 err.message 常含主机名+端口甚至连接串
    // （DATABASE_URL），绝不能把原始消息 / stack / String(err) 写进日志。
    // 日志里的 message 只取代码内常量，errorName / prismaCode 也均为安全标识。
    const isTimeout = err instanceof Error && err.message.includes("Database probe timeout");
    const rawCode =
      typeof err === "object" && err !== null && "code" in err
        ? (err as { code?: unknown }).code
        : undefined;
    const prismaCode =
      typeof rawCode === "string" && /^P\d{4}$/.test(rawCode) ? rawCode : undefined;

    logger.error("database probe failed", {
      endpoint: "health",
      errorName: err instanceof Error ? err.name : "NonError",
      message: isTimeout ? "Database probe timeout" : "database probe error",
      isTimeout,
      ...(prismaCode ? { prismaCode } : {}),
    });
    return NextResponse.json(
      {
        code: 503,
        data: {
          status: "degraded",
          db: "down",
          // 诊断字段（不含任何敏感信息）：让 503 的排查不必去翻日志就能区分
          // 「DB 挂起超时」与「连接/鉴权失败」。
          //   isTimeout   : Promise.race 的 8s 超时分支（DB 无响应）
          //   prismaCode  : 仅白名单 P####，是 Prisma 的公开错误码，不含主机/端口
          // 刻意不带 err.message / stack：Prisma 的 message 常含主机名+端口甚至
          // 连接串，写进响应体等于把 DATABASE_URL 泄露给未授权探活方。
          isTimeout,
          ...(prismaCode ? { prismaCode } : {}),
        },
        message: apiMsg(req, "databaseUnreachable"),
      },
      { status: 503 },
    );
  } finally {
    // 成功 / DB 快速 reject / 超时三条路径统一清理，避免活跃定时器泄漏。
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export const GET = withRed(getHealth);
