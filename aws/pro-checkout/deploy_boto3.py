"""Deploy nexora-pro-checkout Lambda + API Gateway HTTP API.

Idempotent — creates resources if missing, updates in place otherwise.
Never sets or touches STRIPE_* env vars; the owner sets those in the
AWS console after rotating keys so secrets never pass through this tool.

Run: python aws/pro-checkout/deploy_boto3.py
"""
import json
import os
import subprocess
import sys
import time
import zipfile
from pathlib import Path

import boto3
from botocore.exceptions import ClientError

REGION       = 'us-east-2'
FN_NAME      = 'nexora-pro-checkout'
ROLE_NAME    = 'nexora-pro-checkout-role'
API_NAME     = 'nexora-pro-checkout-api'
ROOT         = Path(__file__).resolve().parent

# Non-secret env vars only. STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET,
# STRIPE_PRICE_ID must be set by the owner in the AWS console.
NON_SECRET_ENV = {
    'USERS_TABLE': 'NexoraUsers',
    'ALLOWED_ORIGINS': 'https://thenexoraproject.xyz',
    'SUCCESS_RETURN_URL': 'https://thenexoraproject.xyz/settings?checkout=success',
}


def npm_install():
    print('Installing production dependencies...')
    nm = ROOT / 'node_modules'
    if nm.exists():
        # Fresh install for a reproducible zip
        import shutil
        shutil.rmtree(nm)
    subprocess.run(
        ['npm.cmd', 'install', '--omit=dev', '--no-audit', '--no-fund'],
        cwd=str(ROOT), check=True,
    )


def build_zip() -> Path:
    zip_path = ROOT / 'function.zip'
    if zip_path.exists():
        zip_path.unlink()
    print('Building function.zip...')
    with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        z.write(ROOT / 'index.mjs', 'index.mjs')
        z.write(ROOT / 'package.json', 'package.json')
        for p in (ROOT / 'node_modules').rglob('*'):
            if p.is_file():
                rel = p.relative_to(ROOT).as_posix()
                z.write(p, rel)
    size_kb = zip_path.stat().st_size // 1024
    print(f'  {size_kb} KB')
    return zip_path


def ensure_role(account_id: str) -> str:
    iam = boto3.client('iam')
    trust = {
        'Version': '2012-10-17',
        'Statement': [{
            'Effect': 'Allow',
            'Principal': {'Service': 'lambda.amazonaws.com'},
            'Action': 'sts:AssumeRole',
        }],
    }
    try:
        r = iam.create_role(
            RoleName=ROLE_NAME,
            AssumeRolePolicyDocument=json.dumps(trust),
            Description='Nexora Pro checkout Lambda execution role',
        )
        role_arn = r['Role']['Arn']
        print(f'  Created IAM role: {ROLE_NAME}')
        # IAM eventual-consistency window before Lambda can assume the role
        time.sleep(12)
    except ClientError as e:
        if e.response['Error']['Code'] != 'EntityAlreadyExists':
            raise
        r = iam.get_role(RoleName=ROLE_NAME)
        role_arn = r['Role']['Arn']
        print(f'  IAM role already exists: {ROLE_NAME}')

    iam.attach_role_policy(
        RoleName=ROLE_NAME,
        PolicyArn='arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
    )

    ddb_policy = {
        'Version': '2012-10-17',
        'Statement': [{
            'Effect': 'Allow',
            'Action': ['dynamodb:GetItem', 'dynamodb:UpdateItem'],
            'Resource': f'arn:aws:dynamodb:{REGION}:{account_id}:table/NexoraUsers',
        }],
    }
    iam.put_role_policy(
        RoleName=ROLE_NAME,
        PolicyName='nexora-users-access',
        PolicyDocument=json.dumps(ddb_policy),
    )
    return role_arn


def ensure_lambda(role_arn: str, zip_path: Path) -> str:
    lam = boto3.client('lambda', region_name=REGION)
    with open(zip_path, 'rb') as f:
        code = f.read()

    try:
        r = lam.create_function(
            FunctionName=FN_NAME,
            Runtime='nodejs20.x',
            Role=role_arn,
            Handler='index.handler',
            Code={'ZipFile': code},
            Timeout=30,
            MemorySize=256,
            Environment={'Variables': dict(NON_SECRET_ENV)},
            Description='Nexora Pro Stripe Checkout + Billing Portal + webhook.',
            PackageType='Zip',
            Architectures=['x86_64'],
        )
        print(f'  Created Lambda: {FN_NAME}')
        lam.get_waiter('function_active_v2').wait(FunctionName=FN_NAME)
        return r['FunctionArn']
    except ClientError as e:
        if e.response['Error']['Code'] != 'ResourceConflictException':
            raise

    r = lam.update_function_code(FunctionName=FN_NAME, ZipFile=code)
    print(f'  Updated Lambda code: {FN_NAME}')
    lam.get_waiter('function_updated').wait(FunctionName=FN_NAME)

    # Preserve any STRIPE_* env vars already set in the console
    current = lam.get_function_configuration(FunctionName=FN_NAME)
    merged_env = dict(current.get('Environment', {}).get('Variables', {}))
    merged_env.update(NON_SECRET_ENV)
    lam.update_function_configuration(
        FunctionName=FN_NAME,
        Runtime='nodejs20.x',
        Role=role_arn,
        Handler='index.handler',
        Timeout=30,
        MemorySize=256,
        Environment={'Variables': merged_env},
    )
    lam.get_waiter('function_updated').wait(FunctionName=FN_NAME)
    return r['FunctionArn']


