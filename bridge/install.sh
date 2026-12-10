#!/bin/sh
# SilentSuite Bridge — One-line installer
#
# Usage:
#   curl -fsSL https://silentsuite.io/bridge/install.sh | sh
#
# This script:
# 1. Detects OS and architecture
# 2. Downloads the correct binary from GitHub Releases
# 3. Installs to ~/.local/bin/
# 4. Sets up auto-start (systemd / launchd)
# 5. Launches the bridge (opens browser for first-time login)
#
# Everything is automatic — no prompts, no questions.
#
# License: AGPL-3.0

set -e

TMP_FILE=""
TMP_CHECKSUM=""
cleanup() {
    [ -z "$TMP_FILE" ] || rm -f "$TMP_FILE"
    [ -z "$TMP_CHECKSUM" ] || rm -f "$TMP_CHECKSUM"
}
trap cleanup EXIT

# --- Configuration ---
REPO="silentsuite-io/silentsuite"
BINARY_NAME="silentsuite-bridge"
INSTALL_DIR="${SILENTSUITE_INSTALL_DIR:-$HOME/.local/bin}"

# --- Colors ---
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
BOLD='\033[1m'
NC='\033[0m'

info()  { printf "${GREEN}  ✓${NC} %s\n" "$1"; }
warn()  { printf "${YELLOW}  !${NC} %s\n" "$1"; }
error() { printf "${RED}  ✗${NC} %s\n" "$1" >&2; exit 1; }
step()  { printf "\n${BOLD}%s${NC}\n" "$1"; }

# --- Interactive detection ---
# When run via `curl | sh`, stdin is the pipe, not a terminal.
# Detect this so we can default to yes for prompts.
if [ -t 0 ]; then
    INTERACTIVE=true
else
    INTERACTIVE=false
fi

# Read user input: from /dev/tty if interactive, else default yes
prompt_yn() {
    if [ "$INTERACTIVE" = true ]; then
        printf "%s [Y/n] " "$1"
        read -r answer </dev/tty
        case "$answer" in
            [nN]*) return 1 ;;
            *) return 0 ;;
        esac
    else
        # Non-interactive (piped): default yes
        return 0
    fi
}

# --- Detect OS ---
detect_os() {
    case "$(uname -s)" in
        Linux*)  OS="linux" ;;
        Darwin*) OS="macos" ;;
        MINGW*|MSYS*|CYGWIN*) error "Windows detected. Use PowerShell instead: irm silentsuite.io/bridge/install.ps1 | iex" ;;
        *)       error "Unsupported OS: $(uname -s)" ;;
    esac
}

# --- Detect Architecture ---
detect_arch() {
    case "$(uname -m)" in
        x86_64|amd64)  ARCH="x86_64" ;;
        aarch64|arm64) ARCH="arm64" ;;
        *)             error "Unsupported architecture: $(uname -m)" ;;
    esac
}

# --- Get latest release URL ---
# Fetches the releases list (sorted newest-first) and picks the first matching
# asset across all releases. This survives the umbrella-vs-component split:
# umbrella releases (e.g. v0.1.0-beta) won't carry bridge binaries, so we walk
# past them to the most recent release that actually has a bridge asset
# (bridge-vX.Y.Z prefix going forward, or the legacy vX.Y.Z-bridge suffix).
get_download_url() {
    RELEASE_URL="https://api.github.com/repos/${REPO}/releases?per_page=100"
    ASSET_NAME="${BINARY_NAME}-${OS}-${ARCH}"

    # Trailing `"` anchors the match to the binary itself, not its `.sha256` sidecar.
    if command -v curl >/dev/null 2>&1; then
        DOWNLOAD_URL=$(curl -fsSL "$RELEASE_URL" 2>/dev/null | \
            grep "browser_download_url.*${ASSET_NAME}\"" | \
            head -1 | \
            cut -d '"' -f 4)
    elif command -v wget >/dev/null 2>&1; then
        DOWNLOAD_URL=$(wget -qO- "$RELEASE_URL" 2>/dev/null | \
            grep "browser_download_url.*${ASSET_NAME}\"" | \
            head -1 | \
            cut -d '"' -f 4)
    else
        error "Neither curl nor wget found. Please install one of them."
    fi

    if [ -z "$DOWNLOAD_URL" ]; then
        error "No release found for ${ASSET_NAME}. Check https://github.com/${REPO}/releases"
    fi
}

