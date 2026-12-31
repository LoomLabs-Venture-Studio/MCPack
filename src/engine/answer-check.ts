/**
 * What a gate does with a tool's answer while sessions are in use (21C contracts §1.4, §5.3, §6.5): the one copy, the
 * response hook on it, the counts of `metrics().responses` and the operator's lines. For direct calls and for runs on
 * approval, whose answers are checked before they are stored.
 *
 * Nothing here changes, delays past its limit or loses an answer, whatever the hook, a count or the log does. No text
 * from an answer is in a count or a line.
 *
 * @since v2.0 (Phase 21)
 */
import { isCallToolResult } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { isNoAnswer, isWithheld, isUncopied } from '../backend.js';
import type { SessionView } from '../contracts.js';
import { jsonForDisplay } from '../display.js';
import type { MCPackMetrics } from '../metrics.js';
import type { SessionUse, UnreadableSession } from '../pipeline/reserve.js';
import type { AnswerCheck, Settlement, StagedCall } from '../pipeline/stages.js';
import { copyAnswer } from './projection.js';
import { inTime, runResponseHook, TIME_UP, uncheckedAnswer } from './response.js';
import type { RespondingEngine, ResponseCheck } from './response.js';

/** An operator line of each kind is printed at most this often, on the steady clock. */
export const ANSWER_LINE_MS = 60_000;

/** The operator's line for a damaged session record (21C contracts §6.3): never whose it is. */
const DAMAGED_SESSION_LINE =
  "MCPack: a person's session record in the journal can't be read (it is damaged, or was edited by hand); that person's calls are refused, and the answers of calls that already run are withheld.";

/** The check of an answer whose person's session record is damaged; known by identity. */
const DAMAGED_SESSION = uncheckedAnswer('response_error');

/** @since v2.0 (Phase 21) */
export interface AnswerCheckOptions {
  /** The engine with the hook; undefined when only labels or session conditions are in use: then no answer is copied or checked. */
  readonly engine: RespondingEngine | undefined;
  /** The person's session now, with this call's tool; undefined when it can't be read, `damaged` when its record is why. */
  sessionNow(call: StagedCall): Promise<SessionView | 'damaged' | undefined>;
  log(line: string): void;
  /**
   * Told of each damaged session record a call meets, in place of the line here: with a journal, the memory that the
   * start and the sweep tell from too (`createUnreadableSessions`), so that one record gives one line.
   */
  readonly damaged?: ((record: string) => void) | undefined;
  /** The retired principal key under which the start found live sessions, once it has looked (`SessionUse.olderKeyId`). */
  readonly olderKeyId?: (() => string | undefined) | undefined;
}

/** @since v2.0 (Phase 21) */
export interface AnswerChecker {
  /** For the pipeline; undefined without the hook. */
  readonly check: AnswerCheck | undefined;
  /** For the quotas. */
  readonly use: SessionUse;
  metrics(): NonNullable<MCPackMetrics['responses']>;
  /** The end of shutdown's step 2: a check that runs ends as `response_timeout`, and so does every later one, without the hook. */
  endChecks(): void;
  /** Resolves once every answer checked before this moment, or being checked, is settled: given, or withheld. */
  settled(): Promise<void>;
}

