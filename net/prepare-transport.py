"""Prepare pinned browser transport crates with Spyfall's Wasm fixes."""

import json
from pathlib import Path
import shutil
import subprocess


def patch_file(packages, name, version, relative, transform, target_root):
    package = next(
        package for package in packages
        if package["name"] == name and package["version"] == version
    )
    source = Path(package["manifest_path"]).parent
    target = target_root / f"patched-{name}-{version}"
    original = (source / relative).read_text()
    patched = transform(original)
    if patched == original:
        raise RuntimeError(f"Expected patch target not found in {name} {version}: {relative}")
    destination = target / relative
    if not destination.is_file() or destination.read_text() != patched:
        shutil.copytree(source, target, dirs_exist_ok=True)
        destination.write_text(patched)
    return str(target)


def patch_transport(original):
    restart = original.index("    #[cfg(all(target_family = \"wasm\", target_os = \"unknown\"))]\n"
                             "    pub(in crate::browser_runtime) async fn restart_webrtc_endpoint(")
    end = original.index("    pub(in crate::browser_runtime) fn node_close_result(", restart)
    patched = original[:restart] + original[end:]
    patched = patched.replace("let endpoint = self.restart_webrtc_endpoint().await?;",
                              "let endpoint = self.webrtc_endpoint()?;", 1)
    patched = patched.replace("    #[cfg(test)]\n    pub(in crate::browser_runtime) fn webrtc_endpoint(",
                              "    #[cfg(any(test, all(target_family = \"wasm\", target_os = \"unknown\")))]\n"
                              "    pub(in crate::browser_runtime) fn webrtc_endpoint(", 1)
    return patched


def patch_relay_client(original):
    # Safari drops TLS SNI for hostnames with a trailing dot, breaking default iroh relays.
    marker = "        let (ws_meta, ws_stream) = ws_stream_wasm::WsMeta::connect("
    fix = (
        "        if let Some(host) = dial_url.host_str().filter(|host| host.ends_with('.')) {\n"
        "            let trimmed = host.trim_end_matches('.').to_owned();\n"
        "            let _ = dial_url.set_host(Some(&trimmed));\n"
        "        }\n"
    )
    return original.replace(marker, fix + marker, 1)


def patch_iroh_probe(original):
    # Safari drops TLS SNI for hostnames with a trailing dot on /ping probes too.
    marker = "    let url = relay.join(RELAY_PROBE_PATH)?;"
    fix = (
        "    #[cfg(not(wasm_browser))]\n"
        "    let url = relay.join(RELAY_PROBE_PATH)?;\n"
        "    #[cfg(wasm_browser)]\n"
        "    let url = {\n"
        "        let mut url = relay.join(RELAY_PROBE_PATH)?;\n"
        "        if let Some(host) = url.host_str().filter(|host| host.ends_with('.')) {\n"
        "            let trimmed = host.trim_end_matches('.').to_owned();\n"
        "            let _ = url.set_host(Some(&trimmed));\n"
        "        }\n"
        "        url\n"
        "    };"
    )
    return original.replace(marker, fix, 1)


def main():
    net = Path(__file__).resolve().parent
    metadata = subprocess.check_output([
        "cargo", "metadata", "--locked", "--format-version", "1",
        "--filter-platform", "wasm32-unknown-unknown", "--manifest-path", str(net / "Cargo.toml"),
    ], text=True)
    packages = json.loads(metadata)["packages"]
    target_root = net / "target"
    paths = [
        patch_file(
            packages, "iroh-webrtc-transport", "0.1.0-alpha.2",
            Path("src/browser_runtime/node/core.rs"), patch_transport, target_root,
        ),
        patch_file(
            packages, "iroh-relay", "0.98.0",
            Path("src/client.rs"), patch_relay_client, target_root,
        ),
        patch_file(
            packages, "iroh", "0.98.2",
            Path("src/net_report/reportgen.rs"), patch_iroh_probe, target_root,
        ),
    ]
    print("paths=" + json.dumps(paths))


if __name__ == "__main__":
    main()
