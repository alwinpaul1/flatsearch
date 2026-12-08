use std::fs;
use std::io::{BufRead, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use fsb_common::{valid_secret, valid_size, valid_slot_id, CtlReply, SlotInfo, SLOT_LABEL};

const RUN_DIR: &str = "/run/fsb";
const NETWORK: &str = "fsb-slots";
const BROKER_CONTAINER: &str = "fs-broker";
const HARD_MAX_SLOTS: usize = 8;
const MAX_AGE_SECONDS: u64 = 22 * 60;
const IP_WAIT: Duration = Duration::from_secs(10);
const MAX_LINE: usize = 256;

#[derive(Debug, PartialEq)]
enum Request {
    Start { id: String, width: u32, height: u32, token: String, vnc_password: String },
    Destroy { id: String },
    List,
}

fn parse(line: &str) -> Option<Request> {
    if line.len() > MAX_LINE || !line.bytes().all(|b| b.is_ascii_alphanumeric() || b == b' ') {
        return None;
    }
    let words: Vec<&str> = line.split(' ').collect();
    match words.as_slice() {
        ["start", id, width, height, token, vnc_password] => {
            let (width, height) = (width.parse().ok()?, height.parse().ok()?);
            (valid_slot_id(id) && valid_size(width, height) && valid_secret(token, 32) && valid_secret(vnc_password, 8)).then(|| Request::Start {
                id: id.to_string(),
                width,
                height,
                token: token.to_string(),
                vnc_password: vnc_password.to_string(),
            })
        }
        ["destroy", id] => valid_slot_id(id).then(|| Request::Destroy { id: id.to_string() }),
        ["list"] => Some(Request::List),
        _ => None,
    }
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn run(program: &str, args: &[&str]) -> Option<String> {
    let output = Command::new(program).args(args).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn parse_slots(text: &str, at: u64) -> Vec<SlotInfo> {
    text.lines()
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            let name = words.next()?;
            let id = name.strip_prefix("fsb-")?;
            if !valid_slot_id(id) {
                return None;
            }
            let started: u64 = words.next().and_then(|word| word.parse().ok()).unwrap_or(0);
            Some(SlotInfo { id: id.to_string(), age_seconds: at.saturating_sub(started) })
        })
        .collect()
}

fn slots() -> Option<Vec<SlotInfo>> {
    let filter = format!("label={SLOT_LABEL}");
    let text = run("docker", &["ps", "-a", "--filter", &filter, "--format", "{{.Names}} {{.Label \"fsb.started\"}}"])?;
    Some(parse_slots(&text, now()))
}

fn unit(id: &str) -> String {
    format!("fsb-slot@{id}.service")
}

fn destroy(id: &str) {
    let name = format!("fsb-{id}");
    let _ = run("docker", &["rm", "-f", &name]);
    let _ = run("systemctl", &["stop", &unit(id)]);
    let _ = run("docker", &["rm", "-f", &name]);
    let _ = run("systemctl", &["reset-failed", &unit(id)]);
    let _ = fs::remove_file(format!("{RUN_DIR}/slot-{id}.env"));
}

fn start(id: &str, width: u32, height: u32, token: &str, vnc_password: &str) -> CtlReply {
    let fail = |error: &str| CtlReply { ok: false, error: Some(error.to_string()), ..CtlReply::default() };
    let Some(existing) = slots() else { return fail("docker unavailable") };
    if existing.len() >= HARD_MAX_SLOTS {
        return fail("slot cap reached");
    }
    if existing.iter().any(|slot| slot.id == id) {
        return fail("slot exists");
    }
    let path = format!("{RUN_DIR}/slot-{id}.env");
    let body = format!("FSB_WIDTH={width}\nFSB_HEIGHT={height}\nFSB_TOKEN={token}\nFSB_VNC_PASSWORD={vnc_password}\nFSB_STARTED={}\n", now());
    let written = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path).and_then(|mut file| file.write_all(body.as_bytes()));
    if written.is_err() {
        return fail("env file not written");
    }
    if run("systemctl", &["start", &unit(id)]).is_none() {
        destroy(id);
        return fail("unit did not start");
    }
    let name = format!("fsb-{id}");
    let template = format!("{{{{(index .NetworkSettings.Networks \"{NETWORK}\").IPAddress}}}}");
    let deadline = std::time::Instant::now() + IP_WAIT;
    while std::time::Instant::now() < deadline {
        if let Some(ip) = run("docker", &["inspect", "-f", &template, &name]) {
            if ip.parse::<std::net::Ipv4Addr>().is_ok() {
                return CtlReply { ok: true, ip: Some(ip), ..CtlReply::default() };
            }
        }
        thread::sleep(Duration::from_millis(200));
    }
    destroy(id);
    fail("container did not start")
}

fn broker_started() -> Option<u64> {
    let text = run("docker", &["inspect", "-f", "{{.State.Running}} {{.State.StartedAt}}", BROKER_CONTAINER])?;
    let (running, started) = text.split_once(' ')?;
    if running != "true" {
        return None;
    }
    run("date", &["-d", started, "+%s"])?.parse().ok()
}

