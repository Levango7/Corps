// POST /api/v1/ai/deliverables/webhook?wid=xxx — sidecar 交付事件回写
//
// 认证：X-Deliverable-Secret 共享密钥；生产缺失密钥时 fail-closed。
// 事件：兼容 nexusloom 的 {event,payload} 信封与旧扁平结构。

import { createHash, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { runWithWorkspace } from "@/lib/auth";
import { apiMsg } from "@/lib/api-messages";
import { withRed } from "@/lib/red-metrics";

const eventStatuses: Record<string, string> = {
  "task.created": "queued",
  "task.started": "running",
  "task.completed": "completed",
  "task.failed": "failed",
  "task.cancelled": "cancelled",
};

const statuses = z.enum([
  "queued",
  "running",
  "paused",
  "awaiting_approval",
  "done",
  "completed",
  "failed",
  "error",
  "cancelled",
]);

const eventSchema = z
  .object({
    event: z.string().min(1).max(100).optional(),
    event_id: z.string().min(1).max(160).optional(),
    hook_id: z.string().max(200).optional(),
    timestamp: z.union([z.string(), z.number()]).optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
    task_id: z.string().min(1).max(64).optional(),
    status: statuses.optional(),
    output_path: z.string().max(500).optional(),
    output_content: z.string().max(200_000).optional(),
    finished_at: z.string().optional(),
  })
  .superRefine((body, ctx) => {
    const payload = body.payload;
    if (payload) {
      if (typeof payload.task_id !== "string" || !payload.task_id || payload.task_id.length > 64) {
        ctx.addIssue({ code: "custom", path: ["payload", "task_id"], message: "invalid task_id" });
      }
      for (const key of ["status", "output_path", "output_content", "finished_at"] as const) {
        if (payload[key] !== undefined && typeof payload[key] !== "string") {
          ctx.addIssue({ code: "custom", path: ["payload", key], message: `invalid ${key}` });
        }
      }
      const parsed = statuses.safeParse(payload.status);
      if (payload.status !== undefined && !parsed.success) {
        ctx.addIssue({ code: "custom", path: ["payload", "status"], message: "invalid status" });
      }
      if (
        payload.event_id !== undefined &&
        (typeof payload.event_id !== "string" || !payload.event_id || payload.event_id.length > 160)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["payload", "event_id"],
          message: "invalid event_id",
        });
      }
      if (typeof payload.output_path === "string" && payload.output_path.length > 500) {
        ctx.addIssue({
          code: "custom",
          path: ["payload", "output_path"],
          message: "invalid output_path",
        });
      }
      if (typeof payload.output_content === "string" && payload.output_content.length > 200_000) {
        ctx.addIssue({
          code: "custom",
          path: ["payload", "output_content"],
          message: "invalid output_content",
        });
      }
      if (
        typeof payload.finished_at === "string" &&
        Number.isNaN(Date.parse(payload.finished_at))
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["payload", "finished_at"],
          message: "invalid finished_at",
        });
      }
    } else if (!body.task_id) {
      ctx.addIssue({ code: "custom", path: ["task_id"], message: "task_id is required" });
    }
    const status = payload?.status ?? body.status ?? (body.event && eventStatuses[body.event]);
    if (!status || !statuses.safeParse(status).success) {
      ctx.addIssue({ code: "custom", path: ["status"], message: "status is required" });
    }
  });

type WebhookEvent = z.infer<typeof eventSchema>;
type NormalizedEvent = {
  taskId: string;
  status: z.infer<typeof statuses>;
  outputPath?: string;
  outputContent?: string;
  finishedAt?: string;
  eventId?: string;
  fingerprint: string;
};

