"""Prepare the pinned transport with a shared browser endpoint for direct dials."""

import json
from pathlib import Path
import shutil
import subprocess


def main():
    net = Path(__file__).resolve().parent
    metadata = subprocess.check_output([
        "cargo", "metadata", "--locked", "--format-version", "1",
        "--filter-platform", "wasm32-unknown-unknown", "--manifest-path", str(net / "Cargo.toml"),
    ], text=True)
    package = next(
        package for package in json.loads(metadata)["packages"]
        if package["name"] == "iroh-webrtc-transport" and package["version"] == "0.1.0-alpha.2"
    )
    source = Path(package["manifest_path"]).parent
    target = net / "target" / "patched-iroh-webrtc-transport-0.1.0-alpha.2"
    relative = Path("src/browser_runtime/node/core.rs")
    original = (source / relative).read_text()
    restart = original.index("    #[cfg(all(target_family = \"wasm\", target_os = \"unknown\"))]\n"
                             "    pub(in crate::browser_runtime) async fn restart_webrtc_endpoint(")
    end = original.index("    pub(in crate::browser_runtime) fn node_close_result(", restart)
    patched = original[:restart] + original[end:]
    patched = patched.replace("let endpoint = self.restart_webrtc_endpoint().await?;",
                              "let endpoint = self.webrtc_endpoint()?;", 1)
    patched = patched.replace("    #[cfg(test)]\n    pub(in crate::browser_runtime) fn webrtc_endpoint(",
                              "    #[cfg(any(test, all(target_family = \"wasm\", target_os = \"unknown\")))]\n"
                              "    pub(in crate::browser_runtime) fn webrtc_endpoint(", 1)
    destination = target / relative
    if not destination.is_file() or destination.read_text() != patched:
        shutil.copytree(source, target, dirs_exist_ok=True)
        destination.write_text(patched)
    print("paths=" + json.dumps([str(target)]))


if __name__ == "__main__":
    main()
