//! Crash-loop bookkeeping and rollback. Every I/O failure is logged and then ignored:
//! the launcher must always end up running something.

use crate::select::{Choice, Seed, Source, read_pointer, runtime_binary, valid_version};
use std::fs;
use std::io::Write;
use std::path::Path;

pub const WINDOW_MS: u64 = 120_000;
const ROLLBACK_AT: usize = 2;

#[derive(Debug)]
pub enum Decision {
    Run(Choice),
    RolledBack { bad: String, to: Choice },
}

fn warn(msg: &str) {
    eprintln!("rudder-launcher: {msg}");
}

/// Temp file in the same directory, then rename: readers see the old or the new content only.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let tmp = dir.join(format!(".{name}.tmp.{}", std::process::id()));
    let result = (|| {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn read_boots(runtimes: &Path, version: &str) -> Vec<u64> {
    let Ok(text) = fs::read_to_string(runtimes.join("boots.json")) else {
        return Vec::new();
    };
    let Some(v) = text
        .split("\"version\":\"")
        .nth(1)
        .and_then(|r| r.split('"').next())
    else {
        return Vec::new();
    };
    if v != version {
        return Vec::new();
    }
    let Some(list) = text
        .split("\"starts\":[")
        .nth(1)
        .and_then(|r| r.split(']').next())
    else {
        return Vec::new();
    };
    list.split(',')
        .filter_map(|n| n.trim().parse::<u64>().ok())
        .collect()
}

fn write_boots(runtimes: &Path, version: &str, starts: &[u64]) {
    let list: Vec<String> = starts.iter().map(u64::to_string).collect();
    let body = format!(
        "{{\"version\":\"{version}\",\"starts\":[{}]}}",
        list.join(",")
    );
    if let Err(e) = write_atomic(&runtimes.join("boots.json"), body.as_bytes()) {
        warn(&format!("cannot write boots.json: {e}"));
    }
}

/// Reads the integer right after `"schemaEpoch":`; anything else counts as 0.
pub fn schema_epoch(runtime_json: &str) -> u64 {
    let Some(rest) = runtime_json.split("\"schemaEpoch\"").nth(1) else {
        return 0;
    };
    let rest = rest.trim_start();
    let Some(rest) = rest.strip_prefix(':') else {
        return 0;
    };
    let digits: String = rest
        .trim_start()
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    digits.parse().unwrap_or(0)
}

pub(crate) fn db_epoch(home: &Path) -> u64 {
    fs::read_to_string(home.join("update").join("db-epoch"))
        .ok()
        .and_then(|t| t.lines().next().and_then(|l| l.trim().parse().ok()))
        .unwrap_or(0)
}

pub(crate) fn runtime_schema_epoch(runtimes: &Path, version: &str) -> u64 {
    fs::read_to_string(runtimes.join(version).join("runtime.json"))
        .map(|t| schema_epoch(&t))
        .unwrap_or(0)
}

pub(crate) fn seed_schema_epoch(seed_path: &Path) -> u64 {
    let Some(dir) = seed_path.parent() else {
        return 0;
    };
    if let Ok(text) = fs::read_to_string(dir.join("runtime.json")) {
        return schema_epoch(&text);
    }
    if let Ok(text) = fs::read_to_string(dir.join(".schema-epoch")) {
        return text
            .lines()
            .next()
            .and_then(|line| line.trim().parse().ok())
            .unwrap_or(0);
    }
    0
}

enum RollbackLookup {
    Target(Choice),
    IncompatibleEpoch,
    None,
}

/// Where a rollback would land: `previous` when usable and schema-compatible, else compatible `seed` (D7).
fn rollback_target(
    runtimes: &Path,
    bad: &str,
    seed: Option<&Seed>,
    required_epoch: u64,
) -> RollbackLookup {
    let mut saw_incompatible = false;
    if let Some(prev) = read_pointer(runtimes, "previous")
        && prev != bad
        && let Some(path) = runtime_binary(runtimes, &prev)
    {
        if runtime_schema_epoch(runtimes, &prev) >= required_epoch {
            return RollbackLookup::Target(Choice {
                path,
                version: prev,
                source: Source::Current,
            });
        }
        saw_incompatible = true;
    }
    if let Some(s) = seed.filter(|s| s.version != bad && valid_version(&s.version)) {
        if seed_schema_epoch(&s.path) >= required_epoch {
            return RollbackLookup::Target(s.to_choice());
        }
        saw_incompatible = true;
    }
    if saw_incompatible {
        RollbackLookup::IncompatibleEpoch
    } else {
        RollbackLookup::None
    }
}

pub fn on_service_start(
    runtimes: &Path,
    home: &Path,
    choice: Choice,
    seed: Option<&Seed>,
    now_ms: u64,
) -> Decision {
    if choice.source != Source::Current || runtimes.join(&choice.version).join(".healthy").exists()
    {
        return Decision::Run(choice);
    }
    let mut starts: Vec<u64> = read_boots(runtimes, &choice.version)
        .into_iter()
        .filter(|t| *t <= now_ms && now_ms - *t < WINDOW_MS)
        .collect();

    if starts.len() >= ROLLBACK_AT {
        match rollback_target(runtimes, &choice.version, seed, db_epoch(home)) {
            RollbackLookup::Target(target) => {
                return roll_back(runtimes, choice, target, now_ms);
            }
            RollbackLookup::IncompatibleEpoch => {
                warn("rollback skipped: database schema is newer than available rollback runtimes");
            }
            RollbackLookup::None => {}
        }
    }
    starts.push(now_ms);
    write_boots(runtimes, &choice.version, &starts);
    Decision::Run(choice)
}

fn roll_back(runtimes: &Path, bad: Choice, target: Choice, now_ms: u64) -> Decision {
    if let Err(e) = write_atomic(&runtimes.join(&bad.version).join(".bad"), b"") {
        warn(&format!("cannot mark {} bad: {e}", bad.version));
    }
    if let Err(e) = write_atomic(
        &runtimes.join("current"),
        format!("{}\n", target.version).as_bytes(),
    ) {
        warn(&format!("cannot move current pointer: {e}"));
        return Decision::Run(bad);
    }
    let record = format!(
        "{{\"from\":\"{}\",\"to\":\"{}\",\"at\":{now_ms}}}",
        bad.version, target.version
    );
    if let Err(e) = write_atomic(&runtimes.join("rollback.json"), record.as_bytes()) {
        warn(&format!("cannot write rollback.json: {e}"));
    }
    let _ = fs::remove_file(runtimes.join("boots.json"));
    Decision::RolledBack {
        bad: bad.version,
        to: target,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::select::choose;
    use crate::select::testutil::*;

    struct Env {
        root: std::path::PathBuf,
        rt: std::path::PathBuf,
    }

    fn setup(tag: &str, current: &str, previous: Option<&str>) -> Env {
        let root = fixture(tag);
        let rt = root.join("runtimes");
        install_runtime(&rt, current);
        fs::write(rt.join("current"), format!("{current}\n")).unwrap();
        if let Some(p) = previous {
            fs::write(rt.join("previous"), format!("{p}\n")).unwrap();
        }
        Env { root, rt }
    }

    fn start(e: &Env, seed: Option<&Seed>, t: u64) -> Decision {
        let c = choose(&e.rt, seed).unwrap();
        on_service_start(&e.rt, &e.root, c, seed, t)
    }

    #[test]
    fn third_start_within_window_rolls_back() {
        let e = setup("rollback", "1.3.0", Some("1.2.0"));
        install_runtime(&e.rt, "1.2.0");
        let t = 1_000_000;
        assert!(matches!(start(&e, None, t), Decision::Run(_)));
        assert!(matches!(start(&e, None, t + 10_000), Decision::Run(_)));
        match start(&e, None, t + 20_000) {
            Decision::RolledBack { bad, to } => {
                assert_eq!(bad, "1.3.0");
                assert_eq!(to.version, "1.2.0");
            }
            other => panic!("expected rollback, got {other:?}"),
        }
        assert!(e.rt.join("1.3.0/.bad").exists());
        assert_eq!(
            fs::read_to_string(e.rt.join("current")).unwrap().trim(),
            "1.2.0"
        );
        let rec = fs::read_to_string(e.rt.join("rollback.json")).unwrap();
        assert!(
            rec.contains("\"from\":\"1.3.0\"") && rec.contains("\"to\":\"1.2.0\""),
            "{rec}"
        );
        assert!(!e.rt.join("boots.json").exists());
    }

    #[test]
    fn starts_outside_window_do_not_count() {
        let e = setup("window", "1.3.0", Some("1.2.0"));
        install_runtime(&e.rt, "1.2.0");
        let t = 1_000_000;
        for dt in [0, 130_000, 140_000] {
            assert!(matches!(start(&e, None, t + dt), Decision::Run(_)));
        }
        assert!(!e.rt.join("1.3.0/.bad").exists());
    }

    #[test]
    fn healthy_version_never_rolls_back() {
        let e = setup("healthy", "1.3.0", Some("1.2.0"));
        install_runtime(&e.rt, "1.2.0");
        fs::write(e.rt.join("1.3.0/.healthy"), b"").unwrap();
        for i in 0..5 {
            assert!(matches!(
                start(&e, None, 1_000_000 + i * 1000),
                Decision::Run(_)
            ));
        }
        assert!(!e.rt.join("boots.json").exists());
    }

    #[test]
    fn seed_source_is_not_counted() {
        let e = setup("seedsrc", "1.2.0", None);
        let seed = seed_at(&e.root, "1.3.0");
        for i in 0..5 {
            match start(&e, Some(&seed), 1_000_000 + i * 1000) {
                Decision::Run(c) => assert_eq!(c.source, Source::Seed),
                other => panic!("{other:?}"),
            }
        }
        assert!(!e.rt.join("boots.json").exists());
    }

    #[test]
    fn version_change_resets_counter() {
        let e = setup("reset", "1.3.0", Some("1.2.0"));
        install_runtime(&e.rt, "1.2.0");
        write_boots(&e.rt, "1.2.9", &[1_000_000, 1_001_000]);
        assert!(matches!(start(&e, None, 1_002_000), Decision::Run(_)));
        assert_eq!(read_boots(&e.rt, "1.3.0"), vec![1_002_000]);
    }

    #[test]
    fn rollback_to_missing_previous_falls_back_to_seed() {
        // First upgrade from the seed: previous names the seed version, runtimes/<seed> does not exist.
        let e = setup("missing-prev", "1.3.0", Some("1.1.0"));
        let seed = seed_at(&e.root, "1.1.0");
        let t = 1_000_000;
        assert!(matches!(start(&e, Some(&seed), t), Decision::Run(_)));
        assert!(matches!(start(&e, Some(&seed), t + 1000), Decision::Run(_)));
        match start(&e, Some(&seed), t + 2000) {
            Decision::RolledBack { bad, to } => {
                assert_eq!(bad, "1.3.0");
                assert_eq!(to.source, Source::Seed);
                assert_eq!(to.path, seed.path);
            }
            other => panic!("expected rollback, got {other:?}"),
        }
        assert!(e.rt.join("1.3.0/.bad").exists());
        assert!(e.rt.join("rollback.json").exists());
        // The pointer now names a version with no binary; the next start must land on the seed.
        let next = choose(&e.rt, Some(&seed)).unwrap();
        assert_eq!(next.source, Source::Seed);
    }

    #[test]
    fn rollback_with_nowhere_to_go_keeps_running() {
        let e = setup("nowhere", "1.3.0", None);
        let t = 1_000_000;
        for i in 0..4 {
            assert!(matches!(start(&e, None, t + i * 1000), Decision::Run(_)));
        }
        assert!(!e.rt.join("1.3.0/.bad").exists());
    }

    #[test]
    fn newer_db_epoch_blocks_rollback() {
        let e = setup("epoch", "1.3.0", Some("1.2.0"));
        install_runtime(&e.rt, "1.2.0");
        fs::write(
            e.rt.join("1.2.0/runtime.json"),
            "{\"version\":\"1.2.0\",\"schemaEpoch\":0}",
        )
        .unwrap();
        fs::create_dir_all(e.root.join("update")).unwrap();
        fs::write(e.root.join("update/db-epoch"), "1\n").unwrap();
        let t = 1_000_000;
        for i in 0..4 {
            match start(&e, None, t + i * 1000) {
                Decision::Run(c) => assert_eq!(c.version, "1.3.0"),
                other => panic!("{other:?}"),
            }
        }
        assert!(!e.rt.join("1.3.0/.bad").exists());
    }

    #[test]
    fn incompatible_previous_falls_through_to_compatible_seed() {
        let e = setup("prev-old-seed-ok", "1.3.0", Some("1.1.0"));
        install_runtime(&e.rt, "1.1.0");
        fs::write(
            e.rt.join("1.1.0/runtime.json"),
            "{\"version\":\"1.1.0\",\"schemaEpoch\":1}",
        )
        .unwrap();
        let seed = seed_at(&e.root, "1.2.0");
        fs::write(
            seed.path.parent().unwrap().join("runtime.json"),
            "{\"version\":\"1.2.0\",\"schemaEpoch\":2}",
        )
        .unwrap();
        fs::create_dir_all(e.root.join("update")).unwrap();
        fs::write(e.root.join("update/db-epoch"), "2\n").unwrap();

        let t = 1_000_000;
        assert!(matches!(start(&e, Some(&seed), t), Decision::Run(_)));
        assert!(matches!(start(&e, Some(&seed), t + 1000), Decision::Run(_)));
        match start(&e, Some(&seed), t + 2000) {
            Decision::RolledBack { bad, to } => {
                assert_eq!(bad, "1.3.0");
                assert_eq!(to.source, Source::Seed);
                assert_eq!(to.version, "1.2.0");
            }
            other => panic!("expected rollback to compatible seed, got {other:?}"),
        }
    }

    #[test]
    fn epoch_scanner_and_atomic_write() {
        assert_eq!(schema_epoch("{\"schemaEpoch\": 7,\"x\":1}"), 7);
        assert_eq!(schema_epoch("{\"schemaEpoch\":\"7\"}"), 0);
        assert_eq!(schema_epoch("{}"), 0);
        let dir = fixture("atomic");
        let p = dir.join("current");
        write_atomic(&p, b"1.0.0\n").unwrap();
        write_atomic(&p, b"1.1.0\n").unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(), "1.1.0\n");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    }
}
