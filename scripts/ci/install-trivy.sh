#!/usr/bin/env bash
# Install a pinned Trivy release and check its sha256. Not trivy-action or setup-trivy:
# their tags were hijacked in March 2026 (GHSA-69fq-xp46-6x23). v0.69.3 is an immutable release.
set -euo pipefail
version=0.69.3
sha256=1816b632dfe529869c740c0913e36bd1629cb7688bd5634f4a858c1d57c88b75
archive="trivy_${version}_Linux-64bit.tar.gz"
curl -fsSL -o "/tmp/$archive" "https://github.com/aquasecurity/trivy/releases/download/v${version}/${archive}"
echo "${sha256}  /tmp/${archive}" | sha256sum -c -
tar -xzf "/tmp/$archive" -C /usr/local/bin trivy
trivy --version
