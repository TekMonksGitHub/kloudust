#!/bin/bash

# Moves this host onto shared storage that every Kloudust host mounts at the same place: /kloudust/shared.

# What it does
#   1. checks the needed tools are installed
#   2. mounts the shared storage (NFS, CIFS or iSCSI)
#   3. checks we can write to it
#   4. turns /kloudust/<folder> into a shortcut (symlink) to /kloudust/shared/<folder>
#   5. moves the local files across, except the disks running VMs have open
#   6. moves those disks live, without stopping the VMs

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

SHARED_MOUNT=/kloudust/shared
SHARED_FOLDERS="catalog disks metadata snapshots recyclebin"
OLD_LOCAL_FOLDER=/kloudust/local              # old local files wait here until they are moved
CIFS_LOGIN_FILE=/etc/kloudust/nas.cred

# the group that owns VM files has a different name on RedHat and Ubuntu
if command -v yum > /dev/null 2>&1; then VM_GROUP=qemu; else VM_GROUP=libvirt; fi

function exitFailed() {
    echo Error: $1
    echo Failed
    exit 1
}

# Each prepare function only decides what goes in /etc/fstab (the list of things to mount at boot)

function prepareNfs() {
    # version 4.1 on purpose, its file locks work, and that is what stops two hosts running the same VM
    FSTAB_LINE="$STORAGE_SERVER:$STORAGE_SHARE $SHARED_MOUNT nfs vers=4.1,hard,_netdev,nofail 0 0"
}

function prepareCifs() {
    # the password goes in a file only root can read, not in /etc/fstab. Created empty first so it is never readable by others.
    sudo install -D -m 600 /dev/null $CIFS_LOGIN_FILE || exitFailed "Unable to create $CIFS_LOGIN_FILE."
    printf "username=%s\npassword=%s\n" "$STORAGE_USERNAME" "$STORAGE_PASSWORD" | sudo tee $CIFS_LOGIN_FILE > /dev/null || exitFailed "Unable to write $CIFS_LOGIN_FILE."
    # SHORTCUT: noperm = no permission checks on this host, as libvirt can't change file owners on CIFS.
    # Any local user on the host can read the VM disks. Fine if hosts only run Kloudust, otherwise use NFS.
    FSTAB_LINE="//$STORAGE_SERVER/$STORAGE_SHARE $SHARED_MOUNT cifs credentials=$CIFS_LOGIN_FILE,vers=3.0,noperm,file_mode=0660,dir_mode=0770,_netdev,nofail 0 0"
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
            exitFailed "The running OCFS2 cluster did not take $HOST_NAME, its number may have belonged to a deleted host. Stop the VMs, unmount $SHARED_MOUNT and run systemctl restart o2cb, then retry."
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
    # SHORTCUT: 16 slots = at most 16 hosts at once. To allow more later run: tunefs.ocfs2 -N <number>
    sudo mkfs.ocfs2 -T vmstore -N 16 -L kloudust $ISCSI_DEVICE || exitFailed "Unable to format $ISCSI_DEVICE."
}

function prepareIscsi() {
    joinOcfs2Group
    connectToIscsiTarget
    formatIscsiDeviceIfEmpty
    local DISK_UUID=$(sudo blkid -p -o value -s UUID $ISCSI_DEVICE)      # mount by UUID, /dev/sdX names can change
    [ -n "$DISK_UUID" ] || exitFailed "Unable to read the UUID of $ISCSI_DEVICE."
    FSTAB_LINE="UUID=$DISK_UUID $SHARED_MOUNT ocfs2 _netdev,x-systemd.requires=open-iscsi.service,x-systemd.requires=o2cb.service 0 0"
}

# Local copies of a shared folder: /kloudust/local/<folder>, and /kloudust/local/<folder>.premigration which is a real
# /kloudust/<folder> from an older layout, moved aside so the shortcut can take its place
function localCopiesOf() {
    for LOCAL_COPY in $OLD_LOCAL_FOLDER/$1 $OLD_LOCAL_FOLDER/$1.premigration; do
        [ -d $LOCAL_COPY ] && echo $LOCAL_COPY
    done
}

