/** IV-3, with a quarter of the 10,000 cases, each judged for all four guarantees (21C contracts §4): `support/guarantees.ts`. */
import { guarantees } from './support/guarantees.js';

guarantees({ from: 5001, count: 2_500, variants: [3] });