# --- Download and install ---
install_binary() {
    mkdir -p "$INSTALL_DIR"

    TMP_FILE=$(mktemp)
    if command -v curl >/dev/null 2>&1; then
        curl -fsSL "$DOWNLOAD_URL" -o "$TMP_FILE"
    else
        wget -qO "$TMP_FILE" "$DOWNLOAD_URL"
    fi

    # Verification is mandatory. Never install a binary when the verifier or
    # release sidecar is unavailable, ambiguous, malformed, or mismatched.
    CHECKSUM_URL="${DOWNLOAD_URL}.sha256"
    if command -v sha256sum >/dev/null 2>&1; then
        SHA256CMD="sha256sum"
    elif command -v shasum >/dev/null 2>&1; then
        SHA256CMD="shasum -a 256"
    else
        error "No supported SHA-256 verifier found. Install sha256sum or shasum and retry."
    fi

    TMP_CHECKSUM=$(mktemp)
    if command -v curl >/dev/null 2>&1; then
        curl -fsSL "$CHECKSUM_URL" -o "$TMP_CHECKSUM" || error "Could not download the release checksum; refusing to install an unverified binary."
    else
        wget -qO "$TMP_CHECKSUM" "$CHECKSUM_URL" || error "Could not download the release checksum; refusing to install an unverified binary."
    fi

    if [ "$(tail -c 1 "$TMP_CHECKSUM" | wc -l | tr -d '[:space:]')" != "1" ]; then
        error "Invalid checksum content; expected a newline-terminated checksum line."
    fi

    EXPECTED_HASH=$(awk -v expected_name="$ASSET_NAME" '
        {
            lines += 1
            if (NF == 2 && length($1) == 64 && $1 ~ /^[0-9A-Fa-f]+$/ && $2 == expected_name && $0 == $1 "  " expected_name) hash = tolower($1)
            else invalid = 1
        }
        END {
            if (lines == 1 && !invalid && hash != "") print hash
        }
    ' "$TMP_CHECKSUM")
    if [ -z "$EXPECTED_HASH" ]; then
        error "Invalid checksum content; expected one SHA-256 checksum line."
    fi

    ACTUAL_HASH=$($SHA256CMD "$TMP_FILE" | awk 'NR == 1 { print tolower($1) }')
    if [ -z "$ACTUAL_HASH" ] || [ "$EXPECTED_HASH" != "$ACTUAL_HASH" ]; then
        error "Checksum mismatch! Download may be corrupted."
    fi
    info "Checksum verified"

    mv "$TMP_FILE" "${INSTALL_DIR}/${BINARY_NAME}"
    TMP_FILE=""
    chmod +x "${INSTALL_DIR}/${BINARY_NAME}"

    # macOS: remove quarantine flag so Gatekeeper doesn't block the binary
    if [ "$OS" = "macos" ]; then
        xattr -d com.apple.quarantine "${INSTALL_DIR}/${BINARY_NAME}" 2>/dev/null || true
    fi

    info "Installed to ${INSTALL_DIR}/${BINARY_NAME}"
}

# --- Ensure PATH ---
ensure_path() {
    case ":$PATH:" in
        *":$INSTALL_DIR:"*) return ;;
    esac

    # Add to shell profiles
    ADDED=false
    for profile in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"; do
        if [ -f "$profile" ]; then
            if ! grep -q "$INSTALL_DIR" "$profile" 2>/dev/null; then
                printf '\n# SilentSuite Bridge\nexport PATH="%s:$PATH"\n' "$INSTALL_DIR" >> "$profile"
                ADDED=true
            fi
        fi
    done

    # Fish shell support
    FISH_CONFIG="$HOME/.config/fish/config.fish"
    if [ -f "$FISH_CONFIG" ]; then
        if ! grep -q "$INSTALL_DIR" "$FISH_CONFIG" 2>/dev/null; then
            printf '\n# SilentSuite Bridge\nfish_add_path %s\n' "$INSTALL_DIR" >> "$FISH_CONFIG"
            ADDED=true
        fi
    fi

    if [ "$ADDED" = true ]; then
        info "Added ${INSTALL_DIR} to PATH (restart your shell or run: export PATH=\"${INSTALL_DIR}:\$PATH\")"
    fi

    # Make it available for this script
    export PATH="${INSTALL_DIR}:${PATH}"
}