# Makes /kloudust/<folder> a shortcut to /kloudust/shared/<folder>. This happens BEFORE any file is copied, so from
# now on anything that starts uses the shared folder and can never pick up an outdated local copy.
function linkFolderToSharedStorage() {
    local SHORTCUT=/kloudust/$1
    local SHARED_FOLDER=$SHARED_MOUNT/$1
    local ASIDE=$OLD_LOCAL_FOLDER/$1.premigration
    sudo mkdir -p $SHARED_FOLDER || exitFailed "Unable to create $SHARED_FOLDER."
    getent group $VM_GROUP > /dev/null && sudo chgrp $VM_GROUP $SHARED_FOLDER
    # still a real folder? Move it aside. Running VMs keep their open files when it is renamed.
    if [ -d "$SHORTCUT" ] && [ ! -L "$SHORTCUT" ]; then
        [ ! -e $ASIDE ] || exitFailed "Both $SHORTCUT and $ASIDE exist, merge them first."
        sudo mv "$SHORTCUT" $ASIDE || exitFailed "Unable to move $SHORTCUT aside."
    fi
    # the shortcut is made under a temporary name and then renamed, so /kloudust/<folder> is never missing
    if [ "$(readlink -f $SHORTCUT)" != "$SHARED_FOLDER" ]; then
        sudo ln -sfn $SHARED_FOLDER $SHORTCUT.kdnew && sudo mv -T $SHORTCUT.kdnew $SHORTCUT || exitFailed "Unable to link $SHORTCUT to $SHARED_FOLDER."
    fi
}

# prints the file names of the local disks running VMs have open, they are moved live instead of copied
function localDisksOfRunningVms() {
    command -v virsh > /dev/null || return
    for VM_NAME in $(sudo virsh list --name); do
        sudo virsh domblklist $VM_NAME --details | awk '$2=="disk" {print $4}' | grep -v "^$SHARED_MOUNT/" | xargs -r -n1 basename
    done
}

# Moves the local copies of /kloudust/$1 to the shared storage, except the files named in $2 (disks running VMs still use)
function moveLocalFilesToSharedStorage() {
    local SHARED_FOLDER=$SHARED_MOUNT/$1 KEEP="$2" EXCLUDES_FILE=$(mktemp)
    echo "$KEEP" > $EXCLUDES_FILE
    for LOCAL_COPY in $(localCopiesOf $1); do
        # rsync copies each file under a temporary name and renames it only when complete, then deletes the local file
        if ! sudo rsync -a --ignore-existing --remove-source-files --exclude-from=$EXCLUDES_FILE "$LOCAL_COPY/" "$SHARED_FOLDER/"; then
            rm -f $EXCLUDES_FILE
            exitFailed "Unable to copy $LOCAL_COPY to $SHARED_FOLDER, files not yet copied are still in $LOCAL_COPY."
        fi
        # rsync skips files already on the shared storage (names are unique across the cloud), delete those too
        for FILE in $(sudo find "$LOCAL_COPY" -type f); do
            grep -qxF "$(basename "$FILE")" <<< "$KEEP" || sudo rm -f "$FILE"
        done
        sudo find "$LOCAL_COPY" -depth -type d -empty -delete
    done
    rm -f $EXCLUDES_FILE
}

