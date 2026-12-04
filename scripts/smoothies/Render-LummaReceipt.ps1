$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
    $inputLine = [Console]::ReadLine()
    if (!$inputLine -or $inputLine.Length -gt 2000000) { throw 'Invalid receipt graphics input' }
    $document = ConvertFrom-Json $inputLine
    Add-Type -Path (Join-Path $PSScriptRoot 'LummaReceiptRaster.cs') -ReferencedAssemblies 'System.Drawing.dll'
    $bytes = [LummaReceiptRaster]::Render([string]$document.kind, [string[]]@($document.headings),
        [string[]]@($document.rows | ForEach-Object style), [string[]]@($document.rows | ForEach-Object text),
        [string[]]@($document.rows | ForEach-Object amount), [bool]$document.testOnly,
        (Join-Path $PSScriptRoot 'LummaReceiptArtwork.png'))
    [Console]::WriteLine([Convert]::ToBase64String($bytes))
} catch {
    $cause = $_.Exception
    while ($cause.InnerException) { $cause = $cause.InnerException }
    if ($cause.GetType().FullName -ceq 'LummaReceiptTooLongException') {
        [Console]::Error.WriteLine('LUMMA_RECEIPT_GRAPHIC_TOO_LONG')
        exit 2
    }
    [Console]::Error.WriteLine('Unable to prepare Lumma Fresh receipt graphics: ' + $_.Exception.Message)
    exit 1
}
