//! Joining terminal output into fewer messages on its way to the UI.
//!
//! A pty hands output over about 1 KiB at a time, and on the desktop every
//! [`Sink::send_bytes`] is one `eval` plus one `fetch` inside the webview. That
//! bookkeeping costs WebKit far more than the bytes do: a 50 MB burst is 52,000
//! messages, and the page grew by a gigabyte with the terminal contents thrown
//! away unread. So output that arrives while more is arriving is sent together.
//!
//! **A chunk that arrives after a quiet moment is never held.** That is a
//! keystroke's echo, and it goes out as it did before. Only output following
//! another message within [`WINDOW`] waits, and never past the end of it.
//!
//! Nothing is dropped or reordered here; what arrives is what was pushed.

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::{Instant, timeout_at};

use crate::host::Sink;

/// The least time between two messages, unless [`MAX_BATCH`] is reached first.
/// Under half a 60 Hz frame, so held output still makes the next paint.
const WINDOW: Duration = Duration::from_millis(8);

/// Send without waiting once this much has gathered.
const MAX_BATCH: usize = 64 * 1024;

/// A terminal's output on its way to one view.
pub(crate) struct OutputBatcher {
    chunks: mpsc::UnboundedSender<Vec<u8>>,
    task: JoinHandle<()>,
}

/// The view is gone: the sink refused a message.
#[derive(Debug)]
pub(crate) struct ViewGone;

impl OutputBatcher {
    /// Must be called on a tokio runtime.
    pub fn new(output: Arc<dyn Sink>) -> Self {
        let (chunks, mut queue) = mpsc::unbounded_channel::<Vec<u8>>();
        let task = tokio::spawn(async move {
            let mut next_send = Instant::now();
            while let Some(mut batch) = queue.recv().await {
                // Past `next_send` this only takes what is already waiting.
                while batch.len() < MAX_BATCH {
                    match timeout_at(next_send, queue.recv()).await {
                        Ok(Some(chunk)) => batch.extend_from_slice(&chunk),
                        // The window is over, or the terminal is.
                        Err(_) | Ok(None) => break,
                    }
                }
                if output.send_bytes(batch).is_err() {
                    break;
                }
                next_send = Instant::now() + WINDOW;
            }
        });
        Self { chunks, task }
    }

    /// Queue a chunk. An error means the view went away and the caller should
    /// stop forwarding.
    pub fn push(&self, chunk: &[u8]) -> Result<(), ViewGone> {
        self.chunks.send(chunk.to_vec()).map_err(|_| ViewGone)
    }

    /// Send whatever is still held, and wait until it is sent — so a message on
    /// another channel ("the shell exited") cannot overtake the last output.
    pub async fn finish(self) {
        drop(self.chunks);
        let _ = self.task.await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use parking_lot::Mutex;

    #[derive(Default)]
    struct Recorder {
        sent: Mutex<Vec<Vec<u8>>>,
        gone: bool,
    }

    impl Sink for Recorder {
        fn send_bytes(&self, bytes: Vec<u8>) -> anyhow::Result<()> {
            anyhow::ensure!(!self.gone, "closed");
            self.sent.lock().push(bytes);
            Ok(())
        }
        fn send_json(&self, _: serde_json::Value) -> anyhow::Result<()> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn a_flood_arrives_whole_in_order_and_in_few_messages() {
        let sink = Arc::new(Recorder::default());
        let out = OutputBatcher::new(sink.clone());
        let mut want = Vec::new();
        for i in 0..5000u32 {
            let chunk = [i.to_le_bytes(); 256].concat();
            want.extend_from_slice(&chunk);
            out.push(&chunk).unwrap();
            if i % 64 == 0 {
                tokio::task::yield_now().await;
            }
        }
        out.finish().await;

        let sent = sink.sent.lock();
        assert!(sent.concat() == want, "bytes lost or reordered");
        assert!(sent.len() <= 200, "{} messages for 5000 chunks", sent.len());
        assert!(sent.iter().all(|m| m.len() < MAX_BATCH + 1024), "a batch grew past its limit");
    }

    #[tokio::test]
    async fn output_after_a_quiet_moment_is_sent_at_once() {
        let sink = Arc::new(Recorder::default());
        let out = OutputBatcher::new(sink.clone());
        for key in [b"a", b"b", b"c"] {
            tokio::time::sleep(WINDOW * 4).await;
            let pushed = std::time::Instant::now();
            out.push(key).unwrap();
            while sink.sent.lock().last().map(Vec::as_slice) != Some(key.as_slice()) {
                tokio::task::yield_now().await;
                assert!(pushed.elapsed() < WINDOW, "an echo was held back");
            }
        }
    }

    #[tokio::test]
    async fn finishing_delivers_what_was_held() {
        let sink = Arc::new(Recorder::default());
        let out = OutputBatcher::new(sink.clone());
        out.push(b"first ").unwrap();
        tokio::task::yield_now().await;
        out.push(b"last").unwrap();
        out.finish().await;
        assert_eq!(sink.sent.lock().concat(), b"first last");
    }

    #[tokio::test]
    async fn a_closed_view_stops_the_forwarder() {
        let out = OutputBatcher::new(Arc::new(Recorder { gone: true, ..Default::default() }));
        let _ = out.push(b"x");
        while out.push(b"y").is_ok() {
            tokio::task::yield_now().await;
        }
    }
}
