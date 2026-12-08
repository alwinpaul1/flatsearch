use std::collections::BTreeMap;
use std::fs;
use std::io::{BufRead, Read, Write};
use std::net::Ipv4Addr;
use std::os::unix::fs::{chown, OpenOptionsExt};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use fsb_common::{valid_secret, valid_size, valid_slot_id, CtlReply, SlotInfo, BUSY, PROXY_PORT};

const RUN_DIR: &str = "/run/fsb";
const LIB_DIR: &str = "/usr/local/lib/flatsearch-login";
const IMAGE_DIR: &str = "/var/lib/flatsearch-login";
const JAIL_BASE: &str = "/srv/jailer";
const JAIL_DIR: &str = "/srv/jailer/firecracker";
const NETNS_DIR: &str = "/run/netns";
const SLOT_CONF: &str = "/etc/flatsearch-login/slot.conf";
const BRIDGE: &str = "fsb-slots0";
const BROKER_IP: &str = "172.31.250.2";
const VM_UNIT: &str = "/etc/systemd/system/fsb-vm@.service";
const SLICE_CGROUP: &str = "/sys/fs/cgroup/fsb.slice";
const SERVICES_MB: u64 = 256;
const VMM_OVERHEAD_MB: u64 = 48;
const HOST_FLOOR_MB: u64 = 1500;
const BROKER_CONTAINER: &str = "fs-broker";
const FIRST_HOST: u8 = 100;
const FIRST_UID: u32 = 64110;
const HARD_MAX_SLOTS: usize = 8;
const MAX_AGE_SECONDS: u64 = 22 * 60;
const MAX_LINE: usize = 256;
const CONF_BYTES: usize = 4096;
const SWAP_BYTES: u64 = 384 * 1024 * 1024;
const VERIFY_WAIT: Duration = Duration::from_secs(90);
const VERIFY_LOG_LIMIT: u64 = 256 * 1024;
const BOOT_ARGS: &str = "reboot=k panic=1 pci=off nomodule ipv6.disable=1 i8042.noaux i8042.nomux i8042.nopnp i8042.dumbkbd quiet loglevel=1 init=/sbin/fsb-init";

#[derive(Debug, PartialEq)]
enum Request {
    Start { id: String, width: u32, height: u32, token: String, vnc_password: String },
    Destroy { id: String },
    List,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Mode {
    Session,
    Verify,
}

#[derive(Clone, Debug, PartialEq)]
struct Record {
    index: usize,
    started: u64,
    mode: Mode,
}

struct Guest<'a> {
    width: u32,
    height: u32,
    token: &'a str,
    vnc_password: &'a str,
    host_ip: Option<Ipv4Addr>,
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

fn unit(id: &str) -> String {
    format!("fsb-vm@{id}.service")
}

fn record_path(id: &str) -> String {
    format!("{RUN_DIR}/vm-{id}.env")
}

fn log_path(id: &str) -> String {
    format!("{RUN_DIR}/vm-{id}.log")
}

fn jail(id: &str) -> String {
    format!("{JAIL_DIR}/{id}")
}

fn netns(id: &str) -> String {
    format!("fsb-{id}")
}

fn host_link(index: usize) -> String {
    format!("fsbv{index}")
}

fn address(index: usize) -> Ipv4Addr {
    Ipv4Addr::new(172, 31, 250, FIRST_HOST + index as u8)
}

fn mac(index: usize) -> String {
    format!("06:fb:00:00:00:{index:02x}")
}

fn jail_uid(index: usize) -> u32 {
    FIRST_UID + index as u32
}

fn settings(text: &str) -> BTreeMap<String, String> {
    text.lines()
        .filter_map(|line| line.trim().split_once('='))
        .map(|(key, value)| (key.trim().to_string(), value.trim().to_string()))
        .collect()
}

fn parse_record(text: &str) -> Option<Record> {
    let found = settings(text);
    let index: usize = found.get("FSB_INDEX")?.parse().ok()?;
    let mode = match found.get("FSB_MODE").map(String::as_str) {
        Some("verify") => Mode::Verify,
        _ => Mode::Session,
    };
    (index < HARD_MAX_SLOTS).then(|| Record { index, started: found.get("FSB_STARTED").and_then(|at| at.parse().ok()).unwrap_or(0), mode })
}

fn read_record(id: &str) -> Option<Record> {
    parse_record(&fs::read_to_string(record_path(id)).ok()?)
}

fn names(dir: &str) -> Vec<String> {
    fs::read_dir(dir).map(|entries| entries.flatten().map(|entry| entry.file_name().to_string_lossy().to_string()).collect()).unwrap_or_default()
}

fn traces(records: &[String], jails: &[String], spaces: &[String], units: &str) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    let from_records = records.iter().filter_map(|name| name.strip_prefix("vm-")?.strip_suffix(".env"));
    let from_spaces = spaces.iter().filter_map(|name| name.strip_prefix("fsb-"));
    let from_units = units.split_whitespace().filter_map(|word| word.strip_prefix("fsb-vm@")?.strip_suffix(".service"));
    for id in from_records.chain(jails.iter().map(String::as_str)).chain(from_spaces).chain(from_units) {
        if valid_slot_id(id) && !ids.iter().any(|known| known == id) {
            ids.push(id.to_string());
        }
    }
    ids.sort();
    ids
}

