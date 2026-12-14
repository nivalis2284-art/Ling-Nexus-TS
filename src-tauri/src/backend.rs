use serde::{Deserialize, Serialize};
use std::{
    ffi::{OsStr, OsString},
    io::{self, BufRead, PipeReader, PipeWriter, Read, Write},
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    ptr::{null, null_mut},
};
use windows_sys::Win32::{
    Foundation::{HANDLE, HANDLE_FLAG_INHERIT, SetHandleInformation, WAIT_OBJECT_0},
    System::{
        JobObjects::{
            CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
            SetInformationJobObject,
        },
        Threading::{
            CREATE_NO_WINDOW, CreateProcessW, DeleteProcThreadAttributeList,
            EXTENDED_STARTUPINFO_PRESENT, GetExitCodeProcess, InitializeProcThreadAttributeList,
            LPPROC_THREAD_ATTRIBUTE_LIST, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
            PROC_THREAD_ATTRIBUTE_JOB_LIST, PROCESS_INFORMATION, STARTF_USESTDHANDLES,
            STARTUPINFOEXW, UpdateProcThreadAttribute, WaitForSingleObject,
        },
    },
};

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Message {
    Ready { login: String },
    InstallUpdate { path: String, sha256: String },
    Failed { message: String },
    PickFolder { id: u64, initial: String },
}

#[derive(Serialize)]
pub struct FolderReply {
    pub id: u64,
    pub path: Option<String>,
}

pub struct BackendOutput {
    pub control: PipeReader,
    pub diagnostics: PipeReader,
}

pub struct Backend {
    input: PipeWriter,
    process: OwnedHandle,
    _job: OwnedHandle,
}

impl Backend {
    pub fn start(
        runtime: &Path,
        args: impl IntoIterator<Item = OsString>,
    ) -> io::Result<(Self, BackendOutput)> {
        // Tauri canonicalizes its resource path. Node's entry loader expects the usual DOS path.
        let runtime = dunce::simplified(runtime);
        let node = runtime.join("node.exe");
        let server = runtime.join("desktop/server.js").into_os_string();
        let mut command = Vec::new();
        for arg in [
            node.clone().into_os_string(),
            "--enable-source-maps".into(),
            "--use-env-proxy".into(),
            server,
        ]
        .into_iter()
        .chain(args)
        .chain(["--port".into(), "0".into(), "--desktop-shell".into()])
        {
            if !command.is_empty() {
                command.push(b' ' as u16);
            }
            quote_arg(&arg, &mut command);
        }
        command.push(0);
        let executable = wide(node.as_os_str());

        let (child_input, input) = io::pipe()?;
        let (control, child_output) = io::pipe()?;
        let (diagnostics, child_error) = io::pipe()?;
        let inherited = [
            child_input.as_raw_handle(),
            child_output.as_raw_handle(),
            child_error.as_raw_handle(),
        ];
        for handle in inherited {
            check(unsafe {
                SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)
            })?;
        }
        let job = kill_on_close_job()?;
        let jobs = [job.as_raw_handle()];
        let mut attributes = ProcessAttributes::new()?;
        attributes.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &inherited)?;
        attributes.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs)?;

        let mut startup = STARTUPINFOEXW::default();
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = inherited[0];
        startup.StartupInfo.hStdOutput = inherited[1];
        startup.StartupInfo.hStdError = inherited[2];
        startup.lpAttributeList = attributes.as_ptr();
        let mut process = PROCESS_INFORMATION::default();
        // Attach to the job atomically at creation, including when the shell is killed during startup.
        check(unsafe {
            CreateProcessW(
                executable.as_ptr(),
                command.as_mut_ptr(),
                null(),
                null(),
                1,
                CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
                null(),
                null(),
                &startup.StartupInfo,
                &mut process,
            )
        })?;
        let thread = unsafe { OwnedHandle::from_raw_handle(process.hThread) };
        drop(thread);
        let process = unsafe { OwnedHandle::from_raw_handle(process.hProcess) };
        Ok((
            Self {
                input,
                process,
                _job: job,
            },
            BackendOutput {
                control,
                diagnostics,
            },
        ))
    }

    pub fn reply(&mut self, reply: FolderReply) -> io::Result<()> {
        let mut bytes = serde_json::to_vec(&reply)?;
        bytes.push(b'\n');
        self.input.write_all(&bytes)
    }

    pub fn shutdown(self) -> bool {
        let Self {
            input,
            process,
            _job,
        } = self;
        // EOF requests the same orderly shutdown as Ctrl+C in the source runner.
        drop(input);
        let handle = process.as_raw_handle();
        let finished = unsafe { WaitForSingleObject(handle, u32::MAX) } == WAIT_OBJECT_0;
        let mut code = 1;
        finished && unsafe { GetExitCodeProcess(handle, &mut code) } != 0 && code == 0
    }
}

pub fn read_message(reader: &mut impl BufRead) -> io::Result<Option<Message>> {
    let mut line = Vec::new();
    while reader.read_until(b'\n', &mut line)? != 0 {
        if let Ok(message) = serde_json::from_str(&String::from_utf8_lossy(&line)) {
            return Ok(Some(message));
        }
        line.clear();
    }
    Ok(None)
}

