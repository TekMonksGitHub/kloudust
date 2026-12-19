#!/bin/bash

# Moves this host from the old folder layout to the new one: VM data goes to /kloudust/shared and host-only
# files go to /kloudust/local. Running VMs keep running, their disks are moved live. Safe to run again: it
# continues where an earlier run stopped, and changes nothing on a host that is already migrated.
#
# Steps
#   1. checks the old folders are on the same filesystem as /kloudust, so every move is an instant rename
#   2. moves the disks of running VMs live, see moveDiskLive
#   3. moves the old folders to their new place, see moveFolder
#   4. switches the CD-ROMs of running VMs to their new path
#   5. updates everything that still points to the old paths

SHARED_FOLDERS="catalog disks metadata snapshots recyclebin"
LOCAL_FOLDERS="drivers temp system etc"
OLD_PATH_REGEX="/kloudust/(${SHARED_FOLDERS// /|}|${LOCAL_FOLDERS// /|})/"
TO_NEW_PATHS="s#/kloudust/(${SHARED_FOLDERS// /|})/#/kloudust/shared/\1/#g; s#/kloudust/(${LOCAL_FOLDERS// /|})/#/kloudust/local/\1/#g"
WORK_FOLDER=/kloudust/.kdmove       # temporary disk layers of the live moves

function exitFailed() {
    echo Error: $1
    echo Failed
    exit 1
}

function newPath() { sed -E "$TO_NEW_PATHS" <<< "$1"; }

# prints "target file" for each disk ($2 is disk) or CD-ROM ($2 is cdrom) of VM $1 that is a file
function vmFiles() { sudo virsh domblklist $1 --details | awk -v d=$2 '$1=="file" && $2==d && $4!="-" {print $3, $4}'; }

# prints one field of the image info of disk file $1: format, virtual-size or backing-filename
function imageInfo() { sudo qemu-img info -U --output=json "$1" | jq -r ".[\"$2\"] // empty"; }

function exists() { sudo test -e "$1" || sudo test -L "$1"; }

function isFolder() { sudo test -d "$1" && ! sudo test -L "$1"; }

# Gives file $1 a second name $2, instant on the same filesystem. Both names are the same file until moveFolder
# removes the old one. A different file already named $2 stops the script, nothing is overwritten.
function linkFile() {
    if sudo test "$1" -ef "$2"; then return 0; fi     # an earlier run did it
    sudo mkdir -p "$(dirname "$2")" && sudo ln "$1" "$2" || exitFailed "Unable to link $1 to $2."
}

# Moves disk $2 of running VM $1, now at $3, to its new path without stopping the VM. Only the few writes made
# meanwhile are copied. A run that stopped half-way left the VM on one of the temporary layers, then the steps
# already done are skipped.
function moveDiskLive() {
    local VM=$1 DISK=$2 SOURCE=$3 LAYER1=$WORK_FOLDER/$1.$2.layer1.qcow2 LAYER2=$WORK_FOLDER/$1.$2.layer2.qcow2 OLD NEW

    # freeze: the temporary layer 1 takes the VM's writes, so the disk file stops changing
    if [ "$SOURCE" != "$LAYER1" ] && [ "$SOURCE" != "$LAYER2" ]; then
        echo "Freezing disk $DISK of $VM"
        local OTHER_DISKS=$(sudo virsh domblklist $VM --details | awk -v d=$DISK 'NR>2 && $3 && $3!=d {printf "--diskspec %s,snapshot=no ", $3}')
        sudo rm -f "$LAYER1"     # left by a run that stopped before the VM used it
        sudo virsh snapshot-create-as $VM --disk-only --no-metadata --atomic --diskspec $DISK,snapshot=external,file=$LAYER1 $OTHER_DISKS > /dev/null ||
            exitFailed "Unable to freeze disk $DISK of $VM, it still runs from $SOURCE."
    fi

    # switch: the frozen disk file gets its new name too, and the VM moves onto layer 2 on top of the new name
    if [ "$SOURCE" != "$LAYER2" ]; then
        OLD=$(imageInfo "$LAYER1" backing-filename)
        NEW=$(newPath "$OLD")
        linkFile "$OLD" "$NEW"
        echo "Switching disk $DISK of $VM to $NEW"
        sudo rm -f "$LAYER2"
        sudo qemu-img create -q -f qcow2 -u -F $(imageInfo "$NEW" format) -b "$NEW" "$LAYER2" $(imageInfo "$NEW" virtual-size) &&
        sudo virsh blockcopy $VM $DISK --dest "$LAYER2" --format qcow2 --shallow --reuse-external --wait --pivot --transient-job > /dev/null ||
            exitFailed "Unable to switch disk $DISK of $VM, it runs from $LAYER1 until this is fixed and the script runs again."
    fi

    # merge: layer 2 is merged into the disk file below it, the VM now runs from the new path alone
    NEW=$(imageInfo "$LAYER2" backing-filename)
    echo "Merging disk $DISK of $VM"
    sudo virsh blockcommit $VM $DISK --active --wait --pivot > /dev/null ||
        exitFailed "Unable to merge disk $DISK of $VM, it runs from $LAYER2 until this is fixed and the script runs again."
    [ "$(vmFiles $VM disk | awk -v d=$DISK '$1==d {print $2}')" == "$NEW" ] || exitFailed "Disk $DISK of $VM didn't end up at $NEW."
    sudo rm -f "$LAYER1" "$LAYER2"
}

