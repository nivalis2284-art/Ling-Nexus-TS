$ErrorActionPreference = 'Stop'
node (Join-Path $PSScriptRoot 'build-android.mjs')
exit $LASTEXITCODE
