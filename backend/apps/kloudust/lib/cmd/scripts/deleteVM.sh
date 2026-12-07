#!/bin/bash

# Params
# {1} VM Name - no spaces
# {2} true if the VM was live migrated to another host, only this host's leftovers are then removed - its
#     disks and metadata stay if they are on the shared storage, as the new host runs the VM from them

NAME="{1}"
MIGRATED="{2}"

function exitFailed() {
    echo Failed
    exit 1
}

SPACE_PATTERN=" |'"
if [[ $NAME =~ $SPACE_PATTERN ]]; then 
    printf "VM name $NAME can't have spaces.\n"
    exitFailed
fi

if virsh list | grep $NAME; then
    printf "Power operating $NAME to force shut\n"
    if ! virsh destroy $NAME; then exitFailed; fi
fi

if [ "$MIGRATED" == "true" ] && [ "`readlink -f /kloudust/disks`" == /kloudust/shared/disks ]; then
    printf "Removing $NAME from this host, it was migrated and its disks stay on the shared storage\n"
    # the migration (virsh migrate --undefinesource) normally undefined it already
    if virsh dominfo $NAME &> /dev/null && ! virsh undefine $NAME --nvram; then exitFailed; fi
    rm -f /kloudust/system/firewall/fw_${NAME}_*.sh
    printf "\n\nVM $NAME removed successfully\n"
    exit 0
fi

printf "WARNING!! VM $NAME will be deleted permanently at the end of this operation.\n"

# VMs that were running when the host moved to shared storage run from /kloudust/shared/disks until restarted
VM_DISKS=(`virsh dumpxml $NAME | grep -oP "source\sfile=\s*'\K\/kloudust\/(shared\/)?disks\/$NAME.+?(?=')"`)
if [ -z $VM_DISKS ]; then
    echo Error!! Unable to find VM disk. 
    exitFailed
fi
echo VM disks located at ${VM_DISKS[*]}.

printf "\n\nDeleting $NAME\n"
EPOCH=`date +%s`
if ! virsh undefine $NAME --nvram; then exitFailed; fi
for VM_DISK in "${VM_DISKS[@]}"; do
    DISK_THIS=`echo $VM_DISK | grep -Po "$NAME.*"`
    if ! mv $VM_DISK /kloudust/recyclebin/$DISK_THIS.$EPOCH.qcow2; then echo Failed to move the vm disk to recyclebin; fi
done
if ! mv /kloudust/metadata/$NAME.xml /kloudust/recyclebin/$NAME.$EPOCH.xml; then echo Failed to move the vm xml to recyclebin; fi
if ! mv /kloudust/metadata/$NAME.metadata /kloudust/recyclebin/$NAME.$EPOCH.metadata; then echo Failed to move the vm metadata to recyclebin; fi

# Removal of firewall scripts
for FW_SCRIPT in /kloudust/system/firewall/fw_${NAME}_*.sh; do
    [ -f "$FW_SCRIPT" ] || continue
    if ! rm -f "$FW_SCRIPT"; then echo Failed to remove the vm firewall script $FW_SCRIPT; fi
done

printf "\n\nVM $NAME deleted successfully\n"
exit 0