# Moves folder $1 to $2. If $2 doesn't exist yet the folder is renamed, which is instant. Otherwise (an earlier
# run, or a disk moved live) each entry is moved into $2. A name in $2 taken by a different file stops the
# script, nothing is overwritten.
function moveFolder() {
    local FROM=$1 TO=$2 ENTRY
    exists "$FROM" || return 0
    if ! exists "$TO"; then sudo mv -T "$FROM" "$TO" || exitFailed "Unable to move $FROM to $TO."; return 0; fi
    while IFS= read -r -d '' ENTRY; do
        if ! exists "$TO/$ENTRY"; then sudo mv -T "$FROM/$ENTRY" "$TO/$ENTRY" || exitFailed "Unable to move $FROM/$ENTRY."
        elif sudo test "$FROM/$ENTRY" -ef "$TO/$ENTRY"; then sudo rm -f "$FROM/$ENTRY"     # the same file, linked by a live move
        elif isFolder "$FROM/$ENTRY" && isFolder "$TO/$ENTRY"; then moveFolder "$FROM/$ENTRY" "$TO/$ENTRY"
        else exitFailed "$TO/$ENTRY already exists and isn't $FROM/$ENTRY, move one of them away and run this again."; fi
    done < <(sudo find "$FROM" -mindepth 1 -maxdepth 1 -printf '%f\0')
    sudo rmdir "$FROM" || exitFailed "Unable to remove $FROM, it isn't empty."
}

# replaces the old paths in the given files, touching only the files that have any
function updateFiles() {
    for FILE in "$@"; do
        sudo test -f "$FILE" && sudo grep -qE "$OLD_PATH_REGEX" "$FILE" || continue
        echo "Updating the paths in $FILE"
        sudo sed -i -E "$TO_NEW_PATHS" "$FILE" || exitFailed "Unable to update $FILE."
    done
}


printf "Checking the host\n"
ROOT_FILESYSTEM=$(sudo stat -c %d /kloudust) || exitFailed "/kloudust not found, this isn't a Kloudust host."
for F in $SHARED_FOLDERS $LOCAL_FOLDERS shared local; do
    if exists /kloudust/$F && [ "$(sudo stat -c %d /kloudust/$F)" != "$ROOT_FILESYSTEM" ]; then
        exitFailed "/kloudust/$F is on a different filesystem than /kloudust, moving it would copy it. Move it by hand."
    fi
done
for VM in $(sudo virsh list --inactive --name); do
    if sudo virsh dumpxml --inactive $VM | grep -qF "$WORK_FOLDER/"; then
        exitFailed "VM $VM was stopped in the middle of a disk move. Start it and run this again, the move then continues."
    fi
done
if ! sudo mkdir -p /kloudust/shared /kloudust/local $WORK_FOLDER; then exitFailed "Unable to create the new folders."; fi


printf "\n\nMoving the disks of running VMs\n"
for VM in $(sudo virsh list --name); do
    while read DISK SOURCE; do
        if [[ $SOURCE =~ ^$OLD_PATH_REGEX || $SOURCE == $WORK_FOLDER/* ]]; then moveDiskLive $VM $DISK "$SOURCE"; fi
    done < <(vmFiles $VM disk)
done


printf "\n\nMoving the folders\n"
# the pyshell agent installs itself at its new place when it was down, then the old copy is unused
if exists /kloudust/local/system/pyshell; then sudo rm -rf /kloudust/system/pyshell; fi
for F in $SHARED_FOLDERS; do moveFolder /kloudust/$F /kloudust/shared/$F; done
for F in $LOCAL_FOLDERS; do moveFolder /kloudust/$F /kloudust/local/$F; done


printf "\n\nSwitching the CD-ROMs of running VMs\n"
for VM in $(sudo virsh list --name); do
    while read DRIVE SOURCE; do
        [[ $SOURCE =~ ^$OLD_PATH_REGEX ]] || continue
        NEW=$(newPath "$SOURCE")
        echo "Switching CD-ROM $DRIVE of $VM to $NEW"
        if ! sudo virsh change-media $VM $DRIVE "$NEW" --update --live > /dev/null; then exitFailed "Unable to switch CD-ROM $DRIVE of $VM."; fi
    done < <(vmFiles $VM cdrom)
done


printf "\n\nUpdating everything that points to the old paths\n"
for VM in $(sudo virsh list --all --name); do
    XML=$(sudo virsh dumpxml --inactive --security-info $VM) || exitFailed "Unable to read the definition of $VM."
    grep -qE "$OLD_PATH_REGEX" <<< "$XML" || continue
    echo "Updating the paths in the definition of $VM"
    sed -E "$TO_NEW_PATHS" <<< "$XML" | sudo virsh define /dev/stdin > /dev/null || exitFailed "Unable to update the definition of $VM."
done
updateFiles $(sudo find /kloudust/shared/metadata /kloudust/local/system/hostinit /kloudust/local/system/vmhooks /kloudust/local/system/firewall -maxdepth 1 -type f 2>/dev/null)
# the pyshell agent running this script keeps running, it starts from its new path next time
updateFiles /usr/lib/systemd/system/kd-startup.service /etc/libvirt/hooks/qemu /lib/systemd/system/pyshell.service
if ! sudo systemctl daemon-reload; then exitFailed "Unable to reload systemd."; fi

LEFT=""
for VM in $(sudo virsh list --all --name); do
    if { sudo virsh dumpxml $VM; sudo virsh dumpxml --inactive $VM; } | grep -qE "$OLD_PATH_REGEX|$WORK_FOLDER/"; then LEFT="$LEFT $VM"; fi
done
if [ -n "$LEFT" ]; then exitFailed "These VMs still use old paths or temporary disk layers:$LEFT"; fi
sudo rmdir $WORK_FOLDER 2>/dev/null

printf "\n\nHost moved to the new folder layout successfully\n"
exit 0
