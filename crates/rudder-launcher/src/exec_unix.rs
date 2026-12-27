use std::ffi::OsString;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::Command;

/// Replaces this process; only returns (as an exit code) when exec itself failed.
pub fn run(program: &Path, arg0: &OsString, args: &[OsString], envs: &[(&str, OsString)]) -> i32 {
    let mut cmd = Command::new(program);
    cmd.arg0(arg0).args(args);
    for (k, v) in envs {
        cmd.env(k, v);
    }
    let err = cmd.exec();
    eprintln!("rudder-launcher: cannot start {}: {err}", program.display());
    126
}
