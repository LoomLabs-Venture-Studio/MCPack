/** The lines of the files the targets are about that a campaign reached (22-4 to 22-6), from V8's own counts, so a blind spot of the generator shows. */
import { findSourceMap } from 'node:module';
import { Session } from 'node:inspector/promises';

const FILES = ['transport/raw-scan', 'transport/id-echo', 'transport/ingress', 'transport/stdio', 'transport/http-edge', 'approver/routes', 'approver/listener', 'approvals/rule-ar', 'pipeline/stages', 'pipeline/reserve', 'pipeline/rolling', 'pipeline/refusals', 'plans/admission', 'plans/declare', 'plans/plan-store', 'canonical', 'rulebook/target',
  'transport/upstream-http', 'transport/upstream-messages', 'transport/upstream-secrets', 'http-sessions', 'http-backend', 'meta/result', 'engine/response', 'engine/answer-check', 'engine/projection', 'session/record', 'session/store', 'journal/recover', 'journal/format', 'journal/chain'];

/** Starts counting; the function it gives back stops and reports. A line counts when it holds code; any part of it run is enough. */
export async function startCoverage(): Promise<() => Promise<string>> {
  const session = new Session();
  session.connect();
  await session.post('Profiler.enable');
  await session.post('Debugger.enable');
  await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
  return async () => {
    const { result } = await session.post('Profiler.takePreciseCoverage');
    const report: string[] = [];
    for (const script of result) {
      const file = FILES.find((name) => script.url.endsWith(`/src/${name}.ts`));
      if (file === undefined) continue;
      const { scriptSource } = await session.post('Debugger.getScriptSource', { scriptId: script.scriptId });
      const ran = new Uint8Array(scriptSource.length);
      // Ranges come outermost first, so an inner count overwrites its outer one.
      for (const { ranges } of script.functions) for (const { startOffset, endOffset, count } of ranges) ran.fill(count > 0 ? 1 : 0, startOffset, endOffset);
      const lines = new Map<number, boolean>();
      const map = findSourceMap(script.url)!;
      let line = 0;
      let column = 0;
      for (let at = 0; at < scriptSource.length; at += 1) {
        const entry = map.findEntry(line, column) as { originalLine?: number; generatedLine?: number; generatedColumn?: number };
        if (entry.originalLine !== undefined && entry.generatedLine === line && entry.generatedColumn === column) lines.set(entry.originalLine + 1, lines.get(entry.originalLine + 1) === true || ran[at] === 1);
        if (scriptSource[at] === '\n') [line, column] = [line + 1, 0];
        else column += 1;
      }
      const missed = [...lines].filter(([, reached]) => !reached).map(([n]) => n).sort((a, b) => a - b);
      // Runs of lines with nothing reached between them, as `12` or `20-31`.
      const runs: [from: number, to: number][] = [];
      for (const n of missed) {
        const last = runs.at(-1);
        if (last !== undefined && !Array.from({ length: n - last[1] - 1 }, (_, k) => last[1] + 1 + k).some((between) => lines.has(between))) last[1] = n;
        else runs.push([n, n]);
      }
      const not = runs.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`)).join(', ');
      report.push(`lines reached: ${(100 - (100 * missed.length) / lines.size).toFixed(1)}% of ${lines.size} in src/${file}.ts${not === '' ? '' : `; not ${not}`}`);
    }
    return report.sort().join('\n');
  };
}
