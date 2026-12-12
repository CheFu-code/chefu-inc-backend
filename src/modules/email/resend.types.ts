export interface SignInNotificationData {
    email: string;
    userName?: string;
    provider: string;
    deviceInfo?: string;
    ipAddress?: string;
    country?: string;
    timestamp: Date;
    appId?: string;
}

export interface PasswordChangedNotificationData {
    email: string;
    userName?: string;
    deviceInfo?: string;
    location?: string;
    ipAddress?: string;
    timestamp: Date;
}

export interface ApiKeyCompromisedNotificationData {
    email: string;
    userName?: string;
    keyName?: string;
    publicId: string;
    source?: string;
    url?: string;
    timestamp: Date;
}

export interface PasskeyAddedNotificationData {
    email: string;
    userName?: string;
    device?: string;
    addedAt?: Date;
    origin?: string;
    ipAddress?: string;
    securityUrl?: string;
    supportEmail?: string;
    year?: string;
    appId?: string;
}

export interface PasskeyRemovedNotificationData {
    email: string;
    userName?: string;
    device?: string;
    removedAt?: Date;
    securityUrl?: string;
    supportEmail?: string;
    year?: string;
    appId?: string;
}

export interface EmailVerificationData {
    email: string;
    userName?: string;
    code: string;
    expiresIn?: string;
    appName?: string;
    reminderNumber?: 1 | 2 | 3;
    idempotencyKey?: string;
}

export interface SignupWelcomeData {
    userId?: string;
    email: string;
    userName?: string;
    appName?: string;
}

export interface AccountEmailVerificationData {
    email: string;
    userName?: string;
    verificationUrl: string;
    appName?: string;
}

export interface AccountDeletionConfirmationData {
    email: string;
    userName?: string;
    deletedAt?: Date;
}

export interface AccountSuspensionData {
    email: string;
    userName?: string;
    appName?: string;
    supportUrl?: string;
    termsUrl?: string;
    privacyUrl?: string;
}

export interface PasswordResetEmailData {
    email: string;
    userName?: string;
    resetUrl: string;
}

export interface BreachedPasswordAlertData {
    email: string;
    userName?: string;
    breachCount: number;
    detectedAt?: Date;
}
