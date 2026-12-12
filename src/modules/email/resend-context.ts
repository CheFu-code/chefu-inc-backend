import { Logger } from "@nestjs/common";
import { createHash } from "node:crypto";
import { assertResendConfigured } from "../../common/env";
import { CHEFU_APPS } from "../apps/app-registry";
import type { ApiKeyCompromisedNotificationData, PasskeyAddedNotificationData, PasswordChangedNotificationData, SignInNotificationData } from "./resend.types";

export class ResendContext {
    protected readonly logger = new Logger("ResendService");
    protected readonly RESEND_API_URL = "https://api.resend.com/emails";
    protected readonly passkeyAddedTemplateId = "new-passkey-added"
    protected readonly signInTemplateId = "sign-in-alert"
    protected readonly passwordChangedTemplateId = "password-reset-notification"
    protected readonly apiKeyCompromisedTemplateId = "api-key-revoked"
    protected readonly emailVerificationTemplateId = "email-verification-1"
    protected readonly signupEmailTemplateId = "welcome-email-1"
    protected readonly accountEmailVerificationTemplateId = "email-verification-1"
    protected readonly accountSuspensionTemplateId = "account-suspension-notice"
    protected readonly careerApplicationTemplateId = "job-application-notification";
    protected readonly careerApplicationConfirmationTemplateId = "application-received"
    protected readonly fromAddress =
        this.normalizeFromAddress(
            "Security <security@chefu.co.za>",
        );
    protected readonly supportUrl = "https://chefu.co.za/support";
    protected readonly securityUrl =
        "https://myaccount.chefu.co.za/account?section=security";
    protected readonly notificationFromAddress =
        this.normalizeFromAddress(
            process.env.NOTIFICATION_EMAIL_FROM ||
            process.env.SECURITY_EMAIL_FROM ||
            this.fromAddress,
        );
    protected readonly securityFromByApp = this.parseSenderMap(
        process.env.SECURITY_EMAIL_FROM_BY_APP,
    );
    protected readonly notificationFromByApp = this.parseSenderMap(
        process.env.NOTIFICATION_EMAIL_FROM_BY_APP,
    );

    protected getApiKey(): string {
        assertResendConfigured();
        return (process.env.RESEND_API_KEY || "").trim();
    }

    protected getDeliveryDiagnostics(apiKey: string) {
        return {
            apiKeyFingerprint: createHash("sha256")
                .update(apiKey)
                .digest("hex")
                .slice(0, 16),
            apiKeyLength: apiKey.length,
            apiKeyHasResendPrefix: apiKey.startsWith("re_"),
            flyApp: process.env.FLY_APP_NAME || null,
            flyMachine: process.env.FLY_MACHINE_ID || null,
            flyRegion: process.env.FLY_REGION || null,
        };
    }

    protected getEmailDomain(address: string): string | null {
        const email = address.match(/<([^>]+)>/)?.[1] || address;
        const atIndex = email.lastIndexOf("@");
        return atIndex >= 0 ? email.slice(atIndex + 1).toLowerCase() : null;
    }

