'use strict';

/**
 * Structured error taxonomy — backend-spec.md §3.
 *
 * Every rejection crossing the IPC bridge is one of these shapes. The renderer
 * renders `permission` errors as first-class empty states naming the missing
 * IAM action, so the action must survive the trip.
 *
 * Error instances do not serialize across Electron's IPC bridge — only plain
 * objects do. Handlers therefore return `{ ok: false, error }` rather than
 * throwing, and the preload rethrows on the renderer side.
 */

/** @typedef {'permission'|'network'|'notfound'|'aborted'|'throttled'|'internal'} ErrorKind */

function appError(kind, message, extra = {}) {
  return { kind, message, ...extra };
}

const permission = (action, message) =>
  appError('permission', message || `This operation requires ${action}.`, { action });

const notfound = (message) => appError('notfound', message || 'Not found.');
const aborted = () => appError('aborted', 'Cancelled.');
const throttled = (message) => appError('throttled', message || 'Throttled by S3; retrying.');
const network = (message) => appError('network', message || 'Network error.');
const internal = (message) => appError('internal', message || 'Unexpected error.');

/**
 * Redaction — backend-spec.md §8.
 *
 * Scrubs the secret, the access key ID, AND the account ARN. The last two matter
 * because the SDK embeds identity in AccessDenied responses, and the AWS CLI
 * printed a full ARN unprompted during investigation. Applied to every message
 * before it leaves the main process.
 */
const REDACTIONS = [
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, 'AKIA****************'],   // access key id
  [/\barn:aws[a-z-]*:[^\s"']+/g, 'arn:aws:***'],              // account/user arn
  [/\b\d{12}\b/g, '************'],                            // bare account id
  [/\b[A-Za-z0-9/+=]{40}\b/g, '****************************************'], // secret
];

function redact(value) {
  if (value == null) return value;
  if (typeof value === 'string') {
    return REDACTIONS.reduce((s, [re, to]) => s.replace(re, to), value);
  }
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redact(v);
    return out;
  }
  return value;
}

/**
 * Maps a raw AWS SDK error to the taxonomy. Not exercised by the mock source,
 * but defined here so the real S3 layer has one place to plug into.
 */
function fromAwsError(err, context = {}) {
  const name = err && (err.name || err.Code || err.code);
  const http = err && err.$metadata && err.$metadata.httpStatusCode;

  switch (name) {
    case 'AccessDenied':
    case 'AccessDeniedException':
    case 'UnauthorizedOperation':
      return permission(context.action || 'the required IAM action');
    case 'NoSuchBucket':
    case 'NoSuchKey':
    case 'NotFound':
      return notfound();
    case 'PermanentRedirect':
    case 'IllegalLocationConstraintException':
      return internal('Bucket is in a different region than the client.');
    case 'SlowDown':
    case 'RequestLimitExceeded':
    case 'ThrottlingException':
      return throttled();
    case 'ExpiredToken':
    case 'ExpiredTokenException':
      return permission('a valid session token', 'Session expired. Reconnect to continue.');
    case 'AbortError':
      return aborted();
    default:
      if (http === 403) return permission(context.action || 'the required IAM action');
      if (http === 404) return notfound();
      if (http === 503) return throttled();
      return network(redact(String((err && err.message) || 'Request failed.')));
  }
}

module.exports = {
  appError, permission, notfound, aborted, throttled, network, internal,
  redact, fromAwsError,
};
