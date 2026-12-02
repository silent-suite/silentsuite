#Requires -Version 7.3
# Usage: windows-fixture-trust.ps1 CA_CERT COMMAND [ARGS...]
# Run once per job with the public CA generated for that job.
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or
    $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows') {
    throw 'Fixture trust requires a GitHub-hosted Windows Actions job.'
}
if ($args.Count -lt 2) {
    throw 'Usage: windows-fixture-trust.ps1 CA_CERT COMMAND [ARGS...]'
}

$certificatePath = (Resolve-Path -LiteralPath $args[0]).ProviderPath
$command = Get-Command -Name $args[1] -CommandType Application -ErrorAction Stop |
    Select-Object -First 1
$commandArgs = @($args | Select-Object -Skip 2)
$PSNativeCommandUseErrorActionPreference = $false

# Accept a single PEM or DER certificate. Decode PEM explicitly so bundles with
# keys or extra certificates are rejected before anything reaches the store.
$certificateBytes = [IO.File]::ReadAllBytes($certificatePath)
$pem = [Text.Encoding]::ASCII.GetString($certificateBytes)
if ($pem -cmatch '\A\s*-----BEGIN CERTIFICATE-----\s+([A-Za-z0-9+/=\s]+)-----END CERTIFICATE-----\s*\z') {
    $certificateBytes = [Convert]::FromBase64String($Matches[1])
} elseif ($certificateBytes.Count -eq 0 -or $certificateBytes[0] -ne 0x30) {
    throw 'Expected a single public fixture CA certificate in PEM or DER format.'
}
if ([System.Security.Cryptography.X509Certificates.X509Certificate2]::GetCertContentType($certificateBytes) -ne 'Cert') {
    throw 'Expected a single public fixture CA certificate in PEM or DER format.'
}

$certificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($certificateBytes)
$store = [System.Security.Cryptography.X509Certificates.X509Store]::new('Root', 'CurrentUser')
$added = $false
$exitCode = 1
try {
    $encodedCertificate = [Convert]::ToBase64String($certificate.RawData)
    $basicConstraints = $certificate.Extensions['2.5.29.19']
    if ($encodedCertificate -cne [Convert]::ToBase64String($certificateBytes) -or
        $certificate.HasPrivateKey -or !$basicConstraints.CertificateAuthority) {
        throw 'Expected a single public fixture CA certificate in PEM or DER format.'
    }

    $store.Open('ReadWrite, OpenExistingOnly')
    $existing = $store.Certificates.Find('FindByThumbprint', $certificate.Thumbprint, $false)
    if ($existing.Count -eq 0) {
        $store.Add($certificate)
        $added = $true
    } elseif ($encodedCertificate -cne [Convert]::ToBase64String($existing[0].RawData)) {
        throw 'The Windows user root store already contains a different certificate with the same thumbprint.'
    }

    & $command.Source @commandArgs
    $exitCode = $LASTEXITCODE
} finally {
    try {
        if ($added) {
            $store.Remove($certificate)
        }
    } catch {
        # Keep a failing test's status, but fail a passing test if cleanup failed.
        Write-Error -ErrorAction Continue "Could not remove the fixture CA from CurrentUser Root: $_"
        if ($exitCode -eq 0) {
            $exitCode = 1
        }
    } finally {
        $store.Dispose()
        $certificate.Dispose()
    }
}
exit $exitCode
