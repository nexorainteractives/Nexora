"""Provision infrastructure for Pro server-side enforcement and deploy the
three modified Lambdas (chatbot, link-finder, chatroom onMessage).

Steps:
  1. Ensure DynamoDB table `nexora-usage` (pk/sk hash+range, TTL on expiresAt).
  2. Grant the Chatbot Lambda role permission to GetItem NexoraUsers and
     Get/Update on nexora-usage.
  3. Grant the Chatroom Lambda role permission to GetItem NexoraUsers.
  4. Grant the link-finder Lambda role permission to GetItem NexoraUsers.
  5. Build zips (npm install for chatbot + link-finder + chatroom), deploy
     each Lambda via UpdateFunctionCode.
  6. Set env vars needed by the new code paths (USERS_TABLE, USAGE_TABLE).
"""
import json
import os
import shutil
import subprocess
import sys
import time
import zipfile
from pathlib import Path

import boto3
from botocore.exceptions import ClientError

REGION = 'us-east-2'
# Script lives in aws/, so aws paths are relative to __file__.parent.
AWS_DIR = Path(__file__).resolve().parent


def ensure_usage_table():
    ddb = boto3.client('dynamodb', region_name=REGION)
    try:
        ddb.describe_table(TableName='nexora-usage')
        print('nexora-usage table already exists')
        return
    except ClientError as e:
        if e.response['Error']['Code'] != 'ResourceNotFoundException':
            raise
    ddb.create_table(
        TableName='nexora-usage',
        AttributeDefinitions=[
            {'AttributeName': 'pk', 'AttributeType': 'S'},
            {'AttributeName': 'sk', 'AttributeType': 'S'},
        ],
        KeySchema=[
            {'AttributeName': 'pk', 'KeyType': 'HASH'},
            {'AttributeName': 'sk', 'KeyType': 'RANGE'},
        ],
        BillingMode='PAY_PER_REQUEST',
    )
    print('nexora-usage: table created, waiting for ACTIVE...')
    ddb.get_waiter('table_exists').wait(TableName='nexora-usage')
    # Enable TTL on expiresAt (seconds since epoch)
    ddb.update_time_to_live(
        TableName='nexora-usage',
        TimeToLiveSpecification={'Enabled': True, 'AttributeName': 'expiresAt'},
    )
    print('nexora-usage: TTL enabled on expiresAt')


def account_id():
    return boto3.client('sts').get_caller_identity()['Account']


def ensure_role_policy(role_name, policy_name, statements):
    iam = boto3.client('iam')
    policy = {'Version': '2012-10-17', 'Statement': statements}
    iam.put_role_policy(
        RoleName=role_name,
        PolicyName=policy_name,
        PolicyDocument=json.dumps(policy),
    )
    print(f'  {role_name}: inline policy {policy_name} set')


def npm_install(folder: Path):
    nm = folder / 'node_modules'
    if nm.exists():
        shutil.rmtree(nm)
    print(f'  npm install in {folder.name}...')
    subprocess.run(
        ['npm.cmd', 'install', '--omit=dev', '--no-audit', '--no-fund'],
        cwd=str(folder), check=True,
    )


def build_zip(folder: Path, entry_name: str) -> bytes:
    """Zip index.mjs (or entry_name) + package.json + node_modules from folder."""
    buf = folder / '_function.zip'
    if buf.exists():
        buf.unlink()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        entry = folder / entry_name
        if entry.exists():
            z.write(entry, 'index.mjs')
        pkg = folder / 'package.json'
        if pkg.exists():
            z.write(pkg, 'package.json')
        nm = folder / 'node_modules'
        if nm.exists():
            for p in nm.rglob('*'):
                if p.is_file():
                    z.write(p, p.relative_to(folder).as_posix())
    data = buf.read_bytes()
    buf.unlink()
    return data


def build_single_file_zip(source_path: Path) -> bytes:
    """Zip just a single .mjs file as index.mjs (used for chatroom Lambdas
    which have no npm deps beyond what the AWS-provided runtime lacks —
    but they DO need @aws-sdk/lib-dynamodb which is NOT in the runtime).
    So this is unused; kept as a placeholder in case a deps-free Lambda
    shows up later."""
    import io
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        z.write(source_path, 'index.mjs')
    return buf.getvalue()


