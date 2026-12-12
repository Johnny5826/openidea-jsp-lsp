param(
  [string]$TargetDir = (Join-Path $env:LOCALAPPDATA 'OpenIDEA-JSP-LSP\server'),
  [string]$OpenIDEAConfig = (Join-Path $env:APPDATA 'ai.l0ng.openidea'),
  [switch]$RemoveServer,
  [switch]$RemoveCache,
  [string]$CacheDir = (Join-Path $env:LOCALAPPDATA 'OpenIDEA-JSP-LSP\cache')
)

$ErrorActionPreference = 'Stop'
$languageFile = Join-Path (Join-Path $OpenIDEAConfig 'languages') 'jsp.toml'

if (Test-Path $languageFile) {
  Remove-Item $languageFile -Force
  Write-Host "已移除语言定义: $languageFile"
} else {
  Write-Host "语言定义不存在: $languageFile"
}

$infoPath = Join-Path $TargetDir 'install-info.json'
if (Test-Path $infoPath) {
  try {
    $info = Get-Content $infoPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($info.backup -and (Test-Path $info.backup)) {
      $languagesDir = Join-Path $OpenIDEAConfig 'languages'
      if (-not (Test-Path $languagesDir)) { New-Item -ItemType Directory -Path $languagesDir -Force | Out-Null }
      Copy-Item $info.backup $languageFile -Force
      Write-Host "已恢复原语言定义: $($info.backup)"
    }
  } catch {
    Write-Warning "读取 install-info.json 失败: $($_.Exception.Message)"
  }
}

if ($RemoveServer -and (Test-Path $TargetDir)) {
  Remove-Item $TargetDir -Recurse -Force
  Write-Host "已删除语言服务器: $TargetDir"
}
if ($RemoveCache -and (Test-Path $CacheDir)) {
  Remove-Item $CacheDir -Recurse -Force
  Write-Host "已删除缓存: $CacheDir"
}

Write-Host '请完全退出 OpenIDEA 后重新启动。' -ForegroundColor Green
