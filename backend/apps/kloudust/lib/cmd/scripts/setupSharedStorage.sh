#!/bin/bash

# Moves this host's /kloudust/shared onto shared storage (NAS or SAN) that every host on it mounts at the same
# place. Running VMs keep running, their disks are moved live. Safe to run again: it continues where an earlier
# run stopped, and on a host already on this storage it only refreshes the iSCSI host list.
#
# Steps
#   1. prepares the host: storage client software, libvirt waiting for the storage at boot, OCFS2 port (iSCSI)
#   2. mounts the storage at /kloudust/shared_temp and checks it: write access, storage ID, free space, name clashes
#   3. freezes the disks of running VMs, see freezeDisk
#   4. copies everything in /kloudust/shared onto the storage, undone if it fails
#   5. hands /kloudust/shared over to the storage: unmounts the temporary mount, moves the local folder aside, mounts
#   6. switches the running VMs onto the copies on the storage, see switchDisk
#   7. deletes the local copies
#
# Parameters
#   {1} storage type: nfs, cifs or iscsi
#   {2} storage server IP or DNS name
#   {3} NFS export path, CIFS share name, or iSCSI target name (IQN)
#   {4} CIFS user or iSCSI CHAP user (optional)
#   {5} password for that user, base64 encoded
#   {6} iSCSI only: every host as number:hostname:IP, comma separated, this host included
#   {7} storage ID from the Kloudust DB, every host on this storage has the same one

STORAGE_TYPE="{1}"
STORAGE_SERVER="{2}"
STORAGE_SHARE="{3}"
STORAGE_USERNAME="{4}"
STORAGE_PASSWORD=$(echo "{5}" | base64 -d)
ISCSI_HOST_LINES=$(tr , '\n' <<< "{6}")       # one number:hostname:IP per line
STORAGE_ID="{7}"

SHARED=/kloudust/shared
TEMP_MOUNT=/kloudust/shared_temp
LOCAL_COPY=/kloudust/shared_old         # the local /kloudust/shared once the storage took its place
WORK_FOLDER=/kloudust/.kdmove           # temporary disk layers of the live moves
SHARED_FOLDERS="catalog disks metadata snapshots recyclebin"
CIFS_LOGIN_FILE=/etc/kloudust/nas.cred
# the group that owns VM files has a different name on RedHat and Ubuntu
if command -v yum > /dev/null 2>&1; then VM_GROUP=qemu; else VM_GROUP=libvirt; fi

function exitFailed() {
    echo Error: $1
    echo Failed
    exit 1
}

function exists() { sudo test -e "$1" || sudo test -L "$1"; }

# prints "target file" for each disk ($2 is disk) or CD-ROM ($2 is cdrom) of VM $1 that is a file
function vmFiles() { sudo virsh domblklist $1 --details | awk -v d=$2 '$1=="file" && $2==d && $4!="-" {print $3, $4}'; }

# prints "VM target file" for each disk of a running VM that is a file
function runningVmDisks() { for VM in $(sudo virsh list --name); do vmFiles $VM disk | sed "s/^/$VM /"; done; }

# prints one field of the image info of disk file $1: format, virtual-size or backing-filename
function imageInfo() { sudo qemu-img info -U --output=json "$1" | jq -r ".[\"$2\"] // empty"; }

# installs a package if the command $1 it provides is missing, $2 is the Ubuntu package and $3 the RedHat one
function installIfMissing() {
    PATH=$PATH:/sbin:/usr/sbin command -v $1 > /dev/null && return 0
    if command -v yum > /dev/null; then sudo yum -y install $3; else yes | sudo DEBIAN_FRONTEND=noninteractive apt -qq -y install $2; fi ||
        exitFailed "Unable to install the package that provides $1."
}


# Each prepare function sets how the storage is mounted: MOUNT_SOURCE, MOUNT_TYPE and MOUNT_OPTIONS

function prepareNfs() {
    # NFS 4.1: locking is part of the protocol, no separate lock service is needed
    MOUNT_SOURCE=$STORAGE_SERVER:$STORAGE_SHARE MOUNT_TYPE=nfs MOUNT_OPTIONS=vers=4.1,hard,_netdev,nofail
}

