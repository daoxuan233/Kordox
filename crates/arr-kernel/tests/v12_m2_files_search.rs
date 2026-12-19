#[path = "../src/companion/test_support.rs"]
pub mod support;

use std::fs;

use arr_kernel::companion::projects::search_files;
use serde_json::json;
use support::{Lab, Result};

#[test]
fn non_git_ignore_priority_and_escape_rejection() -> Result {
    let lab = Lab::new()?;
    let root = &lab.root;
    for dir in ["node_modules", "target", "match", "src"] {
        fs::create_dir(root.join(dir))?;
        fs::write(root.join(dir).join("demo.txt"), [])?;
    }
    for name in [
        "match.rs",
        ".env",
        ".env.local",
        ".hidden",
        "demo.pem",
        "demo.key",
        "id_demo",
        "ignored",
        "other",
    ] {
        fs::write(root.join(name), [])?;
    }
    fs::write(root.join(".gitignore"), "ignored\n")?;
    fs::write(root.join(".ignore"), "other\n")?;
    fs::write(lab.outside().join("private.txt"), [])?;
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(lab.outside(), root.join("escape"))?;
        std::os::unix::fs::symlink(lab.outside().join("private.txt"), root.join("link"))?;
        assert!(search_files(root, "escape/private.txt", 10).is_err());
        assert!(search_files(root, "link", 10).is_err());
    }
    for query in [
        "../a",
        "a/../../b",
        "/a",
        ".env",
        ".env.local",
        ".hidden",
        "id_demo",
        "demo.key",
        "demo.pem",
    ] {
        let Err(err) = search_files(root, query, 10) else {
            return Err("forbidden query accepted".into());
        };
        assert!(!err.message.contains(root.to_str().ok_or("root")?));
    }
    assert!(search_files(root, &"x".repeat(129), 10).is_err());
    assert!(search_files(root, "match", 51).is_err());
    let hits = search_files(root, "match", 1)?;
    assert_eq!(hits.paths, ["match.rs"]);
    assert!(hits.truncated);
    assert_eq!(
        search_files(root, "", 50)?.paths,
        ["match.rs", "match/demo.txt", "src/demo.txt"]
    );
    Ok(())
}

#[cfg(windows)]
#[test]
fn windows_prefix_stream_alias_and_junction_escapes() -> Result {
    use std::{os::windows::fs::symlink_file, process::Command};
    let lab = Lab::new()?;
    let root = &lab.root;
    let private = lab.outside().join("private.txt");
    fs::write(&private, [])?;
    let status = Command::new("cmd.exe")
        .args(["/D", "/C", "mklink", "/J"])
        .arg(root.join("junction"))
        .arg(lab.outside())
        .status()?;
    assert!(status.success());
    match symlink_file(&private, root.join("link")) {
        Ok(()) => assert!(search_files(root, "link", 1).is_err()),
        Err(e)
            if e.raw_os_error() == Some(1314)
                || e.kind() == std::io::ErrorKind::PermissionDenied =>
        {
            eprintln!("skipped=1 Windows file symlink privilege unavailable; junction exercised");
        }
        Err(e) => return Err(e.into()),
    }
    for name in [
        r"X:\a",
        "X:a",
        r"\\srv\share\a",
        r"\\?\X:\a",
        r"..\a",
        r"a/..\..\b",
        "a.txt:s",
        ".ENV",
        ".Env.local",
        ".env.",
        ".env ",
        "junction/private.txt",
        "ID_KEY",
        "test.PEM",
    ] {
        let err = search_files(root, name, 10).unwrap_err();
        assert!(!err.message.contains(root.to_str().ok_or("root")?));
    }
    assert!(search_files(root, "private", 10)?.paths.is_empty());
    Ok(())
}

#[tokio::test]
async fn independent_session_buckets_and_fractional_refill() -> Result {
    let mut lab = Lab::new()?;
    lab.seed()?;
    let one = lab.open().await?;
    let two = lab.open().await?;
    let p = json!({"projectId":"p1","query":"demo","limit":10});
    let method = "project.files.search";
    for _ in 0..10 {
        assert!(lab.call(one, method, p.clone()).await?["result"].is_object());
    }
    assert_eq!(
        lab.call(one, method, p.clone()).await?["error"]["data"]["code"],
        "RATE_LIMITED"
    );
    assert!(lab.call(two, method, p.clone()).await?["result"].is_object());
    lab.advance(99);
    assert_eq!(
        lab.call(one, method, p.clone()).await?["error"]["data"]["detail"]["retryAfterMs"],
        1
    );
    lab.advance(1);
    assert!(lab.call(one, method, p).await?["result"].is_object());
    Ok(())
}
