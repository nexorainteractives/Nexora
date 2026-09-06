# Provisions + deploys the Nexora Consent API (idempotent — safe to re-run).
# Creates: DynamoDB table, IAM role, Lambda function, HTTP API Gateway.
# On success prints the API URL to paste into config.js (consentApiUrl)
# and admin.html (CONSENT_API).
$ErrorActionPreference = 'Stop'
$region = 'us-east-2'
$functionName = 'nexora-consent-api'
$tableName = 'nexora-consent'
$roleName = 'nexora-consent-api-role'
$apiName = 'nexora-consent-api'
$usersTable = 'NexoraUsers'
$adminUsers = 'oscarsuwey'
$allowedOrigins = 'https://thenexoraproject.xyz'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$zip = Join-Path $root 'function.zip'

Push-Location $root
try {
  $accountId = aws sts get-caller-identity --query Account --output text
  if ($LASTEXITCODE -ne 0) { throw 'AWS CLI is not configured (aws sts get-caller-identity failed).' }

  # 1. DynamoDB table (pk/sk string keys, on-demand billing)
  aws dynamodb describe-table --table-name $tableName --region $region --no-cli-pager 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Write-Output "Creating DynamoDB table $tableName..."
    aws dynamodb create-table `
      --table-name $tableName `
      --attribute-definitions AttributeName=pk,AttributeType=S AttributeName=sk,AttributeType=S `
      --key-schema AttributeName=pk,KeyType=HASH AttributeName=sk,KeyType=RANGE `
      --billing-mode PAY_PER_REQUEST `
      --region $region --no-cli-pager | Out-Null
    aws dynamodb wait table-exists --table-name $tableName --region $region
  } else {
    Write-Output "DynamoDB table $tableName already exists."
  }

  # 2. IAM role for the Lambda
  $trustFile = Join-Path $root 'trust-policy.json'
  @'
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Principal": { "Service": "lambda.amazonaws.com" }, "Action": "sts:AssumeRole" }
  ]
}
'@ | Set-Content -Path $trustFile -Encoding ascii

  $newRole = $false
  aws iam get-role --role-name $roleName --no-cli-pager 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Write-Output "Creating IAM role $roleName..."
    aws iam create-role --role-name $roleName --assume-role-policy-document file://$trustFile --no-cli-pager | Out-Null
    aws iam attach-role-policy --role-name $roleName --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
    $newRole = $true
  } else {
    Write-Output "IAM role $roleName already exists."
  }

  $policyFile = Join-Path $root 'ddb-policy.json'
  @"
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:GetItem", "dynamodb:Query"],
      "Resource": "arn:aws:dynamodb:${region}:${accountId}:table/${tableName}"
    },
    {
      "Effect": "Allow",
      "Action": ["dynamodb:GetItem"],
      "Resource": "arn:aws:dynamodb:${region}:${accountId}:table/${usersTable}"
    }
  ]
}
"@ | Set-Content -Path $policyFile -Encoding ascii
  aws iam put-role-policy --role-name $roleName --policy-name nexora-consent-ddb --policy-document file://$policyFile
  $roleArn = aws iam get-role --role-name $roleName --query Role.Arn --output text
  if ($newRole) { Write-Output 'Waiting for IAM role to propagate...'; Start-Sleep -Seconds 12 }

  # 3. Build + deploy the Lambda
  if (Test-Path (Join-Path $root 'node_modules')) { Remove-Item (Join-Path $root 'node_modules') -Recurse -Force }
  npm.cmd install --omit=dev --no-audit --no-fund | Out-Null
  if (Test-Path $zip) { Remove-Item $zip -Force }
  Compress-Archive -Path index.mjs, package.json, node_modules -DestinationPath $zip -Force

  $envVars = "Variables={CONSENT_TABLE=$tableName,USERS_TABLE=$usersTable,ADMIN_USERNAMES=$adminUsers,ALLOWED_ORIGINS=$allowedOrigins}"
  aws lambda get-function --function-name $functionName --region $region --no-cli-pager 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Write-Output "Creating Lambda function $functionName..."
    aws lambda create-function `
      --function-name $functionName `
      --runtime nodejs20.x `
      --handler index.handler `
      --role $roleArn `
      --zip-file fileb://$zip `
      --timeout 15 `
      --environment $envVars `
      --region $region --no-cli-pager | Out-Null
  } else {
    Write-Output "Updating Lambda function $functionName..."
    aws lambda update-function-code --function-name $functionName --zip-file fileb://$zip --region $region --no-cli-pager | Out-Null
    aws lambda wait function-updated --function-name $functionName --region $region
    aws lambda update-function-configuration --function-name $functionName --runtime nodejs20.x --handler index.handler --timeout 15 --environment $envVars --region $region --no-cli-pager | Out-Null
  }
  aws lambda wait function-updated --function-name $functionName --region $region
  $fnArn = aws lambda get-function --function-name $functionName --region $region --query Configuration.FunctionArn --output text

  # 4. HTTP API Gateway ($default route -> Lambda; CORS handled by the Lambda)
  $apiId = aws apigatewayv2 get-apis --region $region --query "Items[?Name=='$apiName'].ApiId | [0]" --output text
  if (-not $apiId -or $apiId -eq 'None') {
    Write-Output "Creating HTTP API $apiName..."
    $apiId = aws apigatewayv2 create-api --name $apiName --protocol-type HTTP --target $fnArn --region $region --query ApiId --output text
  } else {
    Write-Output "HTTP API $apiName already exists ($apiId)."
  }
  aws lambda add-permission `
    --function-name $functionName `
    --statement-id apigw-consent-invoke `
    --action lambda:InvokeFunction `
    --principal apigateway.amazonaws.com `
    --source-arn "arn:aws:execute-api:${region}:${accountId}:${apiId}/*" `
    --region $region --no-cli-pager 2>$null | Out-Null

  $endpoint = aws apigatewayv2 get-api --api-id $apiId --region $region --query ApiEndpoint --output text
  Write-Output ''
  Write-Output "Deployed $functionName"
  Write-Output "Consent API URL: $endpoint"
  Write-Output 'Paste this URL into config.js (consentApiUrl) and admin.html (CONSENT_API).'
} finally {
  Remove-Item (Join-Path $root 'trust-policy.json') -ErrorAction SilentlyContinue
  Remove-Item (Join-Path $root 'ddb-policy.json') -ErrorAction SilentlyContinue
  Pop-Location
}
