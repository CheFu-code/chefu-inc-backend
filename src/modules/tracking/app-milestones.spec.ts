import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BadRequestException, Controller, Get, Injectable, Module } from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import { FieldValue } from 'firebase-admin/firestore';
import type { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { AppMilestonesService } from './app-milestones.service';
import { AppMilestoneInterceptor, TrackAppMilestone } from './app-milestone.interceptor';
import { CloudenceController } from '../cloudence/cloudence.controller';
import { LiftWiseController } from '../liftwise/liftwise.controller';
import { MarketplaceCustomerController } from '../shopyethu/marketplace.controller';

function fixture() {
    const rows = new Map<string, any>();
    const user = { uid: 'alice', email: 'alice@example.test' };
    rows.set(`users/${user.email}`, { uid: user.uid, accountStatus: 'active' });
    let writes = 0;
    let barrier = Promise.resolve();
    const ref = (path: string): any => ({ path, collection: (name: string) => ({ doc: (id: string) => ref(`${path}/${name}/${id}`) }) });
    const db: any = {
        collection: (name: string) => ({ doc: (id: string) => ref(`${name}/${id}`) }),
        runTransaction(task: (transaction: any) => Promise<any>) {
            const result = barrier.then(() => task({
                get: async (reference: any) => ({ exists: rows.has(reference.path), data: () => rows.get(reference.path) }),
                set: (reference: any, data: any) => {
                    writes++;
                    const previous = rows.get(reference.path) || {};
                    rows.set(reference.path, { ...previous, ...data, milestones: { ...previous.milestones, ...data.milestones } });
                },
            }));
            barrier = result.then(() => undefined, () => undefined);
            return result;
        },
    };
    return { rows, user, db, writes: () => writes, service: new AppMilestonesService({ db: () => db } as FirebaseAdminService) };
}

void test('milestones record one first occurrence, preserve activation, and deduplicate concurrent retries', async () => {
    const state = fixture();
    const results = await Promise.all([
        state.service.record(state.user, 'shopyethu', 'firstProductCreated'),
        state.service.record(state.user, 'shopyethu', 'firstProductCreated'),
    ]);
    assert.deepEqual(results, [true, false]);
    const path = `users/${state.user.email}/appProfiles/shopyethu`;
    const original = state.rows.get(path);
    assert.ok(original.activatedAt instanceof FieldValue);
    await state.service.record(state.user, 'shopyethu', 'firstOrderPlaced');
    const updated = state.rows.get(path);
    assert.equal(updated.activatedAt, original.activatedAt);
    assert.equal(updated.activationMilestone, 'firstProductCreated');
    assert.equal(Object.keys(updated.milestones).length, 2);
    assert.equal(state.writes(), 2);
});

void test('missing, deleted, mismatched identities and invalid app/milestone combinations are ignored', async () => {
    const state = fixture();
    assert.equal(await state.service.record(undefined, 'cloudence', 'firstFileUploaded'), false);
    assert.equal(await state.service.record({ ...state.user, uid: 'other' }, 'cloudence', 'firstFileUploaded'), false);
    assert.equal(await state.service.record(state.user, 'cloudence', 'firstOrderPlaced'), false);
    state.rows.get(`users/${state.user.email}`).accountStatus = 'deleted';
    assert.equal(await state.service.record(state.user, 'cloudence', 'firstFileUploaded'), false);
    assert.equal(state.writes(), 0);
});

void test('production mutation handlers carry their server-defined milestone metadata', () => {
    for (const [handler, appId, milestone] of [
        [CloudenceController.prototype.upload, 'cloudence', 'firstFileUploaded'],
        [LiftWiseController.prototype.createSession, 'liftwise', 'firstWorkoutCompleted'],
        [MarketplaceCustomerController.prototype.createProduct, 'shopyethu', 'firstProductCreated'],
        [MarketplaceCustomerController.prototype.order, 'shopyethu', 'firstOrderPlaced'],
    ] as const) assert.deepEqual(Reflect.getMetadata('account-app-milestone', handler), { appId, milestone });
});

void test('HTTP tracking runs after successful actions only and tracking failures do not fail the action', async context => {
    let calls = 0;
    let failTracking = false;
    @Injectable()
    @Controller('test-milestone')
    class TestController {
        @Get('ok')
        @TrackAppMilestone('cloudence', 'firstFileUploaded')
        success() { return { uploaded: true }; }
        @Get('error')
        @TrackAppMilestone('cloudence', 'firstFileUploaded')
        error() { throw new BadRequestException('upload failed'); }
    }
    @Module({ controllers: [TestController], providers: [Reflector, AppMilestoneInterceptor,
        { provide: AppMilestonesService, useValue: { record: async () => {
            calls++;
            if (failTracking) throw new Error('tracking offline');
        } } },
    ] })
    class TestModule {}
    const app = await NestFactory.create(TestModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    context.after(() => app.close());
    const url = await app.getUrl();
    assert.equal((await fetch(`${url}/test-milestone/error`)).status, 400);
    assert.equal(calls, 0);
    assert.equal((await fetch(`${url}/test-milestone/ok`)).status, 200);
    assert.equal(calls, 1);
    failTracking = true;
    const response = await fetch(`${url}/test-milestone/ok`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { uploaded: true });
});
