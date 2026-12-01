#!/bin/bash

if type update-alternatives 2>/dev/null >&1; then
    # Remove previous link if it doesn't use update-alternatives
    if [ -L '/usr/bin/${executable}' -a -e '/usr/bin/${executable}' -a "`readlink '/usr/bin/${executable}'`" != '/etc/alternatives/${executable}' ]; then
        rm -f '/usr/bin/${executable}'
    fi
    update-alternatives --install '/usr/bin/${executable}' '${executable}' '/opt/${sanitizedProductName}/${executable}' 100 || ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
else
    ln -sf '/opt/${sanitizedProductName}/${executable}' '/usr/bin/${executable}'
fi

# Ubuntu 23.10+ restricts unprivileged user namespaces through AppArmor, which makes
# Electron abort at launch. This script runs as root (unrestricted), so the stock
# `unshare --user` probe passes here even though it fails for normal users. Ship an
# AppArmor profile that grants `userns` to this binary, as Chrome and Claude Desktop do.
APPARMOR_PROFILE='/etc/apparmor.d/${executable}'
SANDBOX_OK=0
if [ -d /etc/apparmor.d ] && [ -e /etc/apparmor.d/abi/4.0 ] && hash apparmor_parser 2>/dev/null; then
    cat > "$APPARMOR_PROFILE" <<'EOF'
abi <abi/4.0>,
include <tunables/global>

profile ${executable} "/opt/${sanitizedProductName}/${executable}" flags=(unconfined) {
  userns,

  include if exists <local/${executable}>
}
EOF
    if apparmor_parser -r "$APPARMOR_PROFILE" 2>/dev/null; then
        SANDBOX_OK=1
    else
        # Don't leave a profile AppArmor can't load: it would retry (and log an error) at every boot.
        rm -f "$APPARMOR_PROFILE"
    fi
fi

restricted_userns() {
    [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = "1" ]
}

if [ "$SANDBOX_OK" = 1 ]; then
    chmod 0755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
elif restricted_userns || ! { [[ -L /proc/self/ns/user ]] && unshare --user true; }; then
    # No user namespaces for normal users: fall back to the SUID sandbox helper.
    chmod 4755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
else
    chmod 0755 '/opt/${sanitizedProductName}/chrome-sandbox' || true
fi

if hash update-mime-database 2>/dev/null; then
    update-mime-database /usr/share/mime || true
fi

if hash update-desktop-database 2>/dev/null; then
    update-desktop-database /usr/share/applications || true
fi

if hash gtk-update-icon-cache 2>/dev/null; then
    gtk-update-icon-cache -f -t /usr/share/icons/hicolor >/dev/null 2>&1 || true
fi