function prepareCifs() {
    # the password goes in a file only root can read, not in /etc/fstab. Created empty first so it is never readable by others.
    sudo install -D -m 600 /dev/null $CIFS_LOGIN_FILE || exitFailed "Unable to create $CIFS_LOGIN_FILE."
    printf "username=%s\npassword=%s\n" "$STORAGE_USERNAME" "$STORAGE_PASSWORD" | sudo tee $CIFS_LOGIN_FILE > /dev/null || exitFailed "Unable to write $CIFS_LOGIN_FILE."
    # shortcut: noperm = no permission checks on this host, as libvirt can't change file owners on CIFS. Any local user
    # on the host can read the VM disks, fine if hosts only run Kloudust, otherwise use NFS.
    MOUNT_SOURCE=//$STORAGE_SERVER/$STORAGE_SHARE MOUNT_TYPE=cifs
    MOUNT_OPTIONS=credentials=$CIFS_LOGIN_FILE,vers=3.0,noperm,file_mode=0660,dir_mode=0770,_netdev,nofail
}

# With iSCSI every host sees the same raw disk. Two hosts writing to a normal filesystem would corrupt it, so we use
# OCFS2, which is made for that. The hosts form a group (a cluster) and each one must list all the others.
function printOcfs2HostList() {
    printf "cluster:\n\tnode_count = %s\n\theartbeat_mode = local\n\tname = kloudust\n" $(wc -l <<< "$ISCSI_HOST_LINES")
    while IFS=: read HOST_NUMBER HOST_NAME HOST_IP; do
        printf "\nnode:\n\tip_port = 7777\n\tip_address = %s\n\tnumber = %s\n\tname = %s\n\tcluster = kloudust\n" $HOST_IP $HOST_NUMBER $HOST_NAME
    done <<< "$ISCSI_HOST_LINES"
}

function joinOcfs2Group() {
    cut -d: -f2 <<< "$ISCSI_HOST_LINES" | grep -qxF "$(uname -n)" || exitFailed "This host ($(uname -n)) is not in the host list."
    sudo mkdir -p /etc/ocfs2 && printOcfs2HostList | sudo tee /etc/ocfs2/cluster.conf > /dev/null || exitFailed "Unable to write /etc/ocfs2/cluster.conf."
    # start the group at every boot, and now
    sudo touch /etc/default/o2cb &&
    sudo sed -i '/^O2CB_ENABLED=/d; /^O2CB_BOOTCLUSTER=/d' /etc/default/o2cb &&
    printf "O2CB_ENABLED=true\nO2CB_BOOTCLUSTER=kloudust\n" | sudo tee -a /etc/default/o2cb > /dev/null || exitFailed "Unable to write /etc/default/o2cb."
    # register-cluster adds new hosts to a running group too, but it can't drop or renumber one
    sudo systemctl enable --now o2cb && sudo o2cb register-cluster kloudust || exitFailed "Unable to start the OCFS2 cluster."
    for HOST_NAME in $(cut -d: -f2 <<< "$ISCSI_HOST_LINES"); do
        [ -d /sys/kernel/config/cluster/kloudust/node/$HOST_NAME ] ||
            exitFailed "The running OCFS2 cluster did not take $HOST_NAME, its number may have belonged to a deleted host. Stop the VMs, unmount $SHARED and run systemctl restart o2cb, then retry."
    done
}