pub fn read_diagnostics(mut reader: impl Read) -> String {
    let mut prefix = Vec::new();
    let _ = (&mut reader).take(512).read_to_end(&mut prefix);
    // Drain the stream even after filling the startup error message, including logs without newlines.
    let _ = io::copy(&mut reader, &mut io::sink());
    String::from_utf8_lossy(&prefix).trim().to_owned()
}

fn check(result: i32) -> io::Result<()> {
    if result == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn kill_on_close_job() -> io::Result<OwnedHandle> {
    let handle = unsafe { CreateJobObjectW(null(), null()) };
    if handle.is_null() {
        return Err(io::Error::last_os_error());
    }
    let job = unsafe { OwnedHandle::from_raw_handle(handle) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    check(unsafe {
        SetInformationJobObject(
            handle,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    })?;
    Ok(job)
}

struct ProcessAttributes(Vec<usize>);

impl ProcessAttributes {
    fn new() -> io::Result<Self> {
        let mut bytes = 0;
        unsafe { InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut bytes) };
        let mut storage = vec![0; bytes.div_ceil(size_of::<usize>())];
        check(unsafe {
            InitializeProcThreadAttributeList(storage.as_mut_ptr().cast(), 2, 0, &mut bytes)
        })?;
        Ok(Self(storage))
    }

    fn as_ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.0.as_mut_ptr().cast()
    }

    fn set(&mut self, attribute: u32, handles: &[HANDLE]) -> io::Result<()> {
        check(unsafe {
            UpdateProcThreadAttribute(
                self.as_ptr(),
                0,
                attribute as usize,
                handles.as_ptr().cast(),
                size_of_val(handles),
                null_mut(),
                null_mut(),
            )
        })
    }
}

impl Drop for ProcessAttributes {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.as_ptr()) };
    }
}

pub fn wide(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain([0]).collect()
}

fn quote_arg(arg: &OsStr, out: &mut Vec<u16>) {
    const QUOTE: u16 = b'"' as u16;
    const SLASH: u16 = b'\\' as u16;
    out.push(QUOTE);
    let mut slashes = 0;
    for unit in arg.encode_wide() {
        if unit == SLASH {
            slashes += 1;
            continue;
        }
        let count = if unit == QUOTE {
            slashes * 2 + 1
        } else {
            slashes
        };
        out.extend(std::iter::repeat_n(SLASH, count));
        out.push(unit);
        slashes = 0;
    }
    out.extend(std::iter::repeat_n(SLASH, slashes * 2));
    out.push(QUOTE);
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::{Foundation::LocalFree, UI::Shell::CommandLineToArgvW};

    #[test]
    fn argument_quoting_round_trips_through_windows() {
        let arguments = [
            r"C:\Nexus 构建\node.exe",
            "--home",
            r"C:\测试 文件\",
            "",
            r#"literal\"quote"#,
            "literal\ttab",
        ];
        let mut command = Vec::new();
        for arg in arguments {
            if !command.is_empty() {
                command.push(b' ' as u16);
            }
            quote_arg(OsStr::new(arg), &mut command);
        }
        command.push(0);
        let mut count = 0;
        let argv = unsafe { CommandLineToArgvW(command.as_ptr(), &mut count) };
        assert!(!argv.is_null());
        let actual: Vec<_> = (0..count as usize)
            .map(|index| {
                let argument = unsafe { *argv.add(index) };
                let len = (0..)
                    .find(|&offset| unsafe { *argument.add(offset) } == 0)
                    .unwrap();
                String::from_utf16(unsafe { std::slice::from_raw_parts(argument, len) }).unwrap()
            })
            .collect();
        unsafe { LocalFree(argv.cast()) };
        assert_eq!(actual, arguments);
    }

    #[test]
    fn reads_control_frames_after_invalid_bytes() {
        let mut input = &b"\xd6\xd0\xce\xc4\r\n{malformed}\n\
            {\"type\":\"ready\",\"login\":\"http://127.0.0.1:9876/login?token=test\"}\r\n\
            {\"type\":\"pickFolder\",\"id\":7,\"initial\":\"\xff\"}\n\
            {\"type\":\"failed\",\"message\":\"closed\"}"[..];
        assert!(
            matches!(read_message(&mut input).unwrap(), Some(Message::Ready { login })
            if login == "http://127.0.0.1:9876/login?token=test")
        );
        assert!(
            matches!(read_message(&mut input).unwrap(), Some(Message::PickFolder { id: 7, initial })
            if initial == "\u{fffd}")
        );
        assert!(
            matches!(read_message(&mut input).unwrap(), Some(Message::Failed { message })
            if message == "closed")
        );
        assert!(read_message(&mut input).unwrap().is_none());
    }

    #[test]
    fn diagnostics_drain_unterminated_non_utf8_output() {
        let bytes = vec![0xff; 64 * 1024];
        let mut reader = &bytes[..];
        let message = read_diagnostics(&mut reader);
        assert_eq!(message, "\u{fffd}".repeat(512));
        assert!(reader.is_empty());
    }

    #[test]
    fn folder_cancellation_carries_the_request_id() {
        let reply = serde_json::to_value(FolderReply { id: 7, path: None }).unwrap();
        assert_eq!(reply, serde_json::json!({"id": 7, "path": null}));
    }
}
