import type { Simple } from './command.ts';
import { askOrBlockUnattended, type Decision } from './types.ts';

export const PROD_RULE = 'production-target';

/** Cloud and deploy CLIs whose context, profile, environment or stack options can point at production. */
export const PROD_TOOLS: ReadonlySet<string> = new Set([
  'kubectl', 'helm', 'aws', 'gcloud', 'az', 'terraform', 'tofu', 'pulumi', 'fly', 'flyctl', 'vercel', 'netlify', 'heroku', 'serverless', 'sls', 'cdk', 'railway', 'kubectx',
]);
/** Database clients: any server that is not on this machine (or a single-label compose service) counts as a real system. */
export const DB_CLIENTS: ReadonlySet<string> = new Set(['psql', 'pg_dump', 'pg_restore', 'mysql', 'mariadb', 'mysqldump', 'mongosh', 'mongo', 'mongodump', 'mongorestore', 'redis-cli']);

const TARGET_OPTION = /^--?(?:context|kube-context|profile|env|environment|stage|stack|app|project|subscription|e|s|a)$/;
/** Variables that name the deployment environment by value (NODE_ENV is left out: production builds are everyday local work). */
const ENV_KEYS = /^(?:APP_ENV|ENV|ENVIRONMENT|STAGE|DEPLOY_ENV|RAILS_ENV|RACK_ENV|ASPNETCORE_ENVIRONMENT|FLASK_ENV|MIX_ENV|AWS_PROFILE|KUBECONTEXT)$/i;
const PROD_NAME = /(?:^|_)PROD(?:UCTION)?(?:_|$)/i;
const PROD_VALUE = /prod/i;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0', '']);

const prod = (what: string): Decision =>
  askOrBlockUnattended(PROD_RULE, `${what} looks like production or another real system. Confirm with the user before running it; goal runs never touch production.`);

/** Option values of a CLI: `--opt value`, `--opt=value`, `-e value`. */
function optionValues(argv: string[], matches: (name: string) => boolean): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (!arg.startsWith('-') || !matches(name)) continue;
    const value = eq === -1 ? argv[i + 1] : arg.slice(eq + 1);
    if (value !== undefined) out.push([name, value]);
    if (eq === -1) i += 1;
  }
  return out;
}

/** A host is local when it is this machine or a single-label name (a compose or dev-container service). */
export function isLocalHost(host: string): boolean {
  const lower = host.toLowerCase();
  // Strip a port only from a name or IPv4 host (one colon at most); a bare IPv6 address keeps its colons.
  const bare = (lower.match(/:/g) ?? []).length > 1 ? lower : lower.replace(/:\d+$/, '');
  return LOCAL_HOSTS.has(bare) || (!bare.includes('.') && !bare.includes(':'));
}

function hostOfUrl(text: string): string | null {
  const match = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?(\[[^\]]*\]|[^/:?#,]*)/i.exec(text);
  return match === null ? null : (match[1] as string);
}

/**
 * Commands aimed at production (ADR 0016 decision 10): cloud CLIs with a prod context, profile, environment or stack; any command run with a
 * PROD-named variable or an environment variable set to prod; database clients pointed at a non-local host. Asked attended, blocked unattended.
 */
export function evaluateProd(simple: Simple): Decision | null {
  const { name, argv, env } = simple;
  for (const [key, value] of Object.entries(env)) {
    if (PROD_NAME.test(key) || (ENV_KEYS.test(key) && PROD_VALUE.test(value))) return prod(`${name} with ${key}=${value}`);
  }
  if (PROD_TOOLS.has(name)) {
    const hit = optionValues(argv, (option) => TARGET_OPTION.test(option)).find(([, value]) => PROD_VALUE.test(value));
    if (hit !== undefined) return prod(`${name} ${hit[0]} ${hit[1]}`);
    const contextSwitch = argv.findIndex((arg) => arg === 'use-context');
    if (contextSwitch !== -1 && PROD_VALUE.test(argv[contextSwitch + 1] ?? '')) return prod(`${name} use-context ${argv[contextSwitch + 1]}`);
    if (name === 'kubectx' && argv.some((arg) => !arg.startsWith('-') && PROD_VALUE.test(arg))) return prod(`kubectx ${argv.join(' ')}`);
  }
  if (DB_CLIENTS.has(name)) {
    const hosts = [
      ...argv.map(hostOfUrl).filter((host): host is string => host !== null),
      ...optionValues(argv, (option) => option === '-h' || option === '--host').map(([, value]) => value),
    ];
    const remote = hosts.find((host) => !isLocalHost(host));
    if (remote !== undefined) return prod(`${name} against ${remote}`);
  }
  return null;
}