    protected formatVerificationSender(appName: string) {
        const safeAppName =
            appName.replace(/[\r\n<>"]/g, "").trim().slice(0, 80) ||
            "Chefu Technologies";
        return `${safeAppName} <notifications@chefu.co.za>`;
    }

    protected escapeHtml(value: string) {
        return value.replace(/[&<>"']/g, character => {
            const entities: Record<string, string> = {
                "&": "&amp;",
                "<": "&lt;",
                ">": "&gt;",
                '"': "&quot;",
                "'": "&#39;",
            };
            return entities[character];
        });
    }

    protected getPasskeyAddedPayload(data: PasskeyAddedNotificationData) {
        const details = this.getPasskeyAddedDetails(data);
        const fromAddress = this.resolveFromAddress(data.appId);

        return {
            from: fromAddress,
            to: [data.email],
            subject: "Security alert: New passkey added",
            template: {
                id: this.passkeyAddedTemplateId,
                variables: {
                    USER_NAME: details.userName,
                    DEVICE: details.device,
                    ADDED_AT: details.addedAt,
                    ORIGIN: details.origin,
                    IP_ADDRESS: details.ipAddress,
                    SECURITY_URL: details.securityUrl,
                    SUPPORT_EMAIL: details.supportEmail,
                    YEAR: details.year,
                    userName: details.userName,
                    device: details.device,
                    addedAt: details.addedAt,
                    origin: details.origin,
                    ipAddress: details.ipAddress,
                    securityUrl: details.securityUrl,
                    supportEmail: details.supportEmail,
                    year: details.year,
                },
            },
        };
    }

    protected getSignInPayload(data: SignInNotificationData) {
        const details = this.getDetails(data);
        const appLabel = this.resolveAppLabel(data.appId);
        const fromAddress = this.resolveFromAddress(data.appId);

        return {
            from: fromAddress,
            to: [data.email],
            subject: `Security alert: new sign-in to ${appLabel}`,
            template: {
                id: this.signInTemplateId,
                variables: {
                    USER_NAME: details.userName,
                    APP_NAME: appLabel,
                    PROVIDER: details.provider,
                    TIME: details.time,
                    DEVICE: details.device || "Unknown device",
                    IP_ADDRESS: details.ipAddress || "Unknown IP address",
                    COUNTRY: data.country || "Unknown country",
                    SECURITY_URL: this.securityUrl,
                    SUPPORT_URL: this.supportUrl,
                    YEAR: new Date().getUTCFullYear().toString(),
                    userName: details.userName,
                    appName: appLabel,
                    provider: details.provider,
                    time: details.time,
                    device: details.device || "Unknown device",
                    ipAddress: details.ipAddress || "Unknown IP address",
                    country: data.country || "Unknown country",
                    securityUrl: this.securityUrl,
                    supportUrl: this.supportUrl,
                    year: new Date().getUTCFullYear().toString(),
                },
            },
        };
    }

    protected getPasswordChangedPayload(data: PasswordChangedNotificationData) {
        const details = this.getPasswordDetails(data);
        const year = new Date().getUTCFullYear().toString();

        return {
            from: this.fromAddress,
            to: [data.email],
            subject: `Security alert: your password was changed`,
            template: {
                id: this.passwordChangedTemplateId,
                variables: {
                    USER_NAME: details.userName,
                    USER_EMAIL: data.email,
                    CHANGED_AT: details.time,
                    DEVICE: details.device || "Unknown device",
                    LOCATION: details.location || "Unknown location",
                    IP_ADDRESS: details.ipAddress || "Unknown IP address",
                    YEAR: year,
                },
            },
        };
    }

    protected getApiKeyCompromisedPayload(data: ApiKeyCompromisedNotificationData) {
        const details = {
            userName: data.userName || data.email.split("@")[0] || "there",
            keyName: data.keyName || "Untitled key",
            publicId: data.publicId,
            source: data.source || "a public location",
            url: data.url || "",
            time: data.timestamp.toLocaleString("en-US", {
                year: "numeric",
                month: "long",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
                timeZoneName: "short",
            }),
        };

        return {
            from: this.fromAddress,
            to: [data.email],
            subject: "Security alert: Chefu API key revoked",
            template: {
                id: this.apiKeyCompromisedTemplateId,
                variables: {
                    USER_NAME: details.userName,
                    KEY_NAME: details.keyName,
                    PUBLIC_ID: details.publicId,
                    SOURCE: details.source,
                    URL: details.url,
                    TIME: details.time,
                    SECURITY_URL: this.securityUrl,
                    SUPPORT_URL: this.supportUrl,
                    YEAR: new Date().getUTCFullYear().toString(),
                    userName: details.userName,
                    keyName: details.keyName,
                    publicId: details.publicId,
                    source: details.source,
                    url: details.url,
                    time: details.time,
                    securityUrl: this.securityUrl,
                    supportUrl: this.supportUrl,
                    year: new Date().getUTCFullYear().toString(),
                },
            },
        };
    }

    protected resolveAppLabel(appId?: string) {
        const normalized = this.normalizeAppId(appId);
        return CHEFU_APPS.find(app => app.id === normalized)?.name || "Chefu Technologies";
    }

    protected resolveFromAddress(appId?: string) {
        const normalized = this.normalizeAppId(appId);
        if (normalized) {
            const mapped = this.securityFromByApp[normalized];
            if (mapped) {
                return mapped;
            }
        }

        const appLabel = this.resolveAppLabel(appId);
        return `${appLabel} <security@chefu.co.za>`;
    }

    protected resolveNotificationFromAddress(appId?: string) {
        const normalized = this.normalizeAppId(appId);
        if (normalized) {
            const mapped = this.notificationFromByApp[normalized];
            if (mapped) {
                return mapped;
            }
            const appLabel = this.resolveAppLabel(normalized);
            return `${appLabel} <notifications@chefu.co.za>`;
        }

        return this.notificationFromAddress;
    }

    protected parseSenderMap(raw?: string): Record<string, string> {
        if (!raw) {
            return {};
        }

        try {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            return Object.entries(parsed).reduce<Record<string, string>>(
                (acc, [key, value]) => {
                    if (typeof value === "string" && value.trim()) {
                        acc[key.trim().toLowerCase()] =
                            this.normalizeFromAddress(value);
                    }
                    return acc;
                },
                {},
            );
        } catch {
            this.logger.warn(
                "Invalid sender map JSON. Check SECURITY_EMAIL_FROM_BY_APP or NOTIFICATION_EMAIL_FROM_BY_APP.",
            );
            return {};
        }
    }

    protected normalizeFromAddress(value: string) {
        const trimmed = value.trim().replace(/\\"/g, '"');
        const isDoubleQuoted = trimmed.startsWith('"') && trimmed.endsWith('"');
        const isSingleQuoted = trimmed.startsWith("'") && trimmed.endsWith("'");

        return isDoubleQuoted || isSingleQuoted
            ? trimmed.slice(1, -1).trim()
            : trimmed;
    }

    protected normalizeAppId(appId?: string) {
        if (!appId) {
            return "";
        }
        return appId.trim().toLowerCase();
    }

    protected getDetails(data: SignInNotificationData) {
        return {
            userName: data.userName || data.email.split("@")[0] || "there",
            provider: this.formatProvider(data.provider),
            time: data.timestamp.toLocaleString("en-US", {
                year: "numeric",
                month: "long",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
                timeZoneName: "short",
            }),
            device: data.deviceInfo ? this.formatDevice(data.deviceInfo) : "",
            ipAddress: data.ipAddress || "",
        };
    }

    protected getPasswordDetails(data: PasswordChangedNotificationData) {
        return {
            userName: data.userName || data.email.split("@")[0] || "there",
            time: data.timestamp.toLocaleString("en-US", {
                year: "numeric",
                month: "long",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
                timeZoneName: "short",
            }),
            device: data.deviceInfo ? this.formatDevice(data.deviceInfo) : "",
            location: data.location || "Unknown location",
            ipAddress: data.ipAddress || "",
        };
    }

    protected getPasskeyAddedDetails(data: PasskeyAddedNotificationData) {
        return {
            userName: data.userName || data.email.split("@")[0] || "there",
            device: this.formatDevice(data.device),
            addedAt: this.formatAddedAt(data.addedAt),
            origin: data.origin || "https://myaccount.chefu.co.za",
            ipAddress: data.ipAddress || "Unknown IP address",
            securityUrl: data.securityUrl || this.securityUrl,
            supportEmail:
                data.supportEmail || process.env.SUPPORT_EMAIL || "support@chefu.co.za",
            year: data.year || new Date().getUTCFullYear().toString(),
        };
    }

    protected formatAddedAt(date?: Date): string {
        const d = date || new Date();
        return d.toLocaleString("en-US", {
            timeZone: "UTC",
            year: "numeric",
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hour12: false,
        });
    }

    protected formatDevice(raw?: string): string {
        if (!raw) return "Passkey Authenticator";

        const ua = raw;
        let os = "";
        if (/iPhone/i.test(ua)) os = "iPhone";
        else if (/iPad/i.test(ua)) os = "iPad";
        else if (/Macintosh|Mac OS X/i.test(ua)) os = "macOS";
        else if (/Windows/i.test(ua)) os = "Windows";
        else if (/Android/i.test(ua)) os = "Android";
        else if (/Linux/i.test(ua)) os = "Linux";
        else if (/CrOS/i.test(ua)) os = "ChromeOS";

        let browser = "";
        if (/Edg\//i.test(ua)) browser = "Edge";
        else if (/OPR\/|Opera/i.test(ua)) browser = "Opera";
        else if (/Chrome\//i.test(ua)) browser = "Chrome";
        else if (/Safari\//i.test(ua)) browser = "Safari";
        else if (/Firefox\//i.test(ua)) browser = "Firefox";

        if (browser && os) {
            return `${browser} on ${os}`;
        }
        if (os) {
            return os;
        }
        if (browser) {
            return browser;
        }
        return raw.length > 60 ? `${raw.slice(0, 57)}...` : raw;
    }

    protected formatProvider(provider: string): string {
        const providers: Record<string, string> = {
            "google.com": "Google",
            "facebook.com": "Facebook",
            password: "Email and password",
            anonymous: "Anonymous",
            email: "Email",
            custom: "Passkey",
        };

        return providers[provider] || provider;
    }
}
