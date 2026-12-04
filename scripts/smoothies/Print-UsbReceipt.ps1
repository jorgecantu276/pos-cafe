$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Confirm-DynamicUsbMonitor([string]$port) {
    $monitor = 'Dynamic Print Monitor'
    $library = 'usbmon.dll'
    [SmoothiesUsbSpool]::RequireLocalWritablePort($port, $monitor)
    # Windows 10 can report the dynamic port through its inbox USB Monitor.
    $registry = 'HKLM:\SYSTEM\CurrentControlSet\Control\Print\Monitors'
    $registered = Get-ItemProperty -LiteralPath (Join-Path $registry 'USB Monitor') -Name Driver
    if ($registered.Driver -ine $library) {
        throw 'USB receipt port has an unexpected print monitor library'
    }
    $dynamicRegistration = Join-Path $registry $monitor
    if ((Test-Path -LiteralPath $dynamicRegistration) -and
        (Get-ItemProperty -LiteralPath $dynamicRegistration -Name Driver).Driver -ine $library) {
        throw 'USB receipt port has a conflicting dynamic print monitor'
    }
    $signature = Get-AuthenticodeSignature -LiteralPath (Join-Path ([Environment]::SystemDirectory) $library)
    if ($signature.Status -ne 'Valid' -or $signature.IsOSBinary -ne $true) {
        throw 'USB receipt port monitor is not a verified Windows component'
    }
}

function Get-VerifiedUsbQueue($target) {
    $queues = @(Get-CimInstance Win32_Printer | Where-Object { $_.Name -ceq $target.queue })
    if ($queues.Count -ne 1) { throw 'USB receipt queue is unavailable' }
    $queue = $queues[0]
    if (!$queue.Local -or $queue.Network -or $queue.Shared -or $queue.WorkOffline -or
        $queue.PortName -cne $target.port -or $queue.DriverName -cne $target.driver -or
        [string]::IsNullOrWhiteSpace($queue.PrintProcessor)) { throw 'USB receipt queue identity changed' }

    $physical = @(Get-PnpDevice -PresentOnly | Where-Object { $_.InstanceId -like 'USBPRINT\*' })
    $selected = @($physical | Where-Object { $_.InstanceId -eq $target.deviceInstanceId -and $_.Status -eq 'OK' })
    if ($selected.Count -ne 1) { throw 'Enrolled USB receipt printer is not present' }
    if ($queue.PNPDeviceID -like 'USBPRINT\*' -and $queue.PNPDeviceID -ne $target.deviceInstanceId) {
        throw 'USB receipt queue belongs to a different device'
    }
    # A logical queue can be retargeted or lack a hardware association. Prove
    # that the present USB printer interface still owns the exact port.
    $parent = (Get-PnpDeviceProperty -InstanceId $selected[0].InstanceId -KeyName 'DEVPKEY_Device_Parent').Data
    [SmoothiesUsbSpool]::RequireUsbPort($target.deviceInstanceId, [string]$parent, [int]$target.port.Substring(3))
    $ports = @(Get-PrinterPort -Name $target.port)
    if ($ports.Count -ne 1 -or $ports[0].Name -cne $target.port) {
        throw 'USB receipt port is unavailable'
    }
    $monitor = $ports[0].PortMonitor
    if ($monitor -ceq 'Dynamic Print Monitor') {
        Confirm-DynamicUsbMonitor $target.port
    } elseif ($monitor -ne 'USB Monitor') {
        throw 'USB receipt port has an unexpected print monitor'
    }
    return [pscustomobject]@{ PrintProcessor = $queue.PrintProcessor; PortMonitor = $monitor }
}

