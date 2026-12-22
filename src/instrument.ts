// Import with `const Sentry = require("@sentry/nestjs");` if you are using CJS
import * as Sentry from "@sentry/nestjs"
import { sentryPrivacyOptions } from './common/sentry-privacy';

Sentry.init({
  dsn: "https://8e613b8f9f63dc44955d69652cb02ec3@o4512011915296768.ingest.de.sentry.io/4512027544715344",
  ...sentryPrivacyOptions,
});
