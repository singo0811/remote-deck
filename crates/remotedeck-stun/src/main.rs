use remotedeck_stun::{race_stun_servers, DEFAULT_STUN_SERVERS};
use std::env;
use std::time::Duration;

fn main() {
    let mut timeout_ms: u64 = 1500;
    let mut servers: Vec<String> = Vec::new();
    let args: Vec<String> = env::args().skip(1).collect();
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--timeout-ms" && i + 1 < args.len() {
            if let Ok(ms) = args[i + 1].parse::<u64>() {
                timeout_ms = ms.clamp(200, 10_000);
            }
            i += 2;
            continue;
        }
        if args[i] == "--server" && i + 1 < args.len() {
            servers.push(args[i + 1].clone());
            i += 2;
            continue;
        }
        servers.push(args[i].clone());
        i += 1;
    }
    if servers.is_empty() {
        servers = DEFAULT_STUN_SERVERS.iter().map(|s| (*s).to_string()).collect();
    }
    let report = race_stun_servers(&servers, Duration::from_millis(timeout_ms));
    println!(
        "{}",
        serde_json::to_string(&report).unwrap_or_else(|_| "{}".to_string())
    );
}
