'use strict';

/**
 * Connection store — backend-spec.md §8.
 *
 * A "connection" is one credential set: access key, secret, optional session
 * token, default region. Buckets and EC2 regions hang off a connection, which
 * is what makes a second AWS account fall out for free.
 *
 * RULES, all load-bearing:
 *  - Secrets live ONLY in this module's memory. Nothing here is written to disk.
 *  - `publicView()` is the only shape that may cross the IPC bridge. It has no
 *    secret and no session token, and the access key ID is masked.
 *  - Credentials are never logged, never put in an error message, and never
 *    returned to the renderer — not even redacted.
 *
 * Persistence (OS keychain vs memory-only) is open question §10.5. Until it is
 * settled, connections die with the process, which is the safe default.
 */

const KNOWN_REGIONS = [
  'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2',
  'eu-west-1', 'eu-west-2', 'eu-west-3', 'eu-central-1', 'eu-north-1',
  'ap-south-1', 'ap-southeast-1', 'ap-southeast-2', 'ap-northeast-1',
  'ap-northeast-2', 'ap-northeast-3', 'ap-east-1',
  'sa-east-1', 'ca-central-1', 'me-south-1', 'af-south-1',
];

const connections = new Map();
let seq = 0;

/** Long-term keys start AKIA; temporary STS keys start ASIA and need a token. */
const ACCESS_KEY_RE = /^(AKIA|ASIA)[0-9A-Z]{16}$/;
const SECRET_RE = /^[A-Za-z0-9/+=]{40}$/;

function mask(accessKeyId) {
  if (!accessKeyId || accessKeyId.length < 12) return '••••••••';
  return `${accessKeyId.slice(0, 4)}${'•'.repeat(accessKeyId.length - 8)}${accessKeyId.slice(-4)}`;
}

/** The ONLY shape allowed across the bridge. */
function publicView(c) {
  return {
    id: c.id,
    name: c.name,
    accessKeyIdMasked: mask(c.accessKeyId),
    region: c.region,
    identity: c.identity,       // e.g. "user/rfdetr-training-data"
    accountMasked: c.accountMasked,
    temporary: c.accessKeyId.startsWith('ASIA'),
    source: c.source,           // 'keys' | 'profile' | 'env'
    createdAt: c.createdAt,
  };
}

/**
 * Field-level validation before any network call. Catching a mistyped key here
 * saves a confusing AccessDenied, and the message can name the field so the UI
 * highlights it.
 *
 * Applies whatever the credential source produced — keys typed into the sheet,
 * a `~/.aws/credentials` profile, or a `.env` file all land here, so a broken
 * profile fails with the same clear message as a mistyped key.
 */
function validate(input) {
  const name = String(input.name || '').trim();
  const accessKeyId = String(input.accessKeyId || '').trim();
  const secretAccessKey = String(input.secretAccessKey || '').trim();
  const sessionToken = String(input.sessionToken || '').trim();
  const region = String(input.region || '').trim();

  if (!name) return { field: 'name', message: 'Give this connection a name.' };
  if (!ACCESS_KEY_RE.test(accessKeyId)) {
    return {
      field: 'accessKeyId',
      message: 'Access key IDs are 20 characters beginning AKIA (long-term) or ASIA (temporary).',
    };
  }
  if (!SECRET_RE.test(secretAccessKey)) {
    return { field: 'secretAccessKey', message: 'Secret access keys are 40 characters.' };
  }
  if (accessKeyId.startsWith('ASIA') && !sessionToken) {
    return {
      field: 'sessionToken',
      message: 'Temporary (ASIA) keys also need a session token.',
    };
  }
  if (!KNOWN_REGIONS.includes(region)) {
    return { field: 'region', message: 'Choose a region.' };
  }
  return null;
}

/**
 * @param verify async ({accessKeyId, secretAccessKey, sessionToken, region})
 *   => { identity, account }.  Real implementation calls sts:GetCallerIdentity;
 *   the mock simulates it. Injected so this module never imports an AWS client.
 */
async function add(input, verify) {
  const bad = validate(input);
  if (bad) throw { kind: 'invalid', ...bad };

  const accessKeyId = String(input.accessKeyId).trim();
  const { identity, account } = await verify({
    accessKeyId,
    secretAccessKey: String(input.secretAccessKey).trim(),
    sessionToken: String(input.sessionToken || '').trim() || undefined,
    region: input.region,
  });

  const id = `c${++seq}`;
  const conn = {
    id,
    name: String(input.name).trim(),
    accessKeyId,
    secretAccessKey: String(input.secretAccessKey).trim(),
    sessionToken: String(input.sessionToken || '').trim() || undefined,
    region: input.region,
    identity,
    // Account IDs identify the org; keep only the last four so a screenshot
    // of the sidebar is not a disclosure.
    accountMasked: account ? `••••••••${String(account).slice(-4)}` : null,
    source: input.source || 'keys',
    createdAt: new Date().toISOString(),
  };
  connections.set(id, conn);
  return publicView(conn);
}

const list = () => [...connections.values()].map(publicView);
const remove = (id) => connections.delete(id);
const count = () => connections.size;

/** Main-process only. Never call this from anything that returns to the renderer. */
const secretFor = (id) => connections.get(id) || null;

module.exports = { add, list, remove, count, secretFor, publicView, validate, KNOWN_REGIONS };
