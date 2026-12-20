//! rudder-launcher: picks `runtimes/current` or the bundled seed, counts crash-looping starts and
//! rolls back, then hands over to the chosen runtime. No dependencies, no panics on I/O errors.

mod boots;
mod home;
mod select;

#[cfg(unix)]
mod exec_unix;
#[cfg(windows)]
mod exec_windows;

use select::{Choice, Source};
use std::ffi::OsString;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

const NO_RUNTIME: i32 = 69;

fn env_var(key: &str) -> Option<String> {
    std::env::var(key).ok()
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Leftover from a Windows launcher-copy refresh; the running copy could not be replaced in place.
fn remove_stale_copy(exe: &Path) {
    let mut old = exe.as_os_str().to_owned();
    old.push(".old");
    let _ = std::fs::remove_file(old);
}

fn main() {
    let args: Vec<OsString> = std::env::args_os().collect();
    let rest: Vec<OsString> = args.iter().skip(1).cloned().collect();
    if rest.first().is_some_and(|a| a == "--launcher-version") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return;
    }

    let exe = std::env::current_exe()
        .unwrap_or_else(|_| args.first().map(Into::into).unwrap_or_default());
    remove_stale_copy(&exe);
    let home_dir = home::rudder_home(&env_var);
    let runtimes = home_dir.join("runtimes");
    let seed = home::seed(&exe, &env_var);

    let service_mode = rest.is_empty() || rest[0] == "run";
    let force_seed = rest.first().is_some_and(|a| a == "uninstall");

    let choice: Option<Choice> = if force_seed {
        seed.as_ref()
            .map(|s| s.to_choice())
            .or_else(|| select::choose(&runtimes, None))
    } else {
        select::choose(&runtimes, seed.as_ref())
    };
    let Some(choice) = choice else {
        eprintln!(
            "rudder-launcher: no runtime found under {} and no bundled seed next to {}",
            runtimes.display(),
            exe.display()
        );
        std::process::exit(NO_RUNTIME);
    };

    let choice = if service_mode {
        match boots::on_service_start(&runtimes, &home_dir, choice, seed.as_ref(), now_ms()) {
            boots::Decision::Run(c) => c,
            boots::Decision::RolledBack { bad, to } => {
                eprintln!(
                    "rudder-launcher: {bad} keeps crashing, falling back to {}",
                    to.version
                );
                to
            }
        }
    } else {
        choice
    };

    let mut envs: Vec<(&str, OsString)> = vec![
        ("RUDDER_LAUNCHER", exe.clone().into_os_string()),
        ("RUDDER_LAUNCHER_ABI", "1".into()),
        (
            "RUDDER_RUNTIME_SOURCE",
            if choice.source == Source::Seed {
                "seed"
            } else {
                "current"
            }
            .into(),
        ),
    ];
    if let Some(s) = &seed {
        envs.push(("RUDDER_LAUNCHER_SEED", s.path.clone().into_os_string()));
    }
    let arg0 = args.first().cloned().unwrap_or_default();

    #[cfg(unix)]
    let code = exec_unix::run(&choice.path, &arg0, &rest, &envs);
    #[cfg(windows)]
    let code = exec_windows::run(&choice.path, &arg0, &rest, &envs);
    std::process::exit(code);
}
