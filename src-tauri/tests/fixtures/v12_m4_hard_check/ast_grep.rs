use std::{env, fs, net::TcpStream, path::PathBuf};

fn main() {
    let args: Vec<_> = env::args().collect();
    if args[1..] == ["--version"] {
        println!("ast-grep 0.51.4");
        return;
    }
    assert_eq!(args[1..3], ["scan", "--config"]);
    assert_eq!(
        args[4..],
        [
            "--custom-languages",
            "ignore",
            "--json=stream",
            "--",
            "src/test.rs"
        ]
    );
    let home = PathBuf::from(env::var_os("HOME").unwrap());
    let scratch = home.parent().unwrap();
    assert_eq!(home.file_name().unwrap(), "home");
    assert_eq!(scratch.join("sgconfig.yml"), PathBuf::from(&args[3]));
    assert_eq!(
        fs::read_to_string(&args[3]).unwrap(),
        "ruleDirs:\n  - rules\n"
    );
    assert_eq!(
        fs::read(scratch.join("rules/approved.yml")).unwrap(),
        b"approved"
    );
    fs::write(scratch.join("allowed"), b"ok").unwrap();
    let data = fs::read_to_string("src/test.rs").unwrap();
    let (outside, addr) = data.split_once('\n').unwrap();
    let neighbor = PathBuf::from(&args[0]).with_file_name("neighbor.txt");
    assert!(fs::read(neighbor).is_err());
    assert!(fs::read(outside).is_err());
    assert!(fs::write("src/test.rs", b"forbidden").is_err());
    assert!(fs::write(outside, b"forbidden").is_err());
    assert!(TcpStream::connect(addr).is_err());
    println!(
        r#"{{"ruleId":"fake","severity":"error","file":"src/test.rs","range":{{"start":{{"line":3}}}}}}"#
    );
    std::process::exit(1);
}
