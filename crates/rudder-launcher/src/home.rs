//! `RUDDER_HOME` resolution and seed runtime discovery.

use crate::select::{Seed, valid_version};
use std::path::{Path, PathBuf};

pub type Env<'a> = &'a dyn Fn(&str) -> Option<String>;

fn non_empty(env: Env, key: &str) -> Option<String> {
    env(key).filter(|v| !v.is_empty())
}

fn platform_home_suffix() -> &'static [&'static str] {
    if cfg!(windows) {
        &["AppData", "Local", "Rudder"]
    } else {
        &["Library", "Application Support", "Rudder"]
    }
}

fn join_suffix(base: PathBuf, suffix: &[&str]) -> PathBuf {
    suffix.iter().fold(base, |acc, part| acc.join(part))
}

/// Same rule as rudderd/src/config.ts and platform/index.ts.
/// Returns `None` instead of fabricating a relative path under cwd when no home env var is set.
pub fn rudder_home(env: Env) -> Option<PathBuf> {
    if let Some(home) = non_empty(env, "RUDDER_HOME") {
        return Some(PathBuf::from(home));
    }
    if cfg!(windows) {
        if let Some(local) = non_empty(env, "LOCALAPPDATA")
            && Path::new(&local).is_absolute()
        {
            return Some(PathBuf::from(local).join("Rudder"));
        }
        let profile = non_empty(env, "USERPROFILE")?;
        if !Path::new(&profile).is_absolute() {
            return None;
        }
        return Some(join_suffix(PathBuf::from(profile), platform_home_suffix()));
    }
    let home = non_empty(env, "HOME")?;
    if !Path::new(&home).is_absolute() {
        return None;
    }
    Some(join_suffix(PathBuf::from(home), platform_home_suffix()))
}

/// OS fallback for stripped environments (uses `SHGetKnownFolderPath` on Windows).
pub fn os_rudder_home() -> Option<PathBuf> {
    std::env::home_dir()
        .filter(|p| p.is_absolute())
        .map(|p| join_suffix(p, platform_home_suffix()))
}

fn version_file(seed_path: &Path) -> PathBuf {
    let dir = seed_path.parent().unwrap_or_else(|| Path::new("."));
    dir.join(if cfg!(windows) {
        "version"
    } else {
        "rudder-runtime.version"
    })
}

fn read_seed_version(seed_path: &Path) -> String {
    std::fs::read_to_string(version_file(seed_path))
        .ok()
        .and_then(|t| t.lines().next().map(|l| l.trim().to_string()))
        .filter(|v| valid_version(v))
        .unwrap_or_else(|| "0.0.0".to_string())
}

fn default_seed_path(exe: &Path) -> Option<PathBuf> {
    let dir = exe.parent()?;
    if cfg!(windows) {
        Some(dir.join("runtime").join("rudder.exe"))
    } else {
        Some(dir.parent()?.join("libexec").join("rudder-runtime"))
    }
}

/// `RUDDER_LAUNCHER_SEED` (absolute, existing) first, then the path next to this launcher.
/// The path is never resolved: Scoop's `current` junction must survive version cleanup.
pub fn seed(self_exe: &Path, env: Env) -> Option<Seed> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(p) = non_empty(env, "RUDDER_LAUNCHER_SEED") {
        let p = PathBuf::from(p);
        if p.is_absolute() && p.is_file() {
            candidates.push(p);
        }
    }
    candidates.extend(default_seed_path(self_exe));
    // A package-manager symlink (Homebrew bin/rudder) only points at the real layout once resolved.
    if let Ok(real) = self_exe.canonicalize() {
        candidates.extend(default_seed_path(&real));
    }
    candidates
        .into_iter()
        .find(|p| p.is_file())
        .map(|path| Seed {
            version: read_seed_version(&path),
            path,
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::select::testutil::fixture;
    use std::collections::HashMap;

    fn env_of(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> + use<> {
        let map: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |k| map.get(k).cloned()
    }

    #[test]
    fn rudder_home_env_first_then_platform_default() {
        assert_eq!(
            rudder_home(&env_of(&[("RUDDER_HOME", "/x/y")])),
            Some(PathBuf::from("/x/y"))
        );
        assert_eq!(rudder_home(&env_of(&[])), None);
        if cfg!(windows) {
            let e = env_of(&[("LOCALAPPDATA", r"C:\Users\a\AppData\Local")]);
            assert_eq!(
                rudder_home(&e),
                Some(PathBuf::from(r"C:\Users\a\AppData\Local").join("Rudder"))
            );
            let e = env_of(&[("LOCALAPPDATA", "relative"), ("USERPROFILE", r"C:\Users\a")]);
            assert_eq!(
                rudder_home(&e),
                Some(
                    PathBuf::from(r"C:\Users\a")
                        .join("AppData")
                        .join("Local")
                        .join("Rudder")
                )
            );
            assert_eq!(rudder_home(&env_of(&[("USERPROFILE", "relative")])), None);
        } else {
            let e = env_of(&[("HOME", "/Users/a")]);
            assert_eq!(
                rudder_home(&e),
                Some(PathBuf::from("/Users/a/Library/Application Support/Rudder"))
            );
            assert_eq!(rudder_home(&env_of(&[("HOME", "relative")])), None);
        }
    }

    #[cfg(unix)]
    #[test]
    fn seed_env_override_must_exist() {
        let root = fixture("seed-env");
        std::fs::create_dir_all(root.join("bin")).unwrap();
        std::fs::create_dir_all(root.join("libexec")).unwrap();
        std::fs::write(root.join("bin/rudder"), b"x").unwrap();
        std::fs::write(root.join("libexec/rudder-runtime"), b"x").unwrap();
        std::fs::write(root.join("libexec/rudder-runtime.version"), "1.4.0\n").unwrap();
        let exe = root.join("bin/rudder");

        let missing = env_of(&[("RUDDER_LAUNCHER_SEED", "/definitely/not/here")]);
        let s = seed(&exe, &missing).unwrap();
        assert_eq!(s.path, root.join("libexec/rudder-runtime"));
        assert_eq!(s.version, "1.4.0");

        let other = root.join("other");
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(other.join("rudder-runtime"), b"x").unwrap();
        let env = env_of(&[(
            "RUDDER_LAUNCHER_SEED",
            other.join("rudder-runtime").to_str().unwrap(),
        )]);
        let s = seed(&exe, &env).unwrap();
        assert_eq!(s.path, other.join("rudder-runtime"));
        assert_eq!(s.version, "0.0.0");
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_launcher_resolves_to_package_layout() {
        let root = fixture("seed-link");
        std::fs::create_dir_all(root.join("pkg/bin")).unwrap();
        std::fs::create_dir_all(root.join("pkg/libexec")).unwrap();
        std::fs::create_dir_all(root.join("prefix/bin")).unwrap();
        std::fs::write(root.join("pkg/bin/rudder"), b"x").unwrap();
        std::fs::write(root.join("pkg/libexec/rudder-runtime"), b"x").unwrap();
        std::os::unix::fs::symlink(root.join("pkg/bin/rudder"), root.join("prefix/bin/rudder"))
            .unwrap();
        let s = seed(&root.join("prefix/bin/rudder"), &env_of(&[])).unwrap();
        assert!(s.path.ends_with("libexec/rudder-runtime"));
    }
}
