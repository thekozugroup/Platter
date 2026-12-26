use std::process::Command;

#[test]
fn never_accepts_a_destination_or_prints_invalid_input() {
    for args in [
        &[][..],
        &["RCON"],
        &["query"],
        &["127.0.0.1:25575"],
        &["rcon", "127.0.0.1"],
        &["rcon", "25575"],
        &["rcon", "--password", "not-a-real-password"],
    ] {
        let output = Command::new(env!("CARGO_BIN_EXE_platter-net"))
            .args(args)
            .output()
            .unwrap();
        assert!(!output.status.success());
        assert!(output.stdout.is_empty());
        assert!(output.stderr.is_empty());
    }
}
