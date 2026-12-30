#!/bin/bash

#########################################################################################################
# Runs a command inside the VM as root via qemu-guest-agent and returns its output and exit code. The
# Qemu guest agent must be installed and running inside the VM.
# (C) 2025 Tekmonks. All rights reserved.
# LICENSE: See LICENSE file.
#########################################################################################################
# Params
# {1} VM Name
# {2} Command for the Bash shell, base64 encoded
# {3} Stdin for the command, base64 encoded, or - for none
# {4} Max wait in seconds
#########################################################################################################

VM="{1}"
COMMAND_B64="{2}"
STDIN_B64="{3}"
MAX_WAIT="{4}"

exitFailed() { echo "$1" >&2; exit 1; }

ARGS=$(jq -n --arg cmd "$(echo "$COMMAND_B64" | base64 -d)" '{path: "/bin/bash", arg: ["-c", $cmd], "capture-output": true}') || exitFailed "Bad command"
if [ "$STDIN_B64" != "-" ]; then ARGS=$(echo "$ARGS" | jq --arg data "$STDIN_B64" '. + {"input-data": $data}'); fi
PID=$(virsh -c qemu:///system qemu-agent-command "$VM" "$(jq -cn --argjson args "$ARGS" '{execute: "guest-exec", arguments: $args}')" | jq -er '.return.pid') || exitFailed "Unable to run the command in VM $VM"

for _ in $(seq 1 "$MAX_WAIT"); do
    STATUS=$(virsh -c qemu:///system qemu-agent-command "$VM" "{\"execute\":\"guest-exec-status\",\"arguments\":{\"pid\":$PID}}") || exitFailed "Unable to get the command status from VM $VM"
    [ "$(echo "$STATUS" | jq -r '.return.exited')" == "true" ] && break
    sleep 1
done
[ "$(echo "$STATUS" | jq -r '.return.exited')" == "true" ] || exitFailed "Timed out waiting for the command in VM $VM"

echo "$STATUS" | jq -r '.return["out-data"] // empty' | base64 -d
echo "$STATUS" | jq -r '.return["err-data"] // empty' | base64 -d >&2
exit "$(echo "$STATUS" | jq -r '.return.exitcode // 1')"
