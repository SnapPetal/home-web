// Exercise the actual synth-time checks without AWS calls or credential resolution.
require('ts-node').register({transpileOnly: true, compilerOptions: {module:'CommonJS', moduleResolution:'Node'}});
const fs=require('fs');
const path=require('path');
const assert=require('assert');
const {App}=require('aws-cdk-lib');
const {SearxngStack}=require('../../lib/searxng-stack.ts');
const root=path.resolve(__dirname,'../..');
function construct() {
  return new SearxngStack(new App(),'searxng-contract',{env:{account:'664759038511',region:'us-east-1'}});
}
construct();
for (const [file,needle] of [
  [path.join(root,'searxng/rollout/launch.py'),'{{resolve:secretsmanager:searxng/secret:SecretString::AWSCURRENT}}'],
  [path.join(root,'../.github/workflows/searxng-limiter-rollout.yml'),'group: homeweb-production-deploy'],
  [path.join(root,'searxng/rollout/scoped_rollout.py'),"dep.get('publicEndpoint') is not None"],
  [path.join(root,'searxng/rollout/scoped_rollout.py'),'validate_evidence(evidence, expected)'],
]) {
  const original=fs.readFileSync(file,'utf8');
  assert(original.includes(needle));
  try {
    fs.writeFileSync(file,original.split(needle).join('REMOVED_FOR_NEGATIVE_TEST'));
    assert.throws(construct,/SearXNG/);
  } finally {fs.writeFileSync(file,original);}
}
console.log('SearXNG synth-time contract rejects missing secure route and private/capacity guards.');