function normalizeEvent(body: WebhookEvent): NormalizedEvent {
  const payload = body.payload ?? body;
  const taskId = payload.task_id as string;
  const status = (payload.status ??
    body.status ??
    eventStatuses[body.event!]) as NormalizedEvent["status"];
  const outputPath = (payload.output_path ?? body.output_path) as string | undefined;
  const outputContent = (payload.output_content ?? body.output_content) as string | undefined;
  const finishedAt = (payload.finished_at ?? body.finished_at) as string | undefined;
  if (finishedAt && Number.isNaN(Date.parse(finishedAt))) throw new Error("invalid finished_at");
  const eventId = body.event_id ?? (payload.event_id as string | undefined);
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        task_id: taskId,
        status,
        output_path: outputPath ?? "",
        output_content: outputContent ?? "",
        finished_at: finishedAt ?? "",
        // 无事件 ID 时，投递时间用于区分同一任务续跑产生的同状态事件。
        ...(eventId ? {} : { timestamp: body.timestamp ?? "" }),
      }),
    )
    .digest("hex");
  return { taskId, status, outputPath, outputContent, finishedAt, eventId, fingerprint };
}

function secretOk(req: NextRequest): boolean {
  const expected = process.env.DELIVERABLE_WEBHOOK_SECRET ?? "";
  if (!expected) {
    return (
      process.env.NODE_ENV !== "production" &&
      ["1", "true"].includes(process.env.DELIVERABLE_WEBHOOK_ALLOW_INSECURE_DEV ?? "")
    );
  }
  const actual = req.headers.get("x-deliverable-secret");
  if (!actual) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(actual);
  return left.length === right.length && timingSafeEqual(left, right);
}

class WebhookConflict extends Error {}

function json(
  req: NextRequest,
  status: number,
  key: Parameters<typeof apiMsg>[1],
  data: unknown = null,
) {
  return NextResponse.json({ code: status, message: apiMsg(req, key), data }, { status });
}

async function postDeliverableWebhook(req: NextRequest) {
  if (!secretOk(req)) return json(req, 401, "unauthorized");

  const wid = new URL(req.url).searchParams.get("wid") ?? "";
  if (!z.string().uuid().safeParse(wid).success) return json(req, 400, "invalidParams");

  let event: NormalizedEvent;
  try {
    event = normalizeEvent(eventSchema.parse(await req.json()));
  } catch {
    return json(req, 400, "invalidBody");
  }

  const eventKey = event.eventId ? `id:${event.eventId}` : `fp:${event.fingerprint}`;

  try {
    const result = await runWithWorkspace(
      wid,
      async (tx) => {
        const row = await tx.deliverable.findFirst({
          where: { workspaceId: wid, taskId: event.taskId },
          select: { id: true, status: true },
        });
        if (!row) return null;

        const inserted = await tx.deliverableWebhookEvent.createMany({
          data: {
            workspaceId: wid,
            eventKey,
            deliverableId: row.id,
            taskId: event.taskId,
            fingerprint: event.fingerprint,
            status: event.status,
          },
          skipDuplicates: true,
        });

        let duplicate = false;
        if (inserted.count === 0) {
          const existing = await tx.deliverableWebhookEvent.findUnique({
            where: { workspaceId_eventKey: { workspaceId: wid, eventKey } },
            select: { taskId: true, fingerprint: true },
          });
          if (
            !existing ||
            existing.taskId !== event.taskId ||
            existing.fingerprint !== event.fingerprint
          ) {
            throw new WebhookConflict();
          }
          duplicate = true;
        } else if (
          !["done", "completed", "failed", "error", "cancelled"].includes(row.status.toLowerCase())
        ) {
          await tx.deliverable.updateMany({
            where: {
              id: row.id,
              workspaceId: wid,
              status: { notIn: ["done", "completed", "failed", "error", "cancelled"] },
            },
            data: {
              status: event.status,
              ...(event.outputPath ? { outputPath: event.outputPath } : {}),
              ...(event.outputContent !== undefined
                ? { outputSummary: event.outputContent.slice(0, 2000) || null }
                : {}),
              ...(event.finishedAt ? { finishedAt: new Date(event.finishedAt) } : {}),
            },
          });
        }

        const current = await tx.deliverable.findUnique({
          where: { id: row.id },
          select: { id: true, status: true },
        });
        return current ? { ...current, duplicate } : null;
      },
      "",
    );

    if (!result) return json(req, 404, "aiDeliveryTaskNotFound");
    return json(req, 200, "ok", result);
  } catch (error) {
    if (error instanceof WebhookConflict) return json(req, 409, "invalidParams");
    console.error("[POST ai/deliverables/webhook] error:", error);
    return json(req, 500, "internalError");
  }
}

export const POST = withRed(postDeliverableWebhook);
