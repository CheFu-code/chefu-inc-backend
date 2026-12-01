import type { Request, Response } from 'express';
import type { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { requestDeviceToken } from './trusted-device-token';
import { TrustedDeviceService } from './trusted-device.service';
// Call only after Identity Toolkit has validated the submitted password and
// returned an MFA challenge. A browser cookie alone never authenticates a user.
export async function trustedPasswordIdentity(firebase: FirebaseAdminService, email: string, request: Request, response: Response, exchange: (customToken: string) => Promise<string>) {
    if (!requestDeviceToken(request))
        return null;
    let user;
    try {
        user = await firebase.auth().getUserByEmail(email);
        if (user.disabled || !user.emailVerified || !user.email || user.email.toLowerCase() !== email ||
            !(user.multiFactor?.enrolledFactors.length) ||
            !await new TrustedDeviceService(firebase).verify(user.uid, request, response))
            return null;
    }
    catch {
        // Invalid cookie, unavailable storage, and lost rotations all require MFA.
        return null;
    }
    const customToken = await firebase.auth().createCustomToken(user.uid, {
        chefu_auth_provider: 'password', chefu_trusted_browser: true,
    });
    const idToken = await exchange(customToken);
    // Do not label this as fresh MFA: security reauthentication must still ask for it.
    return { token: idToken, idToken, customToken: undefined, refreshToken: '', expiresIn: '',
        user: { uid: user.uid, email: user.email } };
}
