//! Runtime selection: `runtimes/current` vs the bundled seed, higher version wins.

use std::cmp::Ordering;
use std::fs;
use std::path::{Path, PathBuf};

/// `^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$` without a regex engine.
pub fn valid_version(s: &str) -> bool {
    let (core, suffix) = match s.split_once('-') {
        Some((c, rest)) => (c, Some(rest)),
        None => (s, None),
    };
    let mut parts = core.split('.');
    for _ in 0..3 {
        match parts.next() {
            Some(p) if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) => {}
            _ => return false,
        }
    }
    if parts.next().is_some() {
        return false;
    }
    match suffix {
        None => true,
        Some(rest) => {
            !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.')
        }
    }
}

fn numeric_parts(version: &str) -> Vec<u64> {
    let core = version.split(['-', '+']).next().unwrap_or("");
    core.split('.')
        .map(|p| p.parse::<u64>().unwrap_or(0))
        .collect()
}

/// Same rule as `compareVersions` in rudderd/src/update-check.ts: numeric segments only.
pub fn compare_versions(a: &str, b: &str) -> Ordering {
    let (x, y) = (numeric_parts(a), numeric_parts(b));
    for i in 0..x.len().max(y.len()) {
        let ord = x
            .get(i)
            .copied()
            .unwrap_or(0)
            .cmp(&y.get(i).copied().unwrap_or(0));
        if ord != Ordering::Equal {
            return ord;
        }
    }
    Ordering::Equal
}

/// First line of a pointer file, trimmed. A torn or hand-edited pointer reads as `None`.
pub fn read_pointer(runtimes: &Path, name: &str) -> Option<String> {
    let text = fs::read_to_string(runtimes.join(name)).ok()?;
    let line = text.lines().next()?.trim();
    valid_version(line).then(|| line.to_string())
}

fn binary_name() -> &'static str {
    if cfg!(windows) {
        "rudder.exe"
    } else {
        "rudder"
    }
}

/// `runtimes/<v>/rudder(.exe)` as a canonical path that must stay inside `runtimes`.
pub fn runtime_binary(runtimes: &Path, version: &str) -> Option<PathBuf> {
    if !valid_version(version) {
        return None;
    }
    let canon = runtimes
        .join(version)
        .join(binary_name())
        .canonicalize()
        .ok()?;
    let root = runtimes.canonicalize().ok()?;
    if !canon.starts_with(&root) {
        return None;
    }
    let meta = fs::metadata(&canon).ok()?;
    if !meta.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    Some(canon)
}

#[derive(Debug, PartialEq, Clone, Copy)]
pub enum Source {
    Current,
    Seed,
}

#[derive(Debug)]
pub struct Choice {
    pub path: PathBuf,
    pub version: String,
    pub source: Source,
}

#[derive(Debug, Clone)]
pub struct Seed {
    pub path: PathBuf,
    pub version: String,
}

impl Seed {
    pub fn to_choice(&self) -> Choice {
        Choice {
            path: self.path.clone(),
            version: self.version.clone(),
            source: Source::Seed,
        }
    }
}

/// `current` against the seed; the higher version wins, a tie goes to `current`.
#[cfg_attr(not(test), allow(dead_code))]
pub fn choose(runtimes: &Path, seed: Option<&Seed>) -> Option<Choice> {
    choose_for_db_epoch(runtimes, seed, 0)
}

/// Selects a compatible runtime whose `schema_epoch >= required_epoch`.
pub fn choose_for_db_epoch(runtimes: &Path, seed: Option<&Seed>, required_epoch: u64) -> Option<Choice> {
    let current = read_pointer(runtimes, "current").and_then(|version| {
        let path = runtime_binary(runtimes, &version)?;
        let epoch = crate::boots::runtime_schema_epoch(runtimes, &version);
        (epoch >= required_epoch).then_some(Choice {
            path,
            version,
            source: Source::Current,
        })
    });
    let compatible_seed = seed.filter(|s| crate::boots::seed_schema_epoch(&s.path) >= required_epoch);
    match (current, compatible_seed) {
        (Some(c), Some(s)) if compare_versions(&s.version, &c.version) == Ordering::Greater => {
            Some(s.to_choice())
        }
        (Some(c), _) => Some(c),
        (None, Some(s)) => Some(s.to_choice()),
        (None, None) => None,
    }
}

