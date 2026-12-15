#!/bin/sh
set -e

# Some NVIDIA container runtimes mount the Vulkan driver library but not its ICD manifest.
# System manifest directories can be read-only, so add one from a temporary file instead.
# Failures only warn: the worker must still start and report the missing driver itself.
nvidia_icd() {
  for file in /etc/vulkan/icd.d/nvidia_icd*.json /usr/share/vulkan/icd.d/nvidia_icd*.json; do
    [ -r "$file" ] && return 0
  done
  return 1
}
if ! nvidia_icd; then
  if ldconfig -p 2>/dev/null | grep -q 'libGLX_nvidia.so.0'; then
    icd="${TMPDIR:-/tmp}/mutracer-nvidia-icd.json"
    if printf '{"file_format_version":"1.0.0","ICD":{"library_path":"libGLX_nvidia.so.0","api_version":"1.3"}}\n' \
      2>/dev/null >"$icd"; then
      export VK_ADD_DRIVER_FILES="${VK_ADD_DRIVER_FILES:+$VK_ADD_DRIVER_FILES:}$icd"
    else
      echo "mutracer: cannot write $icd for the NVIDIA Vulkan driver." >&2
    fi
  elif [ -e /dev/nvidiactl ]; then
    echo "mutracer: the NVIDIA Vulkan driver is not mounted. Start the container with NVIDIA_DRIVER_CAPABILITIES=all." >&2
  fi
fi

# serve: keep the container running for interactive use, with SSH when PUBLIC_KEY is set.
if [ "$1" = serve ]; then
  if [ -n "$PUBLIC_KEY" ]; then
    mkdir -p -m 700 /root/.ssh
    printf '%s\n' "$PUBLIC_KEY" >> /root/.ssh/authorized_keys
    chmod 600 /root/.ssh/authorized_keys
    ssh-keygen -A
    mkdir -p /run/sshd
    /usr/sbin/sshd
  fi
  exec sleep infinity
fi
exec "$@"
