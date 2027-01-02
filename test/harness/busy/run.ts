/** The busy-server test's command. `npm run busy -- --help` prints the text below. */
import { statfsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import { BYTES_A_CALL, judgeFolder, keepOrRemove, runBusy, verdictLines } from './busy.js';
import type { BusyResult } from './busy.js';
import { httpsLink } from './link-https.js';
import { stdioLink } from './link-stdio.js';

const USAGE = `Usage: npm run busy -- [options]

Copies of one gate on one journal take calls at a set rate, whether or not they
keep up: fast, slow and failing tools, plans, refusals, and held calls that an
approver decides. At the end three accounts are compared: what the callers were
told, what the tool server received, and the evidence. Exits 1 if they differ,
if a bound is passed, or if the run met too little to say anything; then it
keeps the run's folder as proof, and says where it is.

  --minutes <n>   how long at the rate, with bursts at twice it (default 5)
  --rate <n>      calls a second (default: find what this machine carries)
  --most <n>      never more calls a second than this, but for the bursts
                  (default 3200)
  --hold <n>      minutes a rate must be carried to count (default 5)
  --copies <n>    copies of the gate (default 2)
  --transport <t> stdio (default): each copy starts its tool server; https: one
                  remote server for all, which also loses answers
  --note <bytes>  text each call carries with it, which fills the journal
                  sooner (default 500)
  --compactions <n>  the fewest compactions the run must see (default 1)
  --details       also print which calls a fault is about, and keep the run's
                  folder. Never in a public log: it says how to repeat a fault
  --judge <dir>   run nothing: judge the folder that an earlier run left
`;
const { values } = parseArgs({
  options: {
    minutes: { type: 'string', default: '5' }, transport: { type: 'string', default: 'stdio' }, rate: { type: 'string' }, most: { type: 'string', default: '3200' }, hold: { type: 'string', default: '5' }, copies: { type: 'string', default: '2' },
    note: { type: 'string', default: '500' }, compactions: { type: 'string', default: '1' }, details: { type: 'boolean', default: false }, judge: { type: 'string' }, help: { type: 'boolean', default: false },
  },
});
const number = (name: 'minutes' | 'rate' | 'most' | 'hold' | 'copies' | 'note' | 'compactions'): number => {
  const value = Number(values[name]);
  if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} must be a number`);
  return value;
};
const say = (line: string): void => console.log(line);

if (values.help) {
  say(USAGE);
} else {
  if (values.transport !== 'stdio' && values.transport !== 'https') throw new Error('--transport must be stdio or https');
  const common = { link: values.transport === 'https' ? httpsLink : stdioLink, copies: number('copies'), note: number('note'), say };
  let failed = false;
  const show = (result: BusyResult): number => {
    for (const line of result.table) say(line);
    const wrong = verdictLines(result, values.details);
    for (const line of wrong) say(line);
    for (const line of keepOrRemove(result, wrong.length > 0 || values.details || values.judge !== undefined)) say(line);
    say(wrong.length === 0 ? 'PASS: the three accounts agree' : 'FAIL');
    failed ||= wrong.length > 0;
    return result.rate;
  };
  if (values.judge !== undefined) {
    show(await judgeFolder(values.judge));
  } else {
    let rate = values.rate === undefined ? 0 : number('rate');
    if (values.rate === undefined) {
      say('the rate this machine carries:');
      rate = show(await runBusy({ ...common, load: { holdSeconds: number('hold') * 60, most: number('most') }, compactions: 0 }));
    }
    const seconds = number('minutes') * 60;
    // The evidence and the journal stay on the disk until the judge has read them.
    const { bavail, bsize } = statfsSync(tmpdir());
    const room = Math.floor((bavail * bsize) / 2 / (seconds * (7 / 6) * (BYTES_A_CALL + 2 * number('note'))));
    const used = Math.min(rate, number('most'), room);
    if (used < rate) say(`at ${used} calls a second, not ${rate}: ${used === room ? 'the disk has room for no more' : 'as --most says'}`);
    show(await runBusy({ ...common, load: { rate: used, seconds }, compactions: number('compactions') }));
  }
  process.exitCode = failed ? 1 : 0;
}
