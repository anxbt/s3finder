'use strict';

/**
 * Credential source readers — backend-spec.md §8.
 *
 * Two dev-convenience sources, both read-only and both main-process only:
 *   - a project `.env` file
 *   - `~/.aws/credentials` profiles
 *
 * Neither ships usefully to another machine, so the UI labels them as such.
 * Secrets read here go straight into the in-memory connection store; they are
 * never returned to the renderer and never logged.
 *
 * No `dotenv` dependency: the parsing needed is a dozen lines, and a
 * credential path is a bad place to add a transitive dependency.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** Minimal .env parser: KEY=VALUE, `#` comments, optional quotes, `export` prefix. */
function parseEnv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).replace(/^export\s+/, '').trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

/** Minimal INI parser for ~/.aws/credentials. */
function parseIni(text) {
  const out = {};
  let section = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const m = /^\[(.+)\]$/.exec(line);
    if (m) {
      section = m[1].replace(/^profile\s+/, '').trim();
      out[section] = {};
      continue;
    }
    if (!section) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    out[section][line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

const AWS_DIR = path.join(os.homedir(), '.aws');

/** Profile names only — never the secrets. Safe to send to the renderer. */
function listProfiles() {
  const names = new Set();
  for (const file of ['credentials', 'config']) {
    try {
      const ini = parseIni(fs.readFileSync(path.join(AWS_DIR, file), 'utf8'));
      for (const name of Object.keys(ini)) names.add(name);
    } catch { /* file absent is normal */ }
  }
  return [...names].sort();
}

/** Main-process only. Returns credentials — must never cross the bridge. */
function readProfile(name) {
  let creds = {};
  let config = {};
  try {
    creds = parseIni(fs.readFileSync(path.join(AWS_DIR, 'credentials'), 'utf8'))[name] || {};
  } catch { /* ignore */ }
  try {
    config = parseIni(fs.readFileSync(path.join(AWS_DIR, 'config'), 'utf8'))[name] || {};
  } catch { /* ignore */ }

  if (!creds.aws_access_key_id) return null;
  return {
    accessKeyId: creds.aws_access_key_id,
    secretAccessKey: creds.aws_secret_access_key,
    sessionToken: creds.aws_session_token || undefined,
    // `~/.aws/config` often omits region entirely — the caller must handle null
    // rather than assuming a default, since guessing wrong costs a redirect.
    region: creds.region || config.region || null,
  };
}

/** Whether a .env exists and which of the keys we care about it defines. */
function describeEnvFile(projectDir) {
  const file = path.join(projectDir, '.env');
  try {
    const env = parseEnv(fs.readFileSync(file, 'utf8'));
    return {
      exists: true,
      path: file,
      hasKey: Boolean(env.AWS_ACCESS_KEY_ID),
      hasSecret: Boolean(env.AWS_SECRET_ACCESS_KEY),
      region: env.AWS_REGION || env.AWS_DEFAULT_REGION || null,
      bucket: env.S3_BUCKET || null,
    };
  } catch {
    return { exists: false, path: file, hasKey: false, hasSecret: false, region: null, bucket: null };
  }
}

/** Main-process only. Returns credentials — must never cross the bridge. */
function readEnvFile(projectDir) {
  try {
    const env = parseEnv(fs.readFileSync(path.join(projectDir, '.env'), 'utf8'));
    if (!env.AWS_ACCESS_KEY_ID) return null;
    return {
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
      sessionToken: env.AWS_SESSION_TOKEN || undefined,
      region: env.AWS_REGION || env.AWS_DEFAULT_REGION || null,
      bucket: env.S3_BUCKET || null,
    };
  } catch {
    return null;
  }
}

module.exports = { listProfiles, readProfile, describeEnvFile, readEnvFile, parseEnv, parseIni };