# --- Setup auto-start ---
# The bridge validates and persists any explicitly exported
# SILENTSUITE_LISTEN_ADDRESS / _LISTEN_PORT / _SERVER_HOSTS / _ALLOW_REMOTE into
# settings.json before writing the autostart entry, so the clean-environment
# restart binds the same way. A non-zero exit means the entry was not confirmed;
# never report success in that case.
setup_autostart() {
    AUTOSTART_CONFIRMED=false
    if "${INSTALL_DIR}/${BINARY_NAME}" --install-autostart; then
        AUTOSTART_CONFIRMED=true
        info "Auto-start configured. Remove with: ${BINARY_NAME} --remove-autostart"
    else
        warn "Auto-start was not confirmed. Review the messages above; retry later with: ${BINARY_NAME} --install-autostart"
    fi
}

dashboard_ready() {
    [ -n "$DASHBOARD_URL" ] || return 1
    attempt=0
    while [ "$attempt" -lt 10 ]; do
        if command -v curl >/dev/null 2>&1; then
            if curl -fsS --max-time 1 "$DASHBOARD_URL" >/dev/null 2>&1; then return 0; fi
        else
            if wget -q --timeout=1 -O /dev/null "$DASHBOARD_URL"; then return 0; fi
        fi
        attempt=$((attempt + 1))
        sleep 1
    done
    return 1
}

# --- Main ---
main() {
    printf "\n${BOLD}  SilentSuite Bridge${NC}\n"
    printf "  E2EE CalDAV/CardDAV sync for your desktop apps\n"

    step "Detecting system..."
    detect_os
    detect_arch
    info "Platform: ${OS}/${ARCH}"

    # Check for existing installation
    if [ -f "${INSTALL_DIR}/${BINARY_NAME}" ]; then
        CURRENT_VERSION=$("${INSTALL_DIR}/${BINARY_NAME}" --version 2>/dev/null || echo "unknown")
        warn "Existing installation found: ${CURRENT_VERSION}"
        if ! prompt_yn "Upgrade to latest version?"; then
            info "Upgrade cancelled."
            exit 0
        fi
    fi

    step "Downloading..."
    get_download_url
    install_binary
    ensure_path

    LOGGED_IN=false
    if prompt_yn "Log in to SilentSuite now?"; then
        step "Launching..."
        printf "\n  Opening your browser to sign in.\n\n"

        # Run login flow — don't let failure kill the script
        if "${INSTALL_DIR}/${BINARY_NAME}" --login; then
            LOGGED_IN=true
            info "Login complete."
        else
            warn "Login did not complete. You can sign in later from the dashboard."
        fi
    fi

    step "Setting up auto-start..."
    setup_autostart
    DASHBOARD_URL=""
    DASHBOARD_HINT=""
    if "${INSTALL_DIR}/${BINARY_NAME}" --help | grep -q -F -- '--dashboard-url'; then
        if DASHBOARD_URL=$("${INSTALL_DIR}/${BINARY_NAME}" --dashboard-url); then
            DASHBOARD_HINT="No dashboard is available for this listener profile."
        else
            DASHBOARD_URL=""
            DASHBOARD_HINT="The Bridge could not resolve its dashboard URL."
        fi
    else
        # Older releases have no read-only way to resolve the active profile.
        DASHBOARD_URL="http://localhost:37358/.web/"
    fi

    BRIDGE_READY=false
    if dashboard_ready; then
        BRIDGE_READY=true
    elif [ "$AUTOSTART_CONFIRMED" = false ]; then
        "${INSTALL_DIR}/${BINARY_NAME}" --no-tray &
        if dashboard_ready; then BRIDGE_READY=true; fi
    fi
    if [ "$BRIDGE_READY" = true ]; then
        info "Bridge dashboard is answering: ${DASHBOARD_URL}"
    elif [ -n "$DASHBOARD_URL" ]; then
        warn "Bridge startup was not confirmed. Check the messages above, or run: ${BINARY_NAME} --no-tray"
    else
        info "$DASHBOARD_HINT"
    fi

    # Print status and dashboard URL
    step "Setup complete!"
    printf "\n  ${GREEN}Bridge installed.${NC}\n"
    if [ -n "$DASHBOARD_URL" ]; then
        printf "  Dashboard: ${BLUE}${DASHBOARD_URL}${NC}\n"
    fi
    if [ "$LOGGED_IN" = false ]; then
        if [ -n "$DASHBOARD_URL" ]; then
            printf "  Sign in:   on the dashboard, or run ${BLUE}${BINARY_NAME} --login${NC}\n"
        else
            printf "  Sign in:   run ${BLUE}${BINARY_NAME} --login${NC}\n"
        fi
    fi
    printf "  Full docs: ${BLUE}https://docs.silentsuite.io/bridge${NC}\n\n"
}

main "$@"
