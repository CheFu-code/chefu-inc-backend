import type { AccountEmailVerificationData, EmailVerificationData } from './resend.types';

function escapeHtml(value: string) {
    return value.replace(/[&<>"']/g, character => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character]!);
}

const paragraphStyle = 'margin:14px 0 0; font-size:14px; line-height:22px; color:#667085;';

export function verificationTemplateVariables(
    data: EmailVerificationData | AccountEmailVerificationData,
) {
    const isCode = 'code' in data;
    const appName = isCode ? data.appName || 'Chefu Technologies' : 'Chefu Technologies';
    const userName = data.userName || data.email.split('@')[0] || 'there';
    const expiresIn = isCode ? data.expiresIn || '10 minutes' : '';
    let content: string;

    if (isCode) {
        content = `<p class="label" style="margin:0 0 10px; font-size:13px; line-height:18px; font-weight:600; color:#667085;">Your verification code</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td class="code-box" align="center" style="background-color:#F5F7FA; border:1px solid #E3E6EC; border-radius:12px; padding:26px 12px;">
<span class="code" style="display:inline-block; white-space:nowrap; margin-right:-12px; font-family:monospace; font-size:40px; line-height:48px; font-weight:700; letter-spacing:12px; color:#0B1220;">${escapeHtml(data.code)}</span>
</td></tr></table>
<p class="p wrap" style="${paragraphStyle}">This code expires in ${escapeHtml(expiresIn)} and can only be used once.</p>`;
    } else {
        const url = new URL(data.verificationUrl);
        if (url.protocol !== 'https:' || url.username || url.password) {
            throw new Error('Email verification requires an HTTPS link.');
        }
        content = `<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td align="center" bgcolor="#0B1220" style="border-radius:8px;">
<a href="${escapeHtml(url.href)}" style="display:inline-block; padding:16px 24px; border:1px solid #0B1220; border-radius:8px; font-size:16px; line-height:24px; font-weight:700; color:#FFFFFF; text-decoration:none;">Verify email address</a>
</td></tr></table>
<p class="p wrap" style="${paragraphStyle}">Use this link to confirm the email address on your account. If it has expired, request another verification email in Account &rarr; Security.</p>`;
    }

    const variables = {
        USER_NAME: escapeHtml(userName),
        APP_NAME: escapeHtml(appName),
        YEAR: new Date().getUTCFullYear().toString(),
        // Retain these fields so code emails still work before the new HTML is published.
        VERIFICATION_CODE: isCode ? escapeHtml(data.code) : '',
        EXPIRES_IN: escapeHtml(expiresIn),
        PREHEADER_TEXT: escapeHtml(isCode
            ? `${data.code} is your ${appName} verification code. It expires in ${expiresIn}.`
            : `Confirm your email address for ${appName}.`),
        INTRO_TEXT: escapeHtml(isCode
            ? data.reminderNumber
                ? `${data.reminderNumber === 3 ? 'This is your final reminder to' : 'You still need to'} confirm your email address for ${appName}. Enter the new code below to finish signing up.`
                : `Enter the code below to confirm your email address for ${appName}.`
            : `Click the button below to confirm your email address for ${appName}.`),
        VERIFICATION_CONTENT: content,
        SECURITY_TITLE: isCode ? 'Keep this code private' : 'Keep this link private',
        SECURITY_TEXT: escapeHtml(`${appName} will never ask you to share this ${isCode ? 'code' : 'link'}. If you did not request this email, you can ignore it.`),
    };
    if (Object.values(variables).some(value => value.length > 2000)) {
        throw new Error('Email verification content exceeds the template variable limit.');
    }
    return variables;
}
