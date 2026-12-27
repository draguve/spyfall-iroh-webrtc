#![cfg_attr(target_arch = "wasm32", no_std)]

#[cfg(target_arch = "wasm32")]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
    core::arch::wasm32::unreachable()
}

pub const MIN_PLAYERS: u32 = 3;
pub const MAX_PLAYERS: u32 = 10;

#[unsafe(no_mangle)]
pub extern "C" fn spy_index(players: u32, random: u32) -> i32 {
    if !(MIN_PLAYERS..=MAX_PLAYERS).contains(&players) {
        return -1;
    }
    sample(players, random)
}

#[unsafe(no_mangle)]
pub extern "C" fn location_index(locations: u32, random: u32) -> i32 {
    if !(1..=i32::MAX as u32).contains(&locations) {
        return -1;
    }
    sample(locations, random)
}

fn sample(count: u32, random: u32) -> i32 {
    let range = 1_u64 << 32;
    if u64::from(random) >= range - range % u64::from(count) {
        return -1;
    }
    (random % count) as i32
}

#[unsafe(no_mangle)]
pub extern "C" fn seconds_left(deadline_ms: f64, now_ms: f64) -> u32 {
    let remaining = (deadline_ms - now_ms) / 1000.0;
    let whole = remaining as u32;
    whole.saturating_add(u32::from(remaining > f64::from(whole)))
}

#[unsafe(no_mangle)]
pub extern "C" fn has_majority(votes: u32, seats: u32) -> bool {
    votes <= seats && votes > seats / 2
}
