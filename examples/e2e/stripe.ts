/**
 * The Stripe check of MCPack's end-to-end example (D-20-10): the same driver,
 * `npm run example:e2e -- --upstream stripe`, against Stripe's test mode
 * instead of the counting upstream. It is never run in CI, which holds no
 * Stripe key.
 *
 * It takes only a test-mode key. `STRIPE_SECRET_KEY` must start with
 * `sk_test_` or `rk_test_`, followed by letters and digits only. The driver
 * checks it before it starts anything (no run directory, no keys, no gate, no
 * upstream), and never prints the key or any part of it.
 *
 * The scenario itself isn't in this release. It was planned on a refund tool
 * whose arguments name the amount and the payment, so the rulebook could
 * read the amount (`measure`), hold a refund over a threshold, and count the
 * refunds on a test PaymentIntent afterwards. Stripe's MCP server has since
 * replaced its per-resource tools with general ones: a refund now goes
 * through `stripe_api_write`, which takes the API operation's ID and
 * free-form parameters that a rulebook measure can't point into, and Stripe
 * asks for its own confirmation before it refunds. See docs/walkthrough.md,
 * "The Stripe check".
 */

/** A test-mode secret or restricted key: the only kind the Stripe check accepts. */
const TEST_MODE_KEY = /^(?:sk|rk)_test_[A-Za-z0-9]+$/;

/**
 * Why `key` (the value of `STRIPE_SECRET_KEY`) can't be used, or `undefined`
 * for a test-mode key. The reason never contains the key.
 */
export function stripeKeyProblem(key: string | undefined): string | undefined {
  if (key === undefined || key === '') {
    return "STRIPE_SECRET_KEY isn't set: the Stripe check needs a Stripe test-mode key, one that starts with sk_test_ or rk_test_.";
  }
  if (!TEST_MODE_KEY.test(key)) {
    return (
      "STRIPE_SECRET_KEY isn't a test-mode key: the Stripe check takes only a key that starts with sk_test_ or rk_test_, " +
      'followed by letters and digits, so it can never act on live data. The key is not shown.'
    );
  }
  return undefined;
}

/** What the driver prints for a test-mode key: the scenario isn't built (module comment). */
export const STRIPE_SCENARIO_UNAVAILABLE =
  "The Stripe scenario isn't in this release, so nothing was started. Stripe's MCP server no longer has a refund tool " +
  'whose arguments name the amount: a refund goes through stripe_api_write, whose parameters a rulebook measure ' +
  'can\'t point into, and Stripe asks for its own confirmation before it refunds. See docs/walkthrough.md, "The Stripe check".';
