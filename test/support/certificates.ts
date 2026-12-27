/**
 * Certificates for the local HTTPS servers, made at run time with `openssl`
 * (OpenSSL or LibreSSL) in a temporary directory, and never committed.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type Identity = { readonly cert: string; readonly key: string };

const CONFIG = `[req]
distinguished_name=dn
[dn]
CN=mcpack
[authority]
basicConstraints=critical,CA:TRUE
[local]
subjectAltName=IP:127.0.0.1,IP:::1,DNS:localhost
[elsewhere]
subjectAltName=DNS:elsewhere.example
[ca]
default_ca=issue
[issue]
database=index
serial=serial
new_certs_dir=.
default_md=sha256
policy=any
[any]
commonName=supplied
`;

/** `ca` signs `good`, `expired` and `misnamed`; `otherCa` signs `untrusted`. All but `misnamed` name this machine's loopback. */
export function makeCertificates() {
  const dir = mkdtempSync(join(tmpdir(), 'mcpack-certificates-'));
  const openssl = (...args: string[]): void => void execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'conf'), CONFIG);
  writeFileSync(join(dir, 'index'), '');
  writeFileSync(join(dir, 'serial'), '1000\n');

  const newKey = (name: string): string[] => ['-newkey', 'rsa:2048', '-nodes', '-config', 'conf', '-subj', `/CN=mcpack test ${name}`, '-keyout', `${name}.key`];
  const identity = (name: string): Identity => ({ cert: readFileSync(join(dir, `${name}.pem`), 'utf8'), key: readFileSync(join(dir, `${name}.key`), 'utf8') });
  const selfSign = (name: string, extensions: string): Identity => {
    openssl('req', '-x509', '-days', '1', ...newKey(name), '-extensions', extensions, '-out', `${name}.pem`);
    return identity(name);
  };
  const issue = (name: string, ca: string, extensions: string, ...dates: string[]): Identity => {
    openssl('req', '-new', ...newKey(name), '-out', `${name}.csr`);
    const files = ['-cert', `${ca}.pem`, '-keyfile', `${ca}.key`, '-in', `${name}.csr`, '-out', `${name}.pem`];
    openssl('ca', '-batch', '-notext', '-config', 'conf', ...files, '-extensions', extensions, ...dates);
    return identity(name);
  };
  return {
    dir,
    ca: selfSign('ca', 'authority').cert,
    otherCa: selfSign('other', 'authority').cert,
    good: issue('good', 'ca', 'local', '-days', '1'),
    expired: issue('expired', 'ca', 'local', '-startdate', '200101000000Z', '-enddate', '200102000000Z'),
    misnamed: issue('misnamed', 'ca', 'elsewhere', '-days', '1'),
    untrusted: issue('untrusted', 'other', 'local', '-days', '1'),
    selfSigned: selfSign('self', 'local'),
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