fn machines() -> Option<Vec<(String, Option<Record>)>> {
    let units = run("systemctl", &["list-units", "fsb-vm@*", "--all", "--no-legend", "--plain"])?;
    let ids = traces(&names(RUN_DIR), &names(JAIL_DIR), &names(NETNS_DIR), &units);
    Some(ids.into_iter().map(|id| { let record = read_record(&id); (id, record) }).collect())
}

fn slot_info(id: &str, record: &Option<Record>, at: u64) -> SlotInfo {
    SlotInfo { id: id.to_string(), age_seconds: at.saturating_sub(record.as_ref().map_or(0, |record| record.started)) }
}

fn sessions() -> Option<Vec<SlotInfo>> {
    let at = now();
    Some(machines()?.iter().filter(|(_, record)| record.as_ref().is_none_or(|record| record.mode == Mode::Session)).map(|(id, record)| slot_info(id, record, at)).collect())
}

fn free_index(taken: &[usize], links: &[String]) -> Option<usize> {
    (0..HARD_MAX_SLOTS).find(|index| !taken.contains(index) && !links.contains(&host_link(*index)))
}

fn megabytes(text: &str) -> Option<u64> {
    let text = text.trim();
    match text.strip_suffix('M') {
        Some(number) => number.parse().ok(),
        None => text.parse::<u64>().ok().map(|bytes| bytes / 1_048_576),
    }
}

fn unit_cap_mb(unit_text: &str) -> Option<u64> {
    unit_text.lines().find_map(|line| line.trim().strip_prefix("MemoryMax=")).and_then(megabytes)
}

fn stat_mb(text: &str, names: &[&str]) -> u64 {
    text.lines().filter_map(|line| line.split_once(' ')).filter(|(name, _)| names.contains(name)).filter_map(|(_, value)| value.trim().parse::<u64>().ok()).sum::<u64>() / 1_048_576
}

fn available_mb(meminfo: &str) -> u64 {
    meminfo.lines().find_map(|line| line.strip_prefix("MemAvailable:")).and_then(|rest| rest.split_whitespace().next()?.parse::<u64>().ok()).map_or(0, |kilobytes| kilobytes / 1024)
}

struct Memory {
    cap_mb: u64,
    slice_max_mb: u64,
    slice_used_mb: u64,
    host_available_mb: u64,
}

fn memory() -> Option<Memory> {
    let read = |path: String| fs::read_to_string(path).ok();
    Some(Memory {
        cap_mb: unit_cap_mb(&read(VM_UNIT.to_string())?)?,
        slice_max_mb: megabytes(&read(format!("{SLICE_CGROUP}/memory.max"))?)?,
        slice_used_mb: stat_mb(&read(format!("{SLICE_CGROUP}/memory.stat"))?, &["anon", "shmem", "kernel"]),
        host_available_mb: available_mb(&read("/proc/meminfo".to_string())?),
    })
}

fn room(memory: &Memory, live: u64) -> bool {
    let reserved = SERVICES_MB + (live + 1) * memory.cap_mb;
    let unclaimed = memory.slice_max_mb.saturating_sub(memory.slice_used_mb);
    reserved <= memory.slice_max_mb && unclaimed >= memory.cap_mb && memory.host_available_mb >= HOST_FLOOR_MB + memory.cap_mb
}

