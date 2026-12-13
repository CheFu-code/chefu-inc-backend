import { BadRequestException } from '@nestjs/common';
import { FieldValue, type DocumentReference, type Firestore } from 'firebase-admin/firestore';

export type RegistrationAcquisition = {
    source: string;
    medium?: string;
    campaign?: string;
    term?: string;
    content?: string;
    referrerDomain?: string;
};

export function normalizeAcquisition(value: unknown): RegistrationAcquisition | undefined {
    if (value === undefined) return undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new BadRequestException('Invalid acquisition source.');
    }
    const source = value as Record<string, unknown>;
    const result: Partial<RegistrationAcquisition> = {};
    for (const key of ['source', 'medium', 'campaign', 'term', 'content', 'referrerDomain'] as const) {
        if (source[key] === undefined) continue;
        const text = source[key];
        if (typeof text !== 'string' || !text.trim() || text.length > (key === 'referrerDomain' ? 253 : 100)
            || /[\u0000-\u001f\u007f<>]/.test(text)) {
            throw new BadRequestException('Invalid acquisition source field.');
        }
        result[key] = text.trim();
    }
    if (result.referrerDomain && !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(result.referrerDomain)) {
        throw new BadRequestException('Invalid referrer domain.');
    }
    return { ...result, source: result.source || (result.referrerDomain ? 'referral' : 'direct') };
}

export async function saveRegistrationAcquisition(db: Firestore, ref: DocumentReference, acquisition: RegistrationAcquisition) {
    await db.runTransaction(async transaction => {
        const snapshot = await transaction.get(ref);
        if (!snapshot.exists || snapshot.data()?.acquisition) return;
        transaction.set(ref, { acquisition: { ...acquisition, recordedAt: FieldValue.serverTimestamp() } }, { merge: true });
    });
}
