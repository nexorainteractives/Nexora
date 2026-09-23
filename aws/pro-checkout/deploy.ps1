# Deploy the nexora-pro-checkout Lambda. Assumes the function already exists
# in AWS. STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_ID MUST be
# set on the Lambda in the AWS console (or via `aws lambda update-function-
# configuration --environment`), NOT baked into this repo.
#
# Required Lambda env vars (set once in AWS console):
#   STRIPE_SECRET_KEY       — sk_test_... or sk_live_...  (NEVER commit)
#   STRIPE_WEBHOOK_SECRET   — whsec_...                    (NEVER commit)
#   STRIPE_PRICE_ID         — price_... (recurring, $8.99/mo)
#   USERS_TABLE             — NexoraUsers
#   ALLOWED_ORIGINS         — https://thenexoraproject.xyz
#   SUCCESS_RETURN_URL      — https://thenexoraproject.xyz/settings?checkout=success
$ErrorActionPreference = 'Stop'
$region = 'us-east-2'
$functionName = 'nexora-pro-checkout'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$zip = Join-Path $root 'function.zip'

Push-Location $root
try {
  if (Test-Path (Join-Path $root 'node_modules')) { Remove-Item (Join-Path $root 'node_modules') -Recurse -Force }
  npm.cmd install --omit=dev --no-audit --no-fund | Out-Null
  if (Test-Path $zip) { Remove-Item $zip -Force }
  Compress-Archive -Path index.mjs, package.json, node_modules -DestinationPath $zip -Force
  aws lambda update-function-code --function-name $functionName --zip-file fileb://$zip --region $region --no-cli-pager | Out-Null
  aws lambda wait function-updated --function-name $functionName --region $region
  # NOTE: not touching --environment here so we do not clobber secrets set in the console.
  aws lambda update-function-configuration --function-name $functionName --runtime nodejs20.x --handler index.handler --timeout 30 --region $region --no-cli-pager | Out-Null
  aws lambda wait function-updated --function-name $functionName --region $region
  Write-Output "Deployed $functionName"
} finally { Pop-Location }
