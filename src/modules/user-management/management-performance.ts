import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from "@nestjs/common";
import type { Response } from "express";
import { tap } from "rxjs";

const stats: Record<string, { count: number; totalMs: number; maxMs: number }> = {};
const counters: Record<string, number> = {};
export function managementCount(name: string, amount = 1) { counters[name] = (counters[name] || 0) + amount; }
export async function managementStage<T>(name: string, task: () => Promise<T>) {
  const start = performance.now();
  try { return await task(); }
  finally {
    const value = stats[name] ||= { count: 0, totalMs: 0, maxMs: 0 };
    const ms = performance.now() - start;
    value.count++; value.totalMs += ms; value.maxMs = Math.max(value.maxMs, ms);
  }
}
export function managementDiagnostics() { return { stages: structuredClone(stats), counters: { ...counters } }; }

@Injectable()
export class ManagementPerformanceInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const response = context.switchToHttp().getResponse<Response>();
    const started = performance.now();
    managementCount("handlerRequests");
    response.once("finish", () => managementCount("reportedResponseBytes", Number(response.getHeader("content-length")) || 0));
    return next.handle().pipe(tap({ next: () => {
      // Request-local timing only; no identifiers or duplicate payload serialization.
      if (!response.headersSent) response.setHeader("Server-Timing", `management;dur=${(performance.now() - started).toFixed(1)}`);
    }, error: () => managementCount("handlerErrors") }));
  }
}
