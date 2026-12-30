/**
 * The program of `test/flush-exit.test.ts`: much output, then an end as the
 * harnesses end. Its stdout is made non-blocking, as CI's shared pipe is.
 * Arguments: `flush` or `exit` (bare `process.exit`, the fault), and the code.
 */
import { flushAndExit } from './flush-exit.js';

(process.stdout as unknown as { _handle: { setBlocking(blocking: boolean): void } })._handle.setBlocking(false);
const [how, code] = process.argv.slice(2);
for (let i = 0; i < 20_000; i++) console.log(`line ${i} ${'x'.repeat(100)}`);
console.log('LAST LINE');
if (how === 'flush') flushAndExit(Number(code));
else process.exit(Number(code));
