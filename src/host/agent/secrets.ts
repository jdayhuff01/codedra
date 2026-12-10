// Keeping secrets out of the API (Phase 2 spec §3a). Three layers:
//   1. a fixed list of file names that may hold secrets, which the user can't remove;
//   2. the user's own patterns (`codedra.secretFiles`, gitignore syntax), added to the list;
//   3. redaction of known key formats in anything about to be sent (file reads, search results, command output).
import ignore from 'ignore';

const EXAMPLE_ENV = /\.(example|sample|template|dist)$/i;

/** Folders whose whole contents are credentials. */
const SECRET_FOLDERS = new Set(['.aws', '.ssh', '.gnupg']);

/** File names (the last part of a path) on the fixed list. */
const SECRET_NAME = [
  /^\.env(\.|$|\*)/i, // .env, .env.local, .env.production, and a glob like .env*
  /\.(pem|key|p12|pfx|keystore|jks)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^\.(npmrc|pypirc|netrc|pgpass)$/i,
  /^credentials([._-].*)?\.json$/i,
  /^credentials$/i,
  /^service[-_]?account.*\.json$/i,
  // `secrets.json`, `secret.yaml`: but not `secrets.ts`, which is ordinary source code.
  /^secrets?\.(json|ya?ml|toml|ini|env|txt|properties|xml|cfg|conf)$/i,
];

/** Whether the fixed list covers a path or a bare file name. Accepts either slash style. */
export function isFixedSecretPath(file: string): boolean {
  const parts = file.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length === 0) return false;
  if (parts.slice(0, -1).some((p) => SECRET_FOLDERS.has(p.toLowerCase())) || SECRET_FOLDERS.has(parts[parts.length - 1].toLowerCase())) return true;
  const name = parts[parts.length - 1];
  if (/^\.env/i.test(name) && EXAMPLE_ENV.test(name)) return false;
  return SECRET_NAME.some((re) => re.test(name));
}

/** The fixed list plus the user's own patterns. */
export class SecretFiles {
  private readonly extra = ignore();
  private readonly hasExtra: boolean;

  constructor(userPatterns: readonly string[] = []) {
    const clean = userPatterns.map((p) => p.trim()).filter((p) => p && !p.startsWith('#'));
    this.hasExtra = clean.length > 0;
    if (this.hasExtra) this.extra.add([...clean]);
  }

  /** `file` is relative to the workspace. */
  isSecret(file: string): boolean {
    if (isFixedSecretPath(file)) return true;
    if (!this.hasExtra) return false;
    const rel = file.replace(/\\/g, '/').replace(/^\.\//, '');
    // `ignore` rejects absolute and parent-relative paths; those aren't workspace files anyway.
    if (!rel || rel.startsWith('/') || rel.startsWith('../') || /^[a-zA-Z]:/.test(rel)) return false;
    return this.extra.ignores(rel);
  }
}

// ---- redaction ----

const REDACTED = '[redacted secret]';

const KEY_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g, // Anthropic
  /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/g, // OpenAI
  /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}\b/g, // AWS access key IDs
  /\bgh[pousr]_[A-Za-z0-9]{36,}/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{50,}/g,
  /\b[sr]k_(?:live|test)_[0-9A-Za-z]{20,}/g, // Stripe secret and restricted keys
  /\bwhsec_[0-9A-Za-z]{20,}/g, // Stripe webhook secrets
  /\bAIza[0-9A-Za-z_-]{35}/g, // Google API keys
  /\bxox[abprs]-[0-9A-Za-z-]{10,}/g, // Slack
  /\bnpm_[A-Za-z0-9]{36}\b/g, // npm tokens
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JSON web tokens
];

/** `Bearer <token>`: keeps the word, masks the token. */
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi;

export interface Redaction {
  text: string;
  /** How many secrets were masked. */
  count: number;
}

/** Masks known key formats in text that is about to be sent to the API. */
export function redactSecrets(text: string): Redaction {
  let count = 0;
  let out = text;
  for (const re of KEY_PATTERNS) {
    out = out.replace(re, () => {
      count++;
      return REDACTED;
    });
  }
  out = out.replace(BEARER, (_m, prefix: string) => {
    count++;
    return `${prefix}${REDACTED}`;
  });
  return { text: out, count };
}