$handle = [IntPtr]::Zero
try {
    $job = [Console]::ReadLine() | ConvertFrom-Json
    if ([string]$job.port -cnotmatch '^USB\d{3}$' -or
        [string]$job.deviceInstanceId -notmatch '^USBPRINT\\[a-z0-9&._-]+\\[a-z0-9&._-]+$' -or
        [string]$job.queue -notmatch '^[^\x00-\x1f\x7f\\/,]{1,200}$' -or
        [string]$job.driver -notmatch '^[^\x00-\x1f\x7f]{1,200}$') { throw 'Invalid USB receipt destination' }
    $bytes = [Convert]::FromBase64String([string]$job.bytes)
    if ($bytes.Length -lt 3 -or $bytes[0] -ne 27 -or $bytes[1] -ne 64) { throw 'Invalid receipt bytes' }
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

public static class SmoothiesUsbSpool {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DocInfo {
        public string Name;
        public string Output;
        public string DataType;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DeviceInterface {
        public int Size;
        public Guid InterfaceClass;
        public int Flags;
        public IntPtr Reserved;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DeviceInfo {
        public int Size;
        public Guid DeviceClass;
        public int DevInst;
        public IntPtr Reserved;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct PortInfo {
        public string Name;
        public string Monitor;
        public string Description;
        public uint Type;
        public uint Reserved;
    }

    [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr SetupDiGetClassDevs(ref Guid guid, string enumerator, IntPtr parent, uint flags);
    [DllImport("setupapi.dll", SetLastError = true)]
    private static extern bool SetupDiEnumDeviceInterfaces(IntPtr devices, IntPtr device, ref Guid guid, uint index, ref DeviceInterface info);
    [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr devices, ref DeviceInterface info, IntPtr detail, uint capacity,
        out uint sizeNeeded, ref DeviceInfo device);
    [DllImport("setupapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool SetupDiGetDeviceInstanceId(IntPtr devices, ref DeviceInfo device, StringBuilder text, int capacity, IntPtr needed);
    [DllImport("setupapi.dll", SetLastError = true)]
    private static extern SafeRegistryHandle SetupDiOpenDeviceInterfaceRegKey(IntPtr devices, ref DeviceInterface info, uint reserved, uint access);
    [DllImport("setupapi.dll", SetLastError = true)]
    private static extern bool SetupDiDestroyDeviceInfoList(IntPtr devices);

    [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool OpenPrinter(string name, out IntPtr handle, IntPtr defaults);
    [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool EnumPorts(string server, uint level, IntPtr buffer, uint size, out uint needed, out uint returned);
    [DllImport("winspool.drv", SetLastError = true)]
    private static extern bool ClosePrinter(IntPtr handle);
    [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool EnumPrintProcessorDatatypes(string server, string processor, uint level,
        IntPtr buffer, uint size, out uint needed, out uint returned);
    [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint StartDocPrinter(IntPtr handle, uint level, ref DocInfo document);
    [DllImport("winspool.drv", SetLastError = true)]
    private static extern bool StartPagePrinter(IntPtr handle);
    [DllImport("winspool.drv", SetLastError = true)]
    private static extern bool WritePrinter(IntPtr handle, byte[] bytes, uint length, out uint written);
    [DllImport("winspool.drv", SetLastError = true)]
    private static extern bool EndPagePrinter(IntPtr handle);
    [DllImport("winspool.drv", SetLastError = true)]
    private static extern bool EndDocPrinter(IntPtr handle);

    public static void RequireUsbPort(string printerInstance, string usbParent, int portNumber) {
        var usbPrinterInterface = new Guid("28d78fad-5a12-11d1-ae5b-0000f803a8c2");
        const uint presentInterfaces = 0x02 | 0x10;
        const uint queryValue = 0x01;
        const int insufficientBuffer = 122;
        const int noMoreItems = 259;
        var devices = SetupDiGetClassDevs(ref usbPrinterInterface, null, IntPtr.Zero, presentInterfaces);
        if (devices == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            string portOwner = null;
            for (uint index = 0; ; index++) {
                var info = new DeviceInterface { Size = Marshal.SizeOf(typeof(DeviceInterface)) };
                if (!SetupDiEnumDeviceInterfaces(devices, IntPtr.Zero, ref usbPrinterInterface, index, ref info)) {
                    var error = Marshal.GetLastWin32Error();
                    if (error == noMoreItems) break;
                    throw new Win32Exception(error);
                }
                var device = new DeviceInfo { Size = Marshal.SizeOf(typeof(DeviceInfo)) };
                uint needed;
                if (!SetupDiGetDeviceInterfaceDetail(devices, ref info, IntPtr.Zero, 0, out needed, ref device)
                    && Marshal.GetLastWin32Error() != insufficientBuffer) throw new Win32Exception(Marshal.GetLastWin32Error());
                var instance = new StringBuilder(256);
                if (!SetupDiGetDeviceInstanceId(devices, ref device, instance, instance.Capacity, IntPtr.Zero))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                using (var handle = SetupDiOpenDeviceInterfaceRegKey(devices, ref info, 0, queryValue)) {
                    if (handle.IsInvalid) continue;
                    using (var settings = RegistryKey.FromHandle(handle)) {
                        if (!Object.Equals(settings.GetValue("Port Number"), portNumber)) continue;
                        if (portOwner != null) throw new InvalidOperationException("Ambiguous USB receipt port association");
                        portOwner = instance.ToString();
                    }
                }
            }
            if (!String.Equals(portOwner, printerInstance, StringComparison.OrdinalIgnoreCase)
                && !(usbParent.StartsWith("USB\\VID_", StringComparison.OrdinalIgnoreCase)
                    && String.Equals(portOwner, usbParent, StringComparison.OrdinalIgnoreCase))) {
                throw new InvalidOperationException("USB port is not associated with the enrolled receipt printer");
            }
        } finally {
            SetupDiDestroyDeviceInfoList(devices);
        }
    }

    public static bool IsLocalWritablePortType(uint type) {
        const uint writable = 0x1;
        const uint readable = 0x2;
        return (type & writable) != 0 && (type & ~(writable | readable)) == 0;
    }

    public static void RequireLocalWritablePort(string port, string monitor) {
        const int insufficientBuffer = 122;
        uint size, returned;
        if (EnumPorts(null, 2, IntPtr.Zero, 0, out size, out returned) || Marshal.GetLastWin32Error() != insufficientBuffer
            || size == 0 || size > 1048576) throw new InvalidOperationException("Print spooler enumeration is unavailable");
        var buffer = Marshal.AllocHGlobal((int)size);
        try {
            uint actualSize;
            if (!EnumPorts(null, 2, buffer, size, out actualSize, out returned))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            var stride = Marshal.SizeOf(typeof(PortInfo));
            if (returned > size / stride) throw new InvalidOperationException("Invalid print spooler response");
            PortInfo? match = null;
            for (int i = 0; i < returned; i++) {
                var row = (PortInfo)Marshal.PtrToStructure(IntPtr.Add(buffer, i * stride), typeof(PortInfo));
                if (!String.Equals(row.Name, port, StringComparison.Ordinal)) continue;
                if (match.HasValue) throw new InvalidOperationException("Ambiguous print spooler entry");
                match = row;
            }
            if (!match.HasValue || !IsLocalWritablePortType(match.Value.Type) || match.Value.Reserved != 0
                || !String.Equals(match.Value.Monitor, monitor, StringComparison.Ordinal))
                throw new InvalidOperationException("Print port is not local and writable through the enrolled monitor");
        } finally {
            Marshal.FreeHGlobal(buffer);
        }
    }

    public static IntPtr Open(string queue) {
        IntPtr handle;
        if (!OpenPrinter(queue, out handle, IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
        return handle;
    }

    public static void RequireRaw(string processor) {
        uint size;
        uint returned;
        EnumPrintProcessorDatatypes(null, processor, 1, IntPtr.Zero, 0, out size, out returned);
        if (size == 0 || size > 1048576) throw new InvalidOperationException("Print processor is unavailable");
        var buffer = Marshal.AllocHGlobal((int)size);
        try {
            uint actualSize;
            if (!EnumPrintProcessorDatatypes(null, processor, 1, buffer, size, out actualSize, out returned))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            if (returned > size / IntPtr.Size) throw new InvalidOperationException("Invalid print processor response");
            for (int index = 0; index < returned; index++) {
                var name = Marshal.PtrToStringUni(Marshal.ReadIntPtr(buffer, index * IntPtr.Size));
                if (String.Equals(name, "RAW", StringComparison.OrdinalIgnoreCase)) return;
            }
            throw new InvalidOperationException("Print processor does not accept RAW");
        } finally {
            Marshal.FreeHGlobal(buffer);
        }
    }

    public static uint Submit(IntPtr handle, string title, byte[] bytes) {
        var document = new DocInfo { Name = title, DataType = "RAW" };
        var jobId = StartDocPrinter(handle, 1, ref document);
        if (jobId == 0 || !StartPagePrinter(handle)) throw new Win32Exception(Marshal.GetLastWin32Error());
        uint written;
        if (!WritePrinter(handle, bytes, (uint)bytes.Length, out written))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        if (written != bytes.Length) throw new InvalidOperationException("Incomplete RAW spool write");
        if (!EndPagePrinter(handle) || !EndDocPrinter(handle)) throw new Win32Exception(Marshal.GetLastWin32Error());
        return jobId;
    }

    public static void Close(IntPtr handle) {
        ClosePrinter(handle);
    }
}
'@
    $queue = Get-VerifiedUsbQueue $job
    [SmoothiesUsbSpool]::RequireRaw($queue.PrintProcessor)
    $handle = [SmoothiesUsbSpool]::Open([string]$job.queue)
    [Console]::WriteLine('{"state":"ready"}')

    # A spool job is a side effect. Wait for the POS to durably enter
    # submitting, then recheck the enrolled destination before starting it.
    if ([Console]::ReadLine() -cne 'PRINT') { throw 'No dispatch permission' }
    $dispatchQueue = Get-VerifiedUsbQueue $job
    if ($dispatchQueue.PrintProcessor -cne $queue.PrintProcessor -or $dispatchQueue.PortMonitor -cne $queue.PortMonitor) {
        throw 'USB print processor or port monitor changed'
    }
    $jobId = [SmoothiesUsbSpool]::Submit($handle, [string]$job.title, $bytes)
    [Console]::WriteLine(('{{"state":"submitted","jobId":{0}}}' -f $jobId))
} catch {
    [Console]::WriteLine('{"state":"error"}')
    exit 1
} finally {
    if ($handle -ne [IntPtr]::Zero) { [SmoothiesUsbSpool]::Close($handle) }
}