fn cleanup(id: &str) {
    let index = read_record(id).map(|record| record.index);
    let _ = run("ip", &["netns", "delete", &netns(id)]);
    if let Some(index) = index {
        let _ = run("ip", &["link", "delete", &host_link(index)]);
    }
    let _ = fs::remove_dir_all(jail(id));
    let _ = fs::remove_file(log_path(id));
    let _ = fs::remove_file(record_path(id));
}

fn destroy(id: &str) {
    let _ = run("systemctl", &["stop", &unit(id)]);
    cleanup(id);
    let _ = run("systemctl", &["reset-failed", &unit(id)]);
}

fn guest_settings(index: usize, mode: Mode, guest: &Guest) -> Vec<u8> {
    let mut text = format!(
        "FSB_WIDTH={}\nFSB_HEIGHT={}\nFSB_TOKEN={}\nFSB_VNC_PASSWORD={}\nFSB_PROXY={BROKER_IP}:{PROXY_PORT}\nFSB_ADDRESS={}\nFSB_MODE={}\n",
        guest.width,
        guest.height,
        guest.token,
        guest.vnc_password,
        address(index),
        if mode == Mode::Verify { "verify" } else { "session" },
    );
    if let Some(ip) = guest.host_ip {
        text.push_str(&format!("FSB_HOST_IP={ip}\n"));
    }
    let mut bytes = text.into_bytes();
    bytes.resize(CONF_BYTES, 0);
    bytes
}

fn machine_config(index: usize, mode: Mode, limits: &BTreeMap<String, String>, cap_mb: u64) -> String {
    let number = |key: &str, low: u64, high: u64, fallback: u64| limits.get(key).and_then(|text| text.parse::<u64>().ok()).filter(|value| (low..=high).contains(value)).unwrap_or(fallback);
    let console = if mode == Mode::Verify { "console=ttyS0" } else { "8250.nr_uarts=0" };
    serde_json::json!({
        "boot-source": { "kernel_image_path": "vmlinux", "boot_args": format!("{console} {BOOT_ARGS}") },
        "drives": [
            { "drive_id": "root", "path_on_host": "rootfs.ext4", "is_root_device": true, "is_read_only": true },
            { "drive_id": "settings", "path_on_host": "settings.img", "is_root_device": false, "is_read_only": true },
            { "drive_id": "swap", "path_on_host": "swap.img", "is_root_device": false, "is_read_only": false },
        ],
        "machine-config": { "vcpu_count": number("FSB_VM_VCPUS", 1, 4, 2), "mem_size_mib": number("FSB_VM_MEMORY_MIB", 384, 880, 512).min(cap_mb.saturating_sub(VMM_OVERHEAD_MB)), "smt": false },
        "network-interfaces": [{ "iface_id": "eth0", "guest_mac": mac(index), "host_dev_name": "tap0" }],
    })
    .to_string()
}

fn write_private(path: &str, bytes: &[u8], owner: u32) -> bool {
    let written = fs::OpenOptions::new().write(true).create_new(true).mode(0o400).open(path).and_then(|mut file| file.write_all(bytes));
    written.is_ok() && chown(path, Some(owner), Some(owner)).is_ok()
}

fn sparse_private(path: &str, length: u64, owner: u32) -> bool {
    let made = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path).and_then(|file| file.set_len(length));
    made.is_ok() && chown(path, Some(owner), Some(owner)).is_ok()
}

