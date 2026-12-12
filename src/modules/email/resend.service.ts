import { Injectable } from "@nestjs/common";
import { createHash } from "node:crypto";
import { ResendNotifications } from "./resend-notifications";
import { verificationTemplateVariables } from "./verification-template";
import type { AccountEmailVerificationData, AccountSuspensionData, EmailVerificationData, SignupWelcomeData } from "./resend.types";

@Injectable()
export class ResendService extends ResendNotifications {
    async sendEmailVerification(data: EmailVerificationData): Promise<void> {
        const rawApiKey = process.env.RESEND_API_KEY || "";
        const apiKey = this.getApiKey();
        const appName = data.appName || "Chefu Technologies";

        const response = await fetch(this.RESEND_API_URL, {
            method: "POST",
            signal: AbortSignal.timeout(10_000),
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
                ...(data.idempotencyKey ? { "Idempotency-Key": data.idempotencyKey } : {}),
            },
            body: JSON.stringify({
                from: this.formatVerificationSender(appName),
                to: [data.email],
                subject: data.reminderNumber
                    ? `${data.reminderNumber === 3 ? "Final reminder" : "Reminder"}: verify your ${appName} email`
                    : `Your ${appName} verification code`,
                template: {
                    id: this.emailVerificationTemplateId,
                    variables: verificationTemplateVariables(data),
                },
            }),
        });

        if (!response.ok) {
            const responseBody = await response.text();
            let providerError: Record<string, unknown> = {};
            try {
                const parsed = JSON.parse(responseBody) as Record<string, unknown>;
                providerError = {
                    ...(typeof parsed.message === "string" ? { message: parsed.message } : {}),
                    ...(typeof parsed.name === "string" ? { name: parsed.name } : {}),
                    ...(typeof parsed.statusCode === "number"
                        ? { statusCode: parsed.statusCode }
                        : {}),
                };
            } catch {
                providerError = { message: "Resend returned a non-JSON error response." };
            }

            const diagnostic = {
                event: "email_verification_resend_failed",
                statusCode: response.status,
                providerError,
                resendRequestId:
                    response.headers.get("x-resend-id") ||
                    response.headers.get("x-request-id") ||
                    null,
                templateId: this.emailVerificationTemplateId,
                senderDomain: this.getEmailDomain(
                    this.formatVerificationSender(appName),
                ),
                apiKeyConfigured: Boolean(apiKey),
                apiKeyHasBearerPrefix: /^Bearer\s/i.test(apiKey),
                apiKeyHasWrappingQuotes:
                    (apiKey.startsWith('"') && apiKey.endsWith('"')) ||
                    (apiKey.startsWith("'") && apiKey.endsWith("'")),
                apiKeyHasControlCharacters: /[\r\n\t]/.test(rawApiKey),
                apiKeyWasTrimmed: rawApiKey !== rawApiKey.trim(),
                ...this.getDeliveryDiagnostics(apiKey),
            };
            this.logger.error(JSON.stringify(diagnostic));
            throw new Error(
                `Resend request failed: ${response.status} ${JSON.stringify(providerError)}`,
            );
        }

        this.logger.log(
            JSON.stringify({
                event: "email_verification_resend_sent",
                statusCode: response.status,
                resendRequestId:
                    response.headers.get("x-resend-id") ||
                    response.headers.get("x-request-id") ||
                    null,
                templateId: this.emailVerificationTemplateId,
                senderDomain: this.getEmailDomain(
                    this.formatVerificationSender(appName),
                ),
                ...this.getDeliveryDiagnostics(apiKey),
            }),
        );
    }

    async sendSignupWelcomeEmail(data: SignupWelcomeData): Promise<void> {
        const apiKey = this.getApiKey();
        const appName = data.appName || "Chefu Technologies";
        const userName = data.userName || data.email.split("@")[0] || "there";
        const loginUrl = "https://myaccount.chefu.co.za/login";
        const supportEmail = process.env.SUPPORT_EMAIL || "support@chefu.co.za";
        const year = new Date().getUTCFullYear().toString();
        const response = await fetch(this.RESEND_API_URL, {
            method: "POST",
            signal: AbortSignal.timeout(10_000),
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
                "Idempotency-Key": `signup-welcome/${createHash("sha256").update(data.userId || data.email.trim().toLowerCase()).digest("hex")}`,
            },
            body: JSON.stringify({
                from: this.formatVerificationSender(appName),
                to: [data.email],
                subject: `Welcome to ${appName}`,
                template: {
                    id: this.signupEmailTemplateId,
                    variables: {
                        USER_NAME: userName,
                        APP_NAME: appName,
                        LOGIN_URL: loginUrl,
                        SUPPORT_EMAIL: supportEmail,
                        YEAR: year,
                        userName,
                        appName,
                        loginUrl,
                        supportEmail,
                        year,
                    },
                },
            }),
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(`Resend request failed: ${response.status} ${error}`);
        }

        this.logger.log(
            JSON.stringify({
                event: "signup_welcome_email_sent",
                email: data.email,
                templateId: this.signupEmailTemplateId,
            }),
        );
    }

    async sendAccountEmailVerification(data: AccountEmailVerificationData): Promise<void> {
        const apiKey = this.getApiKey();
        const appName = data.appName || "Chefu Technologies";
        const response = await fetch(this.RESEND_API_URL, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                from: "Chefu Technologies <notifications@chefu.co.za>",
                to: [data.email],
                subject: `Verify your ${appName} account email`,
                template: {
                    id: this.accountEmailVerificationTemplateId,
                    variables: verificationTemplateVariables(data),
                },
            }),
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(`Resend request failed: ${response.status} ${error}`);
        }

        this.logger.log(
            JSON.stringify({
                event: "account_email_verification_sent",
                email: data.email,
                templateId: this.accountEmailVerificationTemplateId,
                ...this.getDeliveryDiagnostics(apiKey),
            }),
        );
    }

    async sendAccountSuspension(data: AccountSuspensionData): Promise<void> {
        const apiKey = this.getApiKey();
        const userName = data.userName || data.email.split("@")[0] || "there";
        const appName = data.appName || "Chefu Technologies";
        const supportUrl = data.supportUrl || this.supportUrl;
        const termsUrl = data.termsUrl || "https://chefu.co.za/terms";
        const privacyUrl = data.privacyUrl || "https://chefu.co.za/privacy";
        const response = await fetch(this.RESEND_API_URL, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                from: this.notificationFromAddress,
                to: [data.email],
                subject: `Your ${appName} account has been suspended`,
                template: {
                    id: this.accountSuspensionTemplateId,
                    variables: {
                        USER_NAME: userName,
                        APP_NAME: appName,
                        SUPPORT_URL: supportUrl,
                        TERMS_URL: termsUrl,
                        PRIVACY_URL: privacyUrl,
                        YEAR: new Date().getUTCFullYear().toString(),
                    },
                },
            }),
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(`Resend request failed: ${response.status} ${error}`);
        }

        this.logger.log(JSON.stringify({
            event: "account_suspension_notification_sent",
            email: data.email,
            templateId: this.accountSuspensionTemplateId,
        }));
    }

}
