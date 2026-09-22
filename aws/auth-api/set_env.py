import os
import boto3

RESEND_API_KEY = os.environ.get('RESEND_API_KEY')
if not RESEND_API_KEY:
    raise SystemExit('Set the RESEND_API_KEY environment variable before running this script.')

lam = boto3.client('lambda', region_name='us-east-2')
cfg = lam.get_function_configuration(FunctionName='NexoraAuth')
env = cfg.get('Environment', {}).get('Variables', {})
env['RESEND_API_KEY'] = RESEND_API_KEY
env['RESEND_FROM'] = 'Nexora <noreply@thenexoraproject.xyz>'
env['EMAIL_INDEX_TABLE'] = 'NexoraEmailIndex'

lam.update_function_configuration(FunctionName='NexoraAuth', Environment={'Variables': env})
waiter = lam.get_waiter('function_updated')
waiter.wait(FunctionName='NexoraAuth')
print('Env vars updated:', list(env.keys()))