fn prepare(id: &str, index: usize, mode: Mode, guest: &Guest) -> Result<(), &'static str> {
    let root = format!("{}/root", jail(id));
    let owner = jail_uid(index);
    fs::create_dir_all(&root).map_err(|_| "jail not created")?;
    for image in ["vmlinux", "rootfs.ext4"] {
        fs::hard_link(format!("{IMAGE_DIR}/{image}"), format!("{root}/{image}")).map_err(|_| "guest image missing")?;
    }
    let limits = settings(&fs::read_to_string(SLOT_CONF).unwrap_or_default());
    let cap_mb = fs::read_to_string(VM_UNIT).ok().and_then(|text| unit_cap_mb(&text)).ok_or("unit has no memory cap")?;
    if !write_private(&format!("{root}/settings.img"), &guest_settings(index, mode, guest), owner) || !write_private(&format!("{root}/vm.json"), machine_config(index, mode, &limits, cap_mb).as_bytes(), owner) {
        return Err("jail files not written");
    }
    if !sparse_private(&format!("{root}/swap.img"), SWAP_BYTES, owner) {
        return Err("swap file not created");
    }
    let space = netns(id);
    let link = host_link(index);
    let user = owner.to_string();
    let steps: [&[&str]; 13] = [
        &["netns", "add", &space],
        &["netns", "exec", &space, "sysctl", "-qw", "net.ipv6.conf.all.disable_ipv6=1", "net.ipv6.conf.default.disable_ipv6=1"],
        &["link", "add", &link, "type", "veth", "peer", "name", "uplink", "netns", &space],
        &["link", "set", &link, "master", BRIDGE],
        &["-n", &space, "tuntap", "add", "dev", "tap0", "mode", "tap", "user", &user, "group", &user],
        &["-n", &space, "link", "add", "br0", "type", "bridge", "stp_state", "0", "forward_delay", "0"],
        &["-n", &space, "link", "set", "uplink", "master", "br0"],
        &["-n", &space, "link", "set", "tap0", "master", "br0"],
        &["-n", &space, "link", "set", "uplink", "up"],
        &["-n", &space, "link", "set", "tap0", "up"],
        &["-n", &space, "link", "set", "br0", "up"],
        &["link", "set", &link, "type", "bridge_slave", "isolated", "on"],
        &["link", "set", &link, "up"],
    ];
    for step in steps {
        run("ip", step).ok_or("network not prepared")?;
    }
    Ok(())
}

fn lock() -> Option<fs::File> {
    let file = fs::OpenOptions::new().write(true).create(true).truncate(false).mode(0o600).open(format!("{RUN_DIR}/lock")).ok()?;
    file.lock().ok()?;
    Some(file)
}

fn launch(id: &str, mode: Mode, guest: &Guest) -> Result<usize, &'static str> {
    let _held = lock().ok_or("launcher is locked")?;
    let existing = machines().ok_or("systemd unavailable")?;
    if existing.len() >= HARD_MAX_SLOTS {
        return Err("slot cap reached");
    }
    if existing.iter().any(|(known, _)| known == id) {
        return Err("slot exists");
    }
    if !memory().is_some_and(|memory| room(&memory, existing.len() as u64)) {
        return Err(BUSY);
    }
    let taken: Vec<usize> = existing.iter().filter_map(|(_, record)| record.as_ref().map(|record| record.index)).collect();
    let index = free_index(&taken, &names("/sys/class/net")).ok_or("no free address")?;
    let body = format!("FSB_INDEX={index}\nFSB_STARTED={}\nFSB_MODE={}\n", now(), if mode == Mode::Verify { "verify" } else { "session" });
    let written = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(record_path(id)).and_then(|mut file| file.write_all(body.as_bytes()));
    if written.is_err() {
        return Err("record not written");
    }
    if let Err(reason) = prepare(id, index, mode, guest) {
        destroy(id);
        return Err(reason);
    }
    if run("systemctl", &["start", &unit(id)]).is_none() {
        destroy(id);
        return Err("unit did not start");
    }
    Ok(index)
}

fn start(id: &str, width: u32, height: u32, token: &str, vnc_password: &str) -> CtlReply {
    match launch(id, Mode::Session, &Guest { width, height, token, vnc_password, host_ip: None }) {
        Ok(index) => CtlReply { ok: true, ip: Some(address(index).to_string()), ..CtlReply::default() },
        Err(reason) => CtlReply { ok: false, error: Some(reason.to_string()), ..CtlReply::default() },
    }
}

