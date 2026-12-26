//! Overlap per-file fsyncs on many small files. Never replace a file sync
//! with a global sync. Finish these file syncs before the directory exchange.
//! The parent directory still needs a separate sync after the exchange.
use std::fs::File;
use std::io;
use std::sync::mpsc::{SyncSender, sync_channel};
use std::thread::{self, JoinHandle};

#[derive(Default)]
pub struct FileSync {
    count: usize,
    senders: Vec<SyncSender<File>>,
    workers: Vec<JoinHandle<io::Result<()>>>,
}

impl FileSync {
    pub fn submit(&mut self, file: File) -> io::Result<()> {
        self.count += 1;
        if self.count == 8 {
            // Four in-flight writes with two queued descriptors per worker.
            // Fall back to sequential fsync if the OS denies new threads.
            for _ in 0..4 {
                let (tx, rx) = sync_channel::<File>(2);
                let worker = thread::Builder::new().spawn(move || {
                    for file in rx {
                        file.sync_all()?;
                    }
                    Ok(())
                });
                let Ok(worker) = worker else { break };
                self.senders.push(tx);
                self.workers.push(worker);
            }
        }
        if self.senders.is_empty() {
            return file.sync_all();
        }
        let sender = &self.senders[self.count % self.senders.len()];
        if sender.send(file).is_err() {
            self.finish()?;
            return Err(io::Error::other("Unexpected file sync worker exit"));
        }
        Ok(())
    }

    pub fn finish(&mut self) -> io::Result<()> {
        self.senders.clear();
        let mut result = Ok(());
        for worker in self.workers.drain(..) {
            let done = worker
                .join()
                .unwrap_or_else(|_| Err(io::Error::other("File sync worker failed")));
            result = result.and(done);
        }
        result
    }
}

impl Drop for FileSync {
    fn drop(&mut self) {
        // On an earlier extraction error, wait for outstanding I/O before
        // the temporary world is deleted.
        let _ = self.finish();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::fd::OwnedFd;
    use std::os::unix::net::UnixStream;

    #[test]
    fn asynchronous_sync_error_is_returned_before_commit() {
        let mut sync = FileSync::default();
        for _ in 0..8 {
            sync.submit(tempfile::tempfile().unwrap()).unwrap();
        }
        let (socket, _other) = UnixStream::pair().unwrap();
        let file = File::from(OwnedFd::from(socket));
        assert!(sync.submit(file).and_then(|()| sync.finish()).is_err());
    }
}
