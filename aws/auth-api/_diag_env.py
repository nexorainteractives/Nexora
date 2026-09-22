import boto3, json

lam = boto3.client('lambda', region_name='us-east-2')
cfg = lam.get_function_configuration(FunctionName='NexoraAuth')
env = cfg.get('Environment', {}).get('Variables', {})
print('CodeSha256:', cfg['CodeSha256'])
print('LastModified:', cfg['LastModified'])
print('Env var keys:', list(env.keys()))
print('RESEND_FROM:', env.get('RESEND_FROM'))
print('EMAIL_INDEX_TABLE:', env.get('EMAIL_INDEX_TABLE'))
print('RESEND_API_KEY present:', bool(env.get('RESEND_API_KEY')))
print('RESEND_API_KEY prefix (first 8):', (env.get('RESEND_API_KEY') or '')[:8])