def ensure_api(fn_arn: str, account_id: str) -> tuple[str, str]:
    apigw = boto3.client('apigatewayv2', region_name=REGION)

    api_id = None
    paginator = apigw.get_paginator('get_apis')
    for page in paginator.paginate():
        for a in page['Items']:
            if a['Name'] == API_NAME:
                api_id = a['ApiId']
                break
        if api_id:
            break

    if api_id:
        print(f'  HTTP API already exists: {api_id}')
    else:
        # No CorsConfiguration here — the Lambda already emits CORS headers
        # via respond(). Duplicating them at the gateway can produce two
        # Access-Control-Allow-Origin values which browsers then reject.
        r = apigw.create_api(
            Name=API_NAME,
            ProtocolType='HTTP',
            Description='Nexora Pro checkout / portal / webhook endpoints',
        )
        api_id = r['ApiId']
        print(f'  Created HTTP API: {api_id}')

    integrations = apigw.get_integrations(ApiId=api_id)['Items']
    int_id = None
    for it in integrations:
        if it.get('IntegrationUri') == fn_arn:
            int_id = it['IntegrationId']
            break
    if not int_id:
        r = apigw.create_integration(
            ApiId=api_id,
            IntegrationType='AWS_PROXY',
            IntegrationUri=fn_arn,
            PayloadFormatVersion='2.0',
            IntegrationMethod='POST',
        )
        int_id = r['IntegrationId']
        print(f'  Created Lambda integration: {int_id}')
    else:
        print(f'  Lambda integration already exists: {int_id}')

    existing_routes = {r['RouteKey']: r['RouteId']
                       for r in apigw.get_routes(ApiId=api_id)['Items']}
    # POST routes for the real work + OPTIONS for CORS preflight. We handle
    # CORS in the Lambda (not at the API Gateway) so OPTIONS also gets
    # proxied to the Lambda's OPTIONS branch in handler().
    wanted_routes = [
        'POST /pro/checkout', 'POST /pro/portal', 'POST /pro/webhook',
        'OPTIONS /pro/checkout', 'OPTIONS /pro/portal', 'OPTIONS /pro/webhook',
    ]
    for route_key in wanted_routes:
        if route_key not in existing_routes:
            apigw.create_route(
                ApiId=api_id,
                RouteKey=route_key,
                Target=f'integrations/{int_id}',
            )
            print(f'  Created route: {route_key}')
        else:
            print(f'  Route already exists: {route_key}')

    try:
        apigw.create_stage(ApiId=api_id, StageName='$default', AutoDeploy=True)
        print('  Created $default stage (auto-deploy)')
    except ClientError as e:
        if e.response['Error']['Code'] != 'ConflictException':
            raise
        print('  $default stage already exists')

    lam = boto3.client('lambda', region_name=REGION)
    source_arn = f'arn:aws:execute-api:{REGION}:{account_id}:{api_id}/*/*/pro/*'
    try:
        lam.add_permission(
            FunctionName=FN_NAME,
            StatementId='apigw-invoke-pro',
            Action='lambda:InvokeFunction',
            Principal='apigateway.amazonaws.com',
            SourceArn=source_arn,
        )
        print('  Added Lambda invoke permission for API Gateway')
    except ClientError as e:
        if e.response['Error']['Code'] != 'ResourceConflictException':
            raise
        print('  Lambda invoke permission already exists')

    return api_id, f'https://{api_id}.execute-api.{REGION}.amazonaws.com'


def main() -> int:
    sts = boto3.client('sts')
    identity = sts.get_caller_identity()
    account_id = identity['Account']
    print(f'AWS account: {account_id} ({identity["Arn"]})')
    print(f'Region:      {REGION}')
    print()

    npm_install()
    zip_path = build_zip()
    role_arn = ensure_role(account_id)
    print(f'IAM role ARN: {role_arn}')
    fn_arn = ensure_lambda(role_arn, zip_path)
    print(f'Lambda ARN:   {fn_arn}')
    api_id, api_url = ensure_api(fn_arn, account_id)

    # Clean up local build artefacts
    try:
        zip_path.unlink()
        import shutil
        nm = ROOT / 'node_modules'
        if nm.exists():
            shutil.rmtree(nm)
    except Exception:
        pass

    print()
    print('=' * 66)
    print('DEPLOY COMPLETE')
    print('=' * 66)
    print(f'API URL:     {api_url}')
    print(f'Webhook URL: {api_url}/pro/webhook')
    print()
    print('OWNER TODO — set the three secrets in AWS Console:')
    print('  Lambda -> nexora-pro-checkout -> Configuration -> Environment variables')
    print('    STRIPE_SECRET_KEY      = <newly rotated sk_test_...>')
    print('    STRIPE_WEBHOOK_SECRET  = <whsec_... from Stripe webhook you create>')
    print('    STRIPE_PRICE_ID        = <price_... for $8.99/mo recurring product>')
    print()
    print(f'Also paste this API URL into config.js as _CONFIG.proApiUrl:')
    print(f'  "{api_url}"')
    return 0


if __name__ == '__main__':
    sys.exit(main())
