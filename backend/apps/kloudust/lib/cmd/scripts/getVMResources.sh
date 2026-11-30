#!/bin/bash

# Params
# {1} VM name

VM_NAME="{1}"

function exitFailed() {
    echo Failed
    exit 1
}

if ! virsh dominfo "$VM_NAME" >/dev/null; then exitFailed; fi

CPUS=$(virsh dominfo "$VM_NAME" | awk -F: '/^CPU\(s\):/ {gsub(/^[[:space:]]+/, "", $2); print $2}')
MEMORY_KIB=$(virsh dominfo "$VM_NAME" | awk -F: '/^Max memory:/ {gsub(/[^0-9]/, "", $2); print $2}')
DISK_BYTES=0
while IFS= read -r DISK_PATH; do
    [ -z "$DISK_PATH" ] && continue
    DISK_SIZE=$(qemu-img info -U --output=json "$DISK_PATH" 2>/dev/null | jq -r '."virtual-size" // 0')
    if ! [[ "$DISK_SIZE" =~ ^[0-9]+$ ]]; then DISK_SIZE=$(stat -c%s "$DISK_PATH" 2>/dev/null || echo 0); fi
    DISK_BYTES=$((DISK_BYTES + DISK_SIZE))
done < <(virsh domblklist "$VM_NAME" --details | awk '$2 == "disk" && $4 != "-" {print $4}')

if ! [[ "$CPUS" =~ ^[0-9]+$ ]] || ! [[ "$MEMORY_KIB" =~ ^[0-9]+$ ]]; then exitFailed; fi

printf 'KLOUDUST_VM_CPUS=%s\nKLOUDUST_VM_MEMORY=%s\nKLOUDUST_VM_DISK=%s\n' \
    "$CPUS" "$((MEMORY_KIB * 1024))" "$DISK_BYTES"
