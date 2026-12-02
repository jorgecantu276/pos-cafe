$ErrorActionPreference = 'Stop'
$serial = $null
try {
    $job = [Console]::ReadLine() | ConvertFrom-Json
    if ([string]$job.port -cnotmatch '^COM[1-9][0-9]{0,2}$') { throw 'Invalid Bluetooth port' }
    $bytes = [Convert]::FromBase64String([string]$job.bytes)
    if ($bytes.Length -lt 3 -or $bytes[0] -ne 27 -or $bytes[1] -ne 64) { throw 'Invalid receipt bytes' }
    $serial = [System.IO.Ports.SerialPort]::new([string]$job.port, 9600, 'None', 8, 'One')
    $serial.WriteTimeout = 12000
    $serial.Open()
    [Console]::WriteLine('{"state":"ready"}')
    # Wait for the parent to durably mark the job as submitting.
    if ([Console]::ReadLine() -cne 'PRINT') { throw 'No dispatch permission' }
    $serial.Write($bytes, 0, $bytes.Length)
    while ($serial.BytesToWrite -gt 0) { Start-Sleep -Milliseconds 50 }
    [Console]::WriteLine('{"state":"submitted"}')
} catch {
    [Console]::WriteLine('{"state":"error"}')
    exit 1
} finally {
    if ($null -ne $serial) { $serial.Dispose() }
}
