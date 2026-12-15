#!/bin/sh
set -e

# Some NVIDIA container runtimes mount the Vulkan driver library but not its ICD manifest.
if ! ls /etc/vulkan/icd.d/nvidia_icd*.json /usr/share/vulkan/icd.d/nvidia_icd*.json >/dev/null 2>&1; then
  if ldconfig -p | grep -q 'libGLX_nvidia.so.0'; then
    mkdir -p /etc/vulkan/icd.d
    printf '{"file_format_version":"1.0.0","ICD":{"library_path":"libGLX_nvidia.so.0","api_version":"1.3"}}\n' \
      > /etc/vulkan/icd.d/nvidia_icd.json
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