# logs in to the iSCSI target and sets ISCSI_DEVICE to the disk it shows up as (like /dev/sdb)
function connectToIscsiTarget() {
    local SERVER_IP=$(getent ahostsv4 $STORAGE_SERVER | awk '{print $1; exit}')
    [ -n "$SERVER_IP" ] || exitFailed "Unable to resolve $STORAGE_SERVER."
    local ISCSIADM="sudo iscsiadm -m node -T $STORAGE_SHARE -p $SERVER_IP"
    sudo iscsiadm -m discovery -t sendtargets -p $SERVER_IP > /dev/null && $ISCSIADM -o update -n node.startup -v automatic ||
        exitFailed "iSCSI target $STORAGE_SHARE not found on $STORAGE_SERVER."
    if [ -n "$STORAGE_USERNAME" ]; then
        $ISCSIADM -o update -n node.session.auth.authmethod -v CHAP &&
        $ISCSIADM -o update -n node.session.auth.username -v "$STORAGE_USERNAME" &&
        $ISCSIADM -o update -n node.session.auth.password -v "$STORAGE_PASSWORD" || exitFailed "Unable to set the iSCSI CHAP login."
    fi
    # log in, unless a previous run already did
    sudo iscsiadm -m session 2>/dev/null | awk -v t=$STORAGE_SHARE '$4==t' | grep -q . || $ISCSIADM --login ||
        exitFailed "iSCSI login to $STORAGE_SHARE failed, check the CHAP user and password."
    local DISK_LINKS
    for ATTEMPT in $(seq 10); do       # the disk shows up a moment after the login
        DISK_LINKS=$(ls /dev/disk/by-path/ 2>/dev/null | grep -F -- "-iscsi-$STORAGE_SHARE-lun-" | grep -v -- -part)
        [ -n "$DISK_LINKS" ] && break
        sleep 1
    done
    [ $(wc -w <<< "$DISK_LINKS") == 1 ] || exitFailed "iSCSI target $STORAGE_SHARE must export exactly one LUN, found: $(echo $DISK_LINKS)"
    ISCSI_DEVICE=$(readlink -f /dev/disk/by-path/$DISK_LINKS)
}

# a brand new disk must be formatted once. A disk that holds anything else is never touched.
function formatIscsiDeviceIfEmpty() {
    local FILESYSTEM_TYPE
    FILESYSTEM_TYPE=$(sudo wipefs --no-act --noheadings --output TYPE $ISCSI_DEVICE) || exitFailed "Unable to read $ISCSI_DEVICE."
    [ "$FILESYSTEM_TYPE" == "ocfs2" ] && return      # another host already formatted it
    [ -z "$FILESYSTEM_TYPE" ] || exitFailed "$ISCSI_DEVICE already holds data ($(echo $FILESYSTEM_TYPE)), not formatting it."
    echo Formatting $ISCSI_DEVICE with OCFS2
    # shortcut: 16 slots = at most 16 hosts at once. To allow more later run: tunefs.ocfs2 -N <number>
    sudo mkfs.ocfs2 -T vmstore -N 16 -L kloudust $ISCSI_DEVICE || exitFailed "Unable to format $ISCSI_DEVICE."
}

function prepareIscsi() {
    joinOcfs2Group
    connectToIscsiTarget
    formatIscsiDeviceIfEmpty
    local DISK_UUID=$(sudo blkid -p -o value -s UUID $ISCSI_DEVICE)      # mount by UUID, /dev/sdX names can change
    [ -n "$DISK_UUID" ] || exitFailed "Unable to read the UUID of $ISCSI_DEVICE."
    MOUNT_SOURCE=UUID=$DISK_UUID MOUNT_TYPE=ocfs2 MOUNT_OPTIONS=_netdev,x-systemd.requires=open-iscsi.service,x-systemd.requires=o2cb.service
}


# Freezes disk $2 of running VM $1: a temporary layer takes the VM's writes, so the disk file stops changing and
# can be copied while the VM runs
function freezeDisk() {
    local VM=$1 DISK=$2 LAYER1=$WORK_FOLDER/$1.$2.layer1.qcow2
    local OTHER_DISKS=$(sudo virsh domblklist $VM --details | awk -v d=$DISK 'NR>2 && $3 && $3!=d {printf "--diskspec %s,snapshot=no ", $3}')
    echo "Freezing disk $DISK of $VM"
    sudo rm -f "$LAYER1"     # left by a run that stopped before the VM used it
    sudo virsh snapshot-create-as $VM --disk-only --no-metadata --atomic --diskspec $DISK,snapshot=external,file=$LAYER1 $OTHER_DISKS > /dev/null
}