def deploy_code(function_name: str, zip_bytes: bytes, env_updates: dict | None = None):
    lam = boto3.client('lambda', region_name=REGION)
    r = lam.update_function_code(FunctionName=function_name, ZipFile=zip_bytes)
    print(f'  {function_name}: code updated, CodeSha256={r["CodeSha256"]}')
    lam.get_waiter('function_updated').wait(FunctionName=function_name)
    if env_updates:
        cfg = lam.get_function_configuration(FunctionName=function_name)
        env = dict((cfg.get('Environment') or {}).get('Variables') or {})
        env.update(env_updates)
        lam.update_function_configuration(
            FunctionName=function_name,
            Environment={'Variables': env},
        )
        lam.get_waiter('function_updated').wait(FunctionName=function_name)
        print(f'  {function_name}: env updated ({sorted(env_updates.keys())})')


def deploy_chatbot(acct: str):
    print('\n== Chatbot Lambda ==')
    folder = AWS_DIR / 'chatbot'
    npm_install(folder)
    zip_bytes = build_zip(folder, 'index.mjs')
    ensure_role_policy(
        'NexoraLambdaBasicRole',
        'nexora-pro-chatbot-access',
        [
            {
                'Effect': 'Allow',
                'Action': ['dynamodb:GetItem'],
                'Resource': f'arn:aws:dynamodb:{REGION}:{acct}:table/NexoraUsers',
            },
            {
                'Effect': 'Allow',
                'Action': ['dynamodb:GetItem', 'dynamodb:UpdateItem'],
                'Resource': f'arn:aws:dynamodb:{REGION}:{acct}:table/nexora-usage',
            },
            {
                'Effect': 'Allow',
                'Action': ['bedrock:InvokeModel', 'bedrock:Converse'],
                'Resource': '*',
            },
            {
                'Effect': 'Allow',
                'Action': ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
                'Resource': f'arn:aws:logs:{REGION}:{acct}:*',
            },
        ],
    )
    deploy_code('Chatbot', zip_bytes, env_updates={
        'USERS_TABLE': 'NexoraUsers',
        'USAGE_TABLE': 'nexora-usage',
    })
    # Clean up local node_modules to keep the repo lean
    nm = folder / 'node_modules'
    if nm.exists():
        shutil.rmtree(nm)


def deploy_link_finder(acct: str):
    print('\n== Link Finder Lambda ==')
    folder = AWS_DIR / 'link-finder'
    npm_install(folder)
    zip_bytes = build_zip(folder, 'index.mjs')
    ensure_role_policy(
        'nexora-links-lambda-role',
        'nexora-pro-users-read',
        [
            {
                'Effect': 'Allow',
                'Action': ['dynamodb:GetItem'],
                'Resource': f'arn:aws:dynamodb:{REGION}:{acct}:table/NexoraUsers',
            },
        ],
    )
    deploy_code('nexora-link-finder', zip_bytes, env_updates={
        'USERS_TABLE': 'NexoraUsers',
    })
    nm = folder / 'node_modules'
    if nm.exists():
        shutil.rmtree(nm)


def deploy_chatroom(acct: str):
    print('\n== Chatroom onMessage Lambda ==')
    # Chatroom onMessage uses AWS SDK v3 which the AWS runtime doesn't bundle
    # for @aws-sdk/lib-dynamodb, so we need to npm install in a temp folder.
    folder = AWS_DIR / 'chatroom'
    # Give the folder a temporary package.json + install AWS SDKs so we can zip
    tmp_pkg = folder / 'package.json'
    created_pkg = False
    if not tmp_pkg.exists():
        tmp_pkg.write_text(json.dumps({
            "name": "nexora-chatroom",
            "version": "2.0.0",
            "type": "module",
            "dependencies": {
                "@aws-sdk/client-apigatewaymanagementapi": "^3.787.0",
                "@aws-sdk/client-dynamodb": "^3.787.0",
                "@aws-sdk/lib-dynamodb": "^3.787.0"
            }
        }, indent=2))
        created_pkg = True
    npm_install(folder)
    # Zip using onMessage.mjs as the entry (renamed to index.mjs inside zip)
    zip_bytes = build_zip(folder, 'onMessage.mjs')
    ensure_role_policy(
        'ChatroomLambdaRole',
        'nexora-pro-users-read',
        [
            {
                'Effect': 'Allow',
                'Action': ['dynamodb:GetItem'],
                'Resource': f'arn:aws:dynamodb:{REGION}:{acct}:table/NexoraUsers',
            },
        ],
    )
    deploy_code('onMessage', zip_bytes, env_updates={
        'USERS_TABLE': 'NexoraUsers',
    })
    nm = folder / 'node_modules'
    if nm.exists():
        shutil.rmtree(nm)
    # Keep the package.json committed; the file is now real infrastructure.


def main() -> int:
    acct = account_id()
    print(f'AWS account: {acct}')
    ensure_usage_table()
    deploy_chatbot(acct)
    deploy_link_finder(acct)
    deploy_chatroom(acct)
    print('\nAll production Lambdas deployed.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