fn boot(id: &str) -> ! {
    let Some(record) = read_record(id) else {
        eprintln!("fsb-ctl: no record for {id}");
        std::process::exit(1);
    };
    let output = match record.mode {
        Mode::Session => Stdio::null(),
        Mode::Verify => match fs::OpenOptions::new().append(true).create(true).mode(0o600).open(log_path(id)) {
            Ok(file) => Stdio::from(file),
            Err(_) => Stdio::null(),
        },
    };
    let user = jail_uid(record.index).to_string();
    let failure = Command::new(format!("{LIB_DIR}/jailer"))
        .args(["--id", id, "--exec-file", &format!("{LIB_DIR}/firecracker"), "--uid", &user, "--gid", &user, "--chroot-base-dir", JAIL_BASE])
        .args(["--netns", &format!("{NETNS_DIR}/{}", netns(id)), "--new-pid-ns", "--cgroup-version", "2", "--", "--no-api", "--config-file", "vm.json", "--level", "Error"])
        .stdin(Stdio::null())
        .stdout(output)
        .stderr(Stdio::null())
        .exec();
    eprintln!("fsb-ctl: jailer did not start: {failure}");
    std::process::exit(1);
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
    let found = machines().unwrap_or_default();
    let since = if everything { None } else { broker_started() };
    let at = now();
    let doomed: Vec<&String> = found
        .iter()
        .filter(|(id, record)| match record {
            Some(record) if record.mode == Mode::Verify && !everything => at.saturating_sub(record.started) > VERIFY_WAIT.as_secs() + 60,
            _ => everything || stale(&slot_info(id, record, at), at, since),
        })
        .map(|(id, _)| id)
        .collect();
    for id in &doomed {
        destroy(id);
    }
    doomed.len()
}

fn random_text(length: usize, alphabet: &[u8]) -> Option<String> {
    let mut raw = vec![0u8; length];
    fs::File::open("/dev/urandom").ok()?.read_exact(&mut raw).ok()?;
    Some(raw.iter().map(|byte| alphabet[*byte as usize % alphabet.len()] as char).collect())
}

fn status_field(status: &str, name: &str) -> String {
    status.lines().find_map(|line| line.strip_prefix(name)?.strip_prefix(':')).map(|rest| rest.split_whitespace().collect::<Vec<_>>().join(" ")).unwrap_or_default()
}

fn inspect_jail(id: &str, index: usize, guest_kernel: Option<&str>) -> Vec<(bool, String)> {
    let pid = run("systemctl", &["show", &unit(id), "-p", "MainPID", "--value"]).unwrap_or_default();
    let status = fs::read_to_string(format!("/proc/{pid}/status")).unwrap_or_default();
    let link = |who: &str, kind: &str| fs::read_link(format!("/proc/{who}/ns/{kind}")).map(|path| path.to_string_lossy().to_string()).unwrap_or_default();
    let apart = |kind: &str| !link(&pid, kind).is_empty() && link(&pid, kind) != link("self", kind);
    let uid = jail_uid(index).to_string();
    let cgroup = fs::read_to_string(format!("/proc/{pid}/cgroup")).unwrap_or_default();
    let command = fs::read_to_string(format!("/proc/{pid}/cmdline")).unwrap_or_default().replace('\0', " ");
    let space = netns(id);
    let addresses = run("ip", &["-n", &space, "-o", "addr", "show", "scope", "global"]).unwrap_or_else(|| "?".into());
    let host_kernel = fs::read_to_string("/proc/sys/kernel/osrelease").unwrap_or_default().trim().to_string();
    let mut checks = vec![
        (status_field(&status, "Uid") == [uid.as_str(); 4].join(" "), format!("the VMM runs as its own unprivileged uid {uid} (Uid: {})", status_field(&status, "Uid"))),
        (status_field(&status, "CapEff") == "0000000000000000", "the VMM has no capabilities".to_string()),
        (status_field(&status, "NoNewPrivs") == "1", "the VMM has no-new-privileges set".to_string()),
        (status_field(&status, "Seccomp") == "2", "the VMM runs under Firecracker's seccomp filter".to_string()),
        (!command.contains("--no-seccomp") && command.contains("--no-api"), "the VMM was started without --no-seccomp and without an API socket".to_string()),
        (apart("net"), "the VMM is in its own network namespace".to_string()),
        (apart("pid"), "the VMM is in its own PID namespace".to_string()),
        (apart("mnt"), "the VMM is in its own mount namespace (the jail is its root)".to_string()),
        (addresses.is_empty(), "the VMM's network namespace has no IP address".to_string()),
        (cgroup.contains(&format!("/fsb.slice/{}", unit(id))), format!("the VMM is in the cgroup {}", cgroup.trim())),
    ];
    match guest_kernel {
        Some(kernel) => checks.push((kernel != host_kernel, format!("the guest runs its own kernel {kernel}, the host runs {host_kernel}"))),
        None => checks.push((false, "the guest did not report its kernel".to_string())),
    }
    checks
}

