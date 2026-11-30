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
const ENV_KEYS = /^(?:APP_ENV|ENV|ENVIRONMENT|STAGE|DEPLOY_ENV|RAILS_ENV|RACK_ENV|ASPNETCORE_ENVIRONMENT|FLASK_ENV|MIX_ENV|AWS_PROFILE|AWS_DEFAULT_PROFILE|KUBECONTEXT|KUBE_CONTEXT|CLOUDSDK_CORE_PROJECT|GOOGLE_CLOUD_PROJECT|PULUMI_STACK|HEROKU_APP|FLY_APP|AZURE_SUBSCRIPTION|SLS_STAGE|TF_WORKSPACE)$/i;
/** Variables a database client reads its server from. */
const DB_HOST_KEYS = /^(?:PGHOST|PGHOSTADDR|MYSQL_HOST|REDIS_HOST|MONGO_HOST|DATABASE_URL|PGDATABASE)$/i;
/** Words after which a cloud CLI positional switches the active context, project or stack (gcloud config set project x, pulumi stack select x). */
const SWITCH_WORDS = new Set(['use-context', 'select', 'set', 'use', 'switch']);
const PROD_NAME = /(?:^|_)PROD(?:UCTION)?(?:_|$)/i;
const PROD_VALUE = /prod/i;
/** Local addresses with a dot or colon; localhost and an empty host are single-label names, local by the rule in isLocalHost. */
const LOCAL_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', '0.0.0.0']);

const prod = (what: string): Decision =>
  askOrBlockUnattended(PROD_RULE, `${what} looks like production or another real system. Confirm with the user before running it; goal runs never touch production.`);

/** Option values of a CLI: `--opt value`, `--opt=value`, `-e value`. Every option name `matches` accepts starts with a dash, so other words never match. */
function optionValues(argv: string[], matches: (name: string) => boolean): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const eq = arg.indexOf('=');
    // A joined short option (-sprod, -hdb.example.com) carries its value after the letter; no matcher accepts `--` as a name.
    if (eq === -1 && arg.length > 2 && matches(arg.slice(0, 2))) {
      out.push([arg.slice(0, 2), arg.slice(2)]);
      continue;
    }
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (!matches(name)) continue;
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
  const bare = lower.split(':').length > 2 ? lower : lower.replace(/:\d+$/, '');
  // A single-label name is a compose or dev-container service; a purely numeric or hex one is an address in disguise, so not local.
  return LOCAL_HOSTS.has(bare) || (!/[.:%]/.test(bare) && !/^(?:\d+|0x[0-9a-f]+)$/.test(bare));
}

/** Hosts named in one argument: a URL's authority, and host= or hostaddr= in a URL query or a conninfo string. */
function hostsIn(text: string): string[] {
  // libpq allows spaces around = in conninfo; every value may list several hosts.
  const values = [...text.matchAll(/(?:^|[\s?&])(?:host|hostaddr)\s*=\s*([^\s&]*)/gi)].map((m) => m[1] as string);
  return [...urlHosts(text), ...values].map(decoded).flatMap(splitHosts);
}

/**
 * Every plausible reading of a URL's host: after the last @ and after the first @ before the first /, and with no userinfo at all. Clients
 * disagree on where userinfo ends when it holds @, ? or #, so the rule flags the command when any reading is not local.
 */
function urlHosts(text: string): string[] {
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(text);
  if (scheme === null) return [];
  const authority = text.slice(scheme[0].length).split('/')[0] as string;
  const cut = (s: string): string => s.split(/[?#]/)[0] as string;
  const at = authority.lastIndexOf('@');
  const last = cut(authority.slice(at + 1));
  // Only an ambiguous userinfo (several @, or ? or # before the last @) gets the other readings.
  const ambiguous = at !== authority.indexOf('@') || /[?#]/.test(authority.slice(0, Math.max(0, at)));
  return ambiguous ? [...new Set([last, cut(authority.slice(authority.indexOf('@') + 1)), cut(authority.split('@')[0] as string)])] : [last];
}

/** Percent-decoded; anything that does not decode keeps a % and so never reads as local. */
function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return `%${text}`;
  }
}

/** A comma-separated host list into hosts; `[ipv6]:port` keeps only the bracketed address. */
export function splitHosts(list: string): string[] {
  return list.split(',').map((host) => (host.startsWith('[') && host.includes(']') ? host.slice(0, host.indexOf(']') + 1) : host));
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
    const switchAt = argv.findIndex((arg) => SWITCH_WORDS.has(arg));
    const switched = switchAt === -1 ? undefined : argv.slice(switchAt + 1).find((arg) => !arg.startsWith('-') && PROD_VALUE.test(arg));
    if (switched !== undefined) return prod(`${name} ${argv[switchAt]} ${switched}`);
    if (name === 'kubectx' && argv.some((arg) => !arg.startsWith('-') && PROD_VALUE.test(arg))) return prod(`kubectx ${argv.join(' ')}`);
  }
  if (DB_CLIENTS.has(name)) {
    const hosts = [
      ...argv.flatMap(hostsIn),
      ...Object.entries(env).filter(([key]) => DB_HOST_KEYS.test(key)).flatMap(([, value]) => (value.includes('://') || value.includes('=') ? hostsIn(value) : splitHosts(value))),
      ...optionValues(argv, (option) => option === '-h' || option === '--host').flatMap(([, value]) => splitHosts(value)),
    ];
    const remote = hosts.find((host) => !isLocalHost(host));
    if (remote !== undefined) return prod(`${name} against ${remote}`);
  }
  return null;
}
