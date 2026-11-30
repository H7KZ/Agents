import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import { DB_CLIENTS, evaluateProd, isLocalHost, PROD_TOOLS, splitHosts } from '../../plugins/h7/scripts/rules-prod.ts';
import { runs } from '../../scripts/test/helpers.ts';
import { decide, ruleOf } from './support.ts';

describe('production targets', () => {
  it('asks for cloud CLIs pointed at a prod context, profile, environment or stack', () => {
    for (const command of [
      'kubectl --context prod-eu get pods', 'kubectl get pods --context=production', 'helm upgrade x --kube-context prod', 'aws s3 ls --profile prod', 'gcloud run deploy --project=acme-prod',
      'az group list --subscription Prod', 'pulumi preview -s prod', 'pulumi preview --stack=org/prod', 'serverless deploy --stage prod', 'sls info -s production', 'heroku logs -a myapp-prod',
      'fly status -a api-prod', 'vercel env ls --environment production', 'kubectl config use-context prod', 'kubectx prod', 'terraform plan -e prod',
    ]) {
      assert.equal(ruleOf(command), 'ask:production-target', command);
    }
    const d = decide('kubectl --context prod get pods');
    assert.equal(d?.unattendedBlock, true);
    assert.match(d?.reason as string, /kubectl --context prod looks like production/);
  });

  it('asks for any command run with a PROD-named variable or an environment set to prod', () => {
    for (const command of ['DATABASE_URL_PROD=x node migrate.js', 'PROD=1 npm run seed', 'APP_ENV=production node app.js', 'RAILS_ENV=production rails db:migrate', 'AWS_PROFILE=prod aws s3 ls', 'STAGE=prod make deploy']) {
      assert.equal(ruleOf(command), 'ask:production-target', command);
    }
    for (const command of ['NODE_ENV=production npm run build', 'APP_ENV=dev node app.js', 'PRODUCT_ID=1 node x.js', 'REPRODUCE=1 npm test']) assert.notEqual(ruleOf(command), 'ask:production-target', command);
  });

  it('asks for database clients pointed at a remote host, not a local or compose one', () => {
    for (const command of ['psql postgres://u:p@db.example.com:5432/app', 'psql -h db.example.com', 'mysql --host=10.0.0.5 -u root', 'redis-cli -h cache.prod.internal', 'mongosh mongodb+srv://u@cluster0.abc.mongodb.net', 'pg_dump "postgresql://x@[2001:db8::1]/d"']) {
      assert.equal(ruleOf(command), 'ask:production-target', command);
    }
    for (const command of ['psql postgres://u@localhost/app', 'psql -h 127.0.0.1', 'mysql -h db -u root', 'redis-cli', 'psql -h localhost:5433', 'mongosh mongodb://[::1]/x', 'psql -d app']) assert.equal(ruleOf(command), null, command);
  });

  it('leaves everything else alone', () => {
    for (const command of ['kubectl get pods', 'aws s3 ls --profile dev', 'helm list', 'npm test', 'echo prod', 'kubectl config use-context dev', 'kubectx', 'cat prod.txt', 'aws --profile']) assert.equal(ruleOf(command), null, command);
  });

  it('local hosts', () => {
    for (const host of ['localhost', 'LOCALHOST:5432', '127.0.0.1', '::1', '[::1]', '0.0.0.0', 'db', 'postgres', '']) assert.ok(isLocalHost(host), host);
    for (const host of ['db.example.com', '10.0.0.5', '2001:db8::1', 'x.local']) assert.ok(!isLocalHost(host), host);
  });

  it('property: a prod-valued target option on any cloud CLI is never silently allowed', () => {
    fc.assert(
      fc.property(fc.constantFrom(...PROD_TOOLS), fc.constantFrom('--context', '--profile', '--env', '--stage', '--stack', '--project'), fc.stringMatching(/^[a-z]{0,4}$/), fc.boolean(), (tool, option, suffix, joined) => {
        const argv = joined ? [`${option}=prod${suffix}`] : [option, `prod${suffix}`];
        assert.equal(evaluateProd({ name: tool, argv, env: {}, raw: tool })?.unattendedBlock, true);
      }),
      { numRuns: runs(200) },
    );
    assert.ok(DB_CLIENTS.has('psql'));
  });
});