fn verify() -> bool {
    const HEX: &[u8] = b"0123456789abcdef";
    const ALNUM: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ab";
    let (Some(id), Some(token), Some(password)) = (random_text(16, HEX), random_text(32, ALNUM), random_text(8, ALNUM)) else { return false };
    let host_ip = std::env::var("FSB_HOST_IP").ok().and_then(|text| text.parse().ok());
    let began = Instant::now();
    let index = match launch(&id, Mode::Verify, &Guest { width: 1280, height: 800, token: &token, vnc_password: &password, host_ip }) {
        Ok(index) => index,
        Err(reason) => {
            println!("FAIL the check microVM did not start: {reason}");
            return false;
        }
    };
    let mut text = String::new();
    let mut checks = Vec::new();
    while began.elapsed() < VERIFY_WAIT {
        thread::sleep(Duration::from_millis(250));
        text = fs::read_to_string(log_path(&id)).unwrap_or(text);
        let kernel = text.lines().find_map(|line| line.trim().strip_prefix("KERNEL "));
        if checks.is_empty() && kernel.is_some() {
            checks = inspect_jail(&id, index, kernel);
        }
        if text.contains("FSB-VERIFY-END") || fs::metadata(log_path(&id)).is_ok_and(|meta| meta.len() > VERIFY_LOG_LIMIT) || run("systemctl", &["is-active", &unit(&id)]).is_none() {
            break;
        }
    }
    text = fs::read_to_string(log_path(&id)).unwrap_or(text);
    destroy(&id);
    let lines: Vec<&str> = text.lines().map(str::trim).collect();
    let inside: Vec<&str> = lines.iter().copied().skip_while(|line| !line.ends_with("FSB-VERIFY-BEGIN")).skip(1).take_while(|line| !line.contains("FSB-VERIFY-END")).filter(|line| !line.starts_with("KERNEL ")).collect();
    let finished = lines.iter().any(|line| line.ends_with("FSB-VERIFY-END 0"));
    for line in &inside {
        println!("{line}");
    }
    if inside.is_empty() {
        for line in lines.iter().rev().take(20).rev() {
            println!("guest: {line}");
        }
    }
    if checks.is_empty() {
        checks.push((false, "the jailed VMM could not be inspected".to_string()));
    }
    for (passed, what) in &checks {
        println!("{:<4} {what}", if *passed { "PASS" } else { "FAIL" });
    }
    println!("{:<4} the check microVM booted, ran {} checks inside and was destroyed after {:.1}s", if finished { "PASS" } else { "FAIL" }, inside.len(), began.elapsed().as_secs_f32());
    finished && checks.iter().all(|(passed, _)| *passed) && !Path::new(&jail(&id)).exists()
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
        ["boot", id] if valid_slot_id(id) => boot(id),
        ["cleanup", id] if valid_slot_id(id) => cleanup(id),
        ["verify"] => std::process::exit(if verify() { 0 } else { 1 }),
        [] => {
            let mut line = String::new();
            let _ = std::io::stdin().lock().take(MAX_LINE as u64 + 2).read_line(&mut line);
            let reply = match parse(line.trim_end_matches(['\r', '\n'])) {
                Some(Request::Start { id, width, height, token, vnc_password }) => start(&id, width, height, &token, &vnc_password),
                Some(Request::Destroy { id }) => {
                    destroy(&id);
                    CtlReply { ok: true, ..CtlReply::default() }
                }
                Some(Request::List) => match sessions() {
                    Some(found) => CtlReply { ok: true, slots: Some(found), ..CtlReply::default() },
                    None => CtlReply { ok: false, error: Some("systemd unavailable".into()), ..CtlReply::default() },
                },
                None => CtlReply { ok: false, error: Some("bad request".into()), ..CtlReply::default() },
            };
            println!("{}", serde_json::to_string(&reply).unwrap_or_else(|_| "{\"ok\":false}".into()));
        }
        _ => {
            eprintln!("usage: fsb-ctl [reap all|reap stale|verify|boot <id>|cleanup <id>]");
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0123456789abcdef";
    const OTHER: &str = "fedcba9876543210";

    fn guest<'a>() -> Guest<'a> {
        Guest { width: 1280, height: 800, token: "tttttttttttttttttttttttttttttttt", vnc_password: "Ab3dEf9h", host_ip: None }
    }

    #[test]
    fn only_the_three_fixed_requests_are_accepted() {
        let token = "a".repeat(32);
        assert_eq!(parse(&format!("start {ID} 1280 800 {token} Ab3dEf9h")), Some(Request::Start {
            id: ID.into(), width: 1280, height: 800, token: token.clone(), vnc_password: "Ab3dEf9h".into(),
        }));
        assert_eq!(parse(&format!("destroy {ID}")), Some(Request::Destroy { id: ID.into() }));
        assert_eq!(parse("list"), Some(Request::List));
        for bad in [
            "", "list all", "exec sh", "verify", &format!("boot {ID}"), &format!("cleanup {ID}"), &format!("destroy {ID} extra"), "destroy ../../etc", "destroy 0123456789abcdeg",
            &format!("start {ID} 1280 800 {token} short"), &format!("start {ID} 99999 800 {token} Ab3dEf9h"),
            &format!("start {ID} 1280 800 {token}; Ab3dEf9h"), &format!("start {ID} 1280 800 $(id) Ab3dEf9h"),
            &format!("start {ID} -1 800 {token} Ab3dEf9h"), &format!("destroy {ID}\nlist"), &format!("destroy  {ID}"),
            &format!("start {ID} 1280 800 {token} Ab3dEf9h --no-seccomp"),
        ] {
            assert_eq!(parse(bad), None, "{bad}");
        }
        assert_eq!(parse(&"a".repeat(MAX_LINE + 1)), None);
    }

    #[test]
    fn every_trace_of_a_microvm_counts_as_one() {
        let records = vec![format!("vm-{ID}.env"), format!("vm-{ID}.log"), "lock".to_string(), "vm-nothex.env".to_string()];
        let jails = vec![OTHER.to_string(), "..".to_string()];
        let spaces = vec![format!("fsb-{ID}"), "walletify".to_string()];
        let units = "fsb-vm@aaaaaaaaaaaaaaaa.service loaded failed failed flatsearch\nfsb-vm@../x.service loaded";
        assert_eq!(traces(&records, &jails, &spaces, units), vec![ID.to_string(), "aaaaaaaaaaaaaaaa".to_string(), OTHER.to_string()]);
        assert!(traces(&[], &[], &[], "").is_empty());
    }

    #[test]
    fn a_record_gives_the_index_the_start_and_the_mode() {
        assert_eq!(parse_record("FSB_INDEX=3\nFSB_STARTED=1000\nFSB_MODE=session\n"), Some(Record { index: 3, started: 1000, mode: Mode::Session }));
        assert_eq!(parse_record("FSB_INDEX=0\nFSB_STARTED=5\nFSB_MODE=verify\n"), Some(Record { index: 0, started: 5, mode: Mode::Verify }));
        assert_eq!(parse_record("FSB_INDEX=8\nFSB_STARTED=5\n"), None);
        assert_eq!(parse_record("FSB_STARTED=5\n"), None);
        assert_eq!(slot_info(ID, &None, 1300).age_seconds, 1300);
        assert_eq!(slot_info(ID, &parse_record("FSB_INDEX=1\nFSB_STARTED=1000\n"), 1300), SlotInfo { id: ID.into(), age_seconds: 300 });
    }

    #[test]
    fn each_index_has_its_own_address_mac_uid_and_link() {
        assert_eq!(address(0).to_string(), "172.31.250.100");
        assert_eq!(address(7).to_string(), "172.31.250.107");
        assert_eq!(mac(5), "06:fb:00:00:00:05");
        assert_eq!(jail_uid(2), 64112);
        assert_eq!(free_index(&[0, 1], &[]), Some(2));
        assert_eq!(free_index(&[1], &["fsbv0".to_string(), "eth0".to_string()]), Some(2));
        assert_eq!(free_index(&(0..HARD_MAX_SLOTS).collect::<Vec<_>>(), &[]), None);
    }

    #[test]
    fn the_microvm_boots_a_read_only_root_with_the_default_seccomp_and_no_extra_device() {
        let limits = settings("FSB_VM_MEMORY_MIB=640\nFSB_VM_VCPUS=9\n");
        let config: serde_json::Value = serde_json::from_str(&machine_config(4, Mode::Session, &limits, 900)).unwrap();
        assert_eq!(config["drives"][0]["is_read_only"], true);
        assert_eq!(config["drives"][0]["is_root_device"], true);
        assert_eq!(config["drives"][1]["is_read_only"], true);
        assert_eq!(config["drives"][2]["path_on_host"], "swap.img");
        assert_eq!(config["drives"].as_array().unwrap().len(), 3);
        assert_eq!(config["machine-config"]["mem_size_mib"], 640);
        assert_eq!(config["machine-config"]["vcpu_count"], 2);
        assert_eq!(config["network-interfaces"].as_array().unwrap().len(), 1);
        assert_eq!(config["network-interfaces"][0]["guest_mac"], "06:fb:00:00:00:04");
        assert!(config["boot-source"]["boot_args"].as_str().unwrap().starts_with("8250.nr_uarts=0 "));
        assert!(config.get("vsock").is_none() && config.get("balloon").is_none() && config.get("mmds-config").is_none());
        let text = machine_config(0, Mode::Verify, &BTreeMap::new(), 588);
        assert!(text.contains("console=ttyS0") && text.contains("\"mem_size_mib\":512"));
        assert!(machine_config(0, Mode::Session, &limits, 588).contains("\"mem_size_mib\":540"));
        for banned in ["no-seccomp", "no-sandbox", "token", "FSB_"] {
            assert!(!text.contains(banned), "{banned}");
        }
    }

    #[test]
    fn the_guest_settings_fill_one_block_and_stay_out_of_the_kernel_command_line() {
        let bytes = guest_settings(1, Mode::Session, &guest());
        assert_eq!(bytes.len(), CONF_BYTES);
        let text = String::from_utf8(bytes.into_iter().filter(|byte| *byte != 0).collect()).unwrap();
        assert!(text.contains("FSB_ADDRESS=172.31.250.101\n") && text.contains("FSB_PROXY=172.31.250.2:3128\n") && text.contains("FSB_MODE=session\n"));
        assert!(!text.contains("FSB_HOST_IP"));
        let probe = Guest { host_ip: Some(Ipv4Addr::new(203, 0, 113, 7)), ..guest() };
        assert!(String::from_utf8_lossy(&guest_settings(0, Mode::Verify, &probe)).contains("FSB_MODE=verify\nFSB_HOST_IP=203.0.113.7\n"));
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

    #[test]
    fn a_microvm_starts_only_when_its_whole_cap_fits_the_slice_and_the_host_keeps_its_floor() {
        let unit = "[Service]\nType=forking\nMemoryMax=588M\nMemorySwapMax=0\n";
        assert_eq!(unit_cap_mb(unit), Some(588));
        assert_eq!(unit_cap_mb("[Service]\nMemoryMax=infinity\n"), None);
        assert_eq!(megabytes("3355443200\n"), Some(3200));
        assert_eq!(megabytes("max\n"), None);
        assert_eq!(stat_mb("anon 104857600\nfile 999999999\nshmem 1048576\nkernel 2097152\n", &["anon", "shmem", "kernel"]), 103);
        assert_eq!(available_mb("MemTotal:  8061000 kB\nMemAvailable:    5308416 kB\n"), 5184);
        assert_eq!(available_mb(""), 0);
        let memory = |used: u64, available: u64| Memory { cap_mb: 588, slice_max_mb: 3200, slice_used_mb: used, host_available_mb: available };
        assert!(room(&memory(30, 5000), 0));
        assert!(room(&memory(2400, 5000), 4));
        assert!(!room(&memory(2400, 5000), 5));
        assert!(!room(&memory(2700, 5000), 1));
        assert!(!room(&memory(30, 2087), 0));
        assert!(room(&memory(30, 2088), 0));
    }

    #[test]
    fn a_status_field_is_read_by_name() {
        let status = "Name:\tfirecracker\nUid:\t64110\t64110\t64110\t64110\nCapEff:\t0000000000000000\nSeccomp:\t2\nSeccomp_filters:\t1\n";
        assert_eq!(status_field(status, "Uid"), "64110 64110 64110 64110");
        assert_eq!(status_field(status, "Seccomp"), "2");
        assert_eq!(status_field(status, "NoNewPrivs"), "");
    }
}
