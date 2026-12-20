use std::ffi::OsString;
use std::path::Path;
use std::process::Command;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn SetConsoleCtrlHandler(
        handler: Option<unsafe extern "system" fn(u32) -> i32>,
        add: i32,
    ) -> i32;
}

/// Console control events reach every process on the console. The launcher claims them (returns
/// TRUE) so it stays alive while the child, which shares the console and receives the same event,
/// decides how to react and exits; the launcher then passes that exit code through.
const CTRL_C_EVENT: u32 = 0;
const CTRL_BREAK_EVENT: u32 = 1;

unsafe extern "system" fn on_ctrl(kind: u32) -> i32 {
    i32::from(kind == CTRL_C_EVENT || kind == CTRL_BREAK_EVENT)
}

/// Runs the runtime as a child and passes its exit code through.
pub fn run(program: &Path, _arg0: &OsString, args: &[OsString], envs: &[(&str, OsString)]) -> i32 {
    // Deliberately a real handler, not `SetConsoleCtrlHandler(NULL, TRUE)`: that call sets an
    // "ignore Ctrl+C" flag in the process, and child processes inherit it, so the runtime would
    // never see Ctrl+C either.
    // SAFETY: `on_ctrl` matches PHANDLER_ROUTINE and only inspects its argument.
    unsafe {
        SetConsoleCtrlHandler(Some(on_ctrl), 1);
    }
    let mut cmd = Command::new(program);
    cmd.args(args);
    for (k, v) in envs {
        cmd.env(k, v);
    }
    match cmd.spawn().and_then(|mut child| child.wait()) {
        Ok(status) => status.code().unwrap_or(1),
        Err(err) => {
            eprintln!("rudder-launcher: cannot start {}: {err}", program.display());
            126
        }
    }
}
