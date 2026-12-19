#!/bin/bash

# Params
# {1} - Domain / VM name
# {2} - The operation to perform
# {3} - The CPU model family recorded for this host, used to fix the VM's CPU model before starting it

VM_NAME="{1}"
POWER_OP="{2}"
HOST_CPU_MODEL="{3}"
WAIT_TIME=10    # seconds to wait before checking the state after a reboot or reset

function exitFailed() {
    echo Failed
    exit 1
}

# Makes sure the VM's CPU model can run on this host, switches it to the host's CPU
# model family if not (eg the VM was cold migrated here from a newer host).
function ensureVMCPURunsOnHost() {
    local XML="/kloudust/local/temp/cpucheck_$VM_NAME.xml"
    if ! virsh dumpxml --inactive "$VM_NAME" > "$XML"; then return 1; fi

    local CPU_MODE=`grep -o "<cpu [^>]*mode='[^']*'" "$XML" | sed -E "s/.*mode='([^']*)'.*/\1/"`
    local VM_CPU_MODEL=`sed -n "/<cpu /,/<\/cpu>/p" "$XML" | grep -o "<model[^>]*>[^<]*</model>" | sed -E 's/.*>([^<]+)<\/model>/\1/' | head -n1`
    if [ "$CPU_MODE" != "custom" ] || [ -z "$VM_CPU_MODEL" ]; then rm -f "$XML"; return 0; fi  # host-model, host-passthrough or default CPU run anywhere

    local COMPARE=`virsh hypervisor-cpu-compare --virttype kvm "$XML" 2>&1`
    if echo "$COMPARE" | grep -qiE "identical|superset"; then rm -f "$XML"; return 0; fi
    if ! echo "$COMPARE" | grep -qi "incompatible" && \
        virsh domcapabilities --virttype kvm | grep -q "<model usable='yes'[^>]*>$VM_CPU_MODEL</model>"; then rm -f "$XML"; return 0; fi  # older libvirt without hypervisor-cpu-compare

    echo "CPU model $VM_CPU_MODEL of $VM_NAME can't run on this host, switching it to $HOST_CPU_MODEL"
    if [[ "$HOST_CPU_MODEL" == host-* ]]; then
        sed -i -E "/<cpu /,/<\/cpu>/{s/<cpu [^>]*>/<cpu mode='$HOST_CPU_MODEL' check='partial'>/; /<model[^>]*>[^<]*<\/model>/d; /<vendor>/d; /<feature /d}" "$XML"
    else
        sed -i -E "/<cpu /,/<\/cpu>/{s#(<model[^>]*>)[^<]*(</model>)#\1$HOST_CPU_MODEL\2#; /<vendor>/d; /<feature /d}" "$XML"
    fi

    # A managed save image holds the old CPU state and can't be restored here, so it has to go
    if virsh dominfo "$VM_NAME" | grep -qE "Managed save:\s+yes"; then
        echo "WARNING!! Discarding the managed save state of $VM_NAME, it was saved with an incompatible CPU. VM will cold boot."
        if ! virsh managedsave-remove "$VM_NAME"; then return 1; fi
    fi

    if ! virsh define "$XML"; then return 1; fi
    rm -f "$XML"
    virsh dumpxml "$VM_NAME" > "/kloudust/shared/metadata/$VM_NAME.xml"
    return 0
}

function backgroundCheckAndStartIfNeeded() {
    (
        sleep "$WAIT_TIME"
        STATE=$(virsh domstate "$VM_NAME" | xargs)
        if [ "$STATE" == "shut off" ]; then ensureVMCPURunsOnHost; virsh start "$VM_NAME"; fi
    ) &
}

if [ "$POWER_OP" == "start" ]; then
    if ! ensureVMCPURunsOnHost; then echo "Unable to fix the CPU model of $VM_NAME for this host"; exitFailed; fi
fi

echo "Power operating $VM_NAME to $POWER_OP"
if ! virsh $POWER_OP "$VM_NAME"; then exitFailed; fi
if [[ "$POWER_OP" == "reboot" || "$POWER_OP" == "reset" ]]; then backgroundCheckAndStartIfNeeded; fi
exit 0