fn stale(slot: &SlotInfo, at: u64, broker_since: Option<u64>) -> bool {
    let started = at.saturating_sub(slot.age_seconds);
    slot.age_seconds > MAX_AGE_SECONDS || broker_since.is_none_or(|since| started + 2 < since)
}

fn reap(everything: bool) -> usize {
    let found = slots().unwrap_or_default();
    let since = if everything { None } else { broker_started() };
    let at = now();
    let doomed: Vec<&SlotInfo> = found.iter().filter(|slot| everything || stale(slot, at, since)).collect();
    for slot in &doomed {
        destroy(&slot.id);
    }
    if let Ok(entries) = fs::read_dir(RUN_DIR) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let id = name.strip_prefix("slot-").and_then(|rest| rest.strip_suffix(".env")).unwrap_or("");
            if valid_slot_id(id) && (everything || !found.iter().any(|slot| slot.id == id)) {
                let age = entry.metadata().ok().and_then(|meta| meta.modified().ok()).and_then(|at| at.elapsed().ok()).map_or(0, |d| d.as_secs());
                if everything || age > 60 {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
    }
    doomed.len()
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["reap", "all"] => println!("reaped {}", reap(true)),
        ["reap", "stale"] => {
            let count = reap(false);
            if count > 0 {
                println!("reaped {count}");
            }
        }
        [] => {
            let mut line = String::new();
            let _ = std::io::stdin().lock().take(MAX_LINE as u64 + 2).read_line(&mut line);
            let reply = match parse(line.trim_end_matches(['\r', '\n'])) {
                Some(Request::Start { id, width, height, token, vnc_password }) => start(&id, width, height, &token, &vnc_password),
                Some(Request::Destroy { id }) => {
                    destroy(&id);
                    CtlReply { ok: true, ..CtlReply::default() }
                }
                Some(Request::List) => match slots() {
                    Some(found) => CtlReply { ok: true, slots: Some(found), ..CtlReply::default() },
                    None => CtlReply { ok: false, error: Some("docker unavailable".into()), ..CtlReply::default() },
                },
                None => CtlReply { ok: false, error: Some("bad request".into()), ..CtlReply::default() },
            };
            println!("{}", serde_json::to_string(&reply).unwrap_or_else(|_| "{\"ok\":false}".into()));
        }
        _ => {
            eprintln!("usage: fsb-ctl [reap all|stale]");
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0123456789abcdef";

    #[test]
    fn only_the_three_fixed_requests_are_accepted() {
        let token = "a".repeat(32);
        assert_eq!(parse(&format!("start {ID} 1280 800 {token} Ab3dEf9h")), Some(Request::Start {
            id: ID.into(), width: 1280, height: 800, token: token.clone(), vnc_password: "Ab3dEf9h".into(),
        }));
        assert_eq!(parse(&format!("destroy {ID}")), Some(Request::Destroy { id: ID.into() }));
        assert_eq!(parse("list"), Some(Request::List));
        for bad in [
            "", "list all", "exec sh", &format!("destroy {ID} extra"), "destroy ../../etc", "destroy 0123456789abcdeg",
            &format!("start {ID} 1280 800 {token} short"), &format!("start {ID} 99999 800 {token} Ab3dEf9h"),
            &format!("start {ID} 1280 800 {token}; Ab3dEf9h"), &format!("start {ID} 1280 800 $(id) Ab3dEf9h"),
            &format!("start {ID} -1 800 {token} Ab3dEf9h"), &format!("destroy {ID}\nlist"), &format!("destroy  {ID}"),
            &format!("start {ID} 1280 800 {token} Ab3dEf9h --privileged"),
        ] {
            assert_eq!(parse(bad), None, "{bad}");
        }
        assert_eq!(parse(&"a".repeat(MAX_LINE + 1)), None);
    }

    #[test]
    fn listed_containers_become_slots_with_an_age() {
        let text = format!("fsb-{ID} 1000\nfsb-probe 5\nother 1\nfsb-fedcba9876543210 \n");
        assert_eq!(parse_slots(&text, 1300), vec![
            SlotInfo { id: ID.into(), age_seconds: 300 },
            SlotInfo { id: "fedcba9876543210".into(), age_seconds: 1300 },
        ]);
    }

    #[test]
    fn a_slot_is_stale_when_old_or_when_no_broker_owns_it() {
        let at = 100_000;
        let young = SlotInfo { id: ID.into(), age_seconds: 60 };
        let old = SlotInfo { id: ID.into(), age_seconds: MAX_AGE_SECONDS + 1 };
        assert!(!stale(&young, at, Some(at - 3600)));
        assert!(stale(&old, at, Some(at - 3600)));
        assert!(stale(&young, at, None));
        assert!(stale(&young, at, Some(at - 10)));
    }
}