# Moves frozen disk $2 of running VM $1, now at $3, off its temporary layers onto the file its path points to now:
# the copy on the storage once /kloudust/shared is the storage, or its own local file again when a failed copy is
# undone. Same steps as moveDiskLive in migrateHostLayout.sh, only the writes made meanwhile are copied.
function switchDisk() {
    local VM=$1 DISK=$2 SOURCE=$3 LAYER1=$WORK_FOLDER/$1.$2.layer1.qcow2 LAYER2=$WORK_FOLDER/$1.$2.layer2.qcow2 BASE

    # switch: the VM moves onto layer 2, on top of the file its disk path points to now
    if [ "$SOURCE" == "$LAYER1" ]; then
        BASE=$(imageInfo "$LAYER1" backing-filename)
        echo "Switching disk $DISK of $VM to $BASE"
        sudo rm -f "$LAYER2"
        sudo qemu-img create -q -f qcow2 -u -F $(imageInfo "$BASE" format) -b "$BASE" "$LAYER2" $(imageInfo "$BASE" virtual-size) &&
        sudo virsh blockcopy $VM $DISK --dest "$LAYER2" --format qcow2 --shallow --reuse-external --wait --pivot --transient-job > /dev/null ||
            exitFailed "Unable to switch disk $DISK of $VM, it runs from $LAYER1 until this is fixed and the script runs again."
    fi

    # merge: layer 2 is merged into the file below it, the VM then runs from that file alone
    BASE=$(imageInfo "$LAYER2" backing-filename)
    echo "Merging disk $DISK of $VM"
    sudo virsh blockcommit $VM $DISK --active --wait --pivot > /dev/null ||
        exitFailed "Unable to merge disk $DISK of $VM, it runs from $LAYER2 until this is fixed and the script runs again."
    [ "$(vmFiles $VM disk | awk -v d=$DISK '$1==d {print $2}')" == "$BASE" ] || exitFailed "Disk $DISK of $VM didn't end up at $BASE."
    sudo rm -f "$LAYER1" "$LAYER2"
}

