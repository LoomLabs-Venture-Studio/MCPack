/**
 * IV-1 to IV-4 with two copies of a deployment (21C contracts §4.2): 500 cases, each judged for all four guarantees. Each
 * call goes to one of the copies, and a copy that is about to commit against a session it has read is often held until
 * the other has written it (`'hold at': 'commit'`): at least 200 such batches lose, and are made again. Both copies are in this process, over one real journal, with locks in
 * memory; copies in processes of their own are SS-8's.
 */
import { guarantees } from '../support/guarantees.js';

guarantees({ from: 1_000_001, count: 500, copies: 2, variants: [1, 2, 3, 4], least: 1, lost: 200 });
