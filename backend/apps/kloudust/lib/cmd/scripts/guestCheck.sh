#!/bin/bash

#########################################################################################################
# Waits till the VM has booted - cloud-init or cloudbase-init has finished, network and services are up
# (C) 2026 Tekmonks. All rights reserved.
# LICENSE: See LICENSE file.
#########################################################################################################
# Params
# {1} VM Name
# {2} Max Wait (optional)
#########################################################################################################

VM="{1}"
MAX_WAIT="{2}"
MAX_WAIT="${MAX_WAIT:-120}"

INTERVAL=10
MAX_ATTEMPTS=$(( MAX_WAIT / INTERVAL ))

# The guest agent can only answer if the VM is running, so don't wait on a stopped VM
STATE=$(virsh -c qemu:///system domstate "$VM" 2>/dev/null | xargs)
echo "KD_DOMSTATE=$STATE"
if [ "$STATE" != "running" ]; then exit 1; fi

CMD=(/bin/sh -c 'S=$(systemctl is-system-running); [ "$S" = running ] || [ "$S" = degraded ]')
if virsh -c qemu:///system dumpxml "$VM" | grep -qE 'microsoft\.com/win|windows'; then CMD=(powershell -Command "if ((Get-Service cloudbase-init -ErrorAction SilentlyContinue).Status -eq 'Running') { exit 1 }; if (Get-NetAdapter -Physical | Where-Object Status -ne 'Up') { exit 1 }; exit 0"); fi
PAYLOAD=$(jq -cn --arg p "${CMD[0]}" --arg a "${CMD[1]}" --arg s "${CMD[2]}" '{execute: "guest-exec", arguments: {path: $p, arg: [$a, $s]}}')

PID=""
for ((i=1; i<=MAX_ATTEMPTS; i++)); do
    [ -n "$PID" ] || PID=$(virsh -c qemu:///system qemu-agent-command "$VM" "$PAYLOAD" 2>/dev/null | jq -r '.return.pid // empty')
    sleep 1
    STATUS=""
    [ -n "$PID" ] && STATUS=$(virsh -c qemu:///system qemu-agent-command "$VM" "{\"execute\":\"guest-exec-status\",\"arguments\":{\"pid\":$PID}}" 2>/dev/null)
    if jq -e '.return.exitcode == 0' <<< "$STATUS" >/dev/null 2>&1; then
        echo "QEMU guest agent is running inside the VM: $VM"
        exit 0
    fi
    jq -e '.return.exited == false' <<< "$STATUS" >/dev/null 2>&1 || PID=""

    if (( i < MAX_ATTEMPTS )); then
        sleep "$INTERVAL"
    fi
done

echo "Timed out waiting for QEMU guest agent in VM: $VM"
exit 1