/** @since v2.0 (Phase 21) */
export function createAnswerCheck({ engine, sessionNow, log, damaged, olderKeyId }: AnswerCheckOptions): AnswerChecker {
  const counts = { checked: 0, unscreened: 0, withheldFailed: 0, withheldSlow: 0 };
  const printed = new Map<string, number>();
  /** Whether the line was printed. */
  const say = (kind: string, line: string): boolean => {
    const now = performance.now();
    if (now - (printed.get(kind) ?? -Infinity) < ANSWER_LINE_MS) return false;
    printed.set(kind, now);
    try {
      log(line);
    } catch {
      // A log that throws changes nothing.
    }
    return true;
  };
  /** The damaged session records whose line was printed: each has one, whoever's calls meet it and however often. */
  const told = new Set<string>();

  /** The checks that run, each by what ends it. */
  const running = new Set<() => void>();
  let ended = false;
  /** The settlements of the answers that are checked, from the check on. */
  const settling = new Set<Promise<void>>();

  const checkOnce = async (hook: RespondingEngine, call: StagedCall, copy: CallToolResult | undefined): Promise<ResponseCheck> => {
    if (call.context === undefined) return uncheckedAnswer('response_skipped');
    if (copy === undefined) return uncheckedAnswer('response_error');
    try {
      // A limit of its own, so that a journal that can't be read doesn't hold the answer; it isn't part of the hook's time.
      const session = ended ? TIME_UP : await inTime(sessionNow(call), running);
      if (ended || session === TIME_UP) return uncheckedAnswer('response_timeout');
      if (session === 'damaged') return DAMAGED_SESSION;
      if (session === undefined) return uncheckedAnswer('response_error');
      return await runResponseHook(hook, { ...call.context, session }, copy, running);
    } catch {
      return uncheckedAnswer('response_error');
    }
  };

  const checkAndCount = async (hook: RespondingEngine, call: StagedCall, result: CallToolResult, copy: CallToolResult | undefined): Promise<Settlement> => {
    const check = await checkOnce(hook, call, copy);
    const { scores, rules, unscreened } = check;
    if (unscreened === undefined) counts.checked += 1;
    else {
      counts.unscreened += 1;
      // A damaged record takes no mark, so no rule applies to one: the record's own line says what does.
      if (check !== DAMAGED_SESSION) say('unscreened', `MCPack: an answer couldn't be checked (${unscreened}, tool ${jsonForDisplay(call.tool)}); rules on unscreened answers apply to that person for up to 48 hours.`);
    }
    return { kind: 'result', result: copy ?? result, found: { scores, rules, ...(unscreened === undefined ? {} : { unscreened }) } };
  };

  return Object.freeze({
    check:
      engine === undefined
        ? undefined
        : (call: StagedCall, result: CallToolResult, settled: Promise<void>) => {
            // MCPack's own answers, known by identity. Nobody else holds them, so they need no copy.
            if (isNoAnswer(result) || isWithheld(result)) return undefined;
            settling.add(settled);
            void settled.then(() => settling.delete(settled));
            // Taken at once, before the tool's code runs again. A copy that isn't a tool's answer any more is none.
            const copy = isUncopied(result) ? undefined : copyAnswer(result);
            return checkAndCount(engine, call, result, isCallToolResult(copy) ? copy : undefined);
          },
    use: Object.freeze({
      checksAnswers: engine !== undefined,
      get olderKeyId() {
        return olderKeyId?.();
      },
      withheld: (why: 'failed' | 'damaged' | 'slow', call: StagedCall) => {
        counts[why === 'slow' ? 'withheldSlow' : 'withheldFailed'] += 1;
        // The journal works, and the record's own line is printed.
        if (why === 'damaged') return;
        const reason = why === 'slow' ? 'not on disk after 10 seconds' : 'the journal failed';
        say('withheld', `MCPack: an answer was withheld (${reason}, tool ${jsonForDisplay(call.tool)}, decision ${call.decisionId}).`);
      },
      unreadable: (cause: UnreadableSession) => {
        if ('record' in cause) {
          if (damaged !== undefined) damaged(cause.record);
          else if (!told.has(cause.record) && say('damaged', DAMAGED_SESSION_LINE)) told.add(cause.record);
          return;
        }
        const { error } = cause;
        // The kind of error only: its message may quote what was read.
        const kind = error instanceof Error ? error.name : typeof error;
        say('unreadable', `MCPack: a person's session couldn't be read, though the journal works (${jsonForDisplay(kind)}); calls and answers that need it are refused or withheld.`);
      },
    }),
    metrics: () => ({ ...counts }),
    endChecks: () => {
      ended = true;
      for (const stop of [...running]) stop();
    },
    settled: async () => void (await Promise.all(settling)),
  });
}
