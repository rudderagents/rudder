//! Launcher cost on top of a bare exec. Run with:
//! `cargo test -p rudder-launcher --release --test exec_overhead -- --ignored --nocapture`
#![cfg(unix)]

use std::path::PathBuf;
use std::process::Command;
use std::time::Instant;

fn median_ms(mut cmd: impl FnMut(), n: usize) -> f64 {
    let mut samples: Vec<f64> = (0..n)
        .map(|_| {
            let t = Instant::now();
            cmd();
            t.elapsed().as_secs_f64() * 1000.0
        })
        .collect();
    samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
    samples[n / 2]
}

#[test]
#[ignore]
fn launcher_adds_under_ten_ms() {
    let root: PathBuf =
        std::env::temp_dir().join(format!("rudder-launcher-bench-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let rt = root.join("runtimes/9.9.9");
    std::fs::create_dir_all(&rt).unwrap();
    let bin = rt.join("rudder");
    std::fs::copy("/usr/bin/true", &bin).expect("copy /usr/bin/true");
    std::fs::write(root.join("runtimes/current"), "9.9.9\n").unwrap();
    // A healthy marker keeps the bench from tripping crash counting.
    std::fs::write(rt.join(".healthy"), b"").unwrap();

    let launcher = env!("CARGO_BIN_EXE_rudder-launcher");
    let direct = median_ms(
        || {
            Command::new(&bin).status().unwrap();
        },
        50,
    );
    let via = median_ms(
        || {
            Command::new(launcher)
                .env("RUDDER_HOME", &root)
                .status()
                .unwrap();
        },
        50,
    );
    println!(
        "direct median {direct:.2} ms, via launcher {via:.2} ms, overhead {:.2} ms",
        via - direct
    );
    let _ = std::fs::remove_dir_all(&root);
    assert!(
        via - direct < 10.0,
        "launcher overhead {:.2} ms",
        via - direct
    );
}
