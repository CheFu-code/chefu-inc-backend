// Local synthetic dependency benchmark; never contacts Firebase or production.
// node --import tsx scripts/auth-sso-benchmark.cjs [baseline-commit]
require('reflect-metadata');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { oauthCostFixture } = require('../src/modules/auth/oauth-cost.testing.ts');

const root = path.resolve(__dirname, '..');
const baseline = process.argv[2] || '37498517e889ab3f24ef617e804b36a382795181';
if (!/^[0-9a-f]{7,40}$/.test(baseline)) throw new Error('Use a local baseline commit hash.');
const samples = 12, registryDelayMs = 10;

function originalModule(relative) {
  const source = execFileSync('git', ['show', `${baseline}:${relative}`], { cwd: root, encoding: 'utf8' });
  const filename = path.join(root, relative), module = { exports: {} };
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
    experimentalDecorators: true, emitDecoratorMetadata: true, esModuleInterop: true,
  } }).outputText;
  vm.runInThisContext(`(function(require,module,exports){${compiled}\n})`, { filename })(createRequire(filename), module, module.exports);
  return module.exports;
}

const LegacyOAuth = originalModule('src/modules/auth/oauth.service.ts').OAuthService;
const LegacyApps = originalModule('src/modules/apps/apps.service.ts').AppsService;

async function measure(version, kind, grant) {
  const times = [];
  let counts;
  for (let sample = -1; sample < samples; sample++) {
    const f = oauthCostFixture(kind);
    const originalDb = f.db;
    f.firebase.db = () => ({ ...originalDb, collection(name) {
      const collection = originalDb.collection(name);
      if (name !== 'oauth_apps') return collection;
      return { ...collection, doc(id) {
        const ref = collection.doc(id);
        return { ...ref, async get() {
          await new Promise(resolve => setTimeout(resolve, registryDelayMs));
          return ref.get();
        } };
      } };
    } });
    if (version === 'before') {
      Object.setPrototypeOf(f.service, LegacyOAuth.prototype);
      f.service.appsService = new LegacyApps(f.firebase);
    }
    const started = performance.now();
    await f.service.token(grant === 'code' ? f.codeBody : f.refreshBody, f.request());
    const elapsed = performance.now() - started;
    if (sample >= 0) times.push(elapsed);
    if (counts) assert.deepEqual(f.stats, counts);
    counts = { ...f.stats };
  }
  times.sort((a, b) => a - b);
  const percentile = p => +times[Math.ceil(times.length * p) - 1].toFixed(2);
  return { version, client: kind, grant, ...counts, p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
}

async function main() {
  const results = [];
  for (const kind of ['built-in', 'dynamic-public', 'dynamic-confidential']) {
    for (const grant of ['code', 'refresh']) {
      for (const version of ['before', 'after']) results.push(await measure(version, kind, grant));
    }
  }
  console.log(JSON.stringify({ baseline, samples, registryDelayMs,
    scope: 'Synthetic in-memory grants with actual client-secret comparison and an injected 10 ms delay per registry read. Excludes HTTP middleware, signing, Firebase RPCs, real contention and production network latency.', results }, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
