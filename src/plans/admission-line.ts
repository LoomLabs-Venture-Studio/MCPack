/**
 * Turns at the admission records, for the plans and holds of one copy.
 *
 * Every new plan and hold changes its person's admission record and the
 * deployment-wide one, in a compare-and-set batch. Without turns, requests at
 * the same moment all read the same version, one of them wins, and the others
 * try again together: with more requests than tries, the rest were refused
 * although no limit was reached.
 *
 * - **A turn** covers the reads, the judgement and the batch being queued,
 *   never the wait for the disk, an engine, a tool or an approver. So the
 *   next one is judged on what the last one wrote, and one flush carries
 *   them all. One exception: a hold that needs a new block of seals waits
 *   in its turn for the flush that reserves it.
 * - **Order.** One person's requests go in the order they came, also when one
 *   has to try again. People go round: each gets one turn before anybody gets
 *   a second, so one person's many requests don't keep the others waiting.
 * - **Compare-and-set still decides.** Other copies, approvers and the sweep
 *   write the same records without a turn here. What loses to them asks for
 *   another turn and is judged again. A turn lets nothing through by itself,
 *   so the line can go on without one that takes too long
 *   ({@link ADMISSION_TURN_MS}): if that one ends later, its batch is stale.
 * - **Bounds.** {@link ADMISSION_TRIES} turns and {@link ADMISSION_WAIT_MS}
 *   for each request, and {@link MAX_WAITING_PER_PERSON} and
 *   {@link MAX_WAITING} requests waiting. Past any of them the request is
 *   refused (`plan.store_contention`, `hold.store_contention`).
 *
 * A turn that is free is taken at once: no timer, no wait.
 *
 * @since v2.0 (Phase 22)
 */

/**
 * The most turns one plan or hold gets: each after the first because another writer changed a record first. On a quiet copy
 * beside one that never rests, 64 left 3 of 331 held calls refused, and none of 336 needed more than 80.
 */
export const ADMISSION_TRIES = 256;
/** How long one plan or hold may take to be admitted, from its first turn asked for (ms, steady clock). */
export const ADMISSION_WAIT_MS = 10_000;
/** How long one turn may keep the others waiting (ms, steady clock). */
export const ADMISSION_TURN_MS = 1_000;
/** The most requests of one person that wait for a turn. */
export const MAX_WAITING_PER_PERSON = 256;
/** The most requests that wait for a turn in one copy. */
export const MAX_WAITING = 2_048;
/** How often the line looks for a turn or a wait that is over, while anything waits (ms). */
const LOOK_MS = 100;

/** One plan or hold on its way through admission. */
export interface AdmissionPlace {
  /**
   * Ask for a turn, ending the one it has: `true` once it has it, `false` when it gets none (a bound is reached) and is to be
   * refused. Every `true` is followed by {@link done}, or by asking again.
   */
  turn(): boolean | Promise<boolean>;
  /** End the turn. Without one, nothing. */
  done(): void;
}

/** The line of one copy ({@link createAdmissionLine}). */
export interface AdmissionLine {
  /** A place for one request of `person`, in the order of these calls. It waits for nothing until it asks for a turn. */
  join(person: string): AdmissionPlace;
  /** The requests waiting now. */
  readonly waiting: number;
}

interface Waiter {
  readonly place: AdmissionPlace;
  /** Where it came among the line's requests. */
  readonly ticket: number;
  readonly until: number;
  readonly answer: (turn: boolean) => void;
}

/**
 * A fresh, empty line. A gate makes one for its plans and holds together: both change the deployment-wide record.
 * `clock`: a steady clock in ms (tests give their own).
 *
 * @since v2.0 (Phase 22)
 */
export function createAdmissionLine(clock: () => number = () => performance.now()): AdmissionLine {
  /** Who waits, each person's oldest first. The map's order is whose turn is next. Empty while nobody has the turn. */
  const people = new Map<string, Waiter[]>();
  let waiting = 0;
  let tickets = 0;
  let holder: AdmissionPlace | undefined;
  let since = 0;
  let looking: ReturnType<typeof setInterval> | undefined;

  const give = (place: AdmissionPlace | undefined): void => {
    holder = place;
    if (place !== undefined) since = clock();
    if (waiting > 0 || looking === undefined) return;
    clearInterval(looking);
    looking = undefined;
  };

  /** The next person's oldest request has the turn; the person then goes to the end. */
  const next = (): void => {
    for (const [person, theirs] of people) {
      const first = theirs.shift()!;
      waiting -= 1;
      people.delete(person);
      if (theirs.length > 0) people.set(person, theirs);
      give(first.place);
      first.answer(true);
      return;
    }
    give(undefined);
  };

  const look = (): void => {
    const now = clock();
    for (const [person, theirs] of people) {
      const left = theirs.filter((waiter) => waiter.until > now);
      if (left.length === theirs.length) continue;
      waiting -= theirs.length - left.length;
      if (left.length === 0) people.delete(person);
      else people.set(person, left);
      for (const waiter of theirs) if (waiter.until <= now) waiter.answer(false);
    }
    if (now - since >= ADMISSION_TURN_MS) next();
  };

  const wait = (person: string, place: AdmissionPlace, ticket: number, until: number): boolean | Promise<boolean> => {
    const theirs = people.get(person) ?? [];
    if (waiting >= MAX_WAITING || theirs.length >= MAX_WAITING_PER_PERSON) return false;
    return new Promise<boolean>((answer) => {
      let at = theirs.length;
      while (at > 0 && theirs[at - 1]!.ticket > ticket) at -= 1;
      theirs.splice(at, 0, { place, ticket, until, answer });
      people.set(person, theirs);
      waiting += 1;
      if (looking !== undefined) return;
      looking = setInterval(look, LOOK_MS);
      looking.unref();
    });
  };

  return {
    join(person) {
      const ticket = (tickets += 1);
      let tries = 0;
      let until: number | undefined;
      const place: AdmissionPlace = {
        turn() {
          place.done();
          const now = clock();
          until ??= now + ADMISSION_WAIT_MS;
          if (tries >= ADMISSION_TRIES || now >= until) return false;
          tries += 1;
          if (holder !== undefined) return wait(person, place, ticket, until);
          give(place);
          return true;
        },
        done() {
          if (holder === place) next();
        },
      };
      return place;
    },
    get waiting() {
      return waiting;
    },
  };
}
