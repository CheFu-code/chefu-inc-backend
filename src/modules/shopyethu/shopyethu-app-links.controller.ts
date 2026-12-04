import {
    Controller,
    Get,
    Header,
    ServiceUnavailableException,
} from '@nestjs/common';

const PACKAGE_NAME = 'za.co.chefu.shopyethu';
const RELEASE_FINGERPRINT = [
    '96:A8:D7:C8:37:1E:E5:A7:CC:C9:2C:83:94:2E:08:46:96:03:53:2B:40:AE:E6:53:20:57:0D:30:8F:14:4E:5D',
    '6C:11:C8:BB:F5:CC:B1:8B:3F:EC:A9:70:CD:27:7C:0A:23:52:5F:9B:B4:4C:2E:27:30:56:61:7B:16:FC:8B:80',
    '6F:80:FC:E8:ED:20:EC:F1:20:B5:74:B7:12:EC:F3:AA:CE:96:5E:16:53:77:E8:B8:D4:D4:F1:C6:8C:63:F0:15',
    '67:1D:3C:93:05:73:70:E4:B5:DA:FD:62:57:15:5E:70:B1:22:85:A5:F4:27:19:0E:C1:8B:6E:5F:95:83:1A:8B',
].join(',');

@Controller('.well-known')
export class ShopYethuAppLinksController {
    @Get('assetlinks.json')
    @Header('Cache-Control', 'public, max-age=3600')
    androidAssetLinks() {
        const configuredFingerprints = RELEASE_FINGERPRINT;
        const fingerprints = configuredFingerprints
            .split(',')
            .map(value => value.replace(/:/g, '').trim().toUpperCase())
            .filter(Boolean);

        if (
            !fingerprints.length ||
            fingerprints.some(value => !/^[A-F0-9]{64}$/.test(value))
        ) {
            throw new ServiceUnavailableException(
                'Android App Links signing fingerprints are not configured.',
            );
        }

        return [
            {
                relation: [
                    'delegate_permission/common.handle_all_urls',
                    'delegate_permission/common.get_login_creds',
                ],
                target: {
                    namespace: 'android_app',
                    package_name: PACKAGE_NAME,
                    sha256_cert_fingerprints: fingerprints.map(value =>
                        value.replace(/(..)(?=.)/g, '$1:'),
                    ),
                },
            },
        ];
    }

    @Get('apple-app-site-association')
    @Header('Cache-Control', 'public, max-age=3600')
    appleAppSiteAssociation() {
        const teamId = process.env.SHOPYETHU_APPLE_TEAM_ID
            ?.trim()
            .toUpperCase();

        if (!teamId || !/^[A-Z0-9]{10}$/.test(teamId)) {
            throw new ServiceUnavailableException(
                'ShopYethu Apple Developer Team ID is not configured.',
            );
        }

        return {
            applinks: {
                apps: [],
                details: [
                    {
                        appID: `${teamId}.${PACKAGE_NAME}`,
                        paths: ['/shopyethu/store/*', '/shopyethu/product/*'],
                    },
                ],
            },
        };
    }
}
