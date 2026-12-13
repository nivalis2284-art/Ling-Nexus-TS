using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class CommandJob {
    private const uint QueryAndTerminate = 0x0004 | 0x0008;
    private const int Accounting = 1, ExtendedLimits = 9;
    private const uint KillOnClose = 0x00002000, Suspended = 0x00000004;
    private const uint ExtendedStartupInfoPresent = 0x00080000;
    private static readonly IntPtr HandleList = new IntPtr(0x00020002);
    private const uint UseStandardHandles = 0x00000100, DuplicateSameAccess = 2;

    [StructLayout(LayoutKind.Sequential)]
    private struct Startup {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public short Show, ReservedLength;
        public IntPtr ReservedData, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupEx {
        public Startup Startup;
        public IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Started {
        public IntPtr Process, Thread;
        public uint Pid, Tid;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr WorkingSetMin, WorkingSetMax;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Extended {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Usage {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint Faults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }

    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int type, ref Extended limits, int size);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int type, out Usage usage, int size, IntPtr returned);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string application, StringBuilder commandLine, IntPtr processAttributes,
        IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory, ref StartupEx startup, out Started started);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref UIntPtr size);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute,
        IntPtr value, UIntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFile(string path, uint access, uint share, IntPtr attributes, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32", SetLastError = true)]
    private static extern bool DuplicateHandle(IntPtr from, IntPtr handle, IntPtr to, out IntPtr copy, uint access, bool inherit, uint flags);

    private static void Check(bool success) {
        if (!success) throw new Win32Exception();
    }

    private static IntPtr Inheritable(IntPtr handle) {
        IntPtr process = GetCurrentProcess(), copy;
        Check(DuplicateHandle(process, handle, process, out copy, 0, true, DuplicateSameAccess));
        return copy;
    }

    private static string Quote(string argument) {
        var text = new StringBuilder("\"");
        int slashes = 0;
        foreach (char ch in argument) {
            if (ch == '\\') { slashes++; continue; }
            text.Append('\\', ch == '"' ? slashes * 2 + 1 : slashes);
            text.Append(ch);
            slashes = 0;
        }
        return text.Append('\\', slashes * 2).Append('"').ToString();
    }

    private static Started StartShell(string[] args) {
        var commandLine = new StringBuilder(Quote(args[1]));
        for (int i = 2; i < args.Length; i++) commandLine.Append(' ').Append(Quote(args[i]));
        var startup = new StartupEx {
            Startup = new Startup { Size = Marshal.SizeOf(typeof(StartupEx)), Flags = UseStandardHandles }
        };
        IntPtr handles = IntPtr.Zero;
        bool initialized = false;
        IntPtr nul = CreateFile("NUL", 0x80000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        Check(nul != new IntPtr(-1));
        try {
            startup.Startup.Input = Inheritable(nul);
            startup.Startup.Output = Inheritable(GetStdHandle(-11));
            startup.Startup.Error = Inheritable(GetStdHandle(-12));
            UIntPtr size = UIntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
            startup.Attributes = Marshal.AllocHGlobal(checked((int)size.ToUInt64()));
            Check(InitializeProcThreadAttributeList(startup.Attributes, 1, 0, ref size));
            initialized = true;
            handles = Marshal.AllocHGlobal(3 * IntPtr.Size);
            Marshal.WriteIntPtr(handles, 0, startup.Startup.Input);
            Marshal.WriteIntPtr(handles, IntPtr.Size, startup.Startup.Output);
            Marshal.WriteIntPtr(handles, 2 * IntPtr.Size, startup.Startup.Error);
            Check(UpdateProcThreadAttribute(startup.Attributes, 0, HandleList,
                handles, new UIntPtr((uint)(3 * IntPtr.Size)), IntPtr.Zero, IntPtr.Zero));
            Started child;
            Check(CreateProcess(null, commandLine, IntPtr.Zero, IntPtr.Zero, true, Suspended | ExtendedStartupInfoPresent,
                IntPtr.Zero, null, ref startup, out child));
            return child;
        } finally {
            if (startup.Startup.Input != IntPtr.Zero) CloseHandle(startup.Startup.Input);
            if (startup.Startup.Output != IntPtr.Zero) CloseHandle(startup.Startup.Output);
            if (startup.Startup.Error != IntPtr.Zero) CloseHandle(startup.Startup.Error);
            if (initialized) DeleteProcThreadAttributeList(startup.Attributes);
            Marshal.FreeHGlobal(startup.Attributes);
            Marshal.FreeHGlobal(handles);
            CloseHandle(nul);
        }
    }

    private static bool Active(IntPtr job) {
        Usage usage;
        Check(QueryInformationJobObject(job, Accounting, out usage, Marshal.SizeOf(typeof(Usage)), IntPtr.Zero));
        return usage.ActiveProcesses > 0;
    }

    private static int Recover(string name) {
        IntPtr job = OpenJobObject(QueryAndTerminate, false, name);
        if (job == IntPtr.Zero && Marshal.GetLastWin32Error() == 2) return 0;
        Check(job != IntPtr.Zero);
        try {
            Check(TerminateJobObject(job, 1));
            var deadline = Stopwatch.StartNew();
            while (Active(job)) {
                if (deadline.ElapsedMilliseconds >= 5000) throw new TimeoutException("Command job cleanup timed out");
                Thread.Sleep(20);
            }
            return 0;
        } finally { CloseHandle(job); }
    }

    private static int Run(string name, string[] args) {
        IntPtr job = CreateJobObject(IntPtr.Zero, name);
        Check(job != IntPtr.Zero);
        try {
            var limits = new Extended { Basic = new BasicLimits { Flags = KillOnClose } };
            Check(SetInformationJobObject(job, ExtendedLimits, ref limits, Marshal.SizeOf(typeof(Extended))));
            Started child = StartShell(args);
            try {
                if (!AssignProcessToJobObject(job, child.Process)) {
                    var error = new Win32Exception();
                    TerminateProcess(child.Process, 1);
                    throw error;
                }
                var control = Console.OpenStandardInput();
                Console.Out.WriteLine("NEXUS_COMMAND_READY");
                Console.Out.Flush();
                if (control.ReadByte() != 1) return 1;
                Check(ResumeThread(child.Thread) != UInt32.MaxValue);
                var watchdog = new Thread(() => {
                    try { control.ReadByte(); }
                    catch (System.IO.IOException) {}
                    TerminateJobObject(job, 1);
                }) { IsBackground = true };
                watchdog.Start();
                while (Active(job)) Thread.Sleep(20);
                uint code;
                Check(GetExitCodeProcess(child.Process, out code));
                return unchecked((int)code);
            } finally {
                CloseHandle(child.Thread);
                CloseHandle(child.Process);
            }
        } finally { CloseHandle(job); }
    }

    private static int Main(string[] args) {
        try {
            if (args.Length < 2) throw new ArgumentException("Missing command ID or executable");
            string name = @"Local\NexusCommand-" + args[0];
            return args[1] == "--recover" ? Recover(name) : Run(name, args);
        } catch (Exception error) {
            Console.Error.WriteLine("Nexus command supervisor: " + error.Message);
            return 125;
        }
    }
}
