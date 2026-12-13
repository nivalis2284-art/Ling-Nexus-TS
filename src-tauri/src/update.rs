use sha2::{Digest, Sha256};
use std::{fs::File, io, os::windows::fs::OpenOptionsExt, process::Command};

fn verify(mut input: impl io::Read, expected: &str) -> io::Result<()> {
    let mut hash = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        let count = input.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    let actual: String = hash
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    if actual != expected {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "SHA-256 校验失败",
        ));
    }
    Ok(())
}

pub fn launch(path: &str, expected: &str) -> io::Result<()> {
    // Keep the verified executable open without write/delete sharing through CreateProcess.
    let installer = File::options().read(true).share_mode(1).open(path)?;
    verify(&installer, expected)?;
    Command::new(path)
        .current_dir(std::env::temp_dir())
        .args(["/UPDATE", "/P", "/R"])
        .spawn()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_a_modified_installer() {
        let expected = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert!(verify(&b"abc"[..], expected).is_ok());
        assert!(verify(&b"abd"[..], expected).is_err());
    }
}
