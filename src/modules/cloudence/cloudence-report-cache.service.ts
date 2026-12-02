import { HttpException, Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { Timestamp } from 'firebase-admin/firestore';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';

export const REPORT_FRESH_MS = 5 * 60_000;
type Report = Record<string, unknown>;
/** Caches display statistics only. Callers must recheck entitlement before use. */
@Injectable()
export class CloudenceReportCacheService {
  private readonly memory = new Map<string, { report: Report; until: number }>();
  private readonly pending = new Map<string, Promise<Report>>();
  private activeScans = 0;
  constructor(private readonly firebase: FirebaseAdminService) {}

  async load(uid: string, build: () => Promise<Report>): Promise<Report> {
    const cached = this.memory.get(uid);
    if (cached && cached.until > Date.now()) return cached.report;
    const running = this.pending.get(uid);
    if (running) return running;
    if (this.pending.size >= 64) throw new HttpException('Storage reports are busy. Try again shortly.', 429);
    const request = this.shared(uid, build).finally(() => { this.pending.delete(uid); });
    this.pending.set(uid, request);
    return request;
  }
  private remember(uid: string, report: Report, until: number) {
    this.memory.delete(uid);
    this.memory.set(uid, { report, until: Math.min(until, Date.now() + 30_000) });
    if (this.memory.size > 256) this.memory.delete(this.memory.keys().next().value!);
    return report;
  }
  private async shared(uid: string, build: () => Promise<Report>) {
    const db = this.firebase.db(), key = createHash('sha256').update(uid).digest('hex');
    const ref = db.collection('cloudence_insight_reports').doc(key), token = randomUUID();
    const claim = await db.runTransaction(async tx => {
      const data = (await tx.get(ref)).data();
      if (data?.report && Number(data.freshUntil) > Date.now()) return { data, acquired: false };
      if (Number(data?.leaseUntil) > Date.now() || this.activeScans >= 2) return { data, acquired: false };
      tx.set(ref, { ...data, leaseToken: token, leaseUntil: Date.now() + 60_000,
        expiresAt: Timestamp.fromMillis(Date.now() + 7 * 86400000) });
      return { data, acquired: true };
    });
    if (!claim.acquired) {
      if (claim.data?.report && Number(claim.data.freshUntil) > Date.now()) return this.remember(uid, claim.data.report, claim.data.freshUntil);
      if (claim.data?.report && Number(claim.data.freshUntil) > Date.now() - 86400000) return { ...claim.data.report, stale: true };
      throw new HttpException('Your storage report is being prepared. Try again shortly.', 429);
    }
    // Bound concurrent scans even if several transaction callbacks complete together.
    if (this.activeScans >= 2) {
      await this.release(ref, token);
      throw new HttpException('Storage reports are busy. Try again shortly.', 429);
    }
    this.activeScans++;
    try {
      const report = { ...await build(), stale: false }, until = Date.now() + REPORT_FRESH_MS;
      const committed = await db.runTransaction(async tx => {
        const current = (await tx.get(ref)).data();
        if (current?.leaseToken !== token) return false;
        tx.set(ref, { report, freshUntil: until, leaseUntil: 0, expiresAt: Timestamp.fromMillis(Date.now() + 7 * 86400000) });
        return true;
      });
      return committed ? this.remember(uid, report, until) : report;
    } catch (error) {
      await this.release(ref, token).catch(() => undefined);
      throw error;
    } finally { this.activeScans--; }
  }
  private async release(ref: FirebaseFirestore.DocumentReference, token: string) {
    await this.firebase.db().runTransaction(async tx => {
      if ((await tx.get(ref)).data()?.leaseToken === token) tx.update(ref, { leaseUntil: 0 });
    });
  }
}
