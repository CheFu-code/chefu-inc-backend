import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ResendService } from './resend.service';
import { verificationTemplateVariables } from './verification-template';

const templatePath = join(process.cwd(), 'src/modules/email/templates');
const definitions = JSON.parse(readFileSync(join(templatePath, 'email-verification.variables.json'), 'utf8')) as { key: string; type: string }[];

void test('signup uses a code and account verification uses a link in the same template with all declared variables', async t => {
    const requests: { template: { id: string; variables: Record<string, string> }; subject: string }[] = [];
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
        requests.push(JSON.parse(String(init.body)));
        return new Response('{}', { status: 200 });
    });
    const service = new ResendService();
    Object.assign(service, { getApiKey: () => 'test-key', logger: { log() {} } });
    await service.sendEmailVerification({
        email: 'alice@example.test', userName: 'Alice', appName: 'Cloudence',
        code: '123456', expiresIn: '10 minutes',
    });
    await service.sendAccountEmailVerification({
        email: 'alice@example.test', userName: 'Alice',
        verificationUrl: 'https://example.test/verify?mode=verifyEmail&oobCode=one-time-code',
        appName: 'Cloudence',
    });

    for (const request of requests) {
        assert.equal(request.template.id, 'email-verification-1');
        assert.deepEqual(Object.keys(request.template.variables).sort(), definitions.map(item => item.key).sort());
        assert.ok(Object.values(request.template.variables).every(value => value.length <= 2000));
        assert.ok(!('EMAIL' in request.template.variables), 'Avoid the reserved Resend variable');
    }
    const codeEmail = requests[0].template.variables.VERIFICATION_CONTENT;
    assert.match(codeEmail, /123456/);
    assert.match(codeEmail, /This code expires in 10 minutes/);
    assert.match(requests[0].template.variables.INTRO_TEXT, /confirm your email address for Cloudence/);
    assert.doesNotMatch(codeEmail, /Verify email address<\/a>|Click the button/);
    // Older published code templates still receive the same required fields.
    assert.equal(requests[0].template.variables.VERIFICATION_CODE, '123456');
    assert.equal(requests[0].template.variables.EXPIRES_IN, '10 minutes');

    const linkEmail = requests[1].template.variables.VERIFICATION_CONTENT;
    assert.match(linkEmail, /href="https:\/\/example.test\/verify\?mode=verifyEmail&amp;oobCode=one-time-code"/);
    assert.match(linkEmail, /Verify email address<\/a>/);
    assert.equal(requests[1].template.variables.SECURITY_TITLE, 'Keep this link private');
    assert.equal(requests[1].template.variables.APP_NAME, 'Cloudence');
    assert.equal(requests[1].subject, 'Verify your Cloudence account email');
    assert.doesNotMatch(linkEmail, /Your verification code|This code expires|Enter the code|123456/);
});

void test('user-controlled values are escaped while the trusted verification markup stays HTML', () => {
    const variables = verificationTemplateVariables({
        email: 'alice@example.test', userName: '<img src=x onerror=alert(1)>',
        appName: 'App & <Company>', code: '<script>bad</script>', expiresIn: '<b>10 minutes</b>',
    });
    const rendered = Object.values(variables).join('\n');
    assert.doesNotMatch(rendered, /<img|<script>|<Company>|<b>10/);
    assert.match(rendered, /&lt;img/);
    assert.match(rendered, /App &amp; &lt;Company&gt;/);
    assert.match(rendered, /<span class="code"/);
    assert.match(rendered, /&lt;script&gt;bad&lt;\/script&gt;/);
});

void test('verification links escape HTML attributes and reject unsafe protocols and oversized variables', () => {
    const data = { email: 'alice@example.test', verificationUrl: 'https://example.test/?a=1&b=2' };
    assert.match(verificationTemplateVariables(data).VERIFICATION_CONTENT, /\?a=1&amp;b=2/);
    for (const url of ['javascript:alert(1)', 'http://example.test', 'https://name:password@example.test']) {
        assert.throws(() => verificationTemplateVariables({ ...data, verificationUrl: url }), /HTTPS/);
    }
    assert.throws(() => verificationTemplateVariables({ ...data, userName: 'x'.repeat(2001) }), /variable limit/);
    assert.throws(() => verificationTemplateVariables({ ...data, verificationUrl: `https://example.test/?token=${'x'.repeat(2000)}` }), /variable limit/);
});

void test('reminders identify the pending signup and the third reminder is final', async t => {
    let payload: any;
    t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
        assert.equal((init.headers as Record<string, string>)['Idempotency-Key'], 'signup-reminder/test/2');
        payload = JSON.parse(String(init.body));
        return new Response('{}');
    });
    const service = new ResendService();
    Object.assign(service, { getApiKey: () => 'test-key', logger: { log() {} } });
    await service.sendEmailVerification({
        email: 'alice@example.test', appName: 'Cloudence', code: '123456', reminderNumber: 3,
        idempotencyKey: 'signup-reminder/test/2',
    });
    assert.equal(payload.subject, 'Final reminder: verify your Cloudence email');
    assert.match(payload.template.variables.INTRO_TEXT, /final reminder/);
    assert.match(payload.template.variables.VERIFICATION_CONTENT, /123456/);
});
