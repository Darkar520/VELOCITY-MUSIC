[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$WebRoot,
    [Parameter(Mandatory=$true)][string]$OutputDirectory,
    [string]$Sdk = $env:ANDROID_HOME,
    [string]$Jdk = $env:JAVA_HOME,
    [switch]$Qa,
    [string]$QaVersion,
    [switch]$CreateKey
)
$ErrorActionPreference = 'Stop'
function Invoke-CheckedTool([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Failed $Program (exit $LASTEXITCODE)" }
}
$WebRoot = (Resolve-Path -LiteralPath $WebRoot).Path
$tools = "$Sdk/build-tools/36.0.0"
$platform = "$Sdk/platforms/android-36/android.jar"
$java = "$Jdk/bin/java.exe"
foreach ($file in $java, $platform, "$tools/aapt2.exe", "$WebRoot/index.html") {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing $file" }
}
$version = [regex]::Match((Get-Content "$PSScriptRoot/../shared/androidRelease.js" -Raw), "ANDROID_VERSION = '(\d+\.\d+\.\d+)'").Groups[1].Value
if ($QaVersion) {
    if (!$Qa -or $QaVersion -notmatch '^[1-9]\d{0,2}(\.(0|[1-9]\d{0,2})){2}$') { throw 'Invalid QA override' }
    $version = $QaVersion
}
if (!$version) { throw 'Invalid package version' }
$parts = [version]$version
$code = $parts.Major * 1000000 + $parts.Minor * 1000 + $parts.Build
$package = 'uk.velocitymusic.app'
$variant = 'release'
if ($Qa) { $package += '.qa'; $variant = 'qa' }
$dest = (New-Item -ItemType Directory -Force -Path $OutputDirectory).FullName
$work = Join-Path $dest ([IO.Path]::GetRandomFileName())
foreach ($name in 'classes','dex','generated','assets','res/drawable-nodpi') {
    New-Item -ItemType Directory -Path "$work/$name" -Force | Out-Null
}
Copy-Item "$WebRoot/index.html","$WebRoot/assets" -Destination "$work/assets/" -Recurse
Copy-Item "$PSScriptRoot/res/*" -Destination "$work/res/" -Recurse -Force
Copy-Item "$WebRoot/icon-512.png" "$work/res/drawable-nodpi/velocity.png"
if ($Qa) { Copy-Item "$PSScriptRoot/qa/*" "$work/res/" -Recurse -Force }

Invoke-CheckedTool "$tools/aapt2.exe" @('compile','--dir',"$work/res",'-o',"$work/res.zip")
Invoke-CheckedTool "$tools/aapt2.exe" @('link','--manifest',"$PSScriptRoot/AndroidManifest.xml",'-I',$platform,
    '--java',"$work/generated",'--custom-package','uk.velocitymusic.app','--rename-manifest-package',$package,
    '--min-sdk-version','26','--target-sdk-version','36','--version-code',"$code",'--version-name',$version,
    '-o',"$work/app.apk","$work/res.zip")
$sources = @(Get-ChildItem "$PSScriptRoot/src","$work/generated" -Filter '*.java' -Recurse | ForEach-Object { $_.FullName })
Invoke-CheckedTool "$Jdk/bin/javac.exe" (@('-J-Xmx256m','--release','8','-encoding','UTF-8','-classpath',$platform,'-d',"$work/classes") + $sources)
$classes = @(Get-ChildItem "$work/classes" -Filter '*.class' -Recurse | ForEach-Object { $_.FullName })
Invoke-CheckedTool $java (@('-Xmx384m',"-Djava.io.tmpdir=$work",'-cp',"$tools/lib/d8.jar",'com.android.tools.r8.D8',
    '--release','--min-api','26','--lib',$platform,'--output',"$work/dex") + $classes)
# jar normalizes the ZIP separators even on Windows. AssetManager needs '/'.
Invoke-CheckedTool "$Jdk/bin/jar.exe" @('uf',"$work/app.apk",'-C',"$work/dex",'classes.dex','-C',$work,'assets')
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead("$work/app.apk")
try {
    foreach ($asset in (Get-ChildItem "$work/assets/assets" -File)) {
        if (!$archive.GetEntry("assets/assets/$($asset.Name)")) { throw "Missing Android asset $($asset.Name)" }
    }
    if (!$archive.GetEntry('assets/index.html')) { throw 'Missing Android entry' }
} finally { $archive.Dispose() }
Invoke-CheckedTool "$tools/zipalign.exe" @('-f','4',"$work/app.apk","$work/aligned.apk")

# Keep signing identities outside Git, protected by Windows DPAPI for this user.
$keys = Join-Path $env:LOCALAPPDATA 'VelocityMusic/AndroidSigning'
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
        '--ks-key-alias','velocity','--out',$apk,"$work/aligned.apk")
} finally {
    Remove-Item Env:VM_APK_PASSWORD -ErrorAction SilentlyContinue
}
Invoke-CheckedTool $java @('-jar',"$tools/lib/apksigner.jar",'verify','--verbose','--print-certs',$apk)
Get-FileHash -LiteralPath $apk -Algorithm SHA256 | Format-List
