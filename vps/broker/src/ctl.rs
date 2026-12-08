use std::net::Ipv4Addr;
use std::time::Duration;

use fsb_common::{CtlReply, SlotInfo, BUSY};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::time::timeout;

const TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Started {
    Ready(Ipv4Addr),
    Busy,
    Failed,
}

fn started(reply: &CtlReply) -> Started {
    if reply.ok {
        return reply.ip.as_deref().and_then(|ip| ip.parse().ok()).map_or(Started::Failed, Started::Ready);
    }
    if reply.error.as_deref() == Some(BUSY) {
        Started::Busy
    } else {
        Started::Failed
    }
}

pub struct CtlClient {
    socket: String,
}

impl CtlClient {
    pub fn new(socket: String) -> CtlClient {
        CtlClient { socket }
    }

    async fn call(&self, line: String) -> Option<CtlReply> {
        let work = async {
            let mut stream = UnixStream::connect(&self.socket).await.ok()?;
            stream.write_all(format!("{line}\n").as_bytes()).await.ok()?;
            let mut answer = String::new();
            BufReader::new(stream).read_line(&mut answer).await.ok()?;
            serde_json::from_str::<CtlReply>(&answer).ok()
        };
        timeout(TIMEOUT, work).await.ok().flatten()
    }

    pub async fn start(&self, id: &str, width: u32, height: u32, token: &str, vnc_password: &str) -> Started {
        match self.call(format!("start {id} {width} {height} {token} {vnc_password}")).await {
            Some(reply) => started(&reply),
            None => Started::Failed,
        }
    }

    pub async fn spare(&self, id: &str, width: u32, height: u32) -> Started {
        match self.call(format!("spare {id} {width} {height}")).await {
            Some(reply) => started(&reply),
            None => Started::Failed,
        }
    }

    pub async fn claim(&self, id: &str) -> bool {
        self.call(format!("claim {id}")).await.is_some_and(|reply| reply.ok)
    }

    pub async fn destroy(&self, id: &str) -> bool {
        self.call(format!("destroy {id}")).await.is_some_and(|reply| reply.ok)
    }

    pub async fn list(&self) -> Option<Vec<SlotInfo>> {
        self.call("list".to_string()).await?.slots
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_busy_launcher_means_wait_and_any_other_refusal_means_failed() {
        let reply = |ok: bool, ip: Option<&str>, error: Option<&str>| CtlReply { ok, ip: ip.map(str::to_string), error: error.map(str::to_string), ..CtlReply::default() };
        assert_eq!(started(&reply(true, Some("172.31.250.100"), None)), Started::Ready(Ipv4Addr::new(172, 31, 250, 100)));
        assert_eq!(started(&reply(true, None, None)), Started::Failed);
        assert_eq!(started(&reply(true, Some("not an address"), None)), Started::Failed);
        assert_eq!(started(&reply(false, None, Some(BUSY))), Started::Busy);
        assert_eq!(started(&reply(false, None, Some("slot exists"))), Started::Failed);
        assert_eq!(started(&reply(false, None, None)), Started::Failed);
    }
}