#[cfg(test)]
pub(crate) mod testutil {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU32, Ordering};

    static N: AtomicU32 = AtomicU32::new(0);

    pub fn fixture(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "rudder-launcher-test-{}-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst),
            tag
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Installs `runtimes/<v>/rudder` as an executable stub.
    pub fn install_runtime(runtimes: &std::path::Path, version: &str) {
        let dir = runtimes.join(version);
        std::fs::create_dir_all(&dir).unwrap();
        let bin = dir.join(if cfg!(windows) {
            "rudder.exe"
        } else {
            "rudder"
        });
        std::fs::write(&bin, b"#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    pub fn seed_at(root: &std::path::Path, version: &str) -> super::Seed {
        let path = root.join("seed-rudder");
        std::fs::write(&path, b"#!/bin/sh\n").unwrap();
        super::Seed {
            path,
            version: version.to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testutil::*;
    use super::*;
    use std::cmp::Ordering::{Equal, Greater};

    #[test]
    fn version_matcher() {
        assert!(valid_version("1.2.0"));
        assert!(valid_version("1.2.0-rc.1"));
        assert!(!valid_version("1.2"));
        assert!(!valid_version("1.2."));
        assert!(!valid_version("../1.2.0"));
        assert!(!valid_version("1.2.0\n"));
        assert!(!valid_version("1.2.0-"));
        assert!(!valid_version("1.2.0.4"));
        assert!(!valid_version("1.2.0-a/b"));
    }

    #[test]
    fn compare_ignores_suffix() {
        assert_eq!(compare_versions("1.10.0", "1.9.9"), Greater);
        assert_eq!(compare_versions("1.2.0-rc.1", "1.2.0"), Equal);
    }

    #[test]
    fn seed_wins_when_newer_than_current() {
        let root = fixture("seed-newer");
        let rt = root.join("runtimes");
        install_runtime(&rt, "1.2.0");
        std::fs::write(rt.join("current"), "1.2.0\n").unwrap();
        let seed = seed_at(&root, "1.3.0");
        let c = choose(&rt, Some(&seed)).unwrap();
        assert_eq!(c.source, Source::Seed);
        assert_eq!(c.version, "1.3.0");
    }

    #[test]
    fn current_wins_on_tie_and_when_newer() {
        let root = fixture("current-wins");
        let rt = root.join("runtimes");
        install_runtime(&rt, "1.2.0");
        std::fs::write(rt.join("current"), "1.2.0").unwrap();
        let tie = seed_at(&root, "1.2.0");
        assert_eq!(choose(&rt, Some(&tie)).unwrap().source, Source::Current);
        let older = seed_at(&root, "1.1.0");
        assert_eq!(choose(&rt, Some(&older)).unwrap().source, Source::Current);
        assert!(choose(&rt, None).is_some());
    }

    #[cfg(unix)]
    #[test]
    fn pointer_escaping_runtimes_is_ignored() {
        let root = fixture("escape");
        let rt = root.join("runtimes");
        std::fs::create_dir_all(rt.join("1.2.0")).unwrap();
        std::os::unix::fs::symlink("/bin/sh", rt.join("1.2.0").join("rudder")).unwrap();
        std::fs::write(rt.join("current"), "1.2.0").unwrap();
        let seed = seed_at(&root, "1.0.0");
        let c = choose(&rt, Some(&seed)).unwrap();
        assert_eq!(c.source, Source::Seed);
        assert!(runtime_binary(&rt, "1.2.0").is_none());
    }

    #[test]
    fn torn_pointer_falls_back_to_seed() {
        let root = fixture("torn");
        let rt = root.join("runtimes");
        install_runtime(&rt, "1.2.0");
        std::fs::write(rt.join("current"), "1.2.").unwrap();
        let seed = seed_at(&root, "1.0.0");
        assert_eq!(choose(&rt, Some(&seed)).unwrap().source, Source::Seed);
        std::fs::write(rt.join("current"), "").unwrap();
        assert_eq!(choose(&rt, Some(&seed)).unwrap().source, Source::Seed);
    }

    #[test]
    fn missing_binary_falls_back_to_seed() {
        let root = fixture("missing");
        let rt = root.join("runtimes");
        std::fs::create_dir_all(&rt).unwrap();
        std::fs::write(rt.join("current"), "1.2.0").unwrap();
        let seed = seed_at(&root, "1.0.0");
        assert_eq!(choose(&rt, Some(&seed)).unwrap().source, Source::Seed);
        assert!(choose(&rt, None).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn non_executable_binary_is_ignored() {
        use std::os::unix::fs::PermissionsExt;
        let root = fixture("noexec");
        let rt = root.join("runtimes");
        install_runtime(&rt, "1.2.0");
        let bin = rt.join("1.2.0").join("rudder");
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(runtime_binary(&rt, "1.2.0").is_none());
    }

    #[test]
    fn choose_for_db_epoch_rejects_incompatible_current_and_seed() {
        let root = fixture("epoch-guard");
        let rt = root.join("runtimes");
        install_runtime(&rt, "1.2.0");
        std::fs::write(rt.join("current"), "1.2.0\n").unwrap();
        std::fs::write(rt.join("1.2.0/runtime.json"), "{\"schemaEpoch\":0}").unwrap();
        let old_seed = seed_at(&root, "1.3.0");
        assert!(choose_for_db_epoch(&rt, Some(&old_seed), 1).is_none());

        install_runtime(&rt, "2.0.0");
        std::fs::write(rt.join("current"), "2.0.0\n").unwrap();
        std::fs::write(rt.join("2.0.0/runtime.json"), "{\"schemaEpoch\":1}").unwrap();
        let picked = choose_for_db_epoch(&rt, Some(&old_seed), 1).unwrap();
        assert_eq!(picked.version, "2.0.0");
        assert_eq!(picked.source, Source::Current);

        std::fs::write(root.join(".schema-epoch"), "2\n").unwrap();
        let picked_seed = choose_for_db_epoch(&rt, Some(&old_seed), 2).unwrap();
        assert_eq!(picked_seed.source, Source::Seed);
    }
}
