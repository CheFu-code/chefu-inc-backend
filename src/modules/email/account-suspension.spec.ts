import assert from "node:assert/strict";
import { test } from "node:test";
import { ResendService } from "./resend.service";

test("app suspension notifications use the app-specific template", async (context) => {
    let payload: {
        subject: string;
        template: { id: string; variables: Record<string, string> };
    } | undefined;
    context.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        payload = JSON.parse(String(init.body));
        return new Response("{}", { status: 200 });
    });
    const service = new ResendService();
    Object.assign(service, {
        getApiKey: () => "test-key",
        logger: { log() {} },
    });

    await service.sendAccountSuspension({
        email: "user@example.test",
        userName: "User",
        appName: "Cloudence",
    });

    assert.equal(payload?.subject, "Your Cloudence account has been suspended");
    assert.equal(payload?.template.id, "account-suspension-notice");
    assert.equal(payload?.template.variables.APP_NAME, "Cloudence");
    assert.equal(payload?.template.variables.USER_NAME, "User");
});
