"""Read-only local assembly validation. Never invokes AWS or publishes assets."""
import hashlib
import importlib.util
import json
import re
import subprocess
import sys
from pathlib import Path

CONTEXTS = ('default', 'prepare', 'tunnel')
ALLOWED = {
    '.infrastructure/lib/personal-web-runtime-secret.ts',
    '.infrastructure/lib/budget-alerts.ts',
    '.infrastructure/lib/budget-deployment-guard.ts',
    '.infrastructure/deployment/budget_guard_test.py',
    '.infrastructure/searxng/rollout/scoped_rollout_test.py',
    '.github/workflows/deploy.yml', '.github/workflows/pr.yml',
    '.github/workflows/homeweb-isolation-validation.yml',
    '.infrastructure/deployment/check_coverage.py',
    '.infrastructure/deployment/manual-stacks.json',
    '.infrastructure/deployment/routine-stacks.json',
    '.infrastructure/deployment/safeguards_test.py',
    'docs/deployment-inventory.md', 'validation/homeweb_assemblies.py',
}

def require(condition, message):
    if not condition:
        raise ValueError(message)

def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

def source(base, candidate):
    def tracked(root):
        return set(subprocess.check_output(['git', '-C', str(root), 'ls-files', '-z']).decode().split('\0')) - {''}
    left, right = tracked(base), tracked(candidate)
    changed = {p for p in left | right if p not in left or p not in right or (base/p).read_bytes() != (candidate/p).read_bytes()}
    require(not changed - ALLOWED, 'Unreviewed source changes: ' + repr(sorted(changed - ALLOWED)))
    require(subprocess.check_output(['git', '-C', str(base), 'rev-parse', 'HEAD']).decode().strip() == '43c243be9016918cbab176e3b706c73d2a50137d', 'Wrong baseline')
    for root in (base, candidate):
        require((root/'.infrastructure/cdk.context.json').is_file(), 'Cached lookup context missing')
    print('Source boundary verified; changes:', ', '.join(sorted(changed)))

def inside(root, relative):
    path = root / relative
    require(not path.is_symlink(), 'Symlink evidence rejected')
    require(path.resolve().is_relative_to(root.resolve()), 'Path escapes assembly')
    require(path.exists(), 'Missing asset or template: ' + str(relative))
    return path

def treehash(path):
    if path.is_file():
        return sha(path)
    entries = []
    for file in sorted(path.rglob('*')):
        require(not file.is_symlink(), 'Asset symlink rejected')
        if file.is_file():
            entries.append([file.relative_to(path).as_posix(), sha(file)])
    require(entries, 'Empty staged asset')
    return hashlib.sha256(json.dumps(entries).encode()).hexdigest()

def read_assembly(root, check, routine):
    manifest = json.loads((root/'manifest.json').read_text())
    require(not manifest.get('missing'), 'Unresolved lookup context')
    closure = check(manifest, routine)
    templates, asset_manifests, assets = {}, {}, {}
    files = {'manifest.json'}
    for name, artifact in manifest['artifacts'].items():
        for dependency in artifact.get('dependencies', []):
            require(dependency in manifest['artifacts'], 'Missing assembly dependency')
        kind = artifact['type']
        if kind == 'aws:cloudformation:stack':
            filename = artifact['properties']['templateFile']
            templates[name] = json.loads(inside(root, filename).read_text())
            files.add(filename)
        elif kind == 'cdk:asset-manifest':
            filename = artifact['properties']['file']
            asset_manifest = json.loads(inside(root, filename).read_text())
            asset_manifests[name] = asset_manifest
            files.add(filename)
            for family in ('files', 'dockerImages'):
                for key, asset in asset_manifest.get(family, {}).items():
                    src = asset['source']
                    require('executable' not in src, 'Executable asset source requires review')
                    relative = src.get('path') if family == 'files' else src.get('directory')
                    require(isinstance(relative, str), 'Missing staged asset path')
                    assets[f'{name}/{family}/{key}'] = treehash(inside(root, relative))
    require(templates and assets, 'Empty real assembly/assets')
    return dict(templates=templates, manifests=asset_manifests, assets=assets, closure=closure, assembly_artifacts=manifest['artifacts']), files, manifest

def scan(text):
    # Defense in depth, not a general secret detector. No source assets or logs are retained.
    patterns = [r'-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----', r'\b(?:AKIA|ASIA)[A-Z0-9]{16}\b', r'\bgh[pousr]_[A-Za-z0-9]{20,}\b', r'\bxox[baprs]-[A-Za-z0-9-]{10,}\b']
    require(not any(re.search(pattern, text) for pattern in patterns), 'Possible credential in evidence; upload blocked')

def check_evidence_size(output):
    total_size = sum(file.stat().st_size for file in output.rglob('*') if file.is_file())
    require(total_size <= 50 * 1024 * 1024, 'Evidence exceeds 50 MiB upload cap')

def assemblies(root, candidate, output):
    spec = importlib.util.spec_from_file_location('coverage', candidate/'.infrastructure/deployment/check_coverage.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    results, retained = {}, []
    for context in CONTEXTS:
        pair = {}
        for variant in ('baseline', 'candidate'):
            directory = root/variant/context
            value, files, manifest = read_assembly(directory, module.check, module.ROUTINE)
            pair[variant] = value
            retained.append((directory, variant, context, files))
        # Exact whole-template equality includes Resources, Policies, trust, permissions,
        # Outputs, Conditions, deletion/update retention, user data, and migration wiring.
        require(pair['baseline'] == pair['candidate'], f'Preservation failed in {context}; do not normalize away differences')
        results[context] = {'preserved': True, 'stacks': sorted(pair['candidate']['templates']), 'asset_hashes': pair['candidate']['assets'], 'routine_closure': pair['candidate']['closure']}
    require(not output.exists(), 'Evidence directory already exists')
    # Upload only assembly/template/asset-manifest JSON plus verified asset hash inventory.
    # Deliberately exclude staged source/bundles, environment files, context, logs and credentials.
    for directory, variant, context, files in retained:
        target = output/variant/context
        target.mkdir(parents=True)
        for filename in sorted(files):
            require('/' not in filename and filename.endswith('.json'), 'Unexpected evidence filename')
            text = (directory/filename).read_text()
            scan(text)
            (target/filename).write_text(text)
    (output/'preservation.json').write_text(json.dumps(results, indent=2)+'\n')
    check_evidence_size(output)
    print('All six genuine assemblies validated; three exact baseline/candidate preservation comparisons passed')

if __name__ == '__main__':
    try:
        command, *args = sys.argv[1:]
        if command == 'source':
            source(*map(Path, args))
        elif command == 'assemblies':
            assemblies(*map(Path, args))
        else:
            raise ValueError('Unknown operation')
    except (ValueError, KeyError, TypeError, OSError) as error:
        raise SystemExit(str(error))
