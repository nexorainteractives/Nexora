import boto3, zipfile, os

root = r'C:\Users\oscar\OneDrive\Documentos\Nexora\aws\auth-api'
src = os.path.join(root, 'lambda-auth.mjs')
zip_path = os.path.join(root, 'function.zip')

if os.path.exists(zip_path):
    os.remove(zip_path)

with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_DEFLATED) as z:
    z.write(src, arcname='lambda-auth.mjs')

lam = boto3.client('lambda', region_name='us-east-2')

with open(zip_path, 'rb') as f:
    code = f.read()

resp = lam.update_function_code(FunctionName='NexoraAuth', ZipFile=code)
print('Code updated, new CodeSha256:', resp['CodeSha256'])

waiter = lam.get_waiter('function_updated')
waiter.wait(FunctionName='NexoraAuth')
print('Function update propagated')

os.remove(zip_path)
