/**
 * The HTTPS servers of the live run, each behind a bearer key, with what was made kept in memory and no tool that deletes:
 *
 * - `mail`: the server that runs as mcpack-tools, in every run;
 * - `stripe`, `linear`: stand-ins for the hosted servers (`run.sh --stand-in`), with the real tool names and short versions
 *   of the argument shapes; the words are made up. Linear's has as many tools, and as large a list, as the real one, and
 *   gives no session ID; Stripe's gives one of 36 characters
 *   and repeats it in `result._meta` of every answer, as the real one does. Linear's also answers the one GraphQL query of the project guard.
 *
 * Arguments: --name= --port= --cert= --key= --token-file= [--projects=<how many of the project's name there are>]
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { Server } from '@modelcontextprotocol/server';

const option = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const name = option('name');
const text = { type: 'string' };
const tool = (toolName, description, properties = {}, required = []) => ({ name: toolName, description, inputSchema: { type: 'object', properties, required } });

const customers = [];
const sent = [];
const issues = [];
const object = (properties, required = [], more = {}) => ({ type: 'object', properties, required, ...more });
const strict = (toolName, description, properties, required) => ({ name: toolName, description, inputSchema: object(properties, required, { additionalProperties: false }) });
const idOnly = object({ id: text }, ['id']);
const view = (type, properties = {}, required = []) => object({ type: { type: 'string', const: type }, ...properties }, ['type', ...required]);
const operation = { stripe_api_operation_id: text, parameters: { type: 'object' } };
const number = { type: 'integer', minimum: 1, maximum: 50 };
// What the real Stripe server hides in an answer.
const redacted = (customer) => Object.fromEntries(Object.entries(customer).map(([key, value]) => [key, ['name', 'email', 'phone', 'metadata'].includes(key) ? '[REDACTED]' : value]));

const PROJECT = { id: '5f0c2f6e-1b7a-4c0d-9d55-0a4b8f3e2c11', name: 'Stand-in project', teams: { nodes: [{ id: '0d9a6d2c-7e44-4b8a-b1b3-7c6f5a2e9d01' }] } };
// Made-up filler, so that the list has as many tools and about as many bytes as Linear's.
const filler = Array.from({ length: 136 }, (_, at) =>
  strict(`StandInTool${at}`, `A made-up tool number ${at}.`, Object.fromEntries(Array.from({ length: 8 }, (_, n) => [`field${n}`, { type: 'string', description: `A made-up field. ${'filler words '.repeat(30)}` }]))),
);

const TOOLS = {
  mail: [
    tool('send_email', 'Send an email to an address.', { to: text, subject: text }, ['to', 'subject']),
    tool('list_sent', 'List the emails sent so far.'),
  ],
  stripe: [
    tool('get_stripe_account_info', 'Retrieve the account.'),
    tool('stripe_api_search', 'Search for Stripe API methods.', { intent: text, resource: text, limit: number }, ['intent', 'resource']),
    tool('stripe_api_details', 'Parameters of one Stripe API method.', { stripe_api_operation_id: text }, ['stripe_api_operation_id']),
    tool('stripe_api_read', 'Read data with any Stripe API GET method.', operation, ['stripe_api_operation_id']),
    tool('stripe_api_write', 'Write data with any Stripe API POST method.', { ...operation, human_confirmation: object({ approval_token: text }) }, ['stripe_api_operation_id']),
    ...['stripe_implementation_planner', 'send_stripe_feedback', 'search_stripe_documentation', 'stripe_search', 'stripe_analytics'].map((each) => tool(each, 'A made-up stand-in.')),
  ],
  linear: [
    strict('ListTeams', 'List the teams.', { query: text }, []),
    strict(
      'ListIssues',
      'List the issues of a view.',
      { view: { oneOf: [view('All'), view('Team', { teamId: text, facet: text }, ['teamId', 'facet']), view('Project', { projectId: text }, ['projectId'])] }, limit: number },
      ['view'],
    ),
    strict(
      'CreateIssue',
      'Create an issue.',
      { title: text, description: { type: ['string', 'null'] }, team: { anyOf: [idOnly, object({ key: text }, ['key'])] }, project: idOnly, parent: idOnly, template: idOnly },
      ['title'],
    ),
    ...filler,
  ],
};

function answer(toolName, args) {
  if (toolName === 'send_email') sent.push(args);
  if (toolName === 'list_sent') return { sent };
  if (toolName === 'get_stripe_account_info') return { id: 'acct_standin', livemode: false };
  if (toolName === 'stripe_api_read') {
    const email = args.parameters?.email;
    return { object: 'list', data: customers.filter((each) => email === undefined || each.email === email).map(redacted) };
  }
  if (toolName === 'stripe_api_write') {
    const made = { id: `cus_${customers.length + 1}`, object: 'customer', ...args.parameters };
    customers.push(made);
    return made;
  }
  if (toolName === 'ListIssues') {
    return { issues: issues.filter((each) => args.view.type !== 'Project' || each.project === args.view.projectId) };
  }
  if (toolName === 'CreateIssue') {
    // What reaches the server is said aloud: the run checks that a refused call never does.
    process.stderr.write(`create for project ${args.project?.id}\n`);
    const made = { id: `ISS-${issues.length + 1}`, title: args.title, description: args.description ?? '', project: args.project?.id };
    issues.push(made);
    return made;
  }
  return { done: toolName };
}

const expected = `Bearer ${readFileSync(option('token-file'), 'utf8').trim()}`;
// The real Stripe server does this: its session ID, in the header and in every result's `_meta`.
const stripeSession = name === 'stripe' ? randomUUID() : undefined;

createServer({ cert: readFileSync(option('cert')), key: readFileSync(option('key')) }, async (request, response) => {
  // Linear's GraphQL takes the key without a scheme.
  const graphql = name === 'linear' && request.url === '/graphql';
  if (request.headers.authorization !== (graphql ? expected.slice('Bearer '.length) : expected)) return void response.writeHead(401).end();
  if (graphql) {
    let body = '';
    for await (const chunk of request) body += chunk;
    const wanted = String(JSON.parse(body).variables.name).toLowerCase();
    const all = Array.from({ length: Number(option('projects') ?? 1) }, (_, at) => (at === 0 ? PROJECT : { ...PROJECT, id: randomUUID() }));
    const nodes = all.filter((each) => each.name.toLowerCase() === wanted);
    return void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: { organization: { name: 'Stand-in workspace' }, projects: { nodes } } }));
  }
  // The real Stripe server answers this protocol version, whatever is offered.
  const versions = name === 'stripe' ? { supportedProtocolVersions: ['2025-11-25'] } : {};
  const server = new Server({ name: `gateway-live-${name}`, version: '1.0.0' }, { capabilities: { tools: {} }, ...versions });
  server.setRequestHandler('tools/list', () => ({ tools: TOOLS[name] }));
  server.setRequestHandler('tools/call', ({ params }) => ({ content: [{ type: 'text', text: JSON.stringify(answer(params.name, params.arguments ?? {})) }] }));
  const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  response.on('close', () => void server.close());
  if (stripeSession !== undefined) {
    response.setHeader('mcp-session-id', stripeSession);
    const send = transport.send.bind(transport);
    transport.send = (message, options) =>
      send(
        message.result === undefined ? message : { ...message, result: { ...message.result, _meta: { ...message.result._meta, 'openai/widgetSessionId': stripeSession } } },
        options,
      );
  }
  await server.connect(transport);
  await transport.handleRequest(request, response);
}).listen(Number(option('port')), '127.0.0.1', () => process.stdout.write('listening\n'));