describe('production targets past parser tricks', () => {
  it('joined short options, switch subcommands, CLI target variables', () => {
    for (const command of ['pulumi preview -sprod', 'kubectl get pods -eprod', 'gcloud config set project acme-prod', 'pulumi stack select org/prod', 'az account set --subscription prod-sub', 'kubectl config use-context prod', 'PULUMI_STACK=prod pulumi preview', 'CLOUDSDK_CORE_PROJECT=acme-prod gcloud run services list', 'TF_WORKSPACE=production terraform plan']) {
      assert.equal(ruleOf(command), 'ask:production-target', command);
    }
    for (const command of ['gcloud config set project acme-dev', 'pulumi stack select dev', 'pulumi preview -sdev']) assert.equal(ruleOf(command), null, command);
  });

  it('database hosts from conninfo, URL query, joined -h, numeric hosts and client variables', () => {
    for (const command of ['psql "host=db.example.com dbname=app"', 'psql "postgres:///app?host=db.example.com"', 'psql -hdb.example.com', 'psql -h 2130706433', 'psql -h 0x7f000001', 'PGHOST=db.example.com psql', 'DATABASE_URL=postgres://u@db.example.com/x psql', 'PGHOST=x psql "hostaddr=10.1.2.3"', 'MYSQL_HOST=host=db.example.com mysql']) {
      assert.equal(ruleOf(command), 'ask:production-target', command);
    }
    for (const command of ['psql "host=localhost dbname=app"', 'PGHOST=db psql', 'psql -hlocalhost', 'PGHOST=127.0.0.1 psql']) assert.equal(ruleOf(command), null, command);
    assert.ok(!isLocalHost('2130706433'));
    assert.ok(!isLocalHost('0x7f000001'));
  });
});

describe('database host lists and conninfo spacing', () => {
  it('checks every host of a list, and conninfo with spaces around =', () => {
    for (const command of ['psql "host = db.example.com dbname=x"', 'psql "postgresql://localhost,db.example.com/x"', 'psql -h localhost,db.example.com', 'PGHOST=localhost,db.example.com psql', 'mongosh "mongodb://u@localhost:27017,db.example.com:27017/x"']) {
      assert.equal(ruleOf(command), 'ask:production-target', command);
    }
    for (const command of ['psql "postgresql://localhost,db/x"', 'mongosh mongodb://[::1]:27017/x', 'psql -h localhost,127.0.0.1']) assert.equal(ruleOf(command), null, command);
    assert.deepEqual(splitHosts('a,[::1]:5432,b:1'), ['a', '[::1]', 'b:1']);
  });
});

describe('database URL userinfo', () => {
  it('a ? or # in the password does not end the authority early', () => {
    for (const command of ['psql "postgres://u:p?x@db.example.com/x"', 'psql "postgres://u:p#x@db.example.com/x"']) assert.equal(ruleOf(command), 'ask:production-target', command);
    // Ambiguous userinfo (? before @) fails closed even toward localhost: one reading is the remote-looking u:p.
    assert.equal(ruleOf('psql "postgres://u:p?x@localhost/x"'), 'ask:production-target');
  });
});

describe('database URL readings', () => {
  it('flags when any reading of an ambiguous userinfo is remote, decodes percent escapes, never trusts %', () => {
    for (const command of ['psql "postgres://u@db.example.com@localhost/x"', 'psql "postgres://db.example.com?@localhost/x"', 'psql "postgres://u@db%2Eexample%2Ecom/x"', 'psql "postgres://u@%zz/x"']) {
      assert.equal(ruleOf(command), 'ask:production-target', command);
    }
    for (const command of ['psql "postgres://u:p@localhost/x"', 'psql "postgres://localhost/x"', 'psql "postgres://u@db/x"']) assert.equal(ruleOf(command), null, command);
    assert.ok(!isLocalHost('%zz'));
  });
});

