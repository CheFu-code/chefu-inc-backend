import { createHash } from "node:crypto";
import { ResendContext } from "./resend-context";
import type { AccountDeletionConfirmationData, ApiKeyCompromisedNotificationData, BreachedPasswordAlertData, PasskeyAddedNotificationData, PasskeyRemovedNotificationData, PasswordChangedNotificationData, PasswordResetEmailData, SignInNotificationData } from "./resend.types";

export class ResendNotifications extends ResendContext {
    async sendPasskeyAddedNotification(
        data: PasskeyAddedNotificationData,
    ): Promise<void> {
        const apiKey = this.getApiKey();

        const response = await fetch(this.RESEND_API_URL, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(this.getPasskeyAddedPayload(data)),
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(`Resend request failed: ${response.status} ${error}`);
        }

        this.logger.log(
            JSON.stringify({
                event: "passkey_added_notification_sent",
                email: data.email,
            }),
        );
    }

    async sendCareerApplicationNotification(data: {
        applicationId: string;
        applicant: Record<string, string | null>;
        cvAttachment?: {
            filename: string;
            content: string;
            contentType: string;
        };
    }): Promise<void> {
        const apiKey = this.getApiKey();
        const variables = Object.fromEntries(
            Object.entries({
                APPLICATION_ID: data.applicationId,
                ...data.applicant,
                SUBMITTED_AT: new Date().toISOString(),
                YEAR: new Date().getUTCFullYear().toString(),
            }).map(([key, value]) => [key, value ?? ""]),
        );

        const response = await fetch(this.RESEND_API_URL, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                from: "Career Applications <notifications@chefu.co.za>",
                to: ["hello@chefu.co.za"],
                subject: `New career application: ${data.applicant.fullName || data.applicationId}`,
                template: {
                    id: this.careerApplicationTemplateId,
                    variables,
                },
                ...(data.cvAttachment
                    ? {
                          attachments: [
                              {
                                  filename: data.cvAttachment.filename,
                                  content: data.cvAttachment.content,
                                  content_type: data.cvAttachment.contentType,
                              },
                          ],
                      }
                    : {}),
            }),
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(`Resend career application request failed: ${response.status} ${error}`);
        }

        this.logger.log(
            JSON.stringify({
                event: "career_application_notification_sent",
                applicationId: data.applicationId,
                templateId: this.careerApplicationTemplateId,
            }),
        );
    }

    async sendCareerApplicationConfirmation(data: {
        applicationId: string;
        email: string;
        fullName: string;
        department: string;
        roleApplyingFor: string;
    }): Promise<void> {
        const apiKey = this.getApiKey();
        const response = await fetch(this.RESEND_API_URL, {
            method: "POST",
            headers: {
                Authorization: `******`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                from: "Career Applications <notifications@chefu.co.za>",
                to: [data.email],
                subject: "We received your Chefu Technologies application",
                template: {
                    id: this.careerApplicationConfirmationTemplateId,
                    variables: {
                        APPLICATION_ID: data.applicationId,
                        FULL_NAME: data.fullName,
                        DEPARTMENT: data.department,
                        ROLE_APPLYING_FOR: data.roleApplyingFor,
                        SUBMITTED_AT: new Date().toISOString(),
                        YEAR: new Date().getUTCFullYear().toString(),
                    },
                },
            }),
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(
                `Resend career confirmation request failed: ${response.status} ${error}`,
            );
        }
    }

    async sendPasskeyRemovedNotification(
        data: PasskeyRemovedNotificationData,
    ): Promise<void> {
        const templateId = "passkey-removed"
        if (!templateId) {
            throw new Error("PASSKEY_REMOVED_TEMPLATE_ID is not configured.");
        }

        const apiKey = this.getApiKey();
        const userName = data.userName || data.email.split("@")[0] || "there";
        const device = data.device || "Passkey";
        const removedAt = this.formatAddedAt(data.removedAt);
        const securityUrl = data.securityUrl || this.securityUrl;
        const supportEmail = "support@chefu.co.za";
        const year = data.year || new Date().getUTCFullYear().toString();
        const response = await fetch(this.RESEND_API_URL, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                from: this.resolveFromAddress(data.appId),
                to: [data.email],
                subject: "Security alert: Passkey removed from your account",
                template: {
                    id: templateId,
                    variables: {
                        USER_NAME: userName,
                        EMAIL: data.email,
                        DEVICE: device,
                        REMOVED_AT: removedAt,
                        SECURITY_URL: securityUrl,
                        SUPPORT_EMAIL: supportEmail,
                        YEAR: year,
                    },
                },
            }),
        });

        if (!response.ok) {
            this.logger.error(
                JSON.stringify({
                    event: "passkey_removed_email_failed",
                    emailHash: createHash("sha256")
                        .update(data.email.toLowerCase())
                        .digest("hex"),
                    templateId,
                    statusCode: response.status,
                    resendRequestId:
                        response.headers.get("x-resend-id") ||
                        response.headers.get("x-request-id") ||
                        null,
                }),
            );
            throw new Error(`Resend request failed: ${response.status}`);
        }

        this.logger.log(
            JSON.stringify({
                event: "passkey_removed_email_sent",
                emailHash: createHash("sha256")
                    .update(data.email.toLowerCase())
                    .digest("hex"),
                templateId,
                resendRequestId:
                    response.headers.get("x-resend-id") ||
                    response.headers.get("x-request-id") ||
                    null,
            }),
        );
    }

    async sendSignInNotification(data: SignInNotificationData): Promise<void> {
        const apiKey = this.getApiKey();

        const response = await fetch(this.RESEND_API_URL, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(this.getSignInPayload(data)),
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(`Resend request failed: ${response.status} ${error}`);
        }

        this.logger.log(
            JSON.stringify({
                event: "sign_in_notification_sent",
                email: data.email,
                ...this.getDeliveryDiagnostics(apiKey),
            }),
        );
    }

    async sendPasswordChangedNotification(
        data: PasswordChangedNotificationData,
    ): Promise<void> {
        const apiKey = this.getApiKey();

        const response = await fetch(this.RESEND_API_URL, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(this.getPasswordChangedPayload(data)),
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(`Resend request failed: ${response.status} ${error}`);
        }

        this.logger.log(
            JSON.stringify({
                event: "password_changed_notification_sent",
                email: data.email,
            }),
        );
    }

    async sendApiKeyCompromisedNotification(
        data: ApiKeyCompromisedNotificationData,
    ): Promise<void> {
        const apiKey = this.getApiKey();

        const response = await fetch(this.RESEND_API_URL, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(this.getApiKeyCompromisedPayload(data)),
        });

        if (!response.ok) {
            const error = await response.text();
            throw new Error(`Resend request failed: ${response.status} ${error}`);
        }

        this.logger.log(
            JSON.stringify({
                event: "api_key_compromised_notification_sent",
                email: data.email,
                publicId: data.publicId,
            }),
        );
    }

    async sendAccountDeletionConfirmation(
        data: AccountDeletionConfirmationData,
    ): Promise<void> {
        const templateId = "account-deletion-confirmation"
        if (!templateId) {
            throw new Error("RESEND_ACCOUNT_DELETION_TEMPLATE_ID is not configured.");
        }

        const apiKey = this.getApiKey();
        const userName = data.userName || data.email.split("@")[0] || "there";
        const supportEmail = "support@chefu.co.za";
        const year = new Date().getUTCFullYear().toString();
        const response = await fetch(this.RESEND_API_URL, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                from: "Chefu Technologies <notifications@chefu.co.za>",
                to: [data.email],
                subject: "Your Chefu Technologies account has been deleted",
                template: {
                    id: templateId,
                    variables: {
                        USER_NAME: userName,
                        ACCOUNT_EMAIL: data.email,
                        DELETION_DATE: (data.deletedAt || new Date()).toISOString().slice(0, 10),
                        SUPPORT_EMAIL: supportEmail,
                        YEAR: year,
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
                event: "account_deletion_confirmation_sent",
                emailHash: createHash("sha256").update(data.email.toLowerCase()).digest("hex"),
                templateId,
                ...this.getDeliveryDiagnostics(apiKey),
            }),
        );
    }

    async sendPasswordResetEmail(data: PasswordResetEmailData): Promise<void> {
        const templateId = "password-reset"
        if (!templateId) {
            throw new Error("RESEND_PASSWORD_RESET_TEMPLATE_ID is not configured.");
        }

        const apiKey = this.getApiKey();
        const userName = data.userName || data.email.split("@")[0] || "there";
        const supportEmail = "support@chefu.co.za";
        const year = new Date().getUTCFullYear().toString();
        const response = await fetch(this.RESEND_API_URL, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                from: "Chefu Technologies <notifications@chefu.co.za>",
                to: [data.email],
                subject: "Reset your Chefu Technologies account password",
                template: {
                    id: templateId,
                    variables: {
                        USER_NAME: userName,
                        EMAIL: data.email,
                        RESET_URL: data.resetUrl,
                        SUPPORT_EMAIL: supportEmail,
                        YEAR: year,
                    },
                },
            }),
        });

        if (!response.ok) {
            const responseBody = await response.text();
            let providerError: Record<string, unknown>;
            try {
                const parsed = JSON.parse(responseBody) as Record<string, unknown>;
                providerError = {
                    ...(typeof parsed.message === "string"
                        ? { message: parsed.message.slice(0, 200) }
                        : {}),
                    ...(typeof parsed.name === "string"
                        ? { name: parsed.name.slice(0, 100) }
                        : {}),
                };
            } catch {
                providerError = { message: "Resend returned a non-JSON error response." };
            }
            this.logger.error(
                JSON.stringify({
                    event: "password_reset_email_delivery_failed",
                    emailHash: createHash("sha256")
                        .update(data.email.toLowerCase())
                        .digest("hex"),
                    statusCode: response.status,
                    templateId,
                    providerError,
                    resendRequestId:
                        response.headers.get("x-resend-id") ||
                        response.headers.get("x-request-id") ||
                        null,
                }),
            );
            throw new Error(`Resend request failed: ${response.status}`);
        }

        this.logger.log(
            JSON.stringify({
                event: "password_reset_email_accepted",
                emailHash: createHash("sha256")
                    .update(data.email.toLowerCase())
                    .digest("hex"),
                templateId,
                statusCode: response.status,
                resendRequestId:
                    response.headers.get("x-resend-id") ||
                    response.headers.get("x-request-id") ||
                    null,
            }),
        );
    }

    async sendBreachedPasswordAlert(
        data: BreachedPasswordAlertData,
    ): Promise<void> {
        const templateId = "security-alert"
        if (!templateId) {
            throw new Error("BREACHED_PASSWORD_ALERT_TEMPLATE_ID is not configured.");
        }

        const apiKey = this.getApiKey();
        const response = await fetch(this.RESEND_API_URL, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                from: this.fromAddress,
                to: [data.email],
                subject: "Urgent: Change your Chefu account password",
                template: {
                    id: templateId,
                    variables: {
                        USER_NAME: data.userName || data.email.split("@")[0] || "there",
                        EMAIL: data.email,
                        BREACH_COUNT: String(data.breachCount),
                        DETECTED_AT: (data.detectedAt || new Date()).toISOString(),
                        SECURITY_URL: this.securityUrl,
                        SUPPORT_EMAIL: process.env.SUPPORT_EMAIL || "support@chefu.co.za",
                        YEAR: new Date().getUTCFullYear().toString(),
                    },
                },
            }),
        });

        if (!response.ok) {
            this.logger.error(
                JSON.stringify({
                    event: "breached_password_alert_email_failed",
                    emailHash: createHash("sha256")
                        .update(data.email.toLowerCase())
                        .digest("hex"),
                    templateId,
                    statusCode: response.status,
                    resendRequestId:
                        response.headers.get("x-resend-id") ||
                        response.headers.get("x-request-id") ||
                        null,
                }),
            );
            throw new Error(`Resend request failed: ${response.status}`);
        }

        this.logger.warn(
            JSON.stringify({
                event: "breached_password_alert_email_sent",
                emailHash: createHash("sha256")
                    .update(data.email.toLowerCase())
                    .digest("hex"),
                templateId,
                resendRequestId:
                    response.headers.get("x-resend-id") ||
                    response.headers.get("x-request-id") ||
                    null,
            }),
        );
    }

}
