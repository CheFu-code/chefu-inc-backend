# Registration origin

New shared-account signups include browser metadata and a validated registration
destination. The backend derives these additional metadata fields:

- `registrationAppId`: the resolved application, such as `cloudence`.
- `registrationPlatform`: `mobile`, `web`, or `unknown`.
- `registrationClientId`: the registered OAuth client, when an OAuth destination
  was supplied (for example, `cloudence-mobile`).

Cloudence mobile already opens SSO with its OAuth authorization URL as `returnTo`.
Cloudence web uses its registered website URL. The account registration screen
forwards this destination at email verification; no client changes are needed in
either Cloudence application.

The backend checks the issuer, app/client association and registered callback for
OAuth destinations, or the app's allowed web origins for website destinations.
These fields are derived on the server, not accepted from the metadata object.
They are informational and grant no authorization.

The initial metadata is saved at `users/{email}.metadata` and, when the signup
creates the app profile, `users/{email}/appProfiles/{appId}.metadata`. Subsequent
sign-ins preserve the original values. This records account creation, not the
first use of another product by an existing shared-account user.

`registrationSource: web` describes the shared account registration screen;
`registrationPlatform: mobile` identifies a signup initiated by a native app.
`deviceType: mobile` alone does not distinguish a native app from a mobile browser.

Existing records are not backfilled. Missing or unrecognised destinations produce
`unknown`; missing historical metadata must not be treated as a web registration.