# Moves the disks running VM $1 has open from local storage to the shared storage while it keeps running: virsh
# blockcopy copies the disk in the background, then switches the VM over to the copy.
function moveRunningVmDisks() {
    local VM_NAME=$1 VM_PROCESS_ID LOCAL_DISKS=$(readlink -f $OLD_LOCAL_FOLDER)/disks
    VM_PROCESS_ID=$(sudo cat /run/libvirt/qemu/$VM_NAME.pid) || exitFailed "Unable to find the process of $VM_NAME."
    # one line per disk: its name inside the VM (like vda) and its file
    while read DISK_NAME_IN_VM DISK_FILE; do
        [[ "$DISK_FILE" == $SHARED_MOUNT/* ]] && continue      # already moved
        [[ "$DISK_FILE" == /kloudust/disks/* || "$DISK_FILE" == $OLD_LOCAL_FOLDER/disks/* ]] || continue
        local DISK_FILE_NAME=$(basename "$DISK_FILE")
        local NEW_DISK_FILE=$SHARED_MOUNT/disks/$DISK_FILE_NAME
        # /kloudust/disks is the shared folder now, only a disk the VM has open from a local copy needs moving.
        # A VM started after step 4 already runs from the shared copy.
        sudo find /proc/$VM_PROCESS_ID/fd -lname "$LOCAL_DISKS*/$DISK_FILE_NAME*" | grep -q . || continue
        if sudo virsh blockjob $VM_NAME $DISK_NAME_IN_VM --info 2>/dev/null | grep -q "Block Copy"; then
            echo Cancelling the disk copy of $VM_NAME $DISK_NAME_IN_VM left over from an interrupted run
            sudo virsh blockjob $VM_NAME $DISK_NAME_IN_VM --abort || exitFailed "Unable to cancel the old disk copy of $VM_NAME $DISK_NAME_IN_VM."
        fi
        echo Moving $VM_NAME disk $DISK_FILE to $NEW_DISK_FILE
        sudo rm -f "$NEW_DISK_FILE"       # half-copied file of an interrupted run, the VM still uses the old disk
        if ! sudo virsh blockcopy $VM_NAME $DISK_NAME_IN_VM --dest "$NEW_DISK_FILE" --format qcow2 --wait --verbose --pivot --transient-job; then
            sudo rm -f "$NEW_DISK_FILE"
            exitFailed "Moving disk $DISK_FILE of $VM_NAME failed, the VM is still running from its old disk."
        fi
        for LOCAL_COPY in $(localCopiesOf disks); do sudo rm -f "$LOCAL_COPY/$DISK_FILE_NAME"; done      # the VM uses the new file now
    done <<< "$(sudo virsh domblklist $VM_NAME --details | awk '$2=="disk" {print $3, $4}')"
    # The running VM now points to /kloudust/shared/disks/..., but its saved settings should keep the stable
    # /kloudust/disks/... path. --security-info keeps the VNC password so the console still works.
    local SETTINGS_FILE=$(mktemp)
    if ! sudo virsh dumpxml --inactive --security-info $VM_NAME | sed "s|$SHARED_MOUNT/disks/|/kloudust/disks/|g" > $SETTINGS_FILE ||
       ! sudo virsh define $SETTINGS_FILE; then
        rm -f $SETTINGS_FILE
        exitFailed "Unable to update the saved settings of $VM_NAME."
    fi
    rm -f $SETTINGS_FILE
}

# --- Step 1: check the tools ---
echo Checking storage client software
case $STORAGE_TYPE in
    nfs)   REQUIRED_TOOLS=mount.nfs ;;
    cifs)  REQUIRED_TOOLS=mount.cifs ;;
    iscsi) REQUIRED_TOOLS="iscsiadm o2cb mkfs.ocfs2" ;;
    *)     exitFailed "Unknown storage type $STORAGE_TYPE, use nfs, cifs or iscsi." ;;
esac
for TOOL in $REQUIRED_TOOLS rsync; do
    PATH=$PATH:/sbin:/usr/sbin command -v $TOOL > /dev/null ||
        exitFailed "$TOOL is missing, install nfs-utils (RHEL) or nfs-common (Ubuntu), cifs-utils, open-iscsi and ocfs2-tools (Ubuntu only) and rsync on this host."
done
if [ "$STORAGE_TYPE" == "iscsi" ]; then
    # minimal and cloud kernels leave the module out, installed only here as some kernels have no such package
    sudo modinfo ocfs2 > /dev/null 2>&1 || sudo DEBIAN_FRONTEND=noninteractive apt -qq -y install linux-modules-extra-$(uname -r) > /dev/null ||
        exitFailed "The ocfs2 kernel module is missing and linux-modules-extra-$(uname -r) could not be installed."
fi
# virtlockd stops two hosts from running the same VM at once, it must keep its lock files on the shared storage
sudo grep -qxF "file_lockspace_dir = \"$SHARED_MOUNT/.lockspace\"" /etc/libvirt/qemu-lockd.conf 2>/dev/null ||
    exitFailed "This host was added before shared storage support, prepare it by hand the way addHost.sh does: virtlockd with its lock files in $SHARED_MOUNT/.lockspace, libvirtd waiting for $SHARED_MOUNT, TCP 7777 open (iSCSI) and SELinux virt_use_nfs and virt_use_samba (RHEL)."

