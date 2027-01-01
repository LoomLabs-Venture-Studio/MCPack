/**
 * The guards of the live run (run.mjs calls each before it acts). Pure functions, tested by
 * test/gateway-live-guards.test.ts without a container.
 */

/** The most Linear issues, and the most Stripe objects, one run may make. */
export const MAX_OBJECTS = 5;

/** Only a test-mode secret or restricted key may run. The refusal never repeats the key. */
export function checkStripeKey(key) {
  if (!/^(sk|rk)_test_[A-Za-z0-9_]+$/.test(key)) {
    throw new Error('the Stripe key is not a test-mode key: it must begin with sk_test_ or rk_test_. Nothing was sent.');
  }
}

/**
 * Before anything is sent: each key file holds its own service's key. A refusal names the file's role, never what it holds.
 */
export function checkKeys(stripe, linear) {
  if (stripe === linear) throw new Error('the Stripe key file and the Linear key file hold the same key. Nothing was sent.');
  for (const [role, key] of [['Stripe', stripe], ['Linear', linear]]) {
    if (/^(sk|rk)(_org)?_live_/.test(key)) throw new Error(`the ${role} key file holds a live Stripe key. Nothing was sent.`);
  }
  checkStripeKey(stripe);
  if (!linear.startsWith('lin_api_')) throw new Error('the Linear key file has no Linear key: it must begin with lin_api_. Nothing was sent.');
}

/**
 * The one project the run may work in: exactly one project has that name (compared without case) and it has exactly one team.
 * `projects` is what Linear answered for that name.
 */
export function checkProject(workspace, name, projects) {
  const found = projects.filter((each) => each.name.toLowerCase() === name.toLowerCase());
  const where = `the Linear workspace "${workspace}"`;
  if (found.length !== 1) {
    throw new Error(`${where} has ${found.length === 0 ? 'no project' : `${found.length} projects`} named "${name}", and the run needs exactly one. Nothing was made.`);
  }
  const teams = found[0].teams.nodes;
  if (teams.length !== 1) {
    throw new Error(`the project "${found[0].name}" of ${where} has ${teams.length === 0 ? 'no team' : 'more than one team'}, and the run needs exactly one. Nothing was made.`);
  }
  return { projectId: found[0].id, teamId: teams[0].id, project: found[0].name };
}

/** Counts every attempt to make an object, also the ones a person then denies. */
export function createBudget() {
  const used = { linear: 0, stripe: 0 };
  return {
    used,
    take(kind) {
      if (used[kind] >= MAX_OBJECTS) throw new Error(`the run may make at most ${MAX_OBJECTS} ${kind} objects`);
      used[kind] += 1;
    },
  };
}

const exactly = (value, keys) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join() === [...keys].sort().join();

/**
 * For Linear, two calls and no others: list the issues of the one project, and create an issue in it with a title that begins
 * with the run's name. `linear` is `{ projectId, teamId, name }` of the set-up.
 */
function linearAllowed(tool, args, linear) {
  if (linear === undefined) return false;
  if (tool === 'linear.ListIssues') {
    const keys = args.limit === undefined ? ['view'] : ['view', 'limit'];
    return exactly(args, keys) && exactly(args.view, ['type', 'projectId']) && args.view.type === 'Project' && args.view.projectId === linear.projectId &&
      (args.limit === undefined || (Number.isInteger(args.limit) && args.limit >= 1 && args.limit <= 50));
  }
  if (tool === 'linear.CreateIssue') {
    return exactly(args, ['title', 'description', 'project', 'team']) && exactly(args.project, ['id']) && args.project.id === linear.projectId &&
      exactly(args.team, ['id']) && args.team.id === linear.teamId && typeof args.description === 'string' &&
      typeof args.title === 'string' && args.title.startsWith(linear.name);
  }
  return false;
}

/**
 * What a remote tool may be asked. Stripe: reads, and creating a customer. Linear: the two calls above. Nothing that deletes
 * or changes.
 */
export function checkRemoteCall(tool, args = {}, linear = undefined) {
  if (tool.startsWith('linear.')) {
    if (linearAllowed(tool, args, linear)) return;
    throw new Error(`the run never calls ${tool} like this: only the issues of its one project are listed, and an issue is made only there`);
  }
  const operation = args.stripe_api_operation_id;
  const reads = ['stripe.get_stripe_account_info', 'stripe.stripe_api_search'];
  if (reads.includes(tool)) return;
  if (tool === 'stripe.stripe_api_read' && /^Get/.test(operation ?? '')) return;
  if (tool === 'stripe.stripe_api_write' && operation === 'PostCustomers') return;
  throw new Error(`the run never calls ${tool}${operation === undefined ? '' : ` ${operation}`}: it deletes or changes something, or isn't known`);
}

/**
 * Searches text for every secret. `clean` returns it with each occurrence replaced, and `found` says whether there was one:
 * a run with a secret in any output fails.
 */
export function createScanner(secrets) {
  const all = secrets.filter((secret) => secret.length >= 8);
  const scanner = {
    found: false,
    has: (data) => all.some((secret) => data.includes(secret)),
    clean(text) {
      let out = String(text);
      for (const secret of all) {
        if (out.includes(secret)) {
          scanner.found = true;
          out = out.split(secret).join('<KEY>');
        }
      }
      return out;
    },
  };
  return scanner;
}

const kind = (value) => (value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value);

/** The first way `value` doesn't fit `schema`, or undefined. Reads what these servers' schemas use; a `$ref` isn't followed. */
function problemAt(schema, value, at) {
  if (schema === null || typeof schema !== 'object') return undefined;
  const branches = schema.anyOf ?? schema.oneOf;
  if (branches !== undefined) {
    const problems = branches.map((branch) => problemAt(branch, value, at));
    return problems.includes(undefined) ? undefined : `${at} fits no branch (${problems.join('; ')})`;
  }
  if ('const' in schema && value !== schema.const) return `${at} must be ${JSON.stringify(schema.const)}`;
  if (schema.enum !== undefined && !schema.enum.includes(value)) return `${at} must be one of ${JSON.stringify(schema.enum)}`;
  const types = schema.type === undefined ? [] : [schema.type].flat();
  const is = kind(value);
  if (types.length > 0 && !types.includes(is) && !(is === 'integer' && types.includes('number'))) return `${at} must be ${types.join(' or ')}`;
  if (is === 'array') return value.map((each, i) => problemAt(schema.items, each, `${at}[${i}]`)).find((each) => each !== undefined);
  if (is !== 'object') return undefined;
  const properties = schema.properties;
  const unknown = properties === undefined ? [] : Object.keys(value).filter((name) => !Object.hasOwn(properties, name));
  const missing = (schema.required ?? []).filter((name) => !Object.hasOwn(value, name));
  if (unknown.length > 0 || missing.length > 0) return `${at}: unknown arguments [${unknown.join(', ')}], missing [${missing.join(', ')}]`;
  return Object.entries(value)
    .map(([name, each]) => problemAt(properties?.[name], each, `${at}.${name}`))
    .find((each) => each !== undefined);
}

/**
 * Why the arguments the run would send don't fit a tool's input schema, or undefined when they do. It looks inside nested
 * objects too (`team: { id }`, `view: { type, projectId }`), so a schema that changed is told from a fault in MCPack.
 */
export function shapeProblem(schema, args) {
  const problem = problemAt({ properties: {}, ...schema }, args, 'arguments');
  return problem === undefined ? undefined : `${problem}; its schema is ${JSON.stringify(schema)}`;
}
