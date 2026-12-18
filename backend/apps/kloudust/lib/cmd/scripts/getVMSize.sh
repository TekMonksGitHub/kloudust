#!/bin/bash

# Params
# {1} VM Name
# {2} JSON out splitter
# {3} Name of the VM's primary disk, as recorded in the DB
# {4} Space separated names of the VM's disks, as recorded in the DB, used to find the detached ones

NAME="{1}"
SPLITTER="{2}"
PRIMARY_DISK="{3}"
DB_DISKS="{4}"

function diskSizeBytes() {
    local BYTES=`qemu-img info -U $1 2>/dev/null | grep -oP '^virtual size:.*\(\K[0-9]+'`
    echo ${BYTES:-0}
}

function addDisk() {
    DISKS="$DISKS,{\"diskname\":\"$1\",\"size\":`diskSizeBytes $2`,\"attached\":$3}"
}

XML=`virsh dumpxml --inactive $NAME`
CORES=`virsh vcpucount $NAME --active --config`
MEMORY=`grep -oP "<currentMemory unit='KiB'>\K[0-9]+" <<< "$XML"`
if [ -z "$CORES" ] || [ -z "$MEMORY" ]; then echo "Error: unable to read the size of VM $NAME."; echo Failed; exit 1; fi

DISKS=""
for F in `grep -oP "source\s+file='\K/kloudust/shared/disks/${NAME}(_[^']+)?\.qcow2" <<< "$XML"`; do
    DISK=${F#/kloudust/shared/disks/${NAME}_}; DISK=${DISK%.qcow2}
    if [ "$F" == "/kloudust/shared/disks/$NAME.qcow2" ]; then DISK=$PRIMARY_DISK; fi
    addDisk $DISK $F true
done
for DISK in $DB_DISKS; do
    F=/kloudust/shared/disks/${NAME}_$DISK.qcow2
    if [ -f $F ] && ! grep -qF "'$F'" <<< "$XML"; then addDisk $DISK $F false; fi
done

cat <<ENDJSON
$SPLITTER
{"cores": $CORES, "memory": $(($MEMORY*1024)), "disks": [${DISKS#,}]}
ENDJSON
exit 0
