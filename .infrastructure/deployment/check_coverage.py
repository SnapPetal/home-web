"""Fail closed on actual assembly dependency closure; not an IAM boundary."""
import argparse
import json
from pathlib import Path
HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
ROUTINE = json.loads((HERE / 'routine-stacks.json').read_text())
MANUAL = json.loads((HERE / 'manual-stacks.json').read_text())


def check(assembly, selected):
    artifacts = assembly['artifacts']
    if not selected or len(selected) != len(set(selected)):
        raise ValueError('Select distinct explicit routine stack IDs')
    if set(selected) - set(ROUTINE):
        raise ValueError('Selection contains a non-routine stack')
    stacks = {key for key, value in artifacts.items() if value['type'] == 'aws:cloudformation:stack'}
    if stacks != set(ROUTINE) | set(MANUAL):
        raise ValueError('Assembly stack inventory changed; review ownership first')
    for key in stacks:
        value = artifacts[key]
        if value.get('environment') != 'aws://664759038511/us-east-1':
            raise ValueError(f'Unexpected stack environment: {key}')
        # CDK CloudFormationStackArtifact defaults an omitted stackName to
        # artifactId. Only omission is accepted; explicit invalid names fail.
        if value.get('properties', {}).get('stackName', key) != key:
            raise ValueError(f'Unexpected physical stack name: {key}')
    pending, visited = list(selected), set()
    while pending:
        key = pending.pop()
        if key in visited:
            continue
        visited.add(key)
        if key not in artifacts:
            raise ValueError(f'Unknown dependency: {key}')
        value = artifacts[key]
        kind = value['type']
        if kind == 'aws:cloudformation:stack':
            if key not in ROUTINE:
                raise ValueError(f'Non-routine transitive stack dependency: {key}')
        elif kind != 'cdk:asset-manifest':
            raise ValueError(f'Unsupported dependency type: {key}: {kind}')
        dependencies = value.get('dependencies', [])
        if not isinstance(dependencies, list) or any(not isinstance(x, str) for x in dependencies):
            raise ValueError(f'Malformed dependency list: {key}')
        pending.extend(dependencies)
    return sorted(visited & stacks)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('assembly', type=Path)
    parser.add_argument('stacks', nargs='+')
    args = parser.parse_args()
    try:
        closure = check(json.loads(args.assembly.read_text()), args.stacks)
        print('Allowed deployment closure: ' + ', '.join(closure))
    except (ValueError, KeyError, TypeError, OSError) as error:
        parser.exit(1, f'{error}\n')
