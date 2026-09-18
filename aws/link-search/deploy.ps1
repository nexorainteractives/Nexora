$ErrorActionPreference = 'Stop'
$region = 'us-east-2'
$functionName = 'nexora-link-search'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$zip = Join-Path $root 'function.zip'

Push-Location $root
try {
  if (Test-Path $zip) { Remove-Item $zip -Force }
  Compress-Archive -Path index.mjs, package.json -DestinationPath $zip -Force
  aws lambda update-function-code --function-name $functionName --zip-file fileb://$zip --region $region --no-cli-pager | Out-Null
  aws lambda wait function-updated --function-name $functionName --region $region
  Write-Output "Deployed $functionName"
} finally { Pop-Location }
