//! One attached, non-TTY session inside a managed Minecraft container's
//! network namespace. No listener, DNS, command line address or filesystem.
//! `platter-net rcon` emits PLATTER-RCON/1 and LF after connecting, then
//! relays raw bytes. The API owns framing, authentication and command policy.
//! Never print protocol data, errors or credentials.
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::process::ExitCode;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::thread;
use std::time::Duration;

const READY: &[u8] = b"PLATTER-RCON/1\n";
const IDLE: Duration = Duration::from_secs(60);
const BUFFER: usize = 16 * 1024;
// A 1 MiB application reply still fits if every payload byte carries its
// own 14-byte frame and the sentinel comes separately. Count *all* wire
// bytes, even unsolicited packets that the caller might otherwise ignore.
const MAX_REPLY: usize = 16 * 1024 * 1024;

enum Event {
    Submitted,
    Closed(io::Result<()>),
}

fn forward(
    mut source: impl Read,
    mut sink: impl Write,
    submitted: &AtomicBool,
    activity: Option<&SyncSender<Event>>,
) -> io::Result<()> {
    let mut bytes = [0; BUFFER];
    let mut remaining = 0;
    loop {
        let n = match source.read(&mut bytes) {
            Ok(0) => return Ok(()),
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        if activity.is_some() {
            // Set before writing so even a synchronous reply has a budget.
            // This bit conveys no other data. Grants never accumulate.
            submitted.store(true, Ordering::Relaxed);
        } else {
            if submitted.swap(false, Ordering::Relaxed) {
                remaining = MAX_REPLY;
            }
            remaining = remaining.checked_sub(n).ok_or(io::ErrorKind::InvalidData)?;
        }
        sink.write_all(&bytes[..n])?;
        sink.flush()?;
        if let Some(events) = activity {
            // Coalesce notifications. The queue never carries payload data.
            let _ = events.try_send(Event::Submitted);
        }
    }
}

fn supervise(events: Receiver<Event>, idle: Duration) -> io::Result<()> {
    loop {
        match events.recv_timeout(idle) {
            Ok(Event::Submitted) => {}
            Ok(Event::Closed(result)) => return result,
            Err(_) => return Err(io::ErrorKind::TimedOut.into()),
        }
    }
}

fn relay() -> io::Result<()> {
    // The built-in itzg blueprint always uses the container port, never the
    // published host allocation. No other network target can be selected.
    let endpoint = SocketAddr::from((Ipv4Addr::LOCALHOST, 25575));
    let socket = TcpStream::connect_timeout(&endpoint, Duration::from_secs(2))?;
    socket.set_nodelay(true)?;
    let writer = socket.try_clone()?;
    let (tx, rx) = mpsc::sync_channel(1);
    let input = tx.clone();
    let submitted = Arc::new(AtomicBool::new(false));
    let request = Arc::clone(&submitted);

    thread::Builder::new().spawn(move || {
        let result = forward(io::stdin().lock(), writer, &request, Some(&input));
        let _ = input.send(Event::Closed(result));
    })?;
    thread::Builder::new().spawn(move || {
        let mut output = io::stdout().lock();
        let result = output
            .write_all(READY)
            .and_then(|_| output.flush())
            .and_then(|_| forward(socket, output, &submitted, None));
        let _ = tx.send(Event::Closed(result));
    })?;

    // One process owns one connection. Returning from main closes the other
    // half even if a pipe is blocked. Only caller traffic can renew the lease.
    supervise(rx, IDLE)
}

fn main() -> ExitCode {
    if std::env::args_os().skip(1).eq(["rcon"]) && relay().is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::sync::mpsc::TryRecvError;

    struct Fragments {
        interrupted: bool,
        output: Vec<u8>,
    }
    impl Write for Fragments {
        fn write(&mut self, data: &[u8]) -> io::Result<usize> {
            if !self.interrupted {
                self.interrupted = true;
                return Err(io::ErrorKind::Interrupted.into());
            }
            assert!(data.len() <= BUFFER);
            let n = data.len().min(13);
            self.output.extend_from_slice(&data[..n]);
            Ok(n)
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn forwards_binary_exactly_over_short_writes_with_bounded_notifications() {
        let bytes: Vec<_> = (0..=255).cycle().take(BUFFER * 17 + 19).collect();
        let mut target = Fragments {
            interrupted: false,
            output: Vec::new(),
        };
        let (tx, rx) = mpsc::sync_channel(1);
        forward(
            bytes.as_slice(),
            &mut target,
            &AtomicBool::new(false),
            Some(&tx),
        )
        .unwrap();
        assert_eq!(target.output, bytes);
        assert!(matches!(rx.try_recv(), Ok(Event::Submitted)));
        assert!(matches!(rx.try_recv(), Err(TryRecvError::Empty)));
    }

    #[test]
    fn backpressure_stops_reading_and_a_failed_write_never_extends_the_lease() {
        let (tx, rx) = mpsc::sync_channel(1);
        let mut reader = Cursor::new(vec![42; BUFFER * 64]);
        let mut full = [0; 1];
        let err = forward(
            &mut reader,
            full.as_mut_slice(),
            &AtomicBool::new(false),
            Some(&tx),
        )
        .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::WriteZero);
        assert_eq!(reader.position(), BUFFER as u64);
        assert!(matches!(rx.try_recv(), Err(TryRecvError::Empty)));
    }

    #[test]
    fn only_caller_activity_can_renew_the_lease() {
        let (tx, rx) = mpsc::sync_channel(1);
        let bytes = vec![255; BUFFER * 3];
        forward(bytes.as_slice(), io::sink(), &AtomicBool::new(true), None).unwrap();
        assert!(matches!(rx.try_recv(), Err(TryRecvError::Empty)));
        tx.send(Event::Submitted).unwrap();
        let err = supervise(rx, Duration::ZERO).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::TimedOut);
    }

    #[test]
    fn only_new_requests_can_renew_a_bounded_wire_budget() {
        let grant = AtomicBool::new(false);
        let answer = |n: usize| forward(io::repeat(0).take(n as u64), io::sink(), &grant, None);
        let (tx, _rx) = mpsc::sync_channel(1);
        let submit = || forward(&b"request"[..], io::sink(), &grant, Some(&tx));
        assert_eq!(answer(1).unwrap_err().kind(), io::ErrorKind::InvalidData);
        submit().unwrap();
        answer(15 * 1024 * 1024 + 14).unwrap();
        submit().unwrap();
        answer(MAX_REPLY).unwrap();
        submit().unwrap();
        submit().unwrap();
        assert_eq!(
            answer(MAX_REPLY + 1).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }

    #[test]
    fn either_direction_can_end_the_session() {
        for result in [Ok(()), Err(io::ErrorKind::BrokenPipe.into())] {
            let ok = result.is_ok();
            let (tx, rx) = mpsc::sync_channel(1);
            tx.send(Event::Closed(result)).unwrap();
            assert_eq!(supervise(rx, IDLE).is_ok(), ok);
        }
    }
}
