/**
 * A gate with several tool servers in a process of its own, for a signal during its start (21D):
 * `node --import tsx fleet-gate.ts '<upstreams>'`. It writes `serving` once it serves.
 */
import { startProxy } from '../../src/proxy.js';

await startProxy({ allowAll: true, name: 'fleet', version: '1.0.0', upstreams: JSON.parse(process.argv[2]!) });
process.stdout.write('serving\n');
