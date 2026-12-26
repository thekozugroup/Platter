//! A single read of the configured Minecraft Java query allocation.
//! Read one bounded JSON request from the API. No shell, environment, DNS,
//! password or file access. Never send commands or listen for new clients.
mod protocol;

use protocol::{Basic, Full};
use serde::{Deserialize, Serialize};
use std::io::{self, Read};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket};
use std::time::{Duration, Instant};

const HANDSHAKE: u8 = 9;
const STATUS: u8 = 0;
const MAX_INPUT: u64 = 1024;
const SESSION_MASK: u32 = 0x0f0f0f0f;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request {
    host: IpAddr,
    port: u16,
    full: bool,
    session: u32,
    timeout_ms: u64,
    deny_loopback: bool,
}

impl Request {
    fn target(&self) -> Result<SocketAddr> {
        let host = self.host.to_canonical();
        if self.port == 0
            || self.session & !SESSION_MASK != 0
            || !(1..=5000).contains(&self.timeout_ms)
            || host.is_unspecified()
            || host.is_multicast()
            || host == IpAddr::V4(Ipv4Addr::BROADCAST)
            || self.deny_loopback && host.is_loopback()
        {
            return Err(Failure::Unreachable);
        }
        Ok(SocketAddr::new(host, self.port))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Failure {
    Malformed,
    Timeout,
    Unreachable,
}
type Result<T> = std::result::Result<T, Failure>;

impl From<io::Error> for Failure {
    fn from(err: io::Error) -> Self {
        match err.kind() {
            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut => Self::Timeout,
            _ => Self::Unreachable,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Report {
    Basic { stat: Basic },
    Full { stat: Full },
    Unavailable { reason: Failure },
}

#[derive(Serialize)]
struct Envelope {
    ok: bool,
    data: Report,
}

fn remaining(deadline: Instant) -> Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
        .ok_or(Failure::Timeout)
}

// The connected socket filters unrelated addresses and keeps the same
// client port across both packets. The Java server associates its challenge
// with that exact endpoint. Delayed packets still need a matching request ID.
fn exchange<'a>(
    socket: &UdpSocket,
    packet: &[u8],
    response: &'a mut [u8],
    deadline: Instant,
) -> Result<&'a [u8]> {
    socket.set_write_timeout(Some(remaining(deadline)?))?;
    if socket.send(packet)? != packet.len() {
        return Err(Failure::Unreachable);
    }
    for _ in 0..8 {
        socket.set_read_timeout(Some(remaining(deadline)?))?;
        let bytes = socket.recv(response)?;
        if bytes < 5 {
            return Err(Failure::Malformed);
        }
        if response[..5] == packet[2..7] {
            return Ok(&response[5..bytes]);
        }
    }
    Err(Failure::Malformed)
}

fn query(request: Request) -> Result<Report> {
    let target = request.target()?;
    let deadline = Instant::now() + Duration::from_millis(request.timeout_ms);
    let bind: IpAddr = match target {
        SocketAddr::V4(_) => Ipv4Addr::UNSPECIFIED.into(),
        SocketAddr::V6(_) => Ipv6Addr::UNSPECIFIED.into(),
    };
    let socket = UdpSocket::bind(SocketAddr::new(bind, 0))?;
    socket.connect(target)?;
    let mut packet = [0_u8; 15];
    packet[..3].copy_from_slice(&[0xfe, 0xfd, HANDSHAKE]);
    packet[3..7].copy_from_slice(&request.session.to_be_bytes());
    let mut response = vec![0; 65536];
    let challenge = protocol::challenge(exchange(&socket, &packet[..7], &mut response, deadline)?)?;

    packet[2] = STATUS;
    packet[7..11].copy_from_slice(&challenge.to_be_bytes());
    // Four trailing zero bytes request the player list. The count-only
    // path never asks for names, plugin details or a full response.
    if request.full {
        let data = exchange(&socket, &packet, &mut response, deadline)?;
        Ok(Report::Full {
            stat: protocol::full(data)?,
        })
    } else {
        let data = exchange(&socket, &packet[..11], &mut response, deadline)?;
        Ok(Report::Basic {
            stat: protocol::basic(data)?,
        })
    }
}

fn read_request(input: impl Read) -> Result<Request> {
    let mut bytes = Vec::new();
    input.take(MAX_INPUT + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_INPUT {
        return Err(Failure::Malformed);
    }
    serde_json::from_slice(&bytes).map_err(|_| Failure::Malformed)
}

fn main() {
    let data = read_request(io::stdin().lock())
        .and_then(query)
        .unwrap_or_else(|reason| Report::Unavailable { reason });
    // A missing answer is an ordinary observation. Never reflect addresses,
    // raw datagrams or system diagnostics in a failure.
    let _ = serde_json::to_writer(io::stdout().lock(), &Envelope { ok: true, data });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Request {
        Request {
            host: Ipv4Addr::LOCALHOST.into(),
            port: 25565,
            full: false,
            session: 0x0a000501,
            timeout_ms: 1000,
            deny_loopback: false,
        }
    }

    #[test]
    fn validates_the_endpoint_including_mapped_loopback() {
        let mut request = sample();
        assert_eq!(request.target().unwrap().port(), 25565);
        request.deny_loopback = true;
        for address in [
            "::1",
            "::ffff:127.1.2.3",
            "127.0.0.2",
            "0.0.0.0",
            "::",
            "255.255.255.255",
            "ff02::1",
            "224.0.0.1",
        ] {
            request.host = address.parse().unwrap();
            assert_eq!(request.target(), Err(Failure::Unreachable));
        }
        request.host = "192.0.2.1".parse().unwrap();
        assert!(request.target().is_ok());
    }

    #[test]
    fn rejects_invalid_commands_before_opening_a_socket() {
        for invalid in [
            Request {
                session: 0x10,
                ..sample()
            },
            Request {
                timeout_ms: 0,
                ..sample()
            },
            Request {
                timeout_ms: 5001,
                ..sample()
            },
            Request {
                port: 0,
                ..sample()
            },
        ] {
            assert!(invalid.target().is_err());
        }
        let valid = r#"{"host":"127.0.0.1","port":25565,"full":false,"session":0,"timeoutMs":5000,"denyLoopback":false}"#;
        assert!(read_request(valid.as_bytes()).is_ok());
        for bad in [
            valid.replace("127.0.0.1", "localhost"),
            valid.replace("{", r#"{"other":1,"#),
            valid.replace("{", r#"{"port":1000,"#),
            valid.to_owned() + &" ".repeat(1024),
        ] {
            assert!(read_request(bad.as_bytes()).is_err());
        }
    }
}
