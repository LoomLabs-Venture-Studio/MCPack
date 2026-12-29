/**
 * The HTTPS example's certificates and token (21B contracts §8.1, §8.4), made
 * at the start of a run with `openssl` (OpenSSL or LibreSSL) in one folder of
 * the run directory, never stored in the repository, and removed with that
 * folder when the run ends. Each certificate is valid for one day.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CONFIG = `[req]
distinguished_name=dn
[dn]
CN=mcpack
[authority]
basicConstraints=critical,CA:TRUE
[local]
subjectAltName=IP:127.0.0.1,IP:::1,DNS:localhost
`;

/** The files of the HTTPS form, in `<run directory>/https`. */
export interface HttpsFiles {
  readonly dir: string;
  /** The CA the gate trusts: the one that signed the server's certificate. */
  readonly ca: string;
  /** A second CA, which signed nothing the server presents. */
  readonly otherCa: string;
  readonly cert: string;
  readonly key: string;
  /** The same token twice: the file the gate reads and the file the server reads. */
  readonly gateToken: string;
  readonly serverToken: string;
  readonly token: string;
}

/** Make the folder, the certificates and the two token files. The CAs' keys don't outlive the signing. */
export function makeHttpsFiles(runDir: string): HttpsFiles {
  const dir = join(runDir, 'https');
  mkdirSync(dir, { mode: 0o700 });
  const at = (name: string): string => join(dir, name);
  const openssl = (...args: string[]): void => {
    try {
      execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (error) {
      throw new Error(`openssl ${args[0]!} failed (the HTTPS example needs openssl on PATH): ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  writeFileSync(at('conf'), CONFIG);
  const newKey = (name: string): string[] => ['-newkey', 'rsa:2048', '-nodes', '-config', 'conf', '-subj', `/CN=mcpack example ${name}`, '-keyout', `${name}.key`];
  for (const ca of ['ca', 'other']) openssl('req', '-x509', '-days', '1', ...newKey(ca), '-extensions', 'authority', '-out', `${ca}.pem`);
  openssl('req', '-new', ...newKey('server'), '-out', 'server.csr');
  openssl('x509', '-req', '-days', '1', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-set_serial', '1', '-extfile', 'conf', '-extensions', 'local', '-out', 'server.pem');
  for (const name of ['ca.key', 'other.key', 'server.csr', 'conf']) rmSync(at(name));
  // MCPack refuses a CA file that group or others can write, as one made under a umask of 002 would be.
  for (const name of ['ca.pem', 'other.pem']) chmodSync(at(name), 0o644);

  const token = randomBytes(32).toString('hex');
  const gateToken = at('gate-token');
  const serverToken = at('server-token');
  for (const file of [gateToken, serverToken]) writeFileSync(file, `${token}\n`, { mode: 0o600 });
  return { dir, ca: at('ca.pem'), otherCa: at('other.pem'), cert: at('server.pem'), key: at('server.key'), gateToken, serverToken, token };
}