# --- Step 2: mount the shared storage ---
echo; echo Mounting the shared storage at $SHARED_MOUNT
sudo mkdir -p $SHARED_MOUNT $OLD_LOCAL_FOLDER || exitFailed "Unable to create $SHARED_MOUNT."
case $STORAGE_TYPE in
    nfs)   prepareNfs ;;
    cifs)  prepareCifs ;;
    iscsi) prepareIscsi ;;
esac
# replace the line a previous run added, so running twice never duplicates it
sudo sed -i "\| $SHARED_MOUNT |d" /etc/fstab && echo "$FSTAB_LINE" | sudo tee -a /etc/fstab > /dev/null || exitFailed "Unable to update /etc/fstab."
sudo systemctl daemon-reload
mountpoint -q $SHARED_MOUNT || sudo mount $SHARED_MOUNT || exitFailed "Unable to mount the shared storage."
mountpoint -q $SHARED_MOUNT || exitFailed "Shared storage is not mounted at $SHARED_MOUNT."

# --- Step 3: check we can write to it ---
TEST_FILE=$SHARED_MOUNT/.kdwritetest_$(hostname)_$(date +%s)
sudo touch $TEST_FILE || exitFailed "Root can't write to the shared storage. Export NFS with no_root_squash or check the CIFS user's rights."
# on NFS libvirt needs to change file owners
if [ "$STORAGE_TYPE" == "nfs" ] && ! sudo chown 0:1 $TEST_FILE; then
    sudo rm -f $TEST_FILE
    exitFailed "Root can't change ownership on the NFS export, libvirt needs it. Export it with no_root_squash."
fi
sudo rm -f $TEST_FILE
# hosts that see the same storage ID share disks, so moving a VM between them needs no disk copy
STORAGE_ID_FILE=$SHARED_MOUNT/.kloudust_storage_id
[ -f $STORAGE_ID_FILE ] || echo "$STORAGE_ID" | sudo tee $STORAGE_ID_FILE > /dev/null || exitFailed "Unable to write the storage ID."
# a different ID means this storage was added to Kloudust twice, e.g. once by IP and once by DNS name
[ "$(sudo cat $STORAGE_ID_FILE)" == "$STORAGE_ID" ] || exitFailed "This storage was already added to Kloudust as $(sudo cat $STORAGE_ID_FILE), add the host to that one."
sudo mkdir -p $SHARED_MOUNT/.lockspace || exitFailed "Unable to create $SHARED_MOUNT/.lockspace."

# --- Step 4: point the Kloudust folders to the shared storage ---
echo; echo Pointing the Kloudust folders to the shared storage
for FOLDER in $SHARED_FOLDERS; do linkFolderToSharedStorage $FOLDER; done

# --- Step 5: move the local files, except the disks running VMs have open ---
echo; echo Moving the local files to the shared storage
# listed after step 4, a VM starting from now on opens the shared path, so its local disk is never in use
RUNNING_VM_DISKS=$(localDisksOfRunningVms)
for FOLDER in $SHARED_FOLDERS; do
    if [ "$FOLDER" == "disks" ]; then moveLocalFilesToSharedStorage $FOLDER "$RUNNING_VM_DISKS"; else moveLocalFilesToSharedStorage $FOLDER; fi
done

# --- Step 6: move the disks of running VMs, live ---
if command -v virsh > /dev/null; then
    echo; echo Moving the disks of running VMs to the shared storage
    for VM_NAME in $(sudo virsh list --name); do moveRunningVmDisks $VM_NAME; done
    for LOCAL_COPY in $(localCopiesOf disks); do sudo find "$LOCAL_COPY" -depth -type d -empty -delete; done
fi
for FOLDER in $SHARED_FOLDERS; do
    for LOCAL_COPY in $(localCopiesOf $FOLDER); do
        echo "WARNING!! Files left in $LOCAL_COPY (a VM stopped during the move?), re-run to move them: $(sudo ls -A $LOCAL_COPY | xargs)"
    done
done

# Kloudust reads this line and saves it as the size of the host's disk
echo "KD_SHARED_STORAGE_SIZE=$(df -B1 --output=size $SHARED_MOUNT | tail -n1 | tr -d ' ')"
echo; echo Shared storage added successfully
exit 0