function switchRunningVmDisks() {
    while read VM DISK SOURCE; do
        if [[ $SOURCE == $WORK_FOLDER/* ]]; then switchDisk $VM $DISK "$SOURCE"; fi
    done < <(runningVmDisks)
}

# Lists the files of /kloudust/shared to copy onto the storage in COPY_LIST (relative paths, NUL separated) and adds
# up the space they need in NEEDED_SPACE. Files already on the storage are skipped: catalog images other hosts put
# there, and files an earlier run copied (same size and time). Any other file already there stops the script.
function listFilesToCopy() {
    local FILE CLASHES=""
    COPY_LIST=$(mktemp) NEEDED_SPACE=0
    while IFS= read -r -d '' FILE; do
        if ! exists "$TEMP_MOUNT/$FILE"; then
            printf '%s\0' "$FILE" >> $COPY_LIST
            NEEDED_SPACE=$((NEEDED_SPACE + $(sudo stat -c '%b * %B' "$SHARED/$FILE")))
        elif [[ $FILE != catalog/* ]] && [ "$(sudo stat -c '%s %Y' "$SHARED/$FILE")" != "$(sudo stat -c '%s %Y' "$TEMP_MOUNT/$FILE")" ]; then
            CLASHES="$CLASHES $FILE"
        fi
    done < <(sudo find $SHARED -type f -printf '%P\0')
    if [ -n "$CLASHES" ]; then
        rm -f $COPY_LIST
        exitFailed "These files are on the storage already, and differ from this host's:$CLASHES. If an interrupted run left them, delete them from the storage and run this again."
    fi
}

# Undoes a failed freeze or copy, before the hand-over: the files copied are removed and the running VMs go back to
# their local disks. The host is then as it was, $1 says what failed.
function undo() {
    echo "$1 Undoing the changes"
    while IFS= read -r -d '' FILE; do sudo rm -f "$TEMP_MOUNT/$FILE"; done < $COPY_LIST
    rm -f $COPY_LIST
    switchRunningVmDisks
    sudo umount $TEMP_MOUNT
    exitFailed "$1 This host stays on its local storage."
}

function handOverToStorage() {
    echo "Handing $SHARED over to the storage"
    if mountpoint -q $TEMP_MOUNT && ! sudo umount $TEMP_MOUNT; then exitFailed "Unable to unmount $TEMP_MOUNT."; fi
    if ! exists $LOCAL_COPY && ! sudo mv -T $SHARED $LOCAL_COPY; then exitFailed "Unable to move $SHARED aside."; fi
    sudo mkdir -p $SHARED && sudo rmdir $TEMP_MOUNT 2>/dev/null
    # replace the line a previous run added, so running twice never duplicates it
    sudo sed -i "\| $SHARED |d" /etc/fstab && echo "$MOUNT_SOURCE $SHARED $MOUNT_TYPE $MOUNT_OPTIONS 0 0" | sudo tee -a /etc/fstab > /dev/null ||
        exitFailed "Unable to update /etc/fstab."
    sudo systemctl daemon-reload
    sudo mount $SHARED && mountpoint -q $SHARED || exitFailed "Unable to mount the shared storage at $SHARED."
}


printf "Preparing the host\n"
exists $SHARED || exists $LOCAL_COPY || exitFailed "This host uses the old folder layout, run migrateHostLayout on it first."
installIfMissing rsync rsync rsync
case $STORAGE_TYPE in
    nfs)   installIfMissing mount.nfs nfs-common nfs-utils; prepareNfs ;;
    cifs)  installIfMissing mount.cifs cifs-utils cifs-utils; prepareCifs ;;
    iscsi) if command -v yum > /dev/null; then exitFailed "iSCSI shared storage needs Ubuntu hosts, OCFS2 isn't available on RedHat."; fi
           installIfMissing iscsiadm open-iscsi; installIfMissing mkfs.ocfs2 ocfs2-tools
           # minimal and cloud kernels leave the module out
           sudo modinfo ocfs2 > /dev/null 2>&1 || yes | sudo DEBIAN_FRONTEND=noninteractive apt -qq -y install linux-modules-extra-$(uname -r) ||
               exitFailed "The ocfs2 kernel module is missing and linux-modules-extra-$(uname -r) could not be installed."
           if ! sudo nft list chain inet kdhostfirewall input | grep -q "tcp dport 7777 accept"; then    # OCFS2 talks between the hosts on it
               sudo nft add rule inet kdhostfirewall input tcp dport 7777 accept &&
               { echo "table inet kdhostfirewall"; echo "delete table inet kdhostfirewall"; sudo nft list table inet kdhostfirewall; } |
                   sudo tee /etc/nftables.d/kdhostfirewall.nft > /dev/null || exitFailed "Unable to open port 7777 for OCFS2."
           fi
           prepareIscsi ;;
    *)     exitFailed "Unknown storage type $STORAGE_TYPE, use nfs, cifs or iscsi." ;;
esac
# libvirt starts the VMs at boot, it must wait for the storage to be mounted
sudo mkdir -p /etc/systemd/system/libvirtd.service.d &&
printf "[Unit]\nRequiresMountsFor=$SHARED\n" | sudo tee /etc/systemd/system/libvirtd.service.d/kloudust-shared.conf > /dev/null &&
sudo systemctl daemon-reload || exitFailed "Unable to make libvirt wait for the storage at boot."
# SELinux (RedHat) must let VMs use files on NFS and CIFS
if command -v selinuxenabled > /dev/null && selinuxenabled && ! sudo setsebool -P virt_use_nfs=1 virt_use_samba=1; then
    exitFailed "Unable to let SELinux allow VMs on NFS and CIFS."
fi
for VM in $(sudo virsh list --inactive --name); do
    if sudo virsh dumpxml --inactive $VM | grep -qF "$WORK_FOLDER/"; then
        exitFailed "VM $VM was stopped in the middle of a disk move. Start it and run this again, the move then continues."
    fi
done


if mountpoint -q $SHARED; then
    [ "$(sudo cat $SHARED/.kloudust_storage_id 2>/dev/null)" == "$STORAGE_ID" ] || exitFailed "This host already uses another shared storage at $SHARED."
    printf "\n\n$SHARED is the shared storage already\n"
elif exists $LOCAL_COPY; then
    printf "\n\nFinishing the hand-over an earlier run started\n"
    handOverToStorage
else
    printf "\n\nMounting the storage at $TEMP_MOUNT and checking it\n"
    sudo mkdir -p $TEMP_MOUNT $WORK_FOLDER || exitFailed "Unable to create $TEMP_MOUNT."
    if ! mountpoint -q $TEMP_MOUNT && ! sudo mount -t $MOUNT_TYPE -o $MOUNT_OPTIONS "$MOUNT_SOURCE" $TEMP_MOUNT; then exitFailed "Unable to mount the storage."; fi
    TEST_FILE=$TEMP_MOUNT/.kdwritetest_$(hostname)_$(date +%s)
    sudo touch $TEST_FILE || exitFailed "Root can't write to the storage. Export NFS with no_root_squash or check the CIFS user's rights."
    if [ "$STORAGE_TYPE" == "nfs" ] && ! sudo chown 0:1 $TEST_FILE; then     # libvirt changes the owner of VM files
        sudo rm -f $TEST_FILE; exitFailed "Root can't change file owners on the NFS export, libvirt needs it. Export it with no_root_squash."
    fi
    sudo rm -f $TEST_FILE
    # hosts that see the same storage ID share their disks, live migration then copies none
    ID_FILE=$TEMP_MOUNT/.kloudust_storage_id
    sudo test -f $ID_FILE || echo "$STORAGE_ID" | sudo tee $ID_FILE > /dev/null || exitFailed "Unable to write the storage ID."
    # a different ID means this storage was added to Kloudust twice, e.g. once by IP and once by DNS name
    [ "$(sudo cat $ID_FILE)" == "$STORAGE_ID" ] || exitFailed "This storage was already added to Kloudust as $(sudo cat $ID_FILE), add the host to that one."
    for F in $SHARED_FOLDERS; do
        sudo mkdir -p $TEMP_MOUNT/$F || exitFailed "Unable to create $TEMP_MOUNT/$F."
        getent group $VM_GROUP > /dev/null && sudo chgrp $VM_GROUP $TEMP_MOUNT/$F
    done
    listFilesToCopy
    FREE_SPACE=$(df -B1 --output=avail $TEMP_MOUNT | tail -n1 | tr -d ' ')
    [ $NEEDED_SPACE -lt $FREE_SPACE ] || exitFailed "This host needs $NEEDED_SPACE bytes on the storage, it has $FREE_SPACE free."

    printf "\n\nFreezing the disks of running VMs\n"
    while read VM DISK SOURCE; do
        if [[ $SOURCE == $SHARED/* ]] && ! freezeDisk $VM $DISK; then undo "Unable to freeze disk $DISK of $VM."; fi
    done < <(runningVmDisks)

    printf "\n\nCopying $SHARED onto the storage\n"
    sudo rsync -lt --sparse --from0 --files-from=$COPY_LIST $SHARED/ $TEMP_MOUNT/ || undo "Unable to copy $SHARED onto the storage."
    rm -f $COPY_LIST

    printf "\n\n"
    handOverToStorage
fi


printf "\n\nSwitching running VMs onto the storage\n"
switchRunningVmDisks
if exists $LOCAL_COPY; then
    # CD-ROMs of running VMs reopen their file, the copy on the storage now
    for VM in $(sudo virsh list --name); do
        while read DRIVE SOURCE; do
            if [[ $SOURCE == $SHARED/* ]] && ! sudo virsh change-media $VM $DRIVE "$SOURCE" --update --live > /dev/null; then
                exitFailed "Unable to switch CD-ROM $DRIVE of $VM to the storage."
            fi
        done < <(vmFiles $VM cdrom)
    done

    printf "\n\nDeleting the local copies\n"
    USERS=$(sudo find /proc/[0-9]*/fd -lname "$LOCAL_COPY/*" 2>/dev/null | cut -d/ -f3 | sort -u | xargs)
    [ -z "$USERS" ] || exitFailed "Processes $USERS still use files in $LOCAL_COPY, not deleting it."
    sudo rm -rf --one-file-system $LOCAL_COPY || exitFailed "Unable to delete $LOCAL_COPY."
fi
sudo rmdir $WORK_FOLDER 2>/dev/null

# Kloudust reads this line and saves it as the size of the host's disk
echo "KD_SHARED_STORAGE_SIZE=$(df -B1 --output=size $SHARED | tail -n1 | tr -d ' ')"
printf "\n\nShared storage added successfully\n"
exit 0
