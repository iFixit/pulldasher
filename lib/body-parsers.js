import bodyParser from 'body-parser';
import { createHmac, timingSafeEqual } from 'crypto';

// Everything the board and the API post is small.
const MAX_POST_SIZE = 1024 * 1024;
// GitHub sends webhook payloads up to 25 MB, and a big PR (a long body, many
// labels or a large push) passes 1 MB. Rejected with a 413, that update was
// lost until the hourly reconcile, about a dozen a day on prod.
const MAX_HOOK_SIZE = 25 * 1024 * 1024;

const SIGNATURE_HEADER = 'x-hub-signature-256';

/**
 * Constant-time string comparison (lengths are compared first, which leaks
 * only the length, and GitHub's signature length is public).
 */
export function safeEqual(a, b) {
   if (typeof a !== 'string' || typeof b !== 'string') return false;
   const ab = Buffer.from(a);
   const bb = Buffer.from(b);
   return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** GitHub's `X-Hub-Signature-256` value for `rawBody`. */
export function signBody(secret, rawBody) {
   return 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
}

/** Strip `secret=` from a URL before it is logged. */
export function redactUrl(url) {
   return String(url).replace(/([?&]secret=)[^&#]*/gi, '$1[REDACTED]');
}

function hookError(status, message) {
   const err = new Error(message);
   err.status = status;
   err.expose = true;
   return err;
}

/**
 * Parse request bodies: the webhook route with GitHub's limit, everything
 * else with the small one. The webhook parsers run first; body-parser skips a
 * body that's already parsed, so the global ones leave hook requests alone.
 *
 * Webhooks are authenticated by GitHub's `X-Hub-Signature-256`: an HMAC-SHA256
 * of the raw body keyed with the webhook secret, compared in constant time
 * while the body is read (body-parser's `verify` hook sees the exact bytes
 * GitHub signed). A request with no signature header is refused before its
 * body is read.
 *
 * `allowQuerySecret` is a temporary migration fallback for webhooks still
 * configured with `?secret=` in their URL and no secret in GitHub's settings.
 * Off by default; turn it on only while updating the webhooks, then off again.
 */
export function useBodyParsers(app, hookSecret, { allowQuerySecret = false } = {}) {
   const verify = (req, res, buf) => {
      if (req.hookAuth !== 'signature') return;
      if (!safeEqual(req.headers[SIGNATURE_HEADER], signBody(hookSecret, buf))) {
         throw hookError(401, 'Invalid POST');
      }
      req.hookVerified = true;
   };

   app.use(
      '/hooks',
      (req, res, next) => {
         if (!hookSecret) return res.status(500).send('Webhook secret not configured');
         if (req.headers[SIGNATURE_HEADER]) {
            req.hookAuth = 'signature';
            return next();
         }
         if (allowQuerySecret && safeEqual(req.query.secret, hookSecret)) {
            console.warn(
               'Webhook authenticated by ?secret= (github.allowQuerySecret). ' +
                  "Set the secret in the GitHub webhook's settings and remove it from the URL."
            );
            req.hookAuth = 'query';
            req.hookVerified = true;
            return next();
         }
         return res.status(401).send('Invalid POST');
      },
      bodyParser.urlencoded({ limit: MAX_HOOK_SIZE, extended: false, verify }),
      bodyParser.json({ limit: MAX_HOOK_SIZE, verify }),
      // A signed request whose body no parser read (another content type, or
      // an empty body) has not been verified: refuse it here.
      (req, res, next) => (req.hookVerified ? next() : res.status(401).send('Invalid POST')),
      // Errors thrown by `verify` arrive here; answer without a stack trace.
      (err, req, res, next) => {
         if (err && err.status === 401) return res.status(401).send('Invalid POST');
         return next(err);
      }
   );
   app.use(bodyParser.urlencoded({ limit: MAX_POST_SIZE, extended: false }));
   app.use(bodyParser.json({ limit: MAX_POST_SIZE }));
}
