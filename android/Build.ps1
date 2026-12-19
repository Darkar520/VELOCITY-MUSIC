[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$WebRoot,
    [Parameter(Mandatory=$true)][string]$OutputDirectory,
    [string]$Sdk = $env:ANDROID_HOME,
    [string]$Jdk = $env:JAVA_HOME,
    [string]$Gradle,
    [string]$GradleWork,
    [switch]$Qa,
    [string]$QaVersion,
    [switch]$CreateKey
)
$ErrorActionPreference = 'Stop'
function Invoke-CheckedTool([string]$Program, [string[]]$Arguments) {
    # Native tools (javac, Gradle) write notes to stderr; under Stop those
    # records become terminating errors that would kill a healthy build.
    $ErrorActionPreference = 'Continue'
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Failed $Program (exit $LASTEXITCODE)" }
    $ErrorActionPreference = 'Stop'
}
$WebRoot = (Resolve-Path -LiteralPath $WebRoot).Path
$tools = "$Sdk/build-tools/36.0.0"
$java = "$Jdk/bin/java.exe"
foreach ($file in $java, "$Jdk/bin/keytool.exe", "$tools/zipalign.exe", "$WebRoot/index.html") {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing $file" }
}
if (!$Gradle) {
    if ($env:GRADLE_HOME -and (Test-Path -LiteralPath "$env:GRADLE_HOME/bin/gradle.bat" -PathType Leaf)) {
        $Gradle = "$env:GRADLE_HOME/bin/gradle.bat"
    } elseif (Get-Command gradle.bat -ErrorAction SilentlyContinue) {
        $Gradle = (Get-Command gradle.bat).Source
    } else {
        $Gradle = 'E:\AndroidToolchain\gradle-8.13\bin\gradle.bat'
    }
}
if (!(Test-Path -LiteralPath $Gradle -PathType Leaf)) { throw "Missing gradle.bat" }
$version = [regex]::Match((Get-Content "$PSScriptRoot/../shared/androidRelease.js" -Raw), "ANDROID_VERSION = '(\d+\.\d+\.\d+)'").Groups[1].Value
if ($QaVersion) {
    if (!$Qa -or $QaVersion -notmatch '^[1-9]\d{0,2}(\.(0|[1-9]\d{0,2})){2}$') { throw 'Invalid QA override' }
    $version = $QaVersion
}
if (!$version) { throw 'Invalid package version' }
$parts = [version]$version
$code = $parts.Major * 1000000 + $parts.Minor * 1000 + $parts.Build
$package = 'uk.velocitymusic.app'
$channel = 'prod'
if ($Qa) { $package += '.qa'; $channel = 'qa' }
$dest = (New-Item -ItemType Directory -Force -Path $OutputDirectory).FullName
if (!$GradleWork) { $GradleWork = $env:VELOCITY_GRADLE_WORK }
if ($GradleWork) {
    $buildDir = Join-Path $GradleWork 'gradle-build'
    $projectCache = Join-Path $GradleWork 'gradle-project-cache'
} else {
    $buildDir = Join-Path $dest 'gradle-build'
    $projectCache = Join-Path $dest 'gradle-project-cache'
}
New-Item -ItemType Directory -Force -Path $buildDir, $projectCache | Out-Null
$env:JAVA_HOME = $Jdk
$env:ANDROID_HOME = $Sdk
# The APK ships the PWA shell only: index.html plus the hashed bundle. The
# rest of the Pages output (OTA archives, deploy headers) stays out of it.
$stage = Join-Path $dest 'webroot'
if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path $stage | Out-Null
Copy-Item -LiteralPath "$WebRoot/index.html" -Destination $stage -Force
Copy-Item -LiteralPath "$WebRoot/assets" -Destination $stage -Recurse -Force
# The AGP toolchain owns compilation, R8 shrinking and packaging.
Invoke-CheckedTool $Gradle @('--console=plain','--project-cache-dir',$projectCache,'-p',$PSScriptRoot,
    "-Pvelocity.buildDir=$buildDir","-Pvelocity.webAssets=$stage",
    "-Pvelocity.versionName=$version","-Pvelocity.versionCode=$code",
    "assemble$($channel)Release")
$unsigned = Get-ChildItem -LiteralPath (Join-Path $buildDir "outputs/apk/$channel/release") -Filter '*-release-unsigned.apk' |
    Select-Object -First 1
if (!$unsigned) { throw "Missing Gradle output under $buildDir/outputs/apk/$channel/release" }
$unsigned = $unsigned.FullName
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead($unsigned)
try {
    foreach ($asset in (Get-ChildItem "$stage/assets" -File)) {
        if (!$archive.GetEntry("assets/assets/$($asset.Name)")) { throw "Missing Android asset $($asset.Name)" }
    }
    if (!$archive.GetEntry('assets/index.html')) { throw 'Missing Android entry' }
} finally { $archive.Dispose() }
$aligned = Join-Path $dest "aligned-$version.apk"
Invoke-CheckedTool "$tools/zipalign.exe" @('-f','4',$unsigned,$aligned)

# Keep signing identities outside Git, protected by Windows DPAPI for this user.
$keys = Join-Path $env:LOCALAPPDATA 'VelocityMusic/AndroidSigning'
$variant = 'release'
if ($Qa) { $variant = 'qa' }
$key = Join-Path $keys "$variant.p12"
$secret = Join-Path $keys "$variant.dpapi"
$apk = Join-Path $dest "Velocity-Music-$version.apk"
if ($Qa) { $apk = Join-Path $dest "Velocity-Music-$version-qa.apk" }
try {
    if ($CreateKey) {
        if ((Test-Path $key) -or (Test-Path $secret)) { throw 'Existing signing identity. Remove -CreateKey.' }
        New-Item -ItemType Directory -Force -Path $keys | Out-Null
        $random = New-Object byte[] 36
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
        $rng.GetBytes($random)
        $rng.Dispose()
        $env:VM_APK_PASSWORD = [Convert]::ToBase64String($random)
        $protected = ConvertTo-SecureString $env:VM_APK_PASSWORD -AsPlainText -Force
        [IO.File]::WriteAllText($secret, (ConvertFrom-SecureString $protected))
        Invoke-CheckedTool "$Jdk/bin/keytool.exe" @('-genkeypair','-storetype','PKCS12','-keystore',$key,
            '-storepass:env','VM_APK_PASSWORD','-alias','velocity','-keyalg','RSA','-keysize','3072','-validity','10000',
            '-dname',"CN=Velocity Music $variant")
    } else {
        if (!(Test-Path $key) -or !(Test-Path $secret)) { throw 'Missing signing identity. Restore it before updating.' }
        $protected = ConvertTo-SecureString ([IO.File]::ReadAllText($secret))
        $env:VM_APK_PASSWORD = ([PSCredential]::new('velocity',$protected)).GetNetworkCredential().Password
    }
    Invoke-CheckedTool $java @('-jar',"$tools/lib/apksigner.jar",'sign','--ks',$key,'--ks-pass','env:VM_APK_PASSWORD',
        '--ks-key-alias','velocity','--out',$apk,$aligned)
} finally {
    Remove-Item Env:VM_APK_PASSWORD -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $aligned -Force -ErrorAction SilentlyContinue
}
Invoke-CheckedTool $java @('-jar',"$tools/lib/apksigner.jar",'verify','--verbose','--print-certs',$apk)
Get-FileHash -LiteralPath $apk -Algorithm SHA256 | Format-List