describe('production targets: exact lists, anchors and messages', () => {
  it('knows exactly these cloud CLIs and database clients (literal copies, so a dropped entry fails here)', () => {
    const tools = ['kubectl', 'helm', 'aws', 'gcloud', 'az', 'terraform', 'tofu', 'pulumi', 'fly', 'flyctl', 'vercel', 'netlify', 'heroku', 'serverless', 'sls', 'cdk', 'railway', 'kubectx'];
    assert.deepEqual([...PROD_TOOLS], tools);
    for (const tool of tools) assert.equal(ruleOf(`${tool} --context prod x`), 'ask:production-target', tool);
    const clients = ['psql', 'pg_dump', 'pg_restore', 'mysql', 'mariadb', 'mysqldump', 'mongosh', 'mongo', 'mongodump', 'mongorestore', 'redis-cli'];
    assert.deepEqual([...DB_CLIENTS], clients);
    for (const client of clients) assert.equal(ruleOf(`${client} -h db.example.com`), 'ask:production-target', client);
  });

  it('matches target options, environment and host variables as whole names only', () => {
    for (const command of ['kubectl ---context prod get', 'kubectl --contextx prod get', 'ls --context prod', 'XSTAGE=production ls', 'APP_ENVX=production ls', 'PGHOSTX=db.example.com psql', 'XPGHOST=db.example.com psql', 'FOO=db.example.com psql']) {
      assert.equal(ruleOf(command), null, command);
    }
    for (const command of ['heroku use prod-app', 'pulumi switch prod', 'sls deploy -s prod']) assert.equal(ruleOf(command), 'ask:production-target', command);
  });

  it('reads option values exactly: joined, =, dangling and repeated', () => {
    for (const command of ['psql -h localhost -c x', 'psql -h=127.0.0.1', 'psql -h127.0.0.1', 'psql --host=127.0.0.1', 'psql -h', 'psql -h -h db.example.com', 'psql -U db.example.com', 'psql xhost=db.example.com', 'psql abc=postgres://db.example.com/x', 'DATABASE_URL=postgres://localhost/x psql']) {
      assert.equal(ruleOf(command), null, command);
    }
    for (const command of ['psql -h db.example.com', 'psql --host=127.0.0.1 -h db.example.com', 'psql postgres://db.example.com?@localhost/x']) {
      assert.equal(ruleOf(command), 'ask:production-target', command);
    }
    assert.equal(ruleOf('psql postgres://db.example.com@localhost?x'), null);
    for (const command of ['psql postgres://[::1]?@localhost/x', 'psql postgres://u?@127.0.0.1/x', 'psql postgres://u#x@127.0.0.1/x']) assert.equal(ruleOf(command), null, command);
  });

  it('switch words only look after the switch, at non-option words', () => {
    for (const command of ['pulumi prod select dev', 'pulumi stack select --x-prod dev', 'kubectx --prod']) assert.equal(ruleOf(command), null, command);
  });

  it('names what it found in the reason', () => {
    const reason = (command: string) => decide(command)?.reason as string;
    assert.match(reason('STAGE=production ls'), /^ls with STAGE=production looks like production/);
    assert.match(reason('sls deploy -sprod'), /^sls -s prod looks like/);
    assert.match(reason('kubectl --context=prod get'), /^kubectl --context prod looks like/);
    assert.match(reason('pulumi stack select prod'), /^pulumi select prod looks like/);
    assert.match(reason('kubectx prod-east x'), /^kubectx prod-east x looks like/);
    assert.match(reason('psql -h db.example.com'), /^psql against db.example.com looks like/);
  });

  it('local hosts: ports, numbers and brackets exactly', () => {
    assert.equal(isLocalHost('db:5432x'), false);
    assert.equal(isLocalHost('127.0.0.1:5432'), true);
    assert.equal(isLocalHost('db1'), true);
    assert.equal(isLocalHost('1db'), true);
    assert.equal(isLocalHost('localhost'), true);
    assert.equal(isLocalHost(''), true);
    assert.deepEqual(splitHosts('[::1'), ['[::1']);
    assert.deepEqual(splitHosts('x]y'), ['x]y']);
  });
});
