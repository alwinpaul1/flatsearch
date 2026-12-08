use std::net::Ipv4Addr;
use std::time::Duration;

use fsb_common::{CtlReply, SlotInfo};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::time::timeout;

const TIMEOUT: Duration = Duration::from_secs(45);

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

    pub async fn start(&self, id: &str, width: u32, height: u32, token: &str, vnc_password: &str) -> Option<Ipv4Addr> {
        let reply = self.call(format!("start {id} {width} {height} {token} {vnc_password}")).await?;
        if !reply.ok {
            return None;
        }
        reply.ip?.parse().ok()
    }

    pub async fn destroy(&self, id: &str) -> bool {
        self.call(format!("destroy {id}")).await.is_some_and(|reply| reply.ok)
    }

    pub async fn list(&self) -> Option<Vec<SlotInfo>> {
        self.call("list".to_string()).await?.slots
    }
}
