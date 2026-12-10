import { describe, expect, it } from 'vitest';
import { isFixedSecretPath, redactSecrets, SecretFiles } from '../src/host/agent/secrets';

/** Phase 2 spec §3a: the fixed list, the user's own patterns, and redaction of key formats. */

describe('the fixed list of secret files', () => {
  it.each([
    '.env',
    '.env.local',
    '.env.production',
    'backend/.env',
    'apps/web/.env.development.local',
    '.env*',
    'certs/server.pem',
    'private.key',
    'store.p12',
    'cert.pfx',
    'release.keystore',
    'release.jks',
    'id_rsa',
    'id_ed25519.pub',
    '.npmrc',
    '.pypirc',
    '.netrc',
    'config/credentials.json',
    'credentials',
    'gcp/service-account-prod.json',
    'serviceAccount.json',
    'secrets.json',
    'config/secrets.yaml',
    'secret.toml',
    '.aws/credentials',
    '.ssh/config',
    'home/.ssh/known_hosts',
    'C:\\Users\\me\\.aws\\config',
    'backend\\.env',
  ])('%s is secret', (file) => {
    expect(isFixedSecretPath(file)).toBe(true);
  });

  it.each([
    '.env.example',
    '.env.sample',
    '.env.template',
    'backend/.env.example',
    'src/app.ts',
    'src/secrets.ts', // ordinary source code
    'src/agent/secrets.py',
    'README.md',
    'package.json',
    'src/environment.ts',
    'docs/keys.md',
    'src/keyboard.ts',
    'pem.txt',
  ])('%s is not', (file) => {
    expect(isFixedSecretPath(file)).toBe(false);
  });
});

describe("the user's own patterns", () => {
  it('are added to the fixed list, never replacing it', () => {
    const files = new SecretFiles(['config/prod.json', '*.vault', '# a comment', '', 'private/']);
    expect(files.isSecret('config/prod.json')).toBe(true);
    expect(files.isSecret('notes/team.vault')).toBe(true);
    expect(files.isSecret('private/anything/at/all.txt')).toBe(true);
    expect(files.isSecret('config/dev.json')).toBe(false);
    expect(files.isSecret('.env')).toBe(true); // the fixed list still applies
    expect(files.isSecret('src/app.ts')).toBe(false);
  });

  it('cannot unlock a file on the fixed list, even with a negation', () => {
    const files = new SecretFiles(['!.env', '!*.pem']);
    expect(files.isSecret('.env')).toBe(true);
    expect(files.isSecret('a.pem')).toBe(true);
  });

  it('handles paths git-ignore syntax would reject', () => {
    const files = new SecretFiles(['*.vault']);
    expect(files.isSecret('../outside.vault')).toBe(false);
    expect(files.isSecret('/abs/path.vault')).toBe(false);
    expect(files.isSecret('./notes.vault')).toBe(true);
    expect(files.isSecret('')).toBe(false);
  });
});

describe('redaction', () => {
  // Built from parts so this file doesn't itself look like it contains real keys.
  const fakes: [string, string][] = [
    ['Anthropic key', ['sk-ant-api03-', 'A'.repeat(40)].join('')],
    ['OpenAI key', ['sk-', 'b'.repeat(48)].join('')],
    ['OpenAI project key', ['sk-proj-', 'c'.repeat(40)].join('')],
    ['AWS key ID', ['AKIA', 'IOSFODNN7EXAMPLE'].join('')],
    ['GitHub token', ['ghp_', 'd'.repeat(36)].join('')],
    ['GitHub fine-grained token', ['github_pat_', 'e'.repeat(60)].join('')],
    ['Stripe key', ['sk_live_', 'f'.repeat(24)].join('')],
    ['Stripe webhook secret', ['whsec_', 'g'.repeat(32)].join('')],
    ['Google API key', ['AIza', 'h'.repeat(35)].join('')],
    ['Slack token', ['xoxb-', '1234567890-abcdefghij'].join('')],
    ['JWT', ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'abcdefghijklmnop'].join('.')],
  ];

  it.each(fakes)('masks a %s', (_name, key) => {
    const r = redactSecrets(`const k = "${key}"; // used by the client`);
    expect(r.text).toBe('const k = "[redacted secret]"; // used by the client');
    expect(r.count).toBe(1);
  });

  it('masks a private key block', () => {
    const block = ['-----BEGIN RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEA', 'abcdef', '-----END RSA PRIVATE KEY-----'].join('\n');
    const r = redactSecrets(`before\n${block}\nafter`);
    expect(r.text).toBe('before\n[redacted secret]\nafter');
    expect(r.count).toBe(1);
  });

  it('masks a private key block that was cut off', () => {
    const r = redactSecrets('x\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg');
    expect(r.text).toBe('x\n[redacted secret]');
  });

  it('keeps the word Bearer and masks the token', () => {
    const r = redactSecrets('Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789');
    expect(r.text).toBe('Authorization: Bearer [redacted secret]');
    expect(r.count).toBe(1);
  });

  it('counts every secret in a text', () => {
    const [, a] = fakes[0];
    const [, b] = fakes[3];
    expect(redactSecrets(`${a} and ${b} and ${a}`).count).toBe(3);
  });

  it('leaves ordinary code and prose alone', () => {
    const text = [
      'const sk = require("skeleton");',
      'function task(id: string) { return `task-${id}`; }',
      'Bearer tokens are described in the docs.',
      'const ghost = "ghp_short";',
      'AKIA is a prefix',
      'git commit abc123def456abc123def456abc123def456abcd',
    ].join('\n');
    const r = redactSecrets(text);
    expect(r.text).toBe(text);
    expect(r.count).toBe(0);
  });
